import { and, eq, isNull, or, sql } from "drizzle-orm";
import { type Database, getRow } from "../../db";
import {
  clearFeedBudgetDeferrals,
  FEED_BUDGET_RETRY_SECONDS,
  fitsFeedBudget,
  markFeedBudgetDeferral,
} from "../../db/feed-budget";
import { inboxConditions, inboxOrder, inboxPage, inboxSelection } from "../../db/inbox";
import { articleSearchDocuments, articles, userArticles } from "../../db/schema";
import type { ArticleSearch, SearchInput } from "..";
import { FIXED_VALUES } from "../config-values";

const revision = sql`case
  when p.status = 'extracted' and p.html is not null then 'page:' || p.attempted_at
  when a.content_key is not null then 'feed:' || a.content_key
  else 'metadata'
end`;

/** 時期の来た新しい記事の待ち（積んだ時刻のある行）があるか（docs/decisions/article-search.md の 3） */
const dueNewExists = sql`exists (
  select 1 from article_search_pending where queued_at > 0 and retry_at <= unixepoch()
)`;

/**
 * 検索の索引（docs/decisions/article-search.md の 1〜3）。待ちの行は、記事の行と本文の行に付けたトリガーが
 * 積む（migrations/0034_article_search_fts.sql）。1 日の件数の上限は置かない
 */
