/**
 * 記事の URL の PDF の行（docs/decisions/content.md の 27〜30）。全員で共有する。PDF の本体は置き場（ファイル）に
 * `pdf/` で始まる名前で置き、行には名前だけを持つ。
 */
import { eq, sql } from "drizzle-orm";
import type { Database } from ".";
import { DB_NOW_MS } from "./clock";
import { articlePdfs } from "./schema";

/** 記事の PDF の置き場の名前。なければ undefined */
export async function getArticlePdfKey(
  db: Database,
  articleId: string,
): Promise<string | undefined> {
  const row = await db
    .select({ key: articlePdfs.key })
    .from(articlePdfs)
    .where(eq(articlePdfs.articleId, articleId))
    .get();
  return row?.key;
}

/**
 * PDF の行を入れる。まだ行がなく、記事がまだあるときだけ入れる。確かめるのは、入れる文の中で行う（決定の 28。
 * 抜く仕事と開いたときの抜き取りが重なったら、先に行を書いたほうが残る）。
 *
 * @returns 行に入っている名前。先に入った行があれば、その名前。記事がなければ undefined
 */
export async function recordArticlePdf(
  db: Database,
  input: { articleId: string; key: string },
): Promise<string | undefined> {
  await db.run(sql`
    insert into article_pdfs (article_id, key, created_at)
    select ${input.articleId}, ${input.key}, ${DB_NOW_MS}
    where exists (select 1 from articles where articles.id = ${input.articleId})
    on conflict (article_id) do nothing
  `);
  return getArticlePdfKey(db, input.articleId);
}
