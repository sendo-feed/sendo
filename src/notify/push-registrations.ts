import { deletePushRegistration, putPushRegistration } from "../db/push-registrations";
import type { Platform } from "../platform";
import { type PushRegistrationInput, parsePushRegistration } from "./registration";

/*
 * 端末の Web Push の登録の書き込みの手続き（REST API の書き込みの入口。docs/tech-deck.md の
 * 「6. ディレクトリ構成」。登録の決まりは docs/decisions/web-push.md の 4、6）。
 *
 * 登録の確かめ（registration.ts の parsePushRegistration）と書き込みはここで 1 つにし、セッションで
 * なければ断ること、Web Push を使う設定がなければ断ること、誤りのコードと文は入口（api/push.ts）に
 * 残す。エンドポイントと鍵は秘密として扱い、誤りにもログにも入れない。
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * そのセッションの登録を置く。同じ登録を何度置いてもよい。時刻は platform.now() を使う。
 * セッションがもうない、期限が切れたときは何も置かない（db/push-registrations.ts の putPushRegistration）。
 * @returns 置いたか、合わない項目（{ invalid }。そのときは何も書かない）
 */
export async function registerPush(
  platform: Platform,
  input: { userId: string; sessionId: string; registration: PushRegistrationInput },
): Promise<{ ok: true } | { invalid: "endpoint" | "keys.p256dh" | "keys.auth" }> {
  const keys = await parsePushRegistration(input.registration);
  if ("invalid" in keys) return keys;
  await putPushRegistration(platform.db, {
    userId: input.userId,
    sessionId: input.sessionId,
    now: platform.now(),
    ...keys,
  });
  return { ok: true };
}

/** そのセッションの登録を外す。なければ何もしない */
export function unregisterPush(
  platform: Platform,
  input: { userId: string; sessionId: string },
): Promise<void> {
  return deletePushRegistration(platform.db, input);
}
