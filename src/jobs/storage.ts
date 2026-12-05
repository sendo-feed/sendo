import { sql } from "drizzle-orm";
import { getRow } from "../db";
import { recordBacklogProgress } from "../db/backlogs";
import { DB_NOW_MS } from "../db/clock";
import { usedKey } from "../db/content";
import { type FeedBudgetDeferralKind, markFeedBudgetDeferral } from "../db/feed-budget";
import { recordFetchDeferred } from "../db/feeds";
import type { Feed } from "../db/schema";
import {
  configureStorage,
  evictArticles,
  readEvictionCandidates,
  readFeedStorageUsage,
  readStorageUsage,
} from "../db/storage";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { storageLimitBytes, storageLimits } from "../platform/resolve-config-values";
import { enqueueFeedReclaimIfPressed } from "./feed-storage";
import { nextFetchInterval } from "./fetch-slots";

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
  // フィードの予算（docs/decisions/retention.md の 8）も同じ文で書き直す。変わっていなければ何も書かない
  await configureStorage(platform.db, storageLimits(platform.configValues));
  const usage = await readStorageUsage(platform.db);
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

/**
 * 取り込みの書き込みが保存容量で断られたときに、デプロイする人向けの構造化ログに出す（docs/decisions/retention.md の
 * 4、8）。トリガーは断った理由を返さないので、残りの少ないほう（全体の上限か、そのフィードの予算か）で断られたと
 * みなす。全体の上限なら storage_limit_reached、フィードの予算なら feed_storage_budget_reached をフィードごとに出す。
 *
 * @returns フィードの予算で断られたか（全体の上限ではないので、全体の片付けを起こす必要はない）
 */
export async function reportStorageRefusal(
  platform: Pick<Platform, "db" | "configValues">,
  feedId: string,
): Promise<"feed" | "storage"> {
  const usage = await readStorageUsage(platform.db);
  const feed = await readFeedStorageUsage(platform.db, feedId);
  // 全体の上限には、記事の行と一緒に受信箱の確保（購読する人ごとに 1 行）も数えるので、その分を全体の残りから引いて比べる
  const subscribers = await getRow<{ count: number }>(
    platform.db,
    sql`select count(*) as count from subscriptions where feed_id = ${feedId} and deleted_at is null`,
  );
  const left =
    usage.limitBytes - usage.bytes - FIXED_VALUES.inboxRowBytes.value * (subscribers?.count ?? 0);
  if (usage.unmeasured === 0 && feed && feed.limitBytes - feed.bytes < left) {
    console.warn("feed_storage_budget_reached", {
      feedId,
      budgetBytes: feed.limitBytes,
      usedBytes: feed.bytes,
    });
    return "feed";
  }
  reportStorageFull(platform, usage);
  return "storage";
}

/**
 * 書けなかった行があった回に、フィードの予算（docs/decisions/retention.md の 8）に届いていれば、構造化ログに出す。
 * 書けなかった理由がほかにもありうる（1 回に入れる数の上限など）ときに使う。minBytes は、書こうとした行の最小の
 * 見積もり（既定は、記事の一覧のページで見つけた URL の待ちの行の 1 行）。予算で断ったことが分かっているときは null に
 * し、使用量によらず出す。フィードは、記事から求めてもよい
 */
export async function reportFeedBudgetIfReached(
  platform: Pick<Platform, "db">,
  target: { feedId: string } | { articleId: string },
  minBytes: number | null = FIXED_VALUES.pageArticleCandidateRowBytes.value,
): Promise<void> {
  const feedId =
    "feedId" in target
      ? target.feedId
      : (
          await getRow<{ feedId: string }>(
            platform.db,
            sql`select feed_id as feedId from articles where id = ${target.articleId}`,
          )
        )?.feedId;
  if (feedId === undefined) return;
  const feed = await readFeedStorageUsage(platform.db, feedId);
  if (feed && (minBytes === null || feed.bytes + minBytes > feed.limitBytes)) {
    console.warn("feed_storage_budget_reached", {
      feedId,
      budgetBytes: feed.limitBytes,
      usedBytes: feed.bytes,
    });
  }
}

/**
 * あとから付く行（言語判定、索引、解析）を記事のフィードの予算で断ったとき、その記事だけを後回しにし（印を付けて
 * 次に拾う時刻を後へ回す）、構造化ログに出す（docs/decisions/retention.md の 8）
 */
export async function deferForFeedBudget(
  platform: Pick<Platform, "db">,
  input: { articleId: string; kind: FeedBudgetDeferralKind },
): Promise<void> {
  await markFeedBudgetDeferral(platform.db, input);
  await reportFeedBudgetRefusal(platform, input.articleId);
}

/**
 * あとから付く行を記事のフィードの予算で断ったことを、構造化ログ（feed_storage_budget_reached）に出す。断ったことは
 * 書く文で分かっているので、使用量によらず出す（確保の分のせいで断ったときも出す）
 */
