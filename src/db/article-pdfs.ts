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
 * 同じ記事の PDF を扱う仕事が重なったら、先に行を書いたほうが残る）。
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

/**
 * PDF を読み終えたあと、置く前に、容量を確保する（docs/decisions/content.md の 28、retention.md の 2、4）。保存容量の上限は、
 * 確保の行を入れるときのトリガーが確かめる。記事のフィードの予算（retention.md の 8。スター付きの記事は除く）も、同じ文の
 * トリガーが確かめる。PDF の合計の上限は、入れる文の中で、確保したがまだ消していない PDF も含めて
 * 確かめる。この PDF を足すと、確保した PDF の合計が maxTotalBytes を超えるなら確保しない（負けた側の PDF も、片付けが
 * 消すまで数える）。フィードごとの上限は、本文を読む前の試みの数で見る（reservePdfFetch）。
 *
 * 記事がもうなければ確保しない。
 *
 * @returns 確保できたか
 */
export async function reserveArticlePdf(
  db: Database,
  input: { key: string; bytes: number; articleId: string; maxTotalBytes: number },
): Promise<boolean> {
  const reserved = await db.all<{ key: string }>(sql`
    insert into content_sizes (key, bytes, article_bytes, feed_id, article_id)
    select ${input.key}, ${input.bytes}, 0, a.feed_id, a.id
    from articles a
    where a.id = ${input.articleId}
      -- PDF の名前は pdf/ で始まる（主キーの範囲で引く）
      and (select coalesce(sum(s.bytes), 0) from content_sizes s
        where s.key >= 'pdf/' and s.key < 'pdf0') + ${input.bytes} <= ${input.maxTotalBytes}
    on conflict do nothing
    returning key
  `);
  return reserved.length > 0;
}

/** フィードごとの試みを数える長さ（直前の 24 時間。UTC の 1 日ではない。docs/decisions/content.md の 27） */
export const PDF_FETCH_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * 応答が PDF と分かった時点で、本文を読む前に、記事のフィードの PDF の試みを 1 回分確保する（docs/decisions/content.md の
 * 27）。試みの記録を 1 行足す文の中で、そのフィードが遡る 24 時間（DB の時計）に確保した試みが perFeedPerDay に満たない
 * ことを確かめる。確保した回は、そのあとの結果によらず数え、取り消さない。
 *
 * 数えるフィードは、記事のフィード（articleId）か、記事の一覧のページとサイトマップから作るフィードの記事を作る仕事では、
 * 待ちの行のフィード（feedId。まだ記事がない）。記事かフィードがもうなければ確保しない。
 *
 * @returns 確保できたか
 */
export async function reservePdfFetch(
  db: Database,
  input: ({ articleId: string } | { feedId: string }) & { perFeedPerDay: number },
): Promise<boolean> {
  const feed =
    "articleId" in input
      ? sql`select a.feed_id as id from articles a where a.id = ${input.articleId}`
      : sql`select f.id from feeds f where f.id = ${input.feedId}`;
  const reserved = await db.all<{ id: string }>(sql`
    insert into pdf_fetch_attempts (id, feed_id, attempted_at)
    select ${crypto.randomUUID()}, target.id, ${DB_NOW_MS}
    from (${feed}) target
    where (select count(*) from pdf_fetch_attempts p
        where p.feed_id = target.id and p.attempted_at > ${DB_NOW_MS} - ${PDF_FETCH_WINDOW_MS})
        < ${input.perFeedPerDay}
    returning id
  `);
  return reserved.length > 0;
}

/**
 * 24 時間より古い試みの記録を、limit 行まで消す（1 日 1 回の片付け。docs/decisions/jobs.md の 12）。古さは、記録と同じく
 * DB の時計で比べる（数えるのは 24 時間より新しいもの）。消した数を返す
 */
export async function collectOldPdfFetchAttempts(
  db: Database,
  input: { limit: number },
): Promise<number> {
  const rows = await db.all<{ id: string }>(sql`
    delete from pdf_fetch_attempts
    where id in (
      select id from pdf_fetch_attempts where attempted_at <= ${DB_NOW_MS} - ${PDF_FETCH_WINDOW_MS}
      order by attempted_at limit ${input.limit}
    )
    returning id
  `);
  return rows.length;
}
