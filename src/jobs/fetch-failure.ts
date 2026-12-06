import { getFeed, recordFetchFailure } from "../db/feeds";
import type { Feed, FeedErrorCode } from "../db/schema";
import { isStorageLimitError } from "../db/storage";
import { findFeedRelocation } from "../fetcher/discover";
import { type FetchedFeedPage, FetchFeedError } from "../fetcher/fetch-feed";
import { ParseFeedError } from "../fetcher/parse-feed";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import type { FetchFeedOutcome } from "./fetch-feed";
import {
  backoffInterval,
  currentFetchInterval,
  FETCH_FAILURE_WINDOW_MS,
  retryAfterWait,
  STALLED_FETCH_INTERVAL_MS,
} from "./fetch-interval";
import { PageFeedFetchError } from "./fetch-page-feed";
import { storageFull } from "./storage";

/*
 * フィードの取得の失敗の記録（docs/decisions/jobs.md の 8、9）。取得の入口（fetch-feed.ts の runFetchFeed）が、
 * 種類ごとの取得（公開フィード、一覧のページ、サイトマップ、Discord）で投げられた例外をここに渡す。
 *
 * - フィードの側の問題（FetchFeedError、ParseFeedError、PageFeedFetchError）は、フィードに記録して間隔を延ばし、
 *   正常に終わらせる。保存容量の上限の例外は、片付けを積んで storage-full にする（docs/decisions/retention.md の 4）。
 *   それ以外（DB の失敗など、こちら側の予期しない例外）は投げ直し、キューのやり直しに任せる
 * - 次の取得の時刻は、失敗の回数で延ばした間隔と Retry-After（応答を受けた時刻から数える）の遅いほう。Discord の
 *   429 は、Retry-After と決めた下限の長いほうで Discord の取得だけを積み直す
 * - 取得できなかったページ（404 などの応答の本文）か、解析できなかったフィードの本文から、移転の候補を探す
 */

/** 取得の途中で分かったことのうち、失敗の記録に使うもの */
export type FetchAttempt = {
  /** 公開フィードの、取得できた（解析の前の）ページ。解析に失敗したときに、移転の候補を探す */
  fetchedPage?: FetchedFeedPage;
};

/**
 * 取得で投げられた例外を記録して、取得の結果にする。記録しない例外は投げ直す
 */
export async function recordFetchError(
  platform: Pick<Platform, "db" | "fetch" | "now" | "configValues" | "jobs">,
  feed: Feed,
  error: unknown,
  fetch: { startedAt: Date; minIntervalMs: number; attempt: FetchAttempt },
): Promise<FetchFeedOutcome> {
  const { startedAt, minIntervalMs } = fetch;
  if (isStorageLimitError(error)) return storageFull(platform);
  if (
    !(
      error instanceof FetchFeedError ||
      error instanceof ParseFeedError ||
      error instanceof PageFeedFetchError
    )
  ) {
    throw error;
  }

  const errorCode =
    error instanceof FetchFeedError || error instanceof PageFeedFetchError
      ? error.code
      : "invalid_feed";
  // Retry-After は、応答を受けた時刻から数える（docs/decisions/jobs.md の 8）
  const retryAfter =
    error instanceof FetchFeedError || error instanceof PageFeedFetchError
      ? retryAfterWait(error.retryAfterMs, minIntervalMs)
      : 0;
  const failedAt = platform.now().getTime();
  const retryAt = failedAt + retryAfter;
  const discordRetryAt =
    feed.discordCursor !== null &&
    error instanceof FetchFeedError &&
    error.status === 429 &&
    error.retryAfterMs !== undefined
      ? new Date(
          failedAt +
            Math.max(FIXED_VALUES.discordRateLimitLowestSeconds.value * 1000, error.retryAfterMs),
        )
      : undefined;
  const message = `${error.name}: ${error.message}`;
  const page = error instanceof FetchFeedError ? error.notFoundPage : fetch.attempt.fetchedPage;
  const relocationCandidate = page
    ? await findFeedRelocation(page, feed.url, platform.fetch)
    : undefined;
  const retryDiscord = await recordFailedAttempt(platform.db, feed, {
    startedAt,
    minIntervalMs,
    retryAt,
    discordRetryAt:
      discordRetryAt && Number.isFinite(discordRetryAt.getTime()) ? discordRetryAt : null,
    message,
    errorCode,
    relocationCandidate,
    pageHold: error instanceof PageFeedFetchError ? error.pageHold : undefined,
  });
  if (retryDiscord) await platform.jobs.enqueue([{ type: "fetch-discord", feedId: feed.id }]);
  return { status: "failed", error: message };
}

async function recordFailedAttempt(
  db: Platform["db"],
  feed: Feed,
  input: {
    startedAt: Date;
    minIntervalMs: number;
    retryAt: number;
    discordRetryAt: Date | null;
    message: string;
    errorCode: FeedErrorCode;
    relocationCandidate: Feed["relocationCandidate"] | undefined;
    /**
     * 取り込みを保留した回。一覧のページは保留中にする集まりを持つ（docs/decisions/page-feed-discovery.md の 9）。
     * サイトマップの方式は持たない（docs/decisions/page-feed-sitemaps.md の 7）
     */
    pageHold: { pending?: Uint8Array } | undefined;
  },
): Promise<boolean> {
  const { startedAt, minIntervalMs, retryAt, message, errorCode, relocationCandidate, pageHold } =
    input;
  const rateLimited = errorCode === "rate_limited";
  const discord = feed.discordCursor !== null;
  let latest: Feed | undefined = feed;
  for (
    let retries = 0;
    latest &&
    latest.discordConnectionId === feed.discordConnectionId &&
    (discord || latest.lastFetchedAt === null || latest.lastFetchedAt < startedAt);
    retries++
  ) {
    // 先行した取得が書き込んだ場合は、その結果から間隔と状態を計算し直す。
    // 競合が続く場合は、数回で諦めてキューの再試行に任せる。
    if (retries > 3) throw new Error(`could not record fetch result for ${feed.id}`);
    const intervalMs = currentFetchInterval(latest, minIntervalMs);
    const errorCount = rateLimited ? latest.errorCount : latest.errorCount + 1;
    const failureStartedAt = rateLimited
      ? latest.failureStartedAt
      : (latest.failureStartedAt ?? startedAt);
    const fetchStalled =
      latest.fetchStalled ||
      errorCode === "gone" ||
      (!rateLimited &&
        failureStartedAt !== null &&
        startedAt.getTime() - failureStartedAt.getTime() >= FETCH_FAILURE_WINDOW_MS);
    const backoff = fetchStalled
      ? Math.max(STALLED_FETCH_INTERVAL_MS, minIntervalMs)
      : backoffInterval({ intervalMs, errorCount: Math.max(errorCount, 1), minMs: minIntervalMs });
    const discordRetryAt = fetchStalled ? null : input.discordRetryAt;
    const recorded = await recordFetchFailure(db, latest, {
      now: startedAt,
      nextFetchAt: discordRetryAt
        ? latest.nextFetchAt
        : new Date(Math.max(startedAt.getTime() + backoff, retryAt)),
      discordRetryAt,
      errorCount,
      error: message,
      errorCode,
      failureStartedAt,
      fetchStalled,
      relocationCandidate,
      pageHold,
    });
    // Discord の失敗は、取得を始めたときのカーソルと記録が変わっていない場合だけ残す。
    if (recorded || discord) return recorded && discordRetryAt !== null;
    latest = await getFeed(db, feed.id);
  }
  return false;
}
