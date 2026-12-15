import { createSession, deleteSession } from "../db/sessions";
import { resolveLoginUser, type VerifiedLogin } from "../db/users";
import type { Platform } from "../platform";

/*
 * ブラウザのログインのセッションの書き込みの手続き（REST API の書き込みの入口。docs/tech-deck.md の
 * 「6. ディレクトリ構成」。ログインとセッションの決まりは docs/decisions/accounts.md の 2、6）。
 *
 * 提供元とのやり取り（認可コードを ID トークンに替え、確かめる）は oidc.ts、クッキーの置き外しと
 * 誤りの返し方は入口（api/login.ts）が受け持つ。ここは、確かめたログインからユーザーを決めて
 * セッションを作ることと、セッションを消すことを持つ。セッションを確かめる findSession と期限を延ばす
 * renewSession は認証の一部なので、入口（api/auth.ts）が db から直に呼ぶ（scripts/check-db-writes.mjs の例外）。
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * 確かめたログインからユーザーを決め（許可したメールかは platform.auth.allowedEmails で見る）、
 * セッションを作る。前のセッションのクッキーの値があれば、その行は消して入れ替える。
 * @returns 新しいセッションのクッキーに入れる値。許可したメールでなければ not_allowed（何も書かない）
 */
export async function signIn(
  platform: Platform,
  input: { login: VerifiedLogin; previousSessionToken: string | undefined; now: Date },
): Promise<{ token: string } | "not_allowed"> {
  const { db } = platform;
  const user = await resolveLoginUser(db, {
    login: input.login,
    isAllowed: (email) => platform.auth.allowedEmails.has(email),
    now: input.now,
  });
  if (!user) return "not_allowed";
  if (input.previousSessionToken !== undefined) {
    await deleteSession(db, input.previousSessionToken);
  }
  const { token } = await createSession(db, { userId: user.id, now: input.now });
  return { token };
}

/** クッキーの値のセッションを消す（ログアウト）。なければ何もしない */
export function signOut(platform: Platform, sessionToken: string): Promise<void> {
  return deleteSession(platform.db, sessionToken);
}
