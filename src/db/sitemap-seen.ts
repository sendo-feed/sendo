/**
 * サイトマップの方式のフィードの見た記録（docs/decisions/page-feed-sitemaps.md の 5、6）。フィードと、区切りに合った
 * URL を正規化したもの（guid）の組ごとに 1 行。全員で共有する。行を入れるのはサイトマップを読む取得の仕事
 * （jobs/fetch-sitemap-feed.ts）。待ちの行を入れると、同じ文の中でトリガーが見た記録にも足す
 * （migrations/0117_sitemap-seen-triggers.sql）。1 つのフィードの行の上限は、足す文の中で確かめる。保存容量には
 * トリガーで数え、上限に届く行はトリガーが入れない。
 */
import { type SQL, sql } from "drizzle-orm";
import { FIXED_VALUES } from "../platform/config-values";
import type { Database } from ".";
import { getRow } from ".";

/** 1 つのフィードの見た記録の上限（区切りに合う URL の上限と同じ） */
export const MAX_SITEMAP_SEEN = FIXED_VALUES.sitemapMatchedUrlsCount.value;

/** 1 つの文で見た記録に足す行の数（基準を作る回は 5,000 件まで足すので、文を分けてイベントループに戻る） */
const SEEN_ROWS_PER_STATEMENT = 1000;

/**
 * 見た記録に guids（重なりのない JSON の配列）のうちまだないものを足しても、そのフィードの行が上限を超えないか。
 * 足す文の中に入れて確かめる。どちらの数も、文が行を入れる前の見た記録で数える
 */
export function sitemapSeenRoom(feedId: string, guidsJson: string): SQL {
  return sql`(
    (select count(*) from sitemap_seen s where s.feed_id = ${feedId})
    + (select count(*) from json_each(${guidsJson}) n where not exists (
      select 1 from sitemap_seen s where s.feed_id = ${feedId} and s.guid = n.value
    ))
  ) <= ${MAX_SITEMAP_SEEN}`;
}

/**
 * guids（区切りに合う URL を正規化したもの）のうち、見た記録にないもの（新しい記事の候補）と、そのフィードの
 * 見た記録の数
 */
export async function findUnseenSitemapUrls(
  db: Database,
  input: { feedId: string; guids: readonly string[] },
): Promise<{ unseen: Set<string>; seenCount: number }> {
  const counted = await getRow<{ n: number }>(
    db,
    sql`select count(*) as n from sitemap_seen where feed_id = ${input.feedId}`,
  );
  if (input.guids.length === 0) return { unseen: new Set(), seenCount: counted?.n ?? 0 };
  const rows = await db.all<{ guid: string }>(sql`
    select c.value as guid from json_each(${JSON.stringify(input.guids)}) c
    where not exists (
      select 1 from sitemap_seen s where s.feed_id = ${input.feedId} and s.guid = c.value
    )
  `);
  return { unseen: new Set(rows.map((row) => row.guid)), seenCount: counted?.n ?? 0 };
}

/**
 * guids を見た記録に足す（基準を作る回。決定の 6）。決まった数ずつの文に分け、それぞれの文の中で、そのフィードの
 * 見た記録が上限を超えないことを確かめる（超えるなら、その文は 1 行も入れない）。保存容量に届く行はトリガーが
 * 入れない。足せたかは、呼ぶ側が findUnseenSitemapUrls で確かめる
 * @returns 足した行の数
 */
export async function insertSitemapSeen(
  db: Database,
  input: { feedId: string; guids: readonly string[] },
): Promise<number> {
  let inserted = 0;
  const guids = [...new Set(input.guids)];
  for (let start = 0; start < guids.length; start += SEEN_ROWS_PER_STATEMENT) {
    const json = JSON.stringify(guids.slice(start, start + SEEN_ROWS_PER_STATEMENT));
    const rows = await db.all<{ guid: string }>(sql`
      insert into sitemap_seen (feed_id, guid)
      select ${input.feedId}, c.value from json_each(${json}) c
      where not exists (
          select 1 from sitemap_seen s where s.feed_id = ${input.feedId} and s.guid = c.value
        )
        and ${sitemapSeenRoom(input.feedId, json)}
      on conflict do nothing
      returning guid
    `);
    inserted += rows.length;
  }
  return inserted;
}

