/**
 * 記事の一覧のページで見つけて、まだ記事にしていない URL の待ちの行（docs/decisions/page-feeds.md の 1、4、5）。
 * 全員で共有する。行を入れるのは一覧のページを読む取得の仕事、進めるのはフィードごとの記事のページの仕事
 * （jobs/page-articles.ts）。確かめてから書く処理は、確かめる条件を書き込みと同じ文に入れる。印と回数は、行の ID で
 * 付ける。記事・待ちの行がないこと、フィードごとの行の上限、URL の長さは、入れる文の中で確かめ、保存容量には
 * トリガーで数える。試した回数は、取りにいく前に、読んだときの回数を確かめて進める。諦めた行は 30 日残し、1 日 1 回の
 * 片付けが消す。
 *
 * フィードの予算（docs/decisions/retention.md の 8）で後回しにしているフィードには、印（page_article_budget_deferrals）を
 * 付ける。取りにいく前の予算の確かめ（page-feeds.md の 5 の 5）は、確かめと印を 1 つの文にする。印のあるフィードの
 * 待ちの行は、全体に空きがある限り積み残しの遅れに数えず（db/backlogs.ts）、今も予算を超えていれば裏の区切りの
 * 拾い直しで後に回す。印は、予算で断られずに行を終えたときと、全体の上限で断られたときに消す。印は今の使用量を
 * 見直さないので、予算が空いたあとも、そのフィードの仕事が次に動く（ふつうは次の裏の区切りの拾い直し）までは数えない。
 */
import { type SQL, sql } from "drizzle-orm";
import { FIXED_VALUES } from "../platform/config-values";
import { type Database, getRow } from ".";
import type { PageArticleQueueRow } from "./schema";
import { sitemapSeenRoom } from "./sitemap-seen";

/** 1 つのフィードの待ちの行（諦めた行を含む）の上限 */
const CANDIDATES_PER_FEED = FIXED_VALUES.pageArticleCandidatesPerFeedCount.value;

/** 待ちの行に入れる、見つけたままの URL の長さの上限（文字） */
export const MAX_CANDIDATE_URL_CHARS = FIXED_VALUES.pageArticleUrlChars.value;

/** 一覧のページで見つけた記事 1 件 */
export type FoundPageArticle = {
  /** 記事を見分ける鍵（正規化した URL） */
  guid: string;
  /** 見つけたままの URL */
  url: string;
  /** 一覧のページの見出し（切ったもの）。なければ null */
  title: string | null;
  /** 一覧のページの日付。なければ null */
  listedAt: Date | null;
};

/** 待ちの行と同じ組の記事があるか（記事を入れたあとで落ちた行） */
const articleExists = (row: string) =>
  sql.raw(
    `exists (select 1 from articles a where a.feed_id = ${row}.feed_id and a.guid = ${row}.guid)`,
  );

/**
 * 一覧の上から順に、同じ組の記事も待ちの行もない URL を、limit 件まで待ちの行に入れる（決定の 1。
 * docs/decisions/page-feed-discovery.md の 5）。記事と待ちの行がないこと、フィードの行の上限、URL の長さは、
 * 入れる文の中で確かめる。保存容量に届く行は、トリガーが入れない。
 *
 * 行に書く前回の成功時刻は、ベルで判定する URL の行だけ previousSuccessAt にし、unjudged の URL（正規化した
 * URL）の行は空にする（docs/decisions/page-feed-discovery.md の 5 の後半。空の行はベルで判定しない）
 *
 * @returns 入れた行の数
 */