export function createSqliteArticleSearch(db: Database): ArticleSearch {
  return {
    async pending(limit) {
      // 新しい記事の待ちを積んだ時刻の古い順に、そのあと遡及の待ち（積んだ時刻が 0）を記事の ID の順に拾う
      return db.all<SearchInput>(sql`
        select a.id as articleId, a.title, a.summary, a.content_key as contentKey,
          case when p.status = 'extracted' then p.html end as pageHtml, ${revision} as revision
        from (
          -- 待ちの表だけで limit 件を選んでから、記事と本文を読む。新しい記事の待ちと遡及の待ちを分けて、
          -- それぞれ索引（queued_at, article_id）の順に読んで件数で止める（待ちが多くても、全件を並べ替えない）
          select * from (
            select * from (
              select article_id, queued_at from article_search_pending
              where queued_at > 0 and retry_at <= unixepoch()
              order by queued_at, article_id limit ${limit}
            )
            union all
            select * from (
              select article_id, queued_at from article_search_pending
              where queued_at = 0 and retry_at <= unixepoch()
              order by article_id limit ${limit}
            )
          )
          order by queued_at = 0, queued_at, article_id limit ${limit}
        ) q
        join articles a on a.id = q.article_id
        left join page_contents p on p.article_id = a.id
        order by q.queued_at = 0, q.queued_at, q.article_id
      `);
    },
    async hasDue() {
      const row = await getRow<{ due: number }>(
        db,
        sql`select exists (
          select 1 from article_search_pending where retry_at <= unixepoch()
        ) as due`,
      );
      return row?.due === 1;
    },
    async backfill(limit) {
      const state = await getRow<{ after: string | null; done: number; blocked: number }>(
        db,
        sql`
        select backfill_after as "after", backfill_done as done, ${dueNewExists} as blocked
        from article_search_state where id = 1
      `,
      );
      // 時期の来た新しい記事の待ちがあれば、遡及を進めない。新しい記事を先に流すための順で、確かめてから
      // 入れるまでに新しい記事の待ちが入っても、壊れるものはない
      if (!state || state.done || state.blocked) return 0;
      // 索引も待ちもない記事を、位置の後ろから記事の ID の順に探す
      const rows = await db.all<{ id: string }>(sql`
        select a.id from articles a
        where ${state.after === null ? sql`1` : sql`a.id > ${state.after}`}
          and not exists (select 1 from article_search_documents d where d.article_id = a.id)
          and not exists (select 1 from article_search_pending q where q.article_id = a.id)
        order by a.id limit ${limit}
      `);
      // 先に待ちに入れてから位置を進める。途中で落ちたら、同じ範囲を入れ直せる
      if (rows.length > 0) {
        await db.run(sql`
          insert into article_search_pending (article_id)
          select a.id from articles a join json_each(${JSON.stringify(rows.map((row) => row.id))}) j
            on a.id = j.value
          where not exists (select 1 from article_search_documents where article_id = a.id)
          on conflict do nothing
        `);
      }
      await db.run(sql`
        update article_search_state
        set backfill_after = ${rows.at(-1)?.id ?? state.after}, backfill_done = ${rows.length < limit ? 1 : 0}
        where id = 1 and backfill_done = 0 and backfill_after is ${state.after}
      `);
      return rows.length;
    },
    async retry(input, options = {}) {
      // 遅着した仕事が、先に更新された入力の再試行を遅らせないようにする。
      const unchanged = sql`exists (
        select 1 from articles a left join page_contents p on p.article_id = a.id
        where a.id = ${input.articleId} and ${revision} = ${input.revision}
      )`;
      await db.run(sql`
        delete from article_search_pending
        where article_id = ${input.articleId} and ${unchanged}
          and exists (
            select 1 from article_search_documents
            where article_id = ${input.articleId} and revision = ${input.revision}
          )
      `);
      await db.run(sql`
        update article_search_pending set retry_at = unixepoch() + ${FEED_BUDGET_RETRY_SECONDS}
        where article_id = ${input.articleId} and ${unchanged}
      `);
      // 待ちが残っていれば、予算で後回しにした印を付ける（待ちが消えていれば、記事の存在の確かめで付かない）
      if (options.feedBudget) {
        const waiting = await getRow<{ found: number }>(
          db,
          sql`select 1 as found from article_search_pending where article_id = ${input.articleId}`,
        );
        if (waiting)
          await markFeedBudgetDeferral(db, { articleId: input.articleId, kind: "search" });
      } else {
        await clearFeedBudgetDeferrals(db, [input.articleId], "search");
      }
    },
    async store(input) {
      // 書いたあとの使用量が上限の 80% 以下か（docs/decisions/article-search.md の 3）
      const fits = sql`(
        select bytes + ${input.bytes} - coalesce(
          (select bytes from article_search_documents where article_id = ${input.articleId}), 0
        ) <= limit_bytes * ${FIXED_VALUES.searchIndexStorageRatio.value}
        from storage_usage where id = 1
      )`;
      // 記事のフィードの予算（docs/decisions/retention.md の 8）。書き直しは、増える分だけを数える
      const grows = sql`${input.bytes} - coalesce(
        (select bytes from article_search_documents where article_id = ${input.articleId}), 0
      )`;
      const stored = await getRow<{ id: number }>(
        db,
        sql`
        insert into article_search_documents (article_id, revision, content, bytes)
        select ${input.articleId}, ${input.revision}, ${input.content}, ${input.bytes}
        where exists (
          select 1 from articles a left join page_contents p on p.article_id = a.id
          where a.id = ${input.articleId} and ${revision} = ${input.revision}
        ) and ${fits} and ${fitsFeedBudget(input.articleId, grows)}
        on conflict (article_id) do update set
          revision = excluded.revision, content = excluded.content, bytes = excluded.bytes
        where article_search_documents.revision != excluded.revision
        returning id
      `,
      );
      if (stored != null) return "stored";
      // 書けなかった理由のうち、容量だけを見分ける（容量で書けなかった回は、続きの仕事を積まない）
      const capacity = await getRow<{ fits: number | null }>(db, sql`select ${fits} as fits`);
      if (capacity?.fits === 0) return "storage-full";
      const budget = await getRow<{ fits: number }>(
        db,
        sql`select ${fitsFeedBudget(input.articleId, grows)} as fits`,
      );
      return budget?.fits === 0 ? "feed-budget" : "stale";
    },
    async find(input) {
      const doc = articleSearchDocuments;
      const term = input.keyword;
      const metadata = sql`coalesce(${articles.title}, '') || char(10) || coalesce(${articles.summary}, '')`;
      const text = sql`coalesce(${doc.content}, ${metadata})`;
      const offset = sql`instr(lower(${text}), lower(${term}))`;
      const fragment = sql<string>`substr(${text}, max(1, ${offset} - 32), 160)`;
      const longEnough = [...term].length >= FIXED_VALUES.searchTermLowestChars.value;
      const match = sql`article_search_fts match ${`"${term.replaceAll('"', '""')}"`}`;
      const found = longEnough
        ? or(
            sql`${doc.id} in (select rowid from article_search_fts where ${match})`,
            and(isNull(doc.id), sql`${offset} > 0`),
          )
        : sql`${offset} > 0`;
      const snippet = longEnough
        ? sql<string>`coalesce(
            (select snippet(article_search_fts, 0, '', '', '…', 24)
              from article_search_fts where rowid = ${doc.id} and ${match}),
            ${fragment}
          )`
        : fragment;
      const rows = await db
        .select({ ...inboxSelection, snippet })
        .from(userArticles)
        .innerJoin(articles, eq(articles.id, userArticles.articleId))
        .leftJoin(doc, eq(doc.articleId, articles.id))
        .where(and(...inboxConditions(input), found))
        .orderBy(...inboxOrder(input))
        .limit(input.limit + 1)
        .all();
      return inboxPage(rows, input);
    },
  };
}