/**
 * guids のうち、同じ組の記事か待ちの行がすでにあるものを、見た記録に足す（決定の 5。待ちの行を入れなかったもの）。
 * 見た記録の上限は、足す文の中で確かめる
 */
export async function insertQueuedSitemapSeen(
  db: Database,
  input: { feedId: string; guids: readonly string[] },
): Promise<void> {
  if (input.guids.length === 0) return;
  const json = JSON.stringify([...new Set(input.guids)]);
  await db.run(sql`
    insert into sitemap_seen (feed_id, guid)
    select ${input.feedId}, c.value from json_each(${json}) c
    where (
        exists (select 1 from articles a where a.feed_id = ${input.feedId} and a.guid = c.value)
        or exists (
          select 1 from page_article_queue q where q.feed_id = ${input.feedId} and q.guid = c.value
        )
      )
      and not exists (
        select 1 from sitemap_seen s where s.feed_id = ${input.feedId} and s.guid = c.value
      )
      and ${sitemapSeenRoom(input.feedId, json)}
    on conflict do nothing
  `);
}

/** 誰も購読していないフィードの見た記録、基準の印、条件付き GET の記録、保留の回数を残す長さ（決定の 9） */
export const ABANDONED_SITEMAP_RETENTION_MS =
  FIXED_VALUES.sitemapSeenRetentionDays.value * 24 * 60 * 60 * 1000;

/**
 * 購読がなくなってから before まで、誰も購読していないか（決定の 9）。有効な購読がなく、最後の購読に消した印が
 * 付いたのが before より前（ちょうども含む）。購読の行がないフィードも、購読がなくなったものとする。消す文の中に
 * 入れて確かめる
 */
function abandonedSince(feedId: SQL, before: Date): SQL {
  return sql`(
    not exists (select 1 from subscriptions s where s.feed_id = ${feedId} and s.deleted_at is null)
    and coalesce(
      (select max(s.deleted_at) from subscriptions s where s.feed_id = ${feedId}), 0
    ) <= ${before.getTime()}
  )`;
}

/**
 * 購読がなくなってから 30 日たったサイトマップの方式のフィードの、基準の印、条件付き GET の記録、今のサイトマップ
 * の件数、保留の回数、受け入れている途中の印を消す（決定の 7〜9、15。見た記録より先に、1 つの文で消す）。フィードの
 * 行は残す。消す文の中で、
 * 有効な購読がないことと日数を確かめる
 * @returns 印を消したフィードの数
 */
export async function clearAbandonedSitemapBaselines(
  db: Database,
  input: { before: Date; limit: number },
): Promise<number> {
  const rows = await db.all<{ id: string }>(sql`
    update feeds set sitemap_baseline_at = null, sitemap_validators = null, sitemap_url_count = null,
      page_hold_count = 0, sitemap_accepting_at = null
    where id in (
      select f.id from feeds f
      where f.sitemap_prefixes is not null
        and (
          f.sitemap_baseline_at is not null or f.sitemap_validators is not null
          or f.sitemap_url_count is not null
          or f.page_hold_count <> 0 or f.sitemap_accepting_at is not null
        )
        and ${abandonedSince(sql`f.id`, input.before)}
      limit ${input.limit}
    )
    returning id
  `);
  return rows.length;
}

/**
 * 購読がなくなってから 30 日たったサイトマップの方式のフィードの見た記録を、limit 行まで消す（決定の 9）。基準の
 * 印が消えたフィードの行だけを消し、消す文の中で、有効な購読がないことと日数を確かめる（印を消したあとで購読し
 * 直されたら消さない）。使用量はトリガーが減らす
 * @returns 消した行の数
 */
export async function collectAbandonedSitemapSeen(
  db: Database,
  input: { before: Date; limit: number },
): Promise<number> {
  const rows = await db.all<{ guid: string }>(sql`
    delete from sitemap_seen
    where rowid in (
      select s.rowid from feeds f
      join sitemap_seen s on s.feed_id = f.id
      where f.sitemap_prefixes is not null and f.sitemap_baseline_at is null
        and ${abandonedSince(sql`f.id`, input.before)}
      limit ${input.limit}
    )
    returning guid
  `);
  return rows.length;
}