export async function insertPageArticleCandidates(
  db: Database,
  input: {
    feedId: string;
    articles: readonly FoundPageArticle[];
    foundAt: Date;
    previousSuccessAt: Date | null;
    /** ベルで判定しない URL（正規化した URL）。省くと、すべての行を判定する */
    unjudged?: ReadonlySet<string>;
    limit: number;
    /**
     * サイトマップの方式のフィード（docs/decisions/page-feed-sitemaps.md の 5）。入れた行はトリガーが同じ文の中で見た
     * 記録に足すので、articles のうちまだ見た記録にないものを足しても見た記録が上限を超えないことを、入れる文の中で
     * 確かめる（超えるなら 1 行も入れない）
     */
    sitemap?: boolean;
  },
): Promise<number> {
  if (input.articles.length === 0 || input.limit < 1) return 0;
  const previousSuccessAt = input.previousSuccessAt?.getTime() ?? null;
  const json = JSON.stringify(
    input.articles.map((article) => ({
      guid: article.guid,
      url: article.url,
      title: article.title,
      listedAt: article.listedAt?.getTime() ?? null,
      previousSuccessAt: input.unjudged?.has(article.guid) ? null : previousSuccessAt,
    })),
  );
  const foundAt = input.foundAt.getTime();
  const rows = await db.all<{ id: string }>(sql`
    insert into page_article_queue (
      id, feed_id, guid, url, title, listed_at, found_at, previous_success_at, attempts,
      next_attempt_at
    )
    select lower(hex(randomblob(16))), ${input.feedId}, c.guid, c.url, c.title, c.listed_at,
      ${foundAt}, c.previous_success_at, 0, ${foundAt}
    from (
      select json_extract(value, '$.guid') as guid, json_extract(value, '$.url') as url,
        json_extract(value, '$.title') as title, json_extract(value, '$.listedAt') as listed_at,
        json_extract(value, '$.previousSuccessAt') as previous_success_at, key as position
      from json_each(${json})
    ) c
    where length(c.url) <= ${MAX_CANDIDATE_URL_CHARS}
      and not exists (select 1 from articles a where a.feed_id = ${input.feedId} and a.guid = c.guid)
      and not exists (
        select 1 from page_article_queue q where q.feed_id = ${input.feedId} and q.guid = c.guid
      )
      ${
        input.sitemap
          ? sql`and ${sitemapSeenRoom(
              input.feedId,
              JSON.stringify(input.articles.map((article) => article.guid)),
            )}`
          : sql``
      }
    order by c.position
    limit max(0, min(${input.limit}, ${CANDIDATES_PER_FEED} - (
      select count(*) from page_article_queue q where q.feed_id = ${input.feedId}
    )))
    on conflict do nothing
    returning id
  `);
  return rows.length;
}

/**
 * 一覧で見えた記事（正規化した URL）のうち、同じ組の記事も待ちの行もない（入れられなかった）もの。空なら、
 * その回に見えた新しい URL をすべて入れられた（docs/decisions/page-feed-discovery.md の 10）。ほかは、この回に
 * 行を入れたものか、すでに記事か待ちの行があったもの（9 のふつうに受け入れた回の基準の集まりに入れる）
 */
export async function findUnqueuedPageArticles(
  db: Database,
  input: { feedId: string; guids: readonly string[] },
): Promise<Set<string>> {
  if (input.guids.length === 0) return new Set();
  const rows = await db.all<{ guid: string }>(sql`
    select c.value as guid from json_each(${JSON.stringify(input.guids)}) c
    where not exists (select 1 from articles a where a.feed_id = ${input.feedId} and a.guid = c.value)
      and not exists (
        select 1 from page_article_queue q where q.feed_id = ${input.feedId} and q.guid = c.value
      )
  `);
  return new Set(rows.map((row) => row.guid));
}

/**
 * そのフィードの、次に進める待ちの行（決定の 5）。諦めておらず、次に試す時刻を過ぎた行と、同じ組の記事がすでに
 * ある行（次に試す時刻によらない）を、次に試す時刻の古い順に読む。同じ時刻なら入れた順（一覧の上から）。
 * except の行は除く（同じ仕事で進めた行）
 */
