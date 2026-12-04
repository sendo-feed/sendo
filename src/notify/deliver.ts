import { deletePushRegistrationById } from "../db/push-registrations";
import { parseRetryAfter } from "../fetcher/fetch-feed";
import { toFetchableUrl, UrlNotAllowedError } from "../fetcher/url-guard";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { NO_RESPONSE, recordSafely } from "../system-status/external-calls";
import { discardRefusedVapidToken, vapidAuthorization } from "./vapid";
import { encryptPushMessage } from "./web-push";

/*
 * 通知の中身（JSON）を、端末 1 つに Web Push で送る（docs/decisions/web-push.md の 5〜7）。ベルの通知と、
 * 管理者への健全性の知らせが、同じ要求と応答の扱いで送る。送り先は緩衝層の fetch で、リダイレクトを追わない。
 *
 * notify/ は Web Push（docs/decisions/notifications.md の 14〜16、docs/decisions/web-push.md）。暗号化は
 * web-push.ts（RFC 8291）、VAPID の鍵と JWT は vapid.ts、通知の中身は payload.ts、登録の確かめは
 * registration.ts。どれも Web Crypto で書く。
 */

/** 送るときの時間切れ（応答を受け終えるまで。docs/decisions/images.md の 3 と同じ） */
const PUSH_TIMEOUT_MS = FIXED_VALUES.pushSendSeconds.value * 1000;

/** プッシュサービスが、届けられない通知を持っておく長さ（秒） */
const PUSH_TTL_SECONDS = FIXED_VALUES.pushTtlHours.value * 60 * 60;

/** 429 ／ 503 の Retry-After がこれより先なら、やり直さずに諦める（やり直しは 1 分おき） */
const MAX_RETRY_AFTER_MS = FIXED_VALUES.pushRetryAfterSeconds.value * 1000;

/**
 * 中身を暗号化して、登録のエンドポイントに送る。
 *
 * - 404 ／ 410、内部のアドレス：登録を行の ID で消し、やり直さない
 * - 429 ／ 503 で Retry-After が 1 分より先：やり直さずに諦める
 * - そのほかの 429、5xx、つながらない、時間切れ：例外を投げ、仕事の表がやり直す
 * - 3xx とそのほかの 4xx：やり直さず、状態コードをログに出す。401 ／ 403 では、作ってから 1 時間
 *   以上たった、その送り先の JWT を捨てる（次に送るときに作り直す）
 *
 * エンドポイントと鍵は秘密なので、ログに出さない
 */
export async function deliverPush(
  platform: Pick<Platform, "db" | "fetch" | "now" | "externalCalls"> & {
    push: NonNullable<Platform["push"]>;
  },
  input: {
    registrationId: string;
    registration: { endpoint: string; p256dh: string; auth: string };
    payload: string;
  },
): Promise<void> {
  const { db, push } = platform;
  let endpoint: URL;
  try {
    endpoint = toFetchableUrl(input.registration.endpoint);
  } catch (error) {
    if (!(error instanceof UrlNotAllowedError)) throw error;
    await deletePushRegistrationById(db, input.registrationId);
    return;
  }
  const body = await encryptPushMessage(
    new TextEncoder().encode(input.payload),
    input.registration,
  );
  const vapid = { subject: push.subject, endpoint: endpoint.href, now: platform.now };
  const authorization = await vapidAuthorization(db, vapid);

  let response: Response;
  try {
    response = await platform.fetch(endpoint, {
      method: "POST",
      headers: {
        authorization,
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(PUSH_TTL_SECONDS),
        urgency: "high",
      },
      body,
      // プッシュサービスはリダイレクトさせない。追えば、確かめていない先へ送る道になる
      redirect: "manual",
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    // 応答の本文は使わない。読まずに閉じる
    await response.body?.cancel();
  } catch (error) {
    if (connectsToPrivateAddress(error)) {
      await deletePushRegistrationById(db, input.registrationId);
      return;
    }
    // 応答がない（つながらない、時間切れ）。外のサービスの失敗として数える（docs/decisions/system-status.md の 12）
    recordSafely(platform.externalCalls, "web-push", {
      failed: true,
      kind: NO_RESPONSE,
      registrationId: input.registrationId,
    });
    throw error;
  }

  const { status } = response;
  // 404 ／ 410 は、端末の登録が切れたことを伝える応答なので、失敗に数えない
  recordSafely(
    platform.externalCalls,
    "web-push",
    response.ok || status === 404 || status === 410
      ? { failed: false }
      : { failed: true, kind: String(status), registrationId: input.registrationId },
  );
  if (status >= 200 && status < 300) return;
  if (status === 404 || status === 410) {
    await deletePushRegistrationById(db, input.registrationId);
    return;
  }
  if (status === 429 || status === 503) {
    const retryAfter = parseRetryAfter(response.headers.get("retry-after"), {
      date: response.headers.get("date"),
      now: platform.now(),
    });
    if (retryAfter !== undefined && retryAfter > MAX_RETRY_AFTER_MS) {
      console.warn("push service asked to wait too long; giving up", { status, retryAfter });
      return;
    }
  }
  if (status === 429 || status >= 500) throw new Error(`push service answered ${status}`);
  console.warn("push service refused the notification", { status });
  if (status === 401 || status === 403) await discardRefusedVapidToken(db, vapid);
}

/** 緩衝層の fetch が、内部のアドレスに解決された宛先につながなかった（platform/node/safe-fetch.ts） */
function connectsToPrivateAddress(error: unknown): boolean {
  const cause = error instanceof TypeError ? error.cause : error;
  return cause instanceof Error && "code" in cause && cause.code === "ERR_PRIVATE_ADDRESS";
}
