import { isDiscordAccessDeniedCode, readDiscordErrorCode } from "../../discord/access-denied";
import type { BotRequestInit } from "../../discord/bot-request";
import { FetchFeedError, parseRetryAfter } from "../../fetcher/fetch-feed";
import { FETCH_KINDS } from "../../fetcher/fetch-kinds";
import { readLimited } from "../../lib/read-limited";
import {
  type ExternalCallCounter,
  NO_RESPONSE,
  recordSafely,
} from "../../system-status/external-calls";

const API = "https://discord.com";
const VERSION = "/api/v10/";
const MAX_RATE_LIMIT_BODY = 4096;
/** 順番を待ったあとに当てる期限。「Discord の REST」の期限（docs/decisions/fetch.md の 2） */
const REQUEST_TIMEOUT_MS = FETCH_KINDS["discord-rest"].timeoutMs;

function secondsAsMilliseconds(value: string | number | null): number | undefined {
  if (value === null || (typeof value === "string" && !/^\d+(?:\.\d+)?$/.test(value))) {
    return undefined;
  }
  const seconds = Number(value);
  const milliseconds = Math.ceil(seconds * 1000);
  return seconds >= 0 && Number.isFinite(milliseconds) ? milliseconds : undefined;
}

function validWait(at: number, wait: number | undefined): number | undefined {
  return wait !== undefined && Number.isFinite(new Date(at + wait).getTime()) ? wait : undefined;
}

function resetDelay(headers: Headers, at: number) {
  const relative = validWait(at, secondsAsMilliseconds(headers.get("x-ratelimit-reset-after")));
  if (relative !== undefined) return relative;
  const absolute = secondsAsMilliseconds(headers.get("x-ratelimit-reset"));
  if (absolute === undefined) return undefined;
  const sentAt = Date.parse(headers.get("date") ?? "");
  const wait = absolute - (Number.isFinite(sentAt) ? sentAt : at);
  return wait > 0 ? validWait(at, wait) : undefined;
}

function describeRoute(path: string) {
  const parts = path.slice(VERSION.length).split("/");
  const [name, id] = parts;
  const resource = (name === "guilds" || name === "channels") && id ? `${name}:${id}` : "";
  const route = parts.map((part) => (/^\d+$/.test(part) ? ":id" : part)).join("/");
  return { route, resource };
}

async function readLimit(response: Response, observedAt: number) {
  const headers = response.headers;
  let global =
    headers.get("x-ratelimit-global") === "true" || headers.get("x-ratelimit-scope") === "global";
  const retry = headers.get("retry-after")?.trim() ?? null;
  let wait = validWait(
    observedAt,
    secondsAsMilliseconds(retry) ??
      parseRetryAfter(retry, { date: headers.get("date"), now: new Date(observedAt) }),
  );
  if (wait === undefined) {
    // Discord REST は、ヘッダーに加えて JSON の retry_after と global も返す。
    try {
      const data = await readLimited(
        response.body,
        headers.get("content-length"),
        MAX_RATE_LIMIT_BODY,
      );
      const payload: { retry_after?: unknown; global?: unknown } | null = JSON.parse(
        new TextDecoder().decode(data),
      );
      if (typeof payload?.retry_after === "number")
        wait = validWait(observedAt, secondsAsMilliseconds(payload.retry_after));
      global ||= payload?.global === true;
    } catch {
      // 読めない場合も、レスポンス本文をログに残さない。
    }
  }
  if (!global) wait ??= resetDelay(headers, observedAt);
  return { global, wait };
}

function rateLimited(message: string, wait?: number): FetchFeedError {
  return new FetchFeedError("rate_limited", message, 429, wait);
}

/**
 * Bot の読み取りを順に出し、直前の応答で分かった Discord の制限を次の送信に反映する。順番を待っている間に要求の中断の
 * 合図（init.signal）が来たら、待ちの列から外して、すぐに中断の理由で失敗させる（中断した手続きの読み取りを、順番が
 * 来るまで残さない。docs/decisions/long-responses.md の 3）
 */
