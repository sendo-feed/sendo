import {
  type AddBellResult,
  addBell as insertBell,
  removeBell as markBellRemoved,
} from "../db/bells";
import { type BellWordsProblem, parseBellTarget } from "../notify/words";
import type { Platform } from "../platform";

/*
 * ベルの書き込みの手続き。REST API と MCP で同じものを使う（REST と MCP の書き込みの入口。
 * docs/tech-deck.md の「6. ディレクトリ構成」。ベルの決まりは docs/decisions/notifications.md の 5〜7）。
 *
 * 手続き（入力から付ける組を作ること、利用者での絞り込み、書き込み）はここで 1 つにし、入口ごとの違いは
 * 入口に残す。
 * - 誤りは理由（missing、invalid_words、feed_not_found など）で返す。コードと文（言葉が不正なとき、
 *   REST は 400 invalid_request、MCP は invalid_words など）は入口が決める
 * - ID は入口が決める（REST はクライアントが決めてよい、MCP はいつもサーバーが作る）
 * - 同期の知らせは入口が出す（REST は 2xx ならいつも、MCP は変わったときだけ）
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * ベルを付ける。入力（feedId と words）から付ける組を作ってから書く（notify/words.ts の parseBellTarget）。
 * - missing：feedId も words もない
 * - { invalidWords }：言葉を受けられない。その理由
 * - feed_not_found、bell_limit_reached、bell_id_taken：db/bells.ts の addBell の理由
 */
export async function addBell(
  platform: Platform,
  input: { userId: string; id: string; feedId?: string | undefined; words?: string | undefined },
): Promise<AddBellResult | "missing" | { invalidWords: BellWordsProblem }> {
  const target = parseBellTarget(input);
  if (target === "missing") return "missing";
  if (typeof target === "string") return { invalidWords: target };
  return insertBell(platform.db, { userId: input.userId, id: input.id, ...target });
}

/**
 * ベルを外す。
 * @returns 外したら removed、外してあったら already_removed、その人のベルがなければ not_found
 */
export function removeBell(
  platform: Platform,
  input: { userId: string; id: string },
): Promise<"removed" | "already_removed" | "not_found"> {
  return markBellRemoved(platform.db, { ...input, now: platform.now() });
}
