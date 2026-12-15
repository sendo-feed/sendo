import { and, desc, eq } from "drizzle-orm";
import { randomBase64Url, sha256Hex } from "../lib/crypto";
import { FIXED_VALUES } from "../platform/config-values";
import type { Database } from ".";
import { type AccessToken, accessTokens, type User, users } from "./schema";

/**
 * トークンの先頭に付ける目印。誤って公開の場所に貼ったときに、シークレットスキャンなどで
 * 見つけやすくし、ログでほかの文字列と見分けられるようにする。
 */
export const TOKEN_PREFIX = "sendo_";

/** トークンの乱数の部分の長さ（バイト） */
const TOKEN_BYTES = FIXED_VALUES.accessTokenBytes.value;

/** 最後に使った時刻を書き直す間隔。毎回書くと、読むだけの API でも DB に書き込みが起きる */
const TOUCH_INTERVAL_MS = 60 * 60 * 1000;

/** 新しいトークン（sendo_ と 32 バイトの乱数を base64url にしたもの） */
export function generateToken(): string {
  return TOKEN_PREFIX + randomBase64Url(TOKEN_BYTES);
}

/**
 * トークンのハッシュ（SHA-256 の 16 進）。DB にはこれだけを置く。
 * ユーザーが決める文字列ではなく 32 バイトの乱数なので、遅いハッシュは要らない。
 * セッションのクッキーの中身も、同じ理由でこれでハッシュにする（db/sessions.ts）。
 */
export function hashToken(token: string): Promise<string> {
  return sha256Hex(token);
}

/**
 * トークンの用途（docs/decisions/mcp.md の 2）。reader は REST API 用、mcp は /mcp 用。用途の違う入口では使えない
 */
export type TokenPurpose = AccessToken["purpose"];

/** MCP 用のトークンの範囲。write は read を含む */
export type McpScope = "read" | "write";

/** 範囲を、DB に置く形（空白で区切る、決まった順）にする。write があれば read も付ける */
export function formatScopes(scopes: readonly McpScope[]): string {
  return scopes.includes("write") ? "read write" : scopes.includes("read") ? "read" : "";
}

/** DB に置いた範囲を読む */
export function parseScopes(value: string): McpScope[] {
  return value
    .split(" ")
    .filter((scope): scope is McpScope => scope === "read" || scope === "write");
}

/** トークンを発行する。中身は戻り値でだけ返し、DB にはハッシュを置く */
export async function createAccessToken(
  db: Database,
  input: {
    userId: string;
    name: string;
    now: Date;
    purpose?: TokenPurpose | undefined;
    scopes?: readonly McpScope[] | undefined;
  },
): Promise<{ token: string; record: AccessToken }> {
  const token = generateToken();
  const purpose = input.purpose ?? "reader";
  const record = await db
    .insert(accessTokens)
    .values({
      id: crypto.randomUUID(),
      userId: input.userId,
      name: input.name,
      tokenHash: await hashToken(token),
      createdAt: input.now,
      purpose,
      // 範囲は MCP 用だけが持つ
      scopes: purpose === "mcp" ? formatScopes(input.scopes ?? ["read"]) : "",
    })
    .returning()
    .get();
  return { token, record };
}

/** トークンから引いた、持ち主のユーザーとトークン */
export type FoundToken = { user: User; token: AccessToken };

/**
 * トークンから、その持ち主のユーザーを引く。ない ／ 用途が違えば undefined。何も書き込まない。
 * 用途も同じ文の中で絞る（MCP 用のトークンで REST API を使わせない、その逆も）。
 * REST API の認証（api/auth.ts）は、引いたユーザーを画面が名乗ったユーザーと比べてから touchToken を呼ぶ
 */
export async function findToken(
  db: Database,
  input: { token: string; purpose: TokenPurpose },
): Promise<FoundToken | undefined> {
  if (!input.token.startsWith(TOKEN_PREFIX)) return undefined;
  return db
    .select({ user: users, token: accessTokens })
    .from(accessTokens)
    .innerJoin(users, eq(accessTokens.userId, users.id))
    .where(
      and(
        eq(accessTokens.tokenHash, await hashToken(input.token)),
        eq(accessTokens.purpose, input.purpose),
      ),
    )
    .get();
}

/** 最後に使った時刻を、1 時間以上たっていれば書き直す */
export async function touchToken(
  db: Database,
  input: { token: AccessToken; now: Date },
): Promise<void> {
  const lastUsed = input.token.lastUsedAt?.getTime() ?? 0;
  if (input.now.getTime() - lastUsed < TOUCH_INTERVAL_MS) return;
  await db
    .update(accessTokens)
    .set({ lastUsedAt: input.now })
    .where(eq(accessTokens.id, input.token.id))
    .run();
}

/** トークンから持ち主のユーザーを引き（findToken）、最後に使った時刻を書き直す（touchToken） */
export async function authenticateToken(
  db: Database,
  input: { token: string; now: Date; purpose: TokenPurpose },
): Promise<{ user: User; tokenId: string; scopes: McpScope[] } | undefined> {
  const row = await findToken(db, input);
  if (!row) return undefined;
  await touchToken(db, { token: row.token, now: input.now });
  return { user: row.user, tokenId: row.token.id, scopes: parseScopes(row.token.scopes) };
}

/** トークンの用途の名前の長さの上限 */
export const MAX_TOKEN_NAME_LENGTH = 100;

/** 用途の名前の前後の空白を除く。空か、長すぎれば null */
export function normalizeTokenName(name: string): string | null {
  const trimmed = name.trim();
  return trimmed === "" || trimmed.length > MAX_TOKEN_NAME_LENGTH ? null : trimmed;
}

/** そのユーザーのトークン（新しい順）。中身は持っていないので返せない */
export async function listAccessTokens(db: Database, userId: string): Promise<AccessToken[]> {
  return db
    .select()
    .from(accessTokens)
    .where(eq(accessTokens.userId, userId))
    .orderBy(desc(accessTokens.createdAt), desc(accessTokens.id))
    .all();
}

/**
 * トークンを取り消す（行を消す）。そのユーザーのものだけを消す。
 * @returns 消したか。そのユーザーのトークンになければ false
 */
export async function deleteAccessToken(
  db: Database,
  input: { userId: string; id: string },
): Promise<boolean> {
  const deleted = await db
    .delete(accessTokens)
    .where(and(eq(accessTokens.id, input.id), eq(accessTokens.userId, input.userId)))
    .returning({ id: accessTokens.id })
    .get();
  return deleted !== undefined;
}