export async function nextPageArticleCandidate(
  db: Database,
  input: { feedId: string; now: Date; except: readonly string[] },
): Promise<PageArticleQueueRow | undefined> {
  const row = await getRow<RawRow>(
    db,
    sql`
      select * from page_article_queue q
      where q.feed_id = ${input.feedId} and q.given_up_at is null
        and (q.next_attempt_at <= ${input.now.getTime()} or ${articleExists("q")})
        and q.id not in (select value from json_each(${JSON.stringify(input.except)}))
      order by q.next_attempt_at, q.rowid
      limit 1
    `,
  );
  return row && fromRaw(row);
}

/** 待ちの行を ID で読む */
export async function getPageArticleCandidate(
  db: Database,
  id: string,
): Promise<PageArticleQueueRow | undefined> {
  const row = await getRow<RawRow>(db, sql`select * from page_article_queue where id = ${id}`);
  return row && fromRaw(row);
}

/**
 * フィードを購読している人がいなければ、行を消す（決定の 5 の 2）。購読している人がいないことは、消す文の中で
 * 確かめる
 * @returns 消したか
 */
export async function deleteUnsubscribedCandidate(db: Database, id: string): Promise<boolean> {
  const rows = await db.all<{ id: string }>(sql`
    delete from page_article_queue
    where id = ${id} and not exists (
      select 1 from subscriptions s
      where s.feed_id = page_article_queue.feed_id and s.deleted_at is null
    )
    returning id
  `);
  return rows.length > 0;
}

/**
 * 取りにいく前に、試した回数を 1 増やし、次に試す時刻を先に送る（決定の 5 の 6）。回数が読んだときのままで、
 * 諦めていないことを、書く文の中で確かめる
 * @returns 書いたか（別の仕事が先に進めていれば false）
 */
export async function startPageArticleAttempt(
  db: Database,
  input: { id: string; attempts: number; nextAttemptAt: Date },
): Promise<boolean> {
  const rows = await db.all<{ id: string }>(sql`
    update page_article_queue
    set attempts = attempts + 1, next_attempt_at = ${input.nextAttemptAt.getTime()}
    where id = ${input.id} and attempts = ${input.attempts} and given_up_at is null
    returning id
  `);
  return rows.length > 0;
}

/**
 * 記事の行が保存容量で断られたときに、増やした回数を 1 戻し、次に試す時刻を送る前の値に戻す（決定の 5 の 7 の 1）。
 * 回数が増やしたときのままであることを、書く文の中で確かめる
 */
export async function undoPageArticleAttempt(
  db: Database,
  input: { id: string; attempts: number; nextAttemptAt: Date },
): Promise<void> {
  await db.run(sql`
    update page_article_queue
    set attempts = attempts - 1, next_attempt_at = ${input.nextAttemptAt.getTime()}
    where id = ${input.id} and attempts = ${input.attempts} and given_up_at is null
  `);
}

/**
 * 記事にせずに諦めた時刻を書く（決定の 4）。諦めた行は 30 日残す
 * @returns 書いたか
 */
export async function giveUpPageArticle(
  db: Database,
  input: { id: string; now: Date },
): Promise<boolean> {
  const rows = await db.all<{ id: string }>(sql`
    update page_article_queue set given_up_at = ${input.now.getTime()}
    where id = ${input.id} and given_up_at is null
    returning id
  `);
  return rows.length > 0;
}

/** 記事にした行を消す（決定の 1） */
export async function deletePageArticleCandidate(db: Database, id: string): Promise<void> {
  await db.run(sql`delete from page_article_queue where id = ${id}`);
}

/**
 * 進めてよい待ちの行（諦めておらず、次に試す時刻を過ぎた行と、同じ組の記事がすでにある行）のあるフィードを、
 * いちばん古い次に試す時刻の順に limit まで返す（決定の 5 の裏の区切りの拾い直し）。フィードの予算で後回しにしていて、
 * 今も予算に記事の行の最小の見積もりの空きがないフィードは、後に回す（予算で取りにいけないフィードが、ほかのフィードの
 * 拾い直しの枠を埋めないため。片付けで空いたフィードは後に回さない）
 */
