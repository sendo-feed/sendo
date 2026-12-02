/**
 * 記事の一覧のページで見つけて、まだ記事にしていない URL の待ちの行（docs/decisions/page-feeds.md の 1、4、5）。
 * 全員で共有する。行を入れるのは一覧のページを読む取得の仕事、進めるのはフィードごとの記事のページの仕事
 * （jobs/page-articles.ts）。確かめてから書く処理は、確かめる条件を書き込みと同じ文に入れる。印と回数は、行の ID で
 * 付ける。
 */
import { sql } from "drizzle-orm";
import { FIXED_VALUES } from "../platform/config-values";
import { type Database, getRow } from ".";
import type { PageArticleQueueRow } from "./schema";
import { sitemapNotAccepting, sitemapSeenRoom } from "./sitemap-seen";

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
     * サイトマップの方式のフィード（docs/decisions/page-feed-sitemaps.md の 5、7）。入れた行はトリガーが同じ文の中で
     * 見た記録に足すので、articles のうちまだ見た記録にないものを足しても見た記録が上限を超えないことを、入れる文の
     * 中で確かめる（超えるなら 1 行も入れない）。フィードが大きく増えた URL を受け入れている途中でないことも、同じ
     * 文の中で確かめる（途中なら 1 行も入れない。sitemapNotAccepting）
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
            )} and ${sitemapNotAccepting(input.feedId)}`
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
 * いちばん古い次に試す時刻の順に limit まで返す（決定の 5 の裏の区切りの拾い直し）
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
    order by min(q.next_attempt_at), q.feed_id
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
