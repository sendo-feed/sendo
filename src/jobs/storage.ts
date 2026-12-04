import { sql } from "drizzle-orm";
import { getRow } from "../db";
import { recordBacklogProgress } from "../db/backlogs";
import { DB_NOW_MS } from "../db/clock";
import { usedKey } from "../db/content";
import {
  configureStorage,
  evictArticles,
  readEvictionCandidates,
  readStorageUsage,
} from "../db/storage";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { storageLimitBytes } from "../platform/resolve-config-values";

/** 既存本文を少しずつ測る。集計の途中では新規取り込み・容量による削除を始めない */
export async function measureExistingContents(
  platform: Pick<Platform, "db" | "content" | "configValues">,
): Promise<void> {
  // 1 つの仕事で扱う量を抑える（docs/decisions/jobs.md の 4）。残りは次の仕事に回す
  const rows = await platform.db.all<{ key: string }>(sql`select key from content_sizes
    where bytes is null limit ${platform.configValues.storageMeasurementPerJobCount}`);
  if (rows.length === 0) return;
  const sizes = await Promise.all(
    rows.map(async ({ key }) => {
      const content = await platform.content.get(key);
      return { key, bytes: new TextEncoder().encode(content ?? "").length };
    }),
  );
  const measured = await platform.db.all<{ key: string }>(sql`update content_sizes set bytes = (
    select json_extract(value, '$.bytes') from json_each(${JSON.stringify(sizes)})
    where json_extract(value, '$.key') = content_sizes.key
  ) where bytes is null and key in (
    select json_extract(value, '$.key') from json_each(${JSON.stringify(sizes)})
  ) returning key`);
  // 測った本文があれば、容量の集計が進んだと記録する（docs/decisions/system-status.md の 2）
  if (measured.length > 0) await recordBacklogProgress(platform.db, "storage-measure");
}

/** 保存前の確認。最終的な容量の確認は、それぞれの INSERT のトリガーでも行う */
export async function canStoreArticles(
  platform: Pick<Platform, "db" | "configValues">,
): Promise<boolean> {
  const usage = await readStorageUsage(platform.db);
  if (usage.limitBytes !== storageLimitBytes(platform.configValues)) {
    await configureStorage(platform.db, storageLimitBytes(platform.configValues));
  }
  if (usage.unmeasured > 0 || usage.bytes >= storageLimitBytes(platform.configValues)) {
    reportStorageFull(platform, usage);
    return false;
  }
  return true;
}

export function reportStorageFull(
  platform: Pick<Platform, "configValues">,
  usage?: { bytes: number; unmeasured: number },
): void {
  console.warn("storage_limit_reached", {
    limitBytes: storageLimitBytes(platform.configValues),
    ...(usage && { usedBytes: usage.bytes, unmeasuredContents: usage.unmeasured }),
  });
}

/** 片付けを始める使用量の割合と、目指す割合（docs/decisions/retention.md の 3） */
const START_RATIO = FIXED_VALUES.storageReclaimStartRatio.value;
const TARGET_RATIO = FIXED_VALUES.storageReclaimTargetRatio.value;

/** 使用量が上限の 90% から片付け、80% で止める。1 回で足りなければ次の仕事に回す */
export async function reclaimStorage(
  platform: Pick<Platform, "db" | "configValues">,
): Promise<{ inbox: number; articles: number }> {
  await configureStorage(platform.db, storageLimitBytes(platform.configValues));
  const token = crypto.randomUUID();
  // 不足量を読む前に所有権を取る。先行する回収が終わった後なら、最新の使用量から計画し直す。
  const claimed = await getRow<{ id: number }>(
    platform.db,
    sql`update storage_usage set
    reclaim_token = ${token}, reclaim_until = ${DB_NOW_MS} + 60000,
    reclaiming = case when bytes >= limit_bytes * ${START_RATIO} then 1
      when bytes <= limit_bytes * ${TARGET_RATIO} then 0 else reclaiming end
    where id = 1 and reclaim_until <= ${DB_NOW_MS}
    returning id`,
  );
  if (!claimed) return { inbox: 0, articles: 0 };
  try {
    const usage = await readStorageUsage(platform.db);
    if (usage.unmeasured > 0 || !usage.reclaiming) return { inbox: 0, articles: 0 };
    const pending = await getRow<{
      bytes: number;
    }>(
      platform.db,
      sql`select coalesce(sum(s.bytes + s.article_bytes + ${FIXED_VALUES.contentRowBytes.value}), 0) as bytes
      from content_notes n join content_sizes s on s.key = n.key
      where not ${usedKey(sql`n.key`)}`,
    );
    const desiredBytes =
      usage.bytes - (pending?.bytes ?? 0) - storageLimitBytes(platform.configValues) * TARGET_RATIO;
    if (desiredBytes <= 0) return { inbox: 0, articles: 0 };
    const candidates = await readEvictionCandidates(
      platform.db,
      platform.configValues.storageEvictionPerJobCount,
      desiredBytes,
    );
    if (candidates.length === 0) {
      reportStorageFull(platform, usage);
      return { inbox: 0, articles: 0 };
    }
    // UTC の 1 日に決まった回数（storageEvictionPerDayCount）まで。期限を失った所有者は、回数の確保も削除も続けない。
    const batch = await getRow<{ id: number }>(
      platform.db,
      sql`update storage_usage set
      eviction_batches = case when eviction_day = cast(unixepoch() / 86400 as integer)
        then eviction_batches + 1 else 1 end,
      eviction_day = cast(unixepoch() / 86400 as integer)
      where id = 1 and reclaim_token = ${token} and reclaim_until > ${DB_NOW_MS}
        and (eviction_day != cast(unixepoch() / 86400 as integer) or eviction_batches < ${FIXED_VALUES.storageEvictionPerDayCount.value})
      returning id`,
    );
    if (!batch) return { inbox: 0, articles: 0 };
    return await evictArticles(platform.db, candidates, token);
  } finally {
    await platform.db.run(sql`update storage_usage set reclaim_token = null, reclaim_until = 0
      where id = 1 and reclaim_token = ${token}`);
  }
}