export async function findPageArticleFeedsToRepick(
  db: Database,
  input: { now: Date; limit: number },
): Promise<string[]> {
  const rows = await db.all<{ feedId: string }>(sql`
    select q.feed_id as feedId from page_article_queue q
    where q.given_up_at is null
      and (q.next_attempt_at <= ${input.now.getTime()} or ${articleExists("q")})
    group by q.feed_id
    order by ${hasBudgetMark(sql.raw("q.feed_id"))} and ${overFeedBudget(sql.raw("q.feed_id"))},
      min(q.next_attempt_at), q.feed_id
    limit ${input.limit}
  `);
  return rows.map((row) => row.feedId);
}

/**
 * そのフィードの、まだ記事にしていない待ちの行（諦めた行を除く）の見つけた時刻のうち、since より後のものを、
 * 新しい順に limit 件まで返す。取得の間隔を決める記事のペースに、記事と合わせて数える
 * （docs/decisions/page-feed-discovery.md の 8、jobs.md の 7）。記事を入れたあとで消す前の行は、記事と
 * 重ねて数えないよう除く。行はフィードごとに上限があり、フィードの索引で引く
 */
export async function recentPageArticleFoundAt(
  db: Database,
  input: { feedId: string; since: Date; limit: number },
): Promise<Date[]> {
  const rows = await db.all<{ foundAt: number }>(sql`
    select q.found_at as foundAt from page_article_queue q
    where q.feed_id = ${input.feedId} and q.given_up_at is null
      and q.found_at > ${input.since.getTime()}
      and not ${articleExists("q")}
    order by q.found_at desc
    limit ${input.limit}
  `);
  return rows.map((row) => new Date(row.foundAt));
}

/** 記事の行の最小の見積もりと、受信箱の 1 行の見積もり（docs/decisions/retention.md の 2） */
const ARTICLE_ROW_BYTES = FIXED_VALUES.articleRowBytes.value;
const INBOX_ROW_BYTES = FIXED_VALUES.inboxRowBytes.value;

/**
 * そのフィードの使用量に、記事の行の最小の見積もりと、本文を確保して記事の行をまだ入れていない記事の見積もりを
 * 足すと予算を超えるかの式。確保の分は決定の文（使用量 + 2KiB）にないが、記事の行を入れるトリガーが足すので、同じ
 * 比べ方にして、確かめを通っても必ず断られる行を取りにいかない（一覧のページのフィードでは、ふつう 0）。feedId は
 * フィードの ID の式
 */
function overFeedBudget(feedId: SQL): SQL {
  return sql`coalesce((
    select u.bytes + ${ARTICLE_ROW_BYTES} + (
      select coalesce(sum(p.feed_article_bytes), 0) from content_sizes p
      where p.feed_id = u.feed_id and p.feed_article_bytes > 0
    ) > s.feed_limit_bytes
    from feed_storage_usage u, storage_usage s where u.feed_id = ${feedId} and s.id = 1
  ), 0)`;
}

/** フィードの予算で後回しにしている印があるかの式。feedId はフィードの ID の式 */
const hasBudgetMark = (feedId: SQL) =>
  sql`exists (select 1 from page_article_budget_deferrals d where d.feed_id = ${feedId})`;

/**
 * 積み残しの遅れに数えない待ちの行かの式（docs/decisions/system-status.md の 2）。印があり、全体には記事の行の
 * 最小の見積もりと購読する人ごとの受信箱の分（記事の行を入れる全体のトリガーと同じ足し方）の空きがあり、測っていない
 * 本文もない（全体の上限とその手前で書けない待ちは、予算でも書けなくても
 * 数える。印は断った理由を読み直した別の文で付くので、全体の状態はここで同じ文の中で見る）。feedId はフィードの ID の式
 */
