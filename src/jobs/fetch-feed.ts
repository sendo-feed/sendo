import { insertArticleCategories } from "../db/article-categories";
import {
  type ArticleInput,
  estimateArticleBytes,
  insertArticles,
  recordCurrentFeed,
} from "../db/articles";
import {
  clearUsedContentNotes,
  findExistingGuids,
  MAX_CONTENT_BYTES,
  noteContentKeys,
  reserveContents,
} from "../db/content";
import { getFeed, recordFeedIcon, recordFetchFailure, recordFetchSuccess } from "../db/feeds";
import { deliverNewArticles } from "../db/inbox";
import type { Feed, FeedErrorCode } from "../db/schema";
import { isStorageLimitError, readStorageUsage } from "../db/storage";
import { findFeedRelocation, MAX_FEED_LINK_PAGE_BYTES } from "../fetcher/discover";
import { type FetchedFeedPage, FetchFeedError, fetchFeed } from "../fetcher/fetch-feed";
import { findFeedIcon, ICON_CHECK_INTERVAL_MS } from "../fetcher/find-icon";
import { GateTicket } from "../fetcher/host-gate";
import {
  htmlToText,
  MAX_ITEMS,
  type ParsedItem,
  ParseFeedError,
  parseFeed,
} from "../fetcher/parse-feed";
import { speakerdeckSlidePageUrl } from "../fetcher/speakerdeck";
import { fetchSpeakerdeckThumbnail } from "../fetcher/speakerdeck-cover";
import { youtubeVideoId } from "../fetcher/youtube";
import { fetchYoutubeOembed } from "../fetcher/youtube-oembed";
import { hasMarkupBeyondText, sanitizeHtml } from "../lib/sanitize-html";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import {
  fetchIntervalMs,
  pageFeedFetchIntervalMs,
  storageLimitBytes,
} from "../platform/resolve-config-values";
import { enqueueArticleAnalyses } from "./article-analyses";
import { enqueueArticleLanguages } from "./article-languages";
import { enqueueArticleSearch } from "./article-search";
import { notifyBells } from "./bell-notifications";
import { runFetchDiscord } from "./fetch-discord";
import {
  backoffInterval,
  currentFetchInterval,
  FETCH_FAILURE_WINDOW_MS,
  retryAfterWait,
  STALLED_FETCH_INTERVAL_MS,
} from "./fetch-interval";
import { PageFeedFetchError, readPageFeed } from "./fetch-page-feed";
import { readSitemapFeed } from "./fetch-sitemap-feed";
import { nextFetchInterval } from "./fetch-slots";
import { canStoreArticles, measureExistingContents, storageFull, storageRefused } from "./storage";
import { enqueueQueuedJudges } from "./tag-judging";

/*
 * 取得の間隔は、フィードごとに記事の出るペースから決める。設定の間隔（platform.configValues.fetchIntervalMinutes）は、
 * その下限（docs/decisions/jobs.md の 6、7。決め方は fetch-interval.ts）。記事の一覧のページから作るフィードは、
 * 設定の間隔と PAGE_FEED_FETCH_INTERVAL_MINUTES の長いほう（pageFeedFetchIntervalMs）が下限で、下限が 1 日を
 * 超えれば上限もそろう（docs/decisions/page-feed-discovery.md の 8）。
 */

/** 置く本文の大きさの上限。ページから抜いた本文と同じ（db/content.ts） */
export { MAX_CONTENT_BYTES } from "../db/content";
export { ICON_CHECK_INTERVAL_MS };

export type FetchFeedOutcome =
  | { status: "fetched"; inserted: number }
  | { status: "not-modified" }
  | { status: "failed"; error: string }
  | { status: "deferred" }
  | { status: "missing" }
  | { status: "storage-full" }
  /** そのフィードの予算（docs/decisions/retention.md の 8）で一部を取り込めなかった。ほかのフィードは取り込める */
  | { status: "feed-storage-full" };

/**
 * フィードを1つ取得して、新しい記事を保存する。あわせて、古い記事を片付ける
 * （docs/decisions/retention.md の 4）。
 *
 * フィードの側の問題（取得できない、形式が壊れている）は、フィードに記録して
 * 間隔を延ばし、正常に終わらせる。キューのやり直しに回すのは、DB の失敗など
 * こちら側の予期しない例外だけにする。
 */
