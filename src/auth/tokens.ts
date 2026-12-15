import type { AccessToken } from "../db/schema";
import {
  createAccessToken,
  deleteAccessToken,
  type McpScope,
  normalizeTokenName,
  type TokenPurpose,
} from "../db/tokens";
import type { Platform } from "../platform";

/*
 * アクセストークンの発行と取り消しの手続き（REST API の書き込みの入口。docs/tech-deck.md の
 * 「6. ディレクトリ構成」。アクセストークンの決まりは docs/decisions/accounts.md の 7）。
 *
 * 入力の確かめ（名前、用途と範囲の組）と書き込みはここで 1 つにし、誤りのコードと文、セッションで
 * なければ断ることは入口（api/tokens.ts）に残す。トークンを確かめる findToken・touchToken・
 * authenticateToken は認証の一部なので、入口が db から直に呼ぶ（scripts/check-db-writes.mjs の例外）。
 *
 * トークンの中身は戻り値でだけ返し、ログに出さない。
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * アクセストークンを発行する。時刻は platform.now() を使う。
 * - { invalid: "name" }：名前が、前後の空白を除いて空か長すぎる
 * - { invalid: "scopes" }：用途が reader なのに範囲を付けた
 * @returns 中身（この戻り値でしか返さない）と、置いた行
 */
export async function issueAccessToken(
  platform: Platform,
  input: {
    userId: string;
    name: string;
    purpose?: TokenPurpose | undefined;
    scopes?: readonly McpScope[] | undefined;
  },
): Promise<{ token: string; record: AccessToken } | { invalid: "name" | "scopes" }> {
  const name = normalizeTokenName(input.name);
  if (name === null) return { invalid: "name" };
  const purpose = input.purpose ?? "reader";
  if (purpose === "reader" && input.scopes !== undefined) return { invalid: "scopes" };
  return createAccessToken(platform.db, {
    userId: input.userId,
    name,
    now: platform.now(),
    purpose,
    scopes: input.scopes,
  });
}

/**
 * アクセストークンを取り消す（行を消す）。その人のものだけを消す。
 * @returns 消したか。その人のトークンになければ false
 */
export function revokeAccessToken(
  platform: Platform,
  input: { userId: string; id: string },
): Promise<boolean> {
  return deleteAccessToken(platform.db, input);
}
