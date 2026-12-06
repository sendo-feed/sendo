/**
 * 記事のフィードのカテゴリ（docs/decisions/article-analysis.md の 8）。取得の仕事が、記事を入れたあと、ページを抜く
 * 仕事と解析の仕事を積む前に入れる。整え方はフィードの解析（fetcher/parse-feed.ts）の cleanCategories
 *
 * 容量（docs/decisions/article-analysis.md の 12）：全体の上限（retention.md の 1）を超える行は入れない。記事のフィードの
 * 予算（retention.md の 8）では断らず、そのフィードの使用量に数えるだけにする（後回しもしない）。カテゴリは取得のときの
 * フィードの中身にしかなく、断ると入れ直せずに欠けるため。記事を入れるときの予算の確かめにカテゴリを含めないので、
 * 予算を超えうるのは、予算に届いたときにカテゴリをまだ入れていない取得の記事の分だけ。超えたあとは次の記事が予算で
 * 断られ、カテゴリも入らないので、それより増えない
 */
import { sql } from "drizzle-orm";
import type { Database } from ".";

/**
 * 取り込んだ記事のフィードのカテゴリを、1 つの文でまとめて入れる（docs/decisions/article-analysis.md の 8）。
 * 記事があることを同じ文で確かめる。もう入っている位置は変えない（やり直しても同じ結果）。全体の上限を超える
 * 行は、容量のトリガーが入れない。フィードの予算では断らず、トリガーが数えるだけ（retention.md の 8）
 */
export async function insertArticleCategories(
  db: Database,
  articles: readonly { articleId: string; categories: readonly string[] }[],
): Promise<void> {
  const rows = articles.flatMap(({ articleId, categories }) =>
    categories.map((name, position) => ({ articleId, position, name })),
  );
  if (rows.length === 0) return;
  await db.run(sql`
    insert into article_categories (article_id, position, name)
    select json_extract(value, '$.articleId'), json_extract(value, '$.position'),
      json_extract(value, '$.name')
    from json_each(${JSON.stringify(rows)})
    where exists (select 1 from articles where id = json_extract(value, '$.articleId'))
    on conflict do nothing
  `);
}

/** 記事のフィードのカテゴリを、フィードに出てきた順で返す */
export async function readArticleCategories(db: Database, articleId: string): Promise<string[]> {
  const rows = await db.all<{ name: string }>(sql`
    select name from article_categories where article_id = ${articleId} order by position
  `);
  return rows.map((row) => row.name);
}