export function createDiscordBotFetch(
  fetch: typeof globalThis.fetch,
  botToken: string,
  now: () => number = Date.now,
  /** 外のサービスへの要求と失敗の数（docs/decisions/system-status.md の 12 の external-service） */
  externalCalls?: ExternalCallCounter,
): typeof globalThis.fetch {
  const authorization = `Bot ${botToken}`;
  const bucketByRoute = new Map<string, string>();
  const deadlines = new Map<string, number>();
  let globalUntil = 0;
  /** 順番を待っている要求（先頭から送る）と、送っている要求があるか */
  const waiting: { start: () => Promise<void> }[] = [];
  let sending = false;

  function next(): void {
    if (sending) return;
    const queued = waiting.shift();
    if (queued === undefined) return;
    sending = true;
    void Promise.resolve()
      .then(queued.start)
      .finally(() => {
        sending = false;
        next();
      });
  }

  async function send(input: URL, init: RequestInit | undefined): Promise<Response> {
    // 順番を待ち終えた。ここから先（送らずに抜けるときも）を時間の予算に数え、順番待ちは数えない
    const { onSend, ...requestInit } = (init ?? {}) as BotRequestInit;
    onSend?.();
    requestInit.signal?.throwIfAborted();
    const { route, resource } = describeRoute(input.pathname);
    const routeKey = JSON.stringify([route, resource]);
    const bucket = bucketByRoute.get(route);
    const bucketKey = bucket ? JSON.stringify(["bucket", bucket, resource]) : undefined;
    const at = now();
    for (const [key, until] of deadlines) {
      if (until <= at) deadlines.delete(key);
    }
    const until = Math.max(
      globalUntil,
      deadlines.get(routeKey) ?? 0,
      bucketKey ? (deadlines.get(bucketKey) ?? 0) : 0,
    );
    if (until > at) throw rateLimited("Discord REST rate limit has not reset", until - at);

    // 順番待ちを通信の期限に含めない。中断済みの仕事は送らない。
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = requestInit.signal ? AbortSignal.any([requestInit.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetch(input, { ...requestInit, signal });
    } catch (error) {
      recordSafely(externalCalls, "discord-api", { failed: true, kind: NO_RESPONSE });
      throw error;
    }
    // 数えるのを待たない。写しの本文を取り消し終えるのは、呼び出し元が元の本文を読み終えるか取り消した
    // あと（tee の決まり）で、ここで待つと、この要求と後ろに並ぶ Bot の要求が止まる
    if (response.status !== 429) {
      void countDiscordResponse(externalCalls, response).catch(() => undefined);
    }
    const receivedAt = now();
    const receivedBucket = response.headers.get("x-ratelimit-bucket");
    if (receivedBucket) bucketByRoute.set(route, receivedBucket);
    const limitKey = receivedBucket
      ? JSON.stringify(["bucket", receivedBucket, resource])
      : (bucketKey ?? routeKey);
    if (response.status === 429) {
      const { global, wait } = await readLimit(response, receivedAt);
      // Bot 全体でない 429 は待機で扱い、失敗に数えない。Bot 全体の 429 は上限なので数える
      recordSafely(
        externalCalls,
        "discord-api",
        global ? { failed: true, kind: "429" } : { failed: false },
      );
      if (!response.bodyUsed) void response.body?.cancel().catch(() => undefined);
      if (wait === undefined) throw rateLimited("Discord returned HTTP 429");
      const deadline = receivedAt + wait;
      if (global) globalUntil = Math.max(globalUntil, deadline);
      else deadlines.set(limitKey, Math.max(deadlines.get(limitKey) ?? 0, deadline));
      throw rateLimited("Discord returned HTTP 429", Math.max(0, deadline - now()));
    }
    if (response.headers.get("x-ratelimit-remaining") === "0") {
      const wait = resetDelay(response.headers, receivedAt);
      if (wait !== undefined) {
        deadlines.set(limitKey, Math.max(deadlines.get(limitKey) ?? 0, receivedAt + wait));
      }
    }
    return response;
  }

  return (input, init) => {
    if (
      (typeof input !== "string" && !(input instanceof URL)) ||
      (init?.method ?? "GET").toUpperCase() !== "GET" ||
      new Headers(init?.headers).get("authorization") !== authorization
    ) {
      return fetch(input, init);
    }
    const url = new URL(input);
    if (url.origin !== API || !url.pathname.startsWith(VERSION)) return fetch(input, init);
    const signal = init?.signal ?? undefined;
    return new Promise<Response>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = () => {
        const index = waiting.indexOf(queued);
        if (index < 0) return;
        waiting.splice(index, 1);
        reject(signal?.reason);
      };
      const queued = {
        start: async () => {
          signal?.removeEventListener("abort", onAbort);
          try {
            resolve(await send(url, init));
          } catch (error) {
            reject(error);
          }
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      waiting.push(queued);
      next();
    });
  };
}

/**
 * Bot の要求の応答を数える（呼び出し元は待たない）。2xx 以外は失敗だが、Discord のエラーコードでチャンネル・サーバー・利用者ごとの
 * 権限や存在の問題と分かる 403 ／ 404 は、その購読をした利用者が直すものなので数えない（エラーコードのない
 * 403 ／ 404 は、プロキシなどが全部の要求を断ることもあるので数える）。本文は写しから読み、呼び出し元に残す
 */
async function countDiscordResponse(
  externalCalls: ExternalCallCounter | undefined,
  response: Response,
): Promise<void> {
  if (externalCalls === undefined) return;
  if (response.ok) {
    recordSafely(externalCalls, "discord-api", { failed: false });
    return;
  }
  const code =
    response.status === 403 || response.status === 404
      ? await readDiscordErrorCode(response.clone())
      : undefined;
  recordSafely(
    externalCalls,
    "discord-api",
    isDiscordAccessDeniedCode(response.status, code)
      ? { failed: false }
      : { failed: true, kind: String(response.status) },
  );
}
