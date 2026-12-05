/**
 * あとから付く行（言語判定、索引、解析）を、記事のフィードの予算（docs/decisions/retention.md の 8）で断ったときの
 * 後回し。予算の確かめは、書く文とトリガー（migrations/0129_feed-budget-attached.sql）の中で行い、ここの fitsFeedBudget
 * は、書く文に入れる条件と、書けなかった理由を見分ける読み取りに使う（トリガーと同じ式）。
 *
 * - スター付きの記事は予算に数えないので、いつも収まる（後回しにしない）
 * - 本文を確保して記事の行をまだ入れていない記事の、記事の行の見積もりも足して確かめる（取り込みのトリガーと同じ）
 * - 予算で断った記事だけに印（feed_budget_deferrals）を付け、次に拾う時刻を後へ回す。仕事は止めず、ほかの記事を進める。
 *   書けたら、また全体の上限で書けなかったら印を消す（全体の上限で書けない待ちは、遅れに数える。system-status.md の 2）
 * - 断ったことは、フィードごとに構造化ログ（feed_storage_budget_reached）に出す（jobs/storage.ts の deferForFeedBudget）
 */
import { type SQL, sql } from "drizzle-orm";
import { type Database, getRow } from ".";
import { DB_NOW_MS } from "./clock";
import type { FEED_BUDGET_DEFERRAL_KINDS } from "./schema";

export type FeedBudgetDeferralKind = (typeof FEED_BUDGET_DEFERRAL_KINDS)[number];

/** 予算で断った記事を、次に拾うまでの長さ（索引の再試行と同じ 1 時間） */
export const FEED_BUDGET_RETRY_SECONDS = 3600;

const asSql = (value: SQL | string | number) => (typeof value === "object" ? value : sql`${value}`);

/**
 * 記事のフィードの使用量に bytes を足しても予算に収まるかの式（1 か 0）。スター付きの記事と、記事がないときは 1
 * （記事がなければ、書く文が記事の存在の確かめで書かない）
 */
export function fitsFeedBudget(articleId: SQL | string, bytes: SQL | number): SQL {
  const id = asSql(articleId);
  return sql`(exists (
      select 1 from user_articles where article_id = ${id} and starred_at is not null
    ) or coalesce((
      select u.bytes + ${asSql(bytes)} + (
        select coalesce(sum(p.feed_article_bytes), 0) from content_sizes p
        where p.feed_id = u.feed_id and p.feed_article_bytes > 0
      ) <= s.feed_limit_bytes
      from articles a join feed_storage_usage u on u.feed_id = a.feed_id, storage_usage s
      where a.id = ${id} and s.id = 1
    ), 1))`;
}

/** 記事のフィードの使用量に bytes を足しても予算に収まるか */
export async function feedBudgetFits(
  db: Database,
  articleId: string,
  bytes: SQL | number,
): Promise<boolean> {
  const row = await getRow<{ fits: number }>(
    db,
    sql`select ${fitsFeedBudget(articleId, bytes)} as fits`,
  );
  return row?.fits !== 0;
}

/**
 * 記事のフィードの使用量が予算に届いているか（書く前の確かめ。docs/decisions/article-analysis.md の 4、
 * article-search.md の 3）。スター付きの記事は届いていないとする
 */
export function feedBudgetReached(db: Database, articleId: string): Promise<boolean> {
  return feedBudgetFits(db, articleId, 1).then((fits) => !fits);
}

/**
 * 予算で断った記事に印を付け、次に拾う時刻を後へ回す。記事がなければ何もしない。only は、印を付ける条件（同じ文で確かめる）。構造化ログは呼ぶ側
 * （jobs/storage.ts の deferForFeedBudget）が出す
 */
export async function markFeedBudgetDeferral(
  db: Database,
  input: { articleId: string; kind: FeedBudgetDeferralKind; only?: SQL },
): Promise<void> {
  await db.run(sql`
    insert into feed_budget_deferrals (article_id, kind, retry_at)
    select id, ${input.kind}, ${DB_NOW_MS} + ${FEED_BUDGET_RETRY_SECONDS * 1000}
    from articles where id = ${input.articleId} and ${input.only ?? sql`1`}
    on conflict (article_id, kind) do update set retry_at = excluded.retry_at
  `);
}

/** 印を消す（書けた、全体の上限で書けなかった、ほかの理由でやり直す） */
export async function clearFeedBudgetDeferrals(
  db: Database,
  articleIds: readonly string[],
  kind: FeedBudgetDeferralKind,
): Promise<void> {
  if (articleIds.length === 0) return;
  await db.run(sql`
    delete from feed_budget_deferrals
    where kind = ${kind} and article_id in (select value from json_each(${JSON.stringify(articleIds)}))
  `);
}

/**
 * 印があり、次に拾う時刻がまだ来ていない（拾わない）かの式。article は記事の ID の式
 */
export function deferredUntilLater(article: SQL, kind: SQL | FeedBudgetDeferralKind): SQL {
  return sql`exists (
    select 1 from feed_budget_deferrals d
    where d.article_id = ${article} and d.kind = ${asSql(kind)} and d.retry_at > ${DB_NOW_MS}
  )`;
}

/** 印があるか（積み残しの遅れに数えない。docs/decisions/system-status.md の 2）の式 */
export function deferredByFeedBudget(article: SQL, kind: SQL | FeedBudgetDeferralKind): SQL {
  return sql`exists (
    select 1 from feed_budget_deferrals d where d.article_id = ${article} and d.kind = ${asSql(kind)}
  )`;
}