export async function reportFeedBudgetRefusal(
  platform: Pick<Platform, "db">,
  articleId: string,
): Promise<void> {
  const feed = await getRow<{ feedId: string; bytes: number; limitBytes: number }>(
    platform.db,
    sql`select a.feed_id as feedId, u.bytes, s.feed_limit_bytes as limitBytes
      from articles a join feed_storage_usage u on u.feed_id = a.feed_id, storage_usage s
      where a.id = ${articleId} and s.id = 1`,
  );
  if (!feed) return;
  console.warn("feed_storage_budget_reached", {
    feedId: feed.feedId,
    budgetBytes: feed.limitBytes,
    usedBytes: feed.bytes,
  });
}

/**
 * 取得の仕事で、取り込みの書き込みが保存容量で断られた回の結果。構造化ログに出し、全体の上限で断られたなら片付けを
 * 積む（docs/decisions/retention.md の 4、8）。フィードの予算で断られたなら、ほかのフィードは取り込めるので全体の片付けは
 * 積まずにそのフィードの片付けを積み、次の取得の時刻を記録して、その時刻まで取り直さない
 */
export async function storageRefused(
  platform: Pick<Platform, "db" | "configValues" | "jobs">,
  feed: Pick<Feed, "id" | "createdAt" | "discordConnectionId" | "discordCursor" | "lastFetchedAt">,
  fetch: { startedAt: Date; minIntervalMs: number; pageFeed?: boolean },
): Promise<{ status: "storage-full" | "feed-storage-full" }> {
  if ((await reportStorageRefusal(platform, feed.id)) === "feed") {
    // 取得の時刻と次の取得の時刻は、ふつうの間隔の決め方のまま記録する。ETag・配信元の更新時刻・Discord の取得位置・
    // 最後に成功した時刻は進めない（docs/decisions/retention.md の 4、8）
    const intervalMs = await nextFetchInterval(platform.db, {
      feedId: feed.id,
      now: fetch.startedAt,
      minMs: fetch.minIntervalMs,
      feedCreatedAt: feed.createdAt,
      ...(fetch.pageFeed && { pageFeed: true }),
    });
    await recordFetchDeferred(platform.db, feed.id, {
      now: fetch.startedAt,
      nextFetchAt: new Date(fetch.startedAt.getTime() + intervalMs),
      fetchIntervalMs: intervalMs,
      ...(feed.discordConnectionId !== null &&
        feed.discordCursor !== null && {
          discord: {
            connectionId: feed.discordConnectionId,
            previousCursor: feed.discordCursor,
            previousFetchedAt: feed.lastFetchedAt,
          },
        }),
    });
    // そのフィードの片付けを積む（決定の 8）
    await enqueueFeedReclaimIfPressed(platform, feed.id);
    return { status: "feed-storage-full" };
  }
  await platform.jobs.enqueue([{ type: "clean-up" }]);
  return { status: "storage-full" };
}

/** 取得の仕事で、全体の上限に届いた回の結果。構造化ログに出し、片付けを積む（docs/decisions/retention.md の 4） */
export async function storageFull(
  platform: Pick<Platform, "configValues" | "jobs">,
): Promise<{ status: "storage-full" }> {
  reportStorageFull(platform);
  await platform.jobs.enqueue([{ type: "clean-up" }]);
  return { status: "storage-full" };
}

/** 待ちの行のうちいちばん小さい 1 行の見積もり（トリガーと同じ。docs/decisions/page-feeds.md の 1） */
export function smallestQueueRowBytes(
  rows: readonly { url: string; guid: string; title: string | null }[],
): number {
  const encoder = new TextEncoder();
  const size = (text: string | null) => (text === null ? 0 : encoder.encode(text).length);
  return Math.min(
    ...rows.map(
      (row) =>
        FIXED_VALUES.pageArticleCandidateRowBytes.value +
        size(row.url) +
        size(row.guid) +
        size(row.title),
    ),
  );
}

/** 片付けを始める使用量の割合と、目指す割合（docs/decisions/retention.md の 3） */
const START_RATIO = FIXED_VALUES.storageReclaimStartRatio.value;
const TARGET_RATIO = FIXED_VALUES.storageReclaimTargetRatio.value;

/** 使用量が上限の 90% から片付け、80% で止める。1 回で足りなければ次の仕事に回す */
export async function reclaimStorage(
  platform: Pick<Platform, "db" | "configValues">,
): Promise<{ inbox: number; articles: number }> {
  await configureStorage(platform.db, storageLimits(platform.configValues));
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
    return await evictArticles(platform.db, candidates, { token });
  } finally {
    await platform.db.run(sql`update storage_usage set reclaim_token = null, reclaim_until = 0
      where id = 1 and reclaim_token = ${token}`);
  }
}
