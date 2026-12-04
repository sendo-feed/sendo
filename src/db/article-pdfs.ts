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

/** フィードごとの上限で数える長さ（直前の 24 時間。UTC の 1 日ではない。docs/decisions/content.md の 28） */
const PDF_PER_FEED_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * PDF を置く前に、容量を確保する（docs/decisions/content.md の 28、retention.md の 2、4）。保存容量の上限は、確保の行を
 * 入れるときのトリガーが確かめる。PDF だけの 2 つの上限は、入れる文の中で、確保したがまだ消していない PDF も含めて
 * 確かめる。
 *
 * - 合計：この PDF を足すと、確保した PDF の合計が maxTotalBytes を超えるなら確保しない（負けた側の PDF も、片付けが
 *   消すまで数える）
 * - フィードごと：記事のフィードが、遡る 24 時間に確保した PDF の記事の数（この記事を除く）が perFeedPerDay 以上なら
 *   確保しない（同じ記事を重ねて確保したときは 1 件と数える）
 *
 * 記事がもうなければ確保しない。
 *
 * @returns 確保できたか
 */
export async function reserveArticlePdf(
  db: Database,
  input: {
    key: string;
    bytes: number;
    articleId: string;
    maxTotalBytes: number;
    perFeedPerDay: number;
  },
): Promise<boolean> {
  const reserved = await db.all<{ key: string }>(sql`
    insert into content_sizes (key, bytes, article_bytes, feed_id, article_id, reserved_at)
    select ${input.key}, ${input.bytes}, 0, a.feed_id, a.id, ${DB_NOW_MS}
    from articles a
    where a.id = ${input.articleId}
      -- PDF の名前は pdf/ で始まる（主キーの範囲で引く）
      and (select coalesce(sum(s.bytes), 0) from content_sizes s
        where s.key >= 'pdf/' and s.key < 'pdf0') + ${input.bytes} <= ${input.maxTotalBytes}
      and (select count(distinct s.article_id) from content_sizes s
        where s.feed_id = a.feed_id and s.reserved_at > ${DB_NOW_MS} - ${PDF_PER_FEED_WINDOW_MS}
          and s.article_id != a.id) < ${input.perFeedPerDay}
    on conflict do nothing
    returning key
  `);
  return reserved.length > 0;
}
