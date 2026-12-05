/**
 * フィードの予算による片付け（docs/decisions/retention.md の 8）。全体の片付け（storage.ts の reclaimStorage）と同じ形で、
 * フィードごとに進める。
 *
 * - そのフィードの使用量（スター付きの記事の分を除く）が予算の 90% 以上になったら、80% を目指して、そのフィードの古い
 *   記事から片付ける。目指す量は、消す予定の本文（書き留めのある、どの行にも入っていない本文・PDF の確保）の分を
 *   差し引いて求める。守る記事、古い順、受信箱を先に消すこと、削除と同じ文で確かめ直すことは全体と同じ
 *   （db/storage.ts の readFeedEvictionCandidates と evictArticles）
 * - 片付けの状態（所有権、90% から 80% までの途中か、UTC の 1 日の回数）は feed_storage_reclaims にフィードごとに持つ。
 *   所有権は 1 つの文で取り、回数の確保も 1 つの UPDATE で行うので、並んで片付けても 1 日の回数を超えない。所有権の
 *   期限が切れた実行は、削除の文でも止まる
 * - 1 回の仕事で消す記事は STORAGE_EVICTION_PER_JOB_COUNT 件まで。回数はフィードごとに UTC の 1 日 10 回までで、全体の
 *   片付けとは別に数える
 * - 片付けを起こすのは、圧迫を検知した取得の仕事（enqueueFeedReclaimIfPressed）と、1 日 1 回の片付け
 *   （enqueueFeedReclaims）。どちらも、フィードごとの片付けの仕事（reclaim-feed-storage。フィードごとに未着手は 1 つ）を
 *   積む。1 日 1 回の片付けが自分で消さないのは、1 回の仕事で消す数の上限をフィードの数だけ超えないため
 * - 既存の本文を数え終わるまでは片付けない（決定の 2）
 * - 減らせない分（フィードに載っている記事と、待ちの行・見た記録）だけで予算が埋まっていれば、構造化ログ
 *   （feed_storage_budget_reached）に出す
 *
 * テストは test/jobs/feed-storage.test.ts
 */
import { sql } from "drizzle-orm";
import { getRow } from "../db";
import { DB_NOW_MS } from "../db/clock";
import { usedKey } from "../db/content";
import {
  configureStorage,
  evictArticles,
  readFeedEvictionCandidates,
  readFeedStorageUsage,
  readStorageUsage,
} from "../db/storage";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { storageLimitBytes, storageLimits } from "../platform/resolve-config-values";

/** 片付けを始める使用量の割合と、目指す割合。全体と同じ（docs/decisions/retention.md の 3、8） */
const START_RATIO = FIXED_VALUES.storageReclaimStartRatio.value;
const TARGET_RATIO = FIXED_VALUES.storageReclaimTargetRatio.value;
/** UTC の今日（DB の時計） */
const TODAY = sql`cast(unixepoch() / 86400 as integer)`;

/** フィードの片付けの仕事を積む。フィードごとに未着手の仕事は 1 つまで */
async function enqueueReclaim(platform: Pick<Platform, "jobs">, feedIds: readonly string[]) {
  if (feedIds.length === 0) return;
  await platform.jobs.enqueue(
    feedIds.map((feedId) => ({ type: "reclaim-feed-storage" as const, feedId })),
    { unlessWaiting: true },
  );
}

/**
 * 取得の仕事が、そのフィードの使用量が予算の 90% 以上になっているのを見たら、フィードの片付けを積む
 * （docs/decisions/retention.md の 8）
 */
export async function enqueueFeedReclaimIfPressed(
  platform: Pick<Platform, "db" | "jobs">,
  feedId: string,
): Promise<void> {
  const feed = await readFeedStorageUsage(platform.db, feedId);
  if (feed && feed.bytes >= feed.limitBytes * START_RATIO) await enqueueReclaim(platform, [feedId]);
}

/**
 * 取り込みのあとで、全体の使用量が上限の 90% 以上なら全体の片付けを、そのフィードの使用量が予算の 90% 以上なら
 * フィードの片付けを積む（docs/decisions/retention.md の 4、8）
 */
export async function enqueueReclaimsIfPressed(
  platform: Pick<Platform, "db" | "jobs" | "configValues">,
  feedId: string,
): Promise<void> {
  const usage = await readStorageUsage(platform.db);
  if (usage.bytes >= storageLimitBytes(platform.configValues) * START_RATIO) {
    await platform.jobs.enqueue([{ type: "clean-up" }]);
  }
  await enqueueFeedReclaimIfPressed(platform, feedId);
}

/**
 * 1 日 1 回の片付けから、使用量が予算の 90% 以上のフィードと、80% を目指して片付けている途中のフィードに、片付けの仕事を
 * 積む。そうしたフィードの数は、予算に数える量の合計が全体の上限を超えないので、全体の上限 ÷（予算 × 80%）より少ない
 *
 * @returns 積んだフィードの数
 */
