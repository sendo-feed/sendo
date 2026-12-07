import {
  type InboxArticle,
  type MarkReadScope,
  markArticlesRead as markInboxRead,
  setArticleState as updateArticleState,
  setArticlesState as updateArticlesState,
} from "../db/inbox";
import type { Platform } from "../platform";

/*
 * 受信箱の記事の既読・スターの書き込みの手続き。REST API と MCP の書き込みの入口（docs/tech-deck.md の
 * 「6. ディレクトリ構成」。既読・スターの決まりは docs/decisions/sync.md）。
 *
 * REST と MCP では数え方が違うので、まとめずに入口ごとの関数を残す。
 * - REST の既読（markArticlesRead）は、未読だった行だけを数える
 * - MCP の mark_read と star（setArticlesState）は、すでにその状態の行も数える
 *
 * 同期の知らせは入口が出す（REST は 2xx ならいつも、MCP は変わったときだけ）。
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * 1 つの記事の既読・スターを変える（REST の PATCH /articles/{id}）。時刻は platform.now() を使う。
 * @returns 変えたあとの記事。その人の受信箱になければ undefined
 */
export function setArticleState(
  platform: Platform,
  input: {
    userId: string;
    articleId: string;
    read?: boolean | undefined;
    starred?: boolean | undefined;
  },
): Promise<InboxArticle | undefined> {
  return updateArticleState(platform.db, { ...input, now: platform.now() });
}

/**
 * 範囲の記事をまとめて既読にする（REST の POST /articles/mark-read）。時刻は platform.now() を使う。
 * @returns 既読にした行の数。すでに既読だった行は数えない
 */
export function markArticlesRead(
  platform: Platform,
  input: { userId: string; scope: MarkReadScope },
): Promise<number> {
  return markInboxRead(platform.db, { ...input, now: platform.now() });
}

/**
 * 記事の既読・スターをまとめて変える（MCP の mark_read と star）。時刻は platform.now() を使う。
 * @returns その人の受信箱にあった行の数。すでにその状態だった行も数える
 */
export function setArticlesState(
  platform: Platform,
  input: {
    userId: string;
    articleIds: readonly string[];
    read?: boolean | undefined;
    starred?: boolean | undefined;
  },
): Promise<number> {
  const { articleIds, ...rest } = input;
  return updateArticlesState(platform.db, {
    ...rest,
    target: { articleIds },
    now: platform.now(),
  });
}
