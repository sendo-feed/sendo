import {
  restoreTagCandidate as deleteTagRejection,
  rejectTagCandidate as insertTagRejection,
  parseRejectKey,
  parseRestoreKey,
} from "../db/tag-candidates";
import type { Platform } from "../platform";

/*
 * タグの候補の却下と、却下を戻すことの手続き（docs/decisions/tags.md の 2）。REST API と MCP で同じものを
 * 使う（REST と MCP の書き込みの入口。docs/tech-deck.md の「6. ディレクトリ構成」）。
 *
 * 手続き（鍵の確かめ方、利用者での絞り込み、書き込み）はここで 1 つにし、入口ごとの違いは入口に残す。
 * - 誤りは理由（invalid_key、tag_rejection_limit_reached）で返す。コードと文（REST の 400 invalid_key、
 *   MCP の "invalid_key: …" など）は入口が決める
 * - 同期の知らせは入口が出す（REST は 2xx ならいつも知らせる。MCP は知らせない）
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * 候補の語を却下する。鍵はまとめの鍵の形にそろえてから確かめる（db/tag-candidates.ts の parseRejectKey）。
 * - invalid_key：鍵が決まりに合わない
 * - tag_rejection_limit_reached：却下した語が上限まである
 * - { created }：却下した（却下済みなら created が false）
 */
export async function rejectTagCandidate(
  platform: Platform,
  input: { userId: string; key: string },
): Promise<{ created: boolean } | "invalid_key" | "tag_rejection_limit_reached"> {
  const key = parseRejectKey(input.key);
  if (key === null) return "invalid_key";
  return insertTagRejection(platform.db, { userId: input.userId, key });
}

/**
 * 却下を戻す。鍵は却下の一覧が返したものをそのまま受ける（db/tag-candidates.ts の parseRestoreKey）。
 * - invalid_key：鍵が決まりに合わない
 * - { restored }：戻した（却下していなければ restored が false）
 */
export async function restoreTagCandidate(
  platform: Platform,
  input: { userId: string; key: string },
): Promise<{ restored: boolean } | "invalid_key"> {
  const key = parseRestoreKey(input.key);
  if (key === null) return "invalid_key";
  return deleteTagRejection(platform.db, { userId: input.userId, key });
}