export function budgetDeferred(feedId: SQL): SQL {
  return sql`(${hasBudgetMark(feedId)}
    and exists (
      select 1 from storage_usage s where s.id = 1
        and s.bytes + ${ARTICLE_ROW_BYTES} + ${INBOX_ROW_BYTES} * (
          select count(*) from subscriptions sub where sub.feed_id = ${feedId} and sub.deleted_at is null
        ) <= s.limit_bytes
    )
    and not exists (select 1 from content_sizes where bytes is null))`;
}

/**
 * 取りにいく前の予算の確かめ（決定の 5 の 5）。そのフィードの使用量に、記事の行の最小の見積もり（2KiB）と、本文を
 * 確保して記事の行をまだ入れていない記事の見積もり（記事の行を入れるトリガーと同じ）を足して予算を超えるなら、
 * 同じ文で後回しの印を付ける
 * @returns 予算を超える（取りにいかない）か
 */
export async function deferPageArticlesIfOverBudget(
  db: Database,
  feedId: string,
): Promise<boolean> {
  const rows = await db.all<{ feedId: string }>(sql`
    insert into page_article_budget_deferrals (feed_id)
    select id from feeds where id = ${feedId} and ${overFeedBudget(sql`${feedId}`)}
    on conflict (feed_id) do update set feed_id = excluded.feed_id
    returning feed_id as feedId
  `);
  return rows.length > 0;
}

/** 記事の行がフィードの予算で断られたとき（決定の 5 の 7 の 1）に、後回しの印を付ける */
export async function markPageArticleBudgetDeferral(db: Database, feedId: string): Promise<void> {
  await db.run(sql`
    insert into page_article_budget_deferrals (feed_id)
    select id from feeds where id = ${feedId}
    on conflict (feed_id) do nothing
  `);
}

/**
 * 後回しの印を消す。予算の確かめを通ったとき（取りにいく）と、全体の上限で断られたとき（全体の上限で書けない待ちは
 * 遅れに数える。docs/decisions/system-status.md の 2）
 */
export async function clearPageArticleBudgetDeferral(db: Database, feedId: string): Promise<void> {
  await db.run(sql`delete from page_article_budget_deferrals where feed_id = ${feedId}`);
}

/** 諦めた行を残す長さ（決定の 1） */
export const GIVEN_UP_RETENTION_MS =
  FIXED_VALUES.pageArticleGiveUpRetentionDays.value * 24 * 60 * 60 * 1000;

/**
 * before より前に諦めた行を、limit 行まで消す（1 日 1 回の片付け）
 * @returns 消した行の数
 */
export async function collectGivenUpPageArticles(
  db: Database,
  input: { before: Date; limit: number },
): Promise<number> {
  const rows = await db.all<{ id: string }>(sql`
    delete from page_article_queue
    where rowid in (
      select rowid from page_article_queue
      where given_up_at is not null and given_up_at < ${input.before.getTime()}
      order by given_up_at limit ${input.limit}
    )
    returning id
  `);
  return rows.length;
}

type RawRow = {
  id: string;
  feed_id: string;
  guid: string;
  url: string;
  title: string | null;
  listed_at: number | null;
  found_at: number;
  previous_success_at: number | null;
  attempts: number;
  next_attempt_at: number;
  given_up_at: number | null;
};

const toDate = (ms: number | null) => (ms === null ? null : new Date(ms));

function fromRaw(row: RawRow): PageArticleQueueRow {
  return {
    id: row.id,
    feedId: row.feed_id,
    guid: row.guid,
    url: row.url,
    title: row.title,
    listedAt: toDate(row.listed_at),
    foundAt: new Date(row.found_at),
    previousSuccessAt: toDate(row.previous_success_at),
    attempts: row.attempts,
    nextAttemptAt: new Date(row.next_attempt_at),
    givenUpAt: toDate(row.given_up_at),
  };
}
