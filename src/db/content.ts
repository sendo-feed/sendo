import { type SQL, sql } from "drizzle-orm";
import { FIXED_VALUES } from "../platform/config-values";
import type { Database } from ".";
import { DB_NOW_MS } from "./clock";

/*
 * 記事の本文の、置き場の名前の書き留め（docs/decisions/content.md の 4）。
 *
 * 本文は置き場（platform.content。データのボリュームの上のファイル）に、名前は記事の行（content_key）に持つ。
 * 記事を消す処理は置き場に触らず、1 日 1 回の片付けが、行のない本文を消す。置き場の名前は API に出さない。
 *
 * 本文は置き場（ファイル）に、記事の行は DB にあり、1 つの文でまとめて書けない。そこで、置く前に名前を
 * 書き留め、記事の行に入ったら消す。行に入らなかった名前（その記事がもうあった、途中で落ちた）と、
 * 記事の行が消えたときにトリガーが書き留めた名前は、1 日 1 回の片付けが本文を消す。
 *
 * 記事の URL の PDF も、同じ置き場に `pdf/` で始まる名前で置き、名前を PDF の行（db/article-pdfs.ts）に持つ
 * （docs/decisions/content.md の 28）。書き留め・容量の確保（content_sizes）・片付けは本文と同じものを使い、名前が
 * 行に入っているかは usedKey で、記事の行と PDF の行の両方を見る
 *
 * 名前は 1 つの変数（JSON の配列）で渡す。名前の数だけ変数を並べると、文の大きさが名前の数で
 * 変わる（db/chunk.ts の MAX_BOUND_PARAMETERS）
 */

/**
 * その名前が、行に入っているか（記事の行のフィードの本文の名前か、PDF の行の名前。決定の 4、28）。
 * key は、外の文の名前の列
 */
export function usedKey(key: SQL): SQL {
  return sql`(exists (select 1 from articles where articles.content_key = ${key})
    or exists (select 1 from article_pdfs where article_pdfs.key = ${key}))`;
}

/** 書き留めを片付けるまで待つ時間。取得のジョブが動いている間のものを消さないため */
export const CONTENT_NOTE_GRACE_MS = FIXED_VALUES.contentNoteGraceMinutes.value * 60 * 1000;

/** フィードの記事のうち、すでにある guid を返す（新しい記事の本文だけを置くために読む） */
export async function findExistingGuids(
  db: Database,
  input: { feedId: string; guids: readonly string[] },
): Promise<Set<string>> {
  const rows = await db.all<{ guid: string }>(sql`
    select guid from articles
    where feed_id = ${input.feedId}
      and guid in (select value from json_each(${JSON.stringify(input.guids)}))
  `);
  return new Set(rows.map((row) => row.guid));
}

/**
 * 置く本文の大きさの上限（サニタイズしたあとの UTF-8 のバイト数）。フィードの本文も、ページから
 * 抜いた本文も同じ（docs/decisions/content.md の 2、10）。超えたら置かない
 */
export const MAX_CONTENT_BYTES = FIXED_VALUES.contentBytes.value;

/** これから置く本文の名前を書き留める。本文を置く前に呼ぶ */
export async function noteContentKeys(db: Database, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  await db.run(sql`
    insert into content_notes (key, created_at)
    select value, ${DB_NOW_MS} from json_each(${JSON.stringify(keys)})
    where true
    on conflict (key) do nothing
  `);
}

/**
 * 行（記事の行か PDF の行）に入っている名前の書き留めを消す。行に入っているかは、消す文の中で確かめる。
 * 入っていない名前は残り、片付けが本文を消す。
 *
 * 取り込みで記事の行を入れたあとと、片付けが「行に入っている」と読んだ名前を消すときに使う。
 * 片付けでは、読んだあとで記事が消えていることがある（トリガーは、書き留めがもうあると何も
 * 足さない）ので、読んだ結果ではなく、この文で確かめる
 */
export async function clearUsedContentNotes(db: Database, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  await db.run(sql`
    delete from content_notes
    where key in (select value from json_each(${JSON.stringify(keys)}))
      and ${usedKey(sql`content_notes.key`)}
  `);
}

/**
 * before より前の書き留めを、古い順に読む。used は、その名前が行（記事の行か PDF の行）に入っているか。
 *
 * 入っていない名前は、あとから入ることもない（名前は置くたびに乱数で決め、行に入れるのは
 * それを書き留めた実行だけ。その実行は、before より前に終わっている）
 */
export async function readOldContentNotes(
  db: Database,
  input: { before: Date; limit: number },
): Promise<{ key: string; used: boolean }[]> {
  const rows = await db.all<{ key: string; used: number }>(sql`
    select key, ${usedKey(sql`content_notes.key`)} as used
    from content_notes
    where created_at < ${input.before.getTime()}
    order by created_at
    limit ${input.limit}
  `);
  return rows.map((row) => ({ key: row.key, used: row.used !== 0 }));
}

/** 書き留めを消す。行に入っていない名前の本文を、置き場から消したあとで呼ぶ */
export async function deleteContentNotes(db: Database, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  await db.run(sql`
    delete from content_sizes
    where key in (select value from json_each(${JSON.stringify(keys)}))
      and not ${usedKey(sql`content_sizes.key`)}
  `);
  await db.run(sql`
    delete from content_notes
    where key in (select value from json_each(${JSON.stringify(keys)}))
  `);
}

/**
 * 本文を置く前に容量を確保する。上限の確認は INSERT のトリガーと同じ文の中。feedId と articleId は、置く記事の
 * フィードと記事（記事の行はまだないこともある）。フィードの予算（docs/decisions/retention.md の 8）に、確保した
 * 時点からそのフィードの分として数え、予算を超えるなら確保しない
 */
export async function reserveContents(
  db: Database,
  rows: readonly {
    key: string;
    bytes: number;
    articleBytes?: number;
    feedId?: string;
    articleId?: string;
  }[],
): Promise<Set<string>> {
  if (rows.length === 0) return new Set();
  const reserved = await db.all<{
    key: string;
  }>(sql`insert into content_sizes (key, bytes, article_bytes, feed_article_bytes, feed_id, article_id)
    select json_extract(value, '$.key'), json_extract(value, '$.bytes'),
      coalesce(json_extract(value, '$.articleBytes'), 0) + case
        when json_extract(value, '$.feedId') is null then 0
        else ${FIXED_VALUES.inboxRowBytes.value} * (select count(*) from subscriptions s
          where s.feed_id = json_extract(value, '$.feedId') and s.deleted_at is null) end,
      coalesce(json_extract(value, '$.articleBytes'), 0),
      json_extract(value, '$.feedId'), json_extract(value, '$.articleId')
    from json_each(${JSON.stringify(rows)}) where true
    on conflict do nothing returning key`);
  return new Set(reserved.map(({ key }) => key));
}
