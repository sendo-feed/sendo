import { removeSavedPage, type SavedPage, savePage } from "../db/saved";
import type { Platform } from "../platform";

/*
 * あとで読むページの書き込みの手続き（REST API の書き込みの入口。docs/tech-deck.md の
 * 「6. ディレクトリ構成」。保存の決まりは docs/decisions/saved.md）。
 *
 * URL を整えること、誤りのコードと文は入口（api/saved.ts）に残す。時刻は platform.now() を使う。
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * 整えた URL のページを保存する。保存中のページはそのまま返し、解除したページは同じ ID で保存し直す
 * （db/saved.ts の savePage）。
 * @returns 保存したページ。保存できる数の上限に達していれば null（何も書かない）
 */
export function savePageForLater(
  platform: Platform,
  input: { userId: string; url: string; title: string | null },
): Promise<SavedPage | null> {
  return savePage(platform.db, { ...input, now: platform.now() });
}

/** ページの保存を解除する。保存していなければ何もしない */
export function unsavePage(
  platform: Platform,
  input: { userId: string; id: string },
): Promise<void> {
  return removeSavedPage(platform.db, { ...input, now: platform.now() });
}