export async function runFetchFeed(
  platform: Pick<
    Platform,
    | "db"
    | "content"
    | "fetch"
    | "now"
    | "configValues"
    | "jobs"
    | "discord"
    | "syncUpdates"
    | "push"
    | "pageFeed"
  >,
  feedId: string,
  jobType?: "fetch-feed" | "fetch-discord",
): Promise<FetchFeedOutcome> {
  const { db } = platform;
  const feed = await getFeed(db, feedId);
  if (!feed || (feed.discordCursor !== null && feed.discordConnectionId === null))
    return { status: "missing" };
  // 記事の一覧のページから作るフィードは、下限を PAGE_FEED_FETCH_INTERVAL_MINUTES との長いほうにする。失敗したときに
  // 延ばす間隔と Retry-After の上限も、同じ下限から決める（docs/decisions/page-feed-discovery.md の 8）
  const minIntervalMs =
    feed.pageKey !== null
      ? pageFeedFetchIntervalMs(platform.configValues)
      : fetchIntervalMs(platform.configValues);
  if (jobType === "fetch-discord" && feed.discordCursor === null) return { status: "missing" };
  // 更新前にキューへ積まれた Discord の取得も、今の直列化を通す。
  if (jobType === "fetch-feed" && feed.discordCursor !== null) {
    await platform.jobs.enqueue([{ type: "fetch-discord", feedId }]);
    return { status: "deferred" };
  }

  const startedAt = platform.now();
  await measureExistingContents(platform);
  const canStore = await canStoreArticles(platform);

  let fetchedPage: FetchedFeedPage | undefined;
  try {
    if (feed.discordCursor !== null)
      return await runFetchDiscord(platform, feed, startedAt, canStore);
    if (feed.pageKey !== null) return await runFetchPageFeed(platform, feed, startedAt, canStore);

    const result = await fetchFeed(feed.url, {
      fetch: platform.fetch,
      etag: feed.etag,
      lastModified: feed.lastModified,
      now: startedAt,
      notFoundPageBytes: MAX_FEED_LINK_PAGE_BYTES,
    });

    if (result.status === "not-modified") {
      // 前回の取得が、受信箱に配る途中で落ちていた場合に備えて、配り直しを試みる
      await deliverNewArticles(db, { feedId: feed.id }, platform.syncUpdates.notify);
      // 今の版の埋め込みのある記事が受信箱に入れば、判定待ちに積まれている（docs/decisions/auto-tagging.md の 5）
      await enqueueQueuedJudges(platform, { feedId: feed.id });
      // 新しい記事がなくても、時間がたった分だけペースは落ちているので、間隔を決め直す
      const nextIntervalMs = await nextFetchInterval(db, {
        feedId: feed.id,
        now: startedAt,
        minMs: minIntervalMs,
        feedCreatedAt: feed.createdAt,
      });
      const recorded = await recordFetchSuccess(db, feed.id, {
        now: startedAt,
        nextFetchAt: new Date(startedAt.getTime() + nextIntervalMs),
        fetchIntervalMs: nextIntervalMs,
      });
      if (recorded) {
        // フィードの中身は読んでいないので、サイトからアイコンを探す
        await refreshIcon(
          platform,
          recorded,
          { siteUrl: recorded.siteUrl, feedIconUrl: null },
          startedAt,
        );
      }
      return { status: "not-modified" };
    }

    fetchedPage = result;
    const parsed = parseFeed(result.body, result.url);
    const rows = await Promise.all(parsed.items.map((item) => toArticle(feed.id, item, startedAt)));
    // 上限の件数で打ち切った回は、見えなかった記事の印を外さない
    await recordCurrentFeed(
      db,
      feed.id,
      rows.map((row) => row.guid),
      parsed.items.length < MAX_ITEMS,
    );
    if (!canStore) {
      // 前回の取り込みが配布の前で落ちていても、確保済みの受信箱の容量で配り切れる。
      await deliverNewArticles(db, { feedId: feed.id }, platform.syncUpdates.notify);
      // 今の版の埋め込みのある記事が受信箱に入れば、判定待ちに積まれている（docs/decisions/auto-tagging.md の 5）
      await enqueueQueuedJudges(platform, { feedId: feed.id });
      await platform.jobs.enqueue([{ type: "clean-up" }]);
      return { status: "storage-full" };
    }
    // YouTube の動画の新しい記事に、oEmbed のサムネイルと作者を付ける（docs/decisions/content.md の 26）。
    // 記事の本体の一部なので、記事の行（と本文の見積もり）を作る前に付ける
    await attachYoutubeOembeds(platform, feed.id, rows);
    // Speaker Deck のスライドの新しい記事に、スライドのページの og:image のサムネイルを付ける
    // （docs/decisions/content.md の 35）。上限は YouTube とは別に数える
    await attachSpeakerdeckThumbnails(platform, feed.id, rows);
    // 新しい記事の本文を、記事の行を入れる前に置く（docs/decisions/content.md の 4）
    const storedContents = await storeContents(platform, {
      feedId: feed.id,
      feedUrl: result.url,
      items: parsed.items,
      rows,
    });
    const insertedArticles = await insertArticles(
      db,
      rows.filter((row) => !storedContents.deferredIds.has(row.id)),
    );
    const insertedIds = new Set(insertedArticles.map((article) => article.id));
    // 入れた記事のフィードのカテゴリを、ページを抜く仕事と解析の仕事を積む前に入れる
    // （docs/decisions/article-analysis.md の 8）。受信箱に配る前に入れ、読者が開いて抜き取りと解析が
    // 先に走る隙間を小さくする。ここで落ちると、その記事のカテゴリは欠ける（受け入れる）。配りは次の
    // 取得でやり直し、この回の記事のベルの判定は欠ける（docs/decisions/notifications.md の 8 と同じ扱い）
    await insertArticleCategories(
      db,
      rows.flatMap((row, index) =>
        insertedIds.has(row.id)
          ? [{ articleId: row.id, categories: parsed.items[index]?.categories ?? [] }]
          : [],
      ),
    );
    // 行に入った名前の書き留めを消す。入らなかった名前は残り、1 日 1 回の片付けが本文を消す
    await clearUsedContentNotes(db, storedContents.keys);
    // 購読している人の受信箱に配る。記事を入れ終えてから配り、配り終えてから取得済みとして記録する
    await deliverNewArticles(db, { feedId: feed.id }, platform.syncUpdates.notify);
    // 今の版の埋め込みのある記事が受信箱に入れば、判定待ちに積まれている（docs/decisions/auto-tagging.md の 5）
    await enqueueQueuedJudges(platform, { feedId: feed.id });
    // この回に行を入れた記事を、ベルで判定する（docs/decisions/notifications.md の 8）。失敗しても、
    // 取得は失敗にしない
    await notifyBells(platform, {
      previousSuccessAt: feed.lastSuccessfulFetchAt,
      articles: rows.flatMap((row, index) => {
        if (!insertedIds.has(row.id)) return [];
        const item = parsed.items[index];
        // 置いたかどうかによらず、フィードの HTML を、置く本文と同じ基準（storeContents）で
        // サニタイズして判定する
        const html = item?.contentHtml;
        return [
          {
            id: row.id,
            publishedAt: row.publishedAt,
            dated: item?.publishedAt != null,
            title: row.title ?? null,
            summary: row.summary ?? null,
            body: html ? { html, baseUrl: row.url ?? result.url } : null,
          },
        ];
      }),
    });
    // 新しい記事ごとに、ページから本文を抜く仕事を積む（docs/decisions/content.md の 10）。ここで落ちて積めなくても、読者が開いたときに抜く
    await enqueuePageContents(platform, insertedArticles);
    // 新しい記事の言語の判定も積む（docs/decisions/jobs.md の 13）。積めなければ定期実行が拾う
    await enqueueArticleLanguages(
      platform,
      insertedArticles.map((article) => article.id),
    );
    // ページから抜かない記事（http ／ https の URL のない記事）は、取り込んだときに解析を積む
    // （docs/decisions/article-analysis.md の 1）。ほかの記事は、ページを抜き終えてから積む
    await enqueueArticleAnalyses(
      platform,
      insertedArticles.filter((article) => article.url === null).map((article) => article.id),
    );
    // 新しい記事は、行を入れた文の中で索引の待ちに入っている。索引の仕事を積む
    // （docs/decisions/article-search.md の 3）。積めなければ定期実行が拾う
    if (insertedArticles.length > 0) await enqueueArticleSearch(platform);

    // フィードに今載っているかは、解析できたときだけ記録する。打ち切った場合は、
    // 見えなかった記事を「外れた」と扱わない（MAX_ITEMS 件での打ち切りも含む）。
    const existing =
      insertedArticles.length === rows.length
        ? null
        : await findExistingGuids(db, {
            feedId: feed.id,
            guids: rows.map((row) => row.guid),
          });
    if (existing !== null && existing.size < new Set(rows.map((row) => row.guid)).size) {
      // 全体の上限か、このフィードの予算で断られた。ETag と配信元の更新時刻を進めず、次の取得で残りを試す
      // （docs/decisions/retention.md の 4、8）。予算で断られたなら、全体の片付けは起こさない
      return storageRefused(platform, feed, { startedAt, minIntervalMs });
    }
    const usage = await readStorageUsage(db);
    if (
      usage.bytes >=
      storageLimitBytes(platform.configValues) * FIXED_VALUES.storageReclaimStartRatio.value
    ) {
      await platform.jobs.enqueue([{ type: "clean-up" }]);
    }

    // 今回入った記事も含めて、間隔を決め直す
    const nextIntervalMs = await nextFetchInterval(db, {
      feedId: feed.id,
      now: startedAt,
      minMs: minIntervalMs,
      feedCreatedAt: feed.createdAt,
    });
    // 記事を入れ終えてから、取得済みとして記録する。途中で落ちても、次の取得でやり直せる
    const recorded = await recordFetchSuccess(db, feed.id, {
      now: startedAt,
      nextFetchAt: new Date(startedAt.getTime() + nextIntervalMs),
      fetchIntervalMs: nextIntervalMs,
      etag: result.etag,
      lastModified: result.lastModified,
      title: parsed.title,
      siteUrl: parsed.siteUrl,
    });
    // フィードの名前やサイトの URL が変わると、購読の変更番号はトリガーが進める
    // （migrations/0003_received_seq_and_feed_trigger.sql。同期でクライアントに伝わる）
    if (recorded) {
      await refreshIcon(
        platform,
        recorded,
        { siteUrl: parsed.siteUrl, feedIconUrl: parsed.iconUrl },
        startedAt,
      );
    }
    return { status: "fetched", inserted: insertedArticles.length };
  } catch (error) {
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
    const page = error instanceof FetchFeedError ? error.notFoundPage : fetchedPage;
    const relocationCandidate = page
      ? await findFeedRelocation(page, feed.url, platform.fetch)
      : undefined;
    const retryDiscord = await recordFailedAttempt(db, feed, {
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
}

/**
 * 記事の一覧のページから作るフィードを取得する（docs/decisions/page-feed-discovery.md の 5、7、8、10）。一覧の
 * ページを読んで待ちの行を入れ（jobs/fetch-page-feed.ts）、ふつうのフィードと同じく取得の記録を書く。条件付き
 * GET の ETag と Last-Modified は、その回に見えた新しい URL をすべて行に入れられたときだけ進める。記事は、記事の
 * ページの仕事（jobs/page-articles.ts）が作って受信箱に配る。失敗は PageFeedFetchError で投げ、呼ぶ側が
 * ふつうのフィードと同じく記録する
 */
async function runFetchPageFeed(
  platform: Parameters<typeof runFetchFeed>[0],
  feed: Feed,
  startedAt: Date,
  canStore: boolean,
): Promise<FetchFeedOutcome> {
  const { db } = platform;
  const minIntervalMs = pageFeedFetchIntervalMs(platform.configValues);
  // 保存容量が上限に届いているときは、行を入れない（docs/decisions/page-feeds.md の 1）
  if (!canStore) {
    await platform.jobs.enqueue([{ type: "clean-up" }]);
    return { status: "storage-full" };
  }
  // サイトマップの方式のフィードも、保存容量が上限のときは何も入れない（docs/decisions/page-feed-sitemaps.md の 5）
  if (feed.sitemapPrefixes !== null) return runFetchSitemapFeed(platform, feed, startedAt);
  const result = await readPageFeed(platform, feed, startedAt);
  // 間隔は記事と待ちの行の見つけた時刻のペースと枠から、一覧のページの下限で決める。1 回に入れる数の上限で
  // 入れなかった URL が残った回は、次の取得を下限の間隔にする（docs/decisions/page-feed-discovery.md の 8）
  const nextIntervalMs =
    result.status === "fetched" && result.leftover
      ? minIntervalMs
      : await nextFetchInterval(db, {
          feedId: feed.id,
          now: startedAt,
          minMs: minIntervalMs,
          feedCreatedAt: feed.createdAt,
          pageFeed: true,
        });
  const recorded = await recordFetchSuccess(db, feed.id, {
    now: startedAt,
    nextFetchAt: new Date(startedAt.getTime() + nextIntervalMs),
    fetchIntervalMs: nextIntervalMs,
    ...(result.status === "fetched" && {
      // 入れられなかった URL があった回は、次の取得で同じ一覧を読み直せるよう、条件付き GET の記録を進めない
      ...(result.complete && { etag: result.etag, lastModified: result.lastModified }),
      title: result.title,
      siteUrl: result.siteUrl,
    }),
    // 一覧を受け入れた。基準の集まりは、ここで取得の記録と同じ文で書く（docs/decisions/page-feed-discovery.md
    // の 9、10）。条件付き GET の記録は受け入れた一覧のものだけなので、304 は前に受け入れた一覧のまま
    // （基準の集まりは変えず、保留を消す）
    pageLayout: result.status === "fetched" ? { baseline: result.baseline } : {},
  });
  if (recorded) {
    await refreshIcon(
      platform,
      recorded,
      { siteUrl: recorded.siteUrl ?? feed.url, feedIconUrl: null },
      startedAt,
    );
  }
  if (result.status === "not-modified") return { status: "not-modified" };
  const usage = await readStorageUsage(db);
  if (
    usage.bytes >=
    storageLimitBytes(platform.configValues) * FIXED_VALUES.storageReclaimStartRatio.value
  ) {
    await platform.jobs.enqueue([{ type: "clean-up" }]);
  }
  return { status: "fetched", inserted: result.inserted };
}

/**
 * サイトマップの方式のフィードを取得する（docs/decisions/page-feed-sitemaps.md の 4〜7、12）。サイトマップを読んで
 * 待ちの行と見た記録を入れ（jobs/fetch-sitemap-feed.ts）、ふつうのフィードと同じく取得の記録を書く。基準を作った回は、
 * 取得の記録と同じ文で基準の印を書く。間隔は一覧のページのフィードと同じく決め、1 回に入れる数の上限で入れなかった
 * 候補が残った回は、次の取得を下限の間隔にする。条件付き GET の記録（決定の 8）と今のサイトマップの件数（決定の
 * 15）も、その回の処理をすべて書き終えたあとで、取得の記録と同じ文で書く。覚えたファイルがすべて 304 の回は、
 * 取得の成功だけを記録し、保留の回数と受け入れている途中の印を変えない。失敗は PageFeedFetchError で投げ、呼ぶ側がふつうのフィードと同じく記録する
 */
async function runFetchSitemapFeed(
  platform: Parameters<typeof runFetchFeed>[0],
  feed: Feed,
  startedAt: Date,
): Promise<FetchFeedOutcome> {
  const { db } = platform;
  const minIntervalMs = pageFeedFetchIntervalMs(platform.configValues);
  const result = await readSitemapFeed(platform, feed, startedAt);
  // 全体の上限か、このフィードの予算で書けなかった（docs/decisions/retention.md の 4、8）
  if (result.status === "storage-full") {
    return storageRefused(platform, feed, { startedAt, minIntervalMs, pageFeed: true });
  }
  const nextIntervalMs =
    result.status === "fetched" && result.leftover
      ? minIntervalMs
      : await nextFetchInterval(db, {
          feedId: feed.id,
          now: startedAt,
          minMs: minIntervalMs,
          feedCreatedAt: feed.createdAt,
          pageFeed: true,
        });
  const recorded = await recordFetchSuccess(db, feed.id, {
    now: startedAt,
    nextFetchAt: new Date(startedAt.getTime() + nextIntervalMs),
    fetchIntervalMs: nextIntervalMs,
    // 保留にならなかった成功の回なので、保留の回数を 0 に戻し、受け入れている途中の印を消す（決定の 7）。受け入れる
    // 回は、新しい記事の候補をすべて見た記録に書けたときだけここに来る。全部 304 の回は、何も変えない（決定の 8）
    ...(result.status === "fetched" && {
      sitemap: {
        baseline: result.baseline,
        validators: result.validators,
        urlCount: result.urlCount,
      },
    }),
  });
  if (recorded) {
    await refreshIcon(
      platform,
      recorded,
      { siteUrl: recorded.siteUrl ?? feed.url, feedIconUrl: null },
      startedAt,
    );
  }
  if (result.status === "not-modified") return { status: "not-modified" };
  const usage = await readStorageUsage(db);
  if (
    usage.bytes >=
    storageLimitBytes(platform.configValues) * FIXED_VALUES.storageReclaimStartRatio.value
  ) {
    await platform.jobs.enqueue([{ type: "clean-up" }]);
  }
  return { status: "fetched", inserted: result.inserted };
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

/**
 * フィードのアイコンを、30 日に 1 回探して記録する（docs/decisions/images.md の 8）。
 *
 * 取得の結果を記録したあとに呼ぶ。探すのに失敗しても（取得できない、時間切れなど）、フィードの
 * 取得は失敗にしない。記録の前に落ちたら、次の取得でもう一度探す
 */
async function refreshIcon(
  platform: Pick<Platform, "db" | "fetch">,
  feed: Pick<Feed, "id" | "iconUrl" | "iconCheckedAt">,
  found: { siteUrl: string | null; feedIconUrl: string | null },
  now: Date,
): Promise<void> {
  const checkedAt = feed.iconCheckedAt?.getTime();
  if (checkedAt !== undefined && now.getTime() - checkedAt < ICON_CHECK_INTERVAL_MS) return;

  let iconUrl: string | null;
  try {
    iconUrl = await findFeedIcon({
      fetch: platform.fetch,
      feedIconUrl: found.feedIconUrl,
      siteUrl: found.siteUrl,
      currentIconUrl: feed.iconUrl,
    });
  } catch (error) {
    // 外から来た中身の扱いで起きた例外。アイコンは今のままにして、次の時期にもう一度探す
    console.warn("failed to look for the feed icon", { feedId: feed.id, error });
    iconUrl = feed.iconUrl;
  }
  await recordFeedIcon(platform.db, feed.id, { iconUrl, now });
}

/**
 * 新しい記事の、フィードに入っていた本文をサニタイズして置き場に置き、置いた名前を rows に入れる
 * （docs/decisions/content.md の 1、2、4）。
 *
 * - 要約と同じ中身の本文（文字が要約と同じで、画像・リンク・コード・表などを含まない）は
 *   置かない。サニタイズしたあとで MAX_CONTENT_BYTES を超える本文も置かない
 * - 置く前に名前を書き留める。名前は乱数で、二度使わない。落ちてやり直すと、新しい名前で置き直し、
 *   前の本文は、書き留めから片付けられる
 * - すでにある記事かどうかは、置く手間を省くために読むだけ。読んだあとで別の取得が同じ記事を
 *   入れても、こちらの行が入らず、置いた本文が片付けられるだけ
 *
 * @returns 置いた本文の名前と、容量不足で記事ごと再試行する ID
 */
async function storeContents(
  platform: Pick<Platform, "db" | "content" | "configValues">,
  input: { feedId: string; feedUrl: string; items: ParsedItem[]; rows: ArticleInput[] },
): Promise<{ keys: string[]; deferredIds: Set<string> }> {
  const { db } = platform;
  const withContent = input.rows.flatMap((row, index) => {
    const html = input.items[index]?.contentHtml;
    return html ? [{ row, html }] : [];
  });
  if (withContent.length === 0) return { keys: [], deferredIds: new Set() };

  const existing = await findExistingGuids(db, {
    feedId: input.feedId,
    guids: withContent.map(({ row }) => row.guid),
  });
  const encoder = new TextEncoder();
  const contents: { row: ArticleInput; key: string; html: string }[] = [];
  // サニタイズは CPU を使うので、見るのも上限の数までにする
  for (const { row, html } of withContent
    .filter(({ row }) => !existing.has(row.guid))
    .slice(0, platform.configValues.feedContentPerJobCount)) {
    const sanitized = sanitizeHtml(html, row.url ?? input.feedUrl);
    // 要約と同じ中身なら置かない。保存する要約そのものと比べる。要約は別の欄（RSS の description
    // など）から採ることがあるので、短い本文でも、要約と違えば置く。要約に収まらなかった本文は、
    // 要約が切り詰められているので、同じにならない
    const text = htmlToText(sanitized, Number.POSITIVE_INFINITY) ?? "";
    if (text === (row.summary ?? "") && !hasMarkupBeyondText(sanitized)) continue;
    if (encoder.encode(sanitized).length > MAX_CONTENT_BYTES) continue;
    contents.push({ row, key: newContentKey(), html: sanitized });
  }
  if (contents.length === 0) return { keys: [], deferredIds: new Set() };

  const keys = contents.map(({ key }) => key);
  await noteContentKeys(db, keys);
  const reserved = await reserveContents(
    db,
    contents.map(({ key, html, row }) => ({
      key,
      bytes: encoder.encode(html).length,
      articleBytes: estimateArticleBytes({ ...row, contentKey: key }),
      feedId: row.feedId,
      articleId: row.id,
    })),
  );
  const stored = contents.filter(({ key }) => reserved.has(key));
  await Promise.all(stored.map(({ key, html }) => platform.content.put(key, html)));
  for (const { row, key } of stored) row.contentKey = key;
  return {
    keys: stored.map(({ key }) => key),
    deferredIds: new Set(contents.filter(({ key }) => !reserved.has(key)).map(({ row }) => row.id)),
  };
}

/**
 * 新しく入る記事（同じ guid の記事がまだない）のうち、記事の URL が YouTube の動画で、フィードからサムネイルが
 * 採れなかったものに、oEmbed の thumbnail_url と、フィードにない作者（author_name）を付ける（docs/decisions/content.md
 * の 26）。フィードに並んだ順に、1 回の取得で 10 件まで（取れなかった記事も数える）、同じホストへの順番待ちを含めて
 * 30 秒まで（最初の 1 件を始めた時点から）。30 秒になったら順番待ちから抜け、走っている取得も中断する。上限を
 * 超えた記事と取れなかった記事は、サムネイルなしで入れる（取得の仕事は失敗にしない）。
 *
 * すでにある記事かどうかは、取りにいく手間を省くために読むだけ。読んだあとで別の取得が同じ記事を入れても、
 * こちらの行が入らないだけ
 */
async function attachYoutubeOembeds(
  platform: Pick<Platform, "db" | "fetch" | "now">,
  feedId: string,
  rows: ArticleInput[],
): Promise<void> {
  const videos = rows.flatMap((row) => {
    if (row.thumbnailUrl) return [];
    const videoId = youtubeVideoId(row.url);
    return videoId === null ? [] : [{ row, videoId }];
  });
  if (videos.length === 0) return;
  const existing = await findExistingGuids(platform.db, {
    feedId,
    guids: videos.map(({ row }) => row.guid),
  });
  const targets = videos
    .filter(({ row }) => !existing.has(row.guid))
    .slice(0, FIXED_VALUES.youtubeOembedPerFetchCount.value);
  if (targets.length === 0) return;
  const deadline = AbortSignal.timeout(FIXED_VALUES.youtubeOembedPerFetchSeconds.value * 1000);
  const ticket = new GateTicket("background");
  for (const { row, videoId } of targets) {
    if (deadline.aborted) break;
    const result = await fetchYoutubeOembed(platform, videoId, ticket, { signal: deadline });
    if (!result.ok) {
      console.warn("could not fetch the youtube oembed of an article", {
        feedId,
        videoId,
        code: result.code,
        httpStatus: result.httpStatus,
      });
      continue;
    }
    row.thumbnailUrl = result.oembed.thumbnailUrl;
    row.author = row.author ?? result.oembed.authorName;
  }
}

/**
 * 新しく入る記事（同じ guid の記事がまだない）のうち、記事の URL が Speaker Deck のスライドのページで、フィードから
 * サムネイルが採れなかったものに、そのページの og:image のサムネイルを付ける（docs/decisions/content.md の 35）。
 * 記事のページと同じ守り・同じホストへの順番・robots.txt で取る。フィードに並んだ順に、1 回の取得で 10 件まで
 * （取れなかった記事も数える）、同じホストへの順番待ちを含めて 30 秒まで（最初の 1 件を始めた時点から）。30 秒に
 * なったら順番待ちから抜け、走っている取得も中断する。上限を超えた記事と取れなかった記事は、サムネイルなしで入れる
 * （取得の仕事は失敗にしない）。作者と要約は変えない。
 *
 * すでにある記事かどうかは、取りにいく手間を省くために読むだけ（attachYoutubeOembeds と同じ）
 */
async function attachSpeakerdeckThumbnails(
  platform: Pick<Platform, "db" | "fetch" | "now">,
  feedId: string,
  rows: ArticleInput[],
): Promise<void> {
  const slides = rows.flatMap((row) => {
    if (row.thumbnailUrl) return [];
    const pageUrl = speakerdeckSlidePageUrl(row.url);
    return pageUrl === null ? [] : [{ row, pageUrl }];
  });
  if (slides.length === 0) return;
  const existing = await findExistingGuids(platform.db, {
    feedId,
    guids: slides.map(({ row }) => row.guid),
  });
  const targets = slides
    .filter(({ row }) => !existing.has(row.guid))
    .slice(0, FIXED_VALUES.speakerdeckPagePerFetchCount.value);
  if (targets.length === 0) return;
  const deadline = AbortSignal.timeout(FIXED_VALUES.speakerdeckPagePerFetchSeconds.value * 1000);
  const ticket = new GateTicket("background");
  for (const { row, pageUrl } of targets) {
    if (deadline.aborted) break;
    row.thumbnailUrl = await fetchSpeakerdeckThumbnail(platform, pageUrl, ticket, {
      signal: deadline,
      detail: { feedId, pageUrl },
    });
  }
}

/** 本文の置き場の名前。置くたびに乱数で決める */
function newContentKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `feed/${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** 新しく入った記事のうち、URL のあるものに、ページから本文を抜く仕事を積む */
async function enqueuePageContents(
  platform: Pick<Platform, "jobs">,
  inserted: readonly { id: string; url: string | null }[],
): Promise<void> {
  const jobs = inserted
    .filter((article) => article.url !== null)
    .map((article) => ({ type: "extract-page" as const, articleId: article.id }));
  if (jobs.length > 0) await platform.jobs.enqueue(jobs);
}

/**
 * 取り込む記事にする。createdAt は入れず、INSERT するときに DB の時計で決める
 * （取得を始めた時刻を入れると、取得中に開いた一覧の「まとめて既読」で、一覧に
 * 出ていなかった記事まで既読になる）。
 */
async function toArticle(feedId: string, item: ParsedItem, fetchedAt: Date): Promise<ArticleInput> {
  return {
    id: crypto.randomUUID(),
    feedId,
    guid: item.id ?? item.url ?? (await contentHash(item)),
    url: item.url,
    title: item.title,
    summary: item.summary,
    author: item.author,
    thumbnailUrl: item.thumbnailUrl,
    publishedAt: item.publishedAt ?? fetchedAt,
    // 日付がなく取り込んだ時刻を入れたものは、時刻が分からないものとして扱う
    publishedTimeKnown: item.publishedAt !== null && item.publishedTimeKnown,
  };
}

/** ID も URL もない記事は、中身のハッシュで見分ける */
async function contentHash(item: ParsedItem): Promise<string> {
  const source = JSON.stringify([item.title, item.summary, item.publishedAt?.toISOString()]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `sha256:${hex}`;
}