export async function enqueueFeedReclaims(
  platform: Pick<Platform, "db" | "jobs" | "configValues">,
): Promise<number> {
  await configureStorage(platform.db, storageLimits(platform.configValues));
  const rows = await platform.db.all<{ feedId: string }>(sql`select u.feed_id as feedId
    from feed_storage_usage u join storage_usage s on s.id = 1
    left join feed_storage_reclaims r on r.feed_id = u.feed_id
    where u.bytes >= s.feed_limit_bytes * ${START_RATIO}
      or (r.reclaiming and u.bytes > s.feed_limit_bytes * ${TARGET_RATIO})
    order by u.feed_id`);
  await enqueueReclaim(
    platform,
    rows.map(({ feedId }) => feedId),
  );
  return rows.length;
}

/**
 * そのフィードの使用量が予算の 90% から片付け、80% で止める。1 回で足りなければ次の仕事に回す
 * （docs/decisions/retention.md の 8）
 */
export async function reclaimFeedStorage(
  platform: Pick<Platform, "db" | "configValues">,
  feedId: string,
): Promise<{ inbox: number; articles: number }> {
  const { db } = platform;
  const none = { inbox: 0, articles: 0 };
  await configureStorage(db, storageLimits(platform.configValues));
  const token = crypto.randomUUID();
  // 不足量を読む前に所有権を取る。先行する片付けが終わった後なら、最新の使用量から計画し直す。片付けの途中か
  // （90% で始め、80% 以下で終える）も同じ文で決め直す
  const claimed = await getRow<{ reclaiming: number }>(
    db,
    sql`insert into feed_storage_reclaims (feed_id, reclaim_token, reclaim_until, reclaiming)
    select u.feed_id, ${token}, ${DB_NOW_MS} + 60000, u.bytes >= s.feed_limit_bytes * ${START_RATIO}
    from feed_storage_usage u, storage_usage s where u.feed_id = ${feedId} and s.id = 1
    on conflict (feed_id) do update set
      reclaim_token = excluded.reclaim_token, reclaim_until = excluded.reclaim_until,
      reclaiming = case when excluded.reclaiming then 1
        when (select u.bytes <= s.feed_limit_bytes * ${TARGET_RATIO}
          from feed_storage_usage u, storage_usage s where u.feed_id = ${feedId} and s.id = 1) then 0
        else feed_storage_reclaims.reclaiming end
    where feed_storage_reclaims.reclaim_until <= ${DB_NOW_MS}
    returning reclaiming`,
  );
  if (!claimed) return none;
  try {
    const usage = await readStorageUsage(db);
    if (usage.unmeasured > 0 || !claimed.reclaiming) return none;
    const feed = await readFeedStorageUsage(db, feedId);
    if (!feed) return none;
    // 記事を消しても、本文・PDF の確保の行は書き留めから回収するまでフィードの使用量に残る。その分を差し引いて求める。
    // content_sizes には feed_id の索引がないので、書き留め（消す予定のものだけ）から引く（cross join で順を決める）
    const pending = await getRow<{ bytes: number }>(
      db,
      sql`select coalesce(sum(coalesce(s.bytes, 0) + ${FIXED_VALUES.contentRowBytes.value}), 0) as bytes
      from content_notes n cross join content_sizes s on s.key = n.key
      where s.feed_id = ${feedId} and not ${usedKey(sql`n.key`)}`,
    );
    const desiredBytes = feed.bytes - (pending?.bytes ?? 0) - feed.limitBytes * TARGET_RATIO;
    if (desiredBytes <= 0) return none;
    const candidates = await readFeedEvictionCandidates(
      db,
      feedId,
      platform.configValues.storageEvictionPerJobCount,
      desiredBytes,
    );
    if (candidates.length === 0) {
      // 減らせない分だけで予算が埋まっている（docs/decisions/retention.md の 4、8）
      console.warn("feed_storage_budget_reached", {
        feedId,
        budgetBytes: feed.limitBytes,
        usedBytes: feed.bytes,
      });
      return none;
    }
    // フィードごとに UTC の 1 日に決まった回数（storageEvictionPerDayCount）まで。期限を失った所有者は、回数の確保も
    // 削除も続けない
    const batch = await getRow<{ feedId: string }>(
      db,
      sql`update feed_storage_reclaims set
      eviction_batches = case when eviction_day = ${TODAY} then eviction_batches + 1 else 1 end,
      eviction_day = ${TODAY}
      where feed_id = ${feedId} and reclaim_token = ${token} and reclaim_until > ${DB_NOW_MS}
        and (eviction_day != ${TODAY} or eviction_batches < ${FIXED_VALUES.storageEvictionPerDayCount.value})
      returning feed_id as feedId`,
    );
    if (!batch) return none;
    return await evictArticles(db, candidates, { token, feedId });
  } finally {
    await db.run(sql`update feed_storage_reclaims set reclaim_token = null, reclaim_until = 0
      where feed_id = ${feedId} and reclaim_token = ${token}`);
  }
}
