import {
  countUnqueuedPageArticles,
  type FoundPageArticle,
  insertPageArticleCandidates,
  MAX_CANDIDATE_URL_CHARS,
} from "../db/page-article-queue";
import type { Feed, FeedErrorCode } from "../db/schema";
import { FetchPageError } from "../fetcher/fetch-page";
import { GateTicket } from "../fetcher/host-gate";
import { normalizeText } from "../fetcher/parse-feed";
import { politeFetchPage } from "../fetcher/polite-fetch";
import type { PageCard, Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { normalizeSourceUrl } from "../translation/source-url";
import { enqueuePageArticles } from "./page-articles";

/*
 * 記事の一覧のページから作るフィードの取得（docs/decisions/page-feed-discovery.md の 5、7、8、10、11）。
 * ふつうのフィードと同じ取得の仕事（fetch-feed.ts）が、一覧のページのフィードのときに呼ぶ。一覧のページを記事の
 * ページと同じ守り・同じホストへの順番・robots.txt で取り、記事のカードを見つけ、記事も待ちの行もない URL を
 * 待ちの行に入れる。取得の記録（成功と失敗）は、呼ぶ側がふつうのフィードと同じく書く。
 */

/** 一覧のページの取得の失敗。理由のコードは、取得の失敗の理由（docs/decisions/jobs.md の 10） */
export class PageFeedFetchError extends Error {
  override readonly name = "PageFeedFetchError";
  constructor(
    readonly code: FeedErrorCode,
    message: string,
    /** 429 ／ 503 の Retry-After が伝えた、待ってほしい長さ（ミリ秒） */
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export type PageFeedReadResult =
  | { status: "not-modified" }
  | {
      status: "fetched";
      /** 待ちの行に入れた数 */
      inserted: number;
      /** その回に見えた新しい URL を、すべて待ちの行に入れられたか（条件付き GET の記録を進めてよいか） */
      complete: boolean;
      etag: string | null;
      lastModified: string | null;
      /** 一覧のページの名前（`<title>`、なければ `og:site_name`。500 文字で切る） */
      title: string | null;
      /** 一覧のページの URL（リダイレクトのあと） */
      siteUrl: string;
    };

/** 一覧のページの見出しとフィードの名前を切る長さ */
const TITLE_CHARS = FIXED_VALUES.pageArticleTitleChars.value;

/**
 * 一覧のページを読み、記事も待ちの行もない URL を、上から PAGE_FEED_NEW_PER_FETCH_COUNT 件まで待ちの行に入れる。
 * 行を入れたら、そのフィードの記事のページの仕事を積む（docs/decisions/page-feeds.md の 1）。
 *
 * 行に書く前回の成功時刻は、この取得が始めに読んだフィードの前回の成功時刻（feed.lastSuccessfulFetchAt）
 *
 * @throws PageFeedFetchError 一覧のページが取れない、robots.txt で許されていない、カードがない
 */
export async function readPageFeed(
  platform: Pick<Platform, "db" | "fetch" | "now" | "jobs" | "configValues" | "pageFeed">,
  feed: Pick<Feed, "id" | "url" | "etag" | "lastModified" | "lastSuccessfulFetchAt">,
  startedAt: Date,
): Promise<PageFeedReadResult> {
  let page: Awaited<ReturnType<typeof politeFetchPage>>;
  try {
    page = await politeFetchPage(platform, feed.url, new GateTicket("background"), {
      conditional: { etag: feed.etag, lastModified: feed.lastModified },
    });
  } catch (error) {
    if (error instanceof FetchPageError) throw toFeedError(error);
    throw error;
  }
  if (page.notModified) return { status: "not-modified" };

  const found = await platform.pageFeed.findCards({
    bytes: page.bytes,
    contentType: page.contentType,
    url: page.url,
  });
  // 入れ子が深すぎるページは、上限を超えたページと同じく読まない
  if (found.tooDeep) throw new PageFeedFetchError("too_large", "the page is too deeply nested");
  const articles = toFoundArticles(found.cards);
  // カードが 0 件の回は失敗にし、待ちの行も ETag も変えない（docs/decisions/page-feed-discovery.md の 9）
  if (articles.length === 0) throw new PageFeedFetchError("no_articles", "no article cards found");

  const inserted = await insertPageArticleCandidates(platform.db, {
    feedId: feed.id,
    articles,
    foundAt: startedAt,
    previousSuccessAt: feed.lastSuccessfulFetchAt,
    limit: platform.configValues.pageFeedNewPerFetchCount,
  });
  if (inserted > 0) await enqueuePageArticles(platform, feed.id);
  const unqueued = await countUnqueuedPageArticles(platform.db, {
    feedId: feed.id,
    guids: articles.map((article) => article.guid),
  });
  return {
    status: "fetched",
    inserted,
    complete: unqueued === 0,
    etag: page.etag ?? null,
    lastModified: page.lastModified ?? null,
    title: normalizeText(found.pageTitle ?? undefined, TITLE_CHARS),
    siteUrl: page.url,
  };
}

/**
 * カードを、待ちの行に入れる形にする。記事は正規化した URL で見分け、同じ URL は先に出るものだけを残す。
 * サイトの最初のページと、長すぎる URL は入れない（docs/decisions/page-feed-discovery.md の 2、page-feeds.md の 1）
 */
function toFoundArticles(cards: readonly PageCard[]): FoundPageArticle[] {
  const seen = new Set<string>();
  const articles: FoundPageArticle[] = [];
  for (const card of cards) {
    const guid = normalizeSourceUrl(card.url);
    // 長すぎて入れない URL は、同じ記事のあとの（入れられる）URL を捨てないよう、見たものに数えない
    if (guid === null || seen.has(guid) || [...card.url].length > MAX_CANDIDATE_URL_CHARS) continue;
    seen.add(guid);
    articles.push({
      guid,
      url: card.url,
      title: normalizeText(card.title, TITLE_CHARS),
      listedAt: card.publishedAt === null ? null : new Date(card.publishedAt),
    });
  }
  return articles;
}

/**
 * 一覧のページの取得の失敗を、取得の失敗の理由にする（docs/decisions/page-feed-discovery.md の 7、11）。
 * HTML でない応答は「フィードでない」、robots.txt に届かないときは、時間切れなど今の理由のコードにする
 */
function toFeedError(error: FetchPageError): PageFeedFetchError {
  const httpStatus =
    error.detail && "httpStatus" in error.detail ? error.detail.httpStatus : undefined;
  const retryAfterMs =
    error.detail?.stage === "article_http" ? error.detail.retryAfterMs : undefined;
  const statusCode = (status: number | undefined): FeedErrorCode =>
    status === 410 ? "gone" : status === 429 ? "rate_limited" : "http_status";
  switch (error.code) {
    case "robots_disallowed":
      return new PageFeedFetchError("robots_disallowed", "the page is disallowed by robots.txt");
    case "robots_unreachable": {
      const reason = error.detail?.stage === "robots" ? error.detail.reason : undefined;
      const code: FeedErrorCode =
        reason === "timeout" || reason === "network" || reason === "blocked_url"
          ? reason
          : statusCode(httpStatus);
      return new PageFeedFetchError(code, `could not read robots.txt: ${reason ?? "unknown"}`);
    }
    case "http_status":
      return new PageFeedFetchError(statusCode(httpStatus), error.message, retryAfterMs);
    case "not_html":
      return new PageFeedFetchError("invalid_feed", error.message);
    default:
      return new PageFeedFetchError(error.code, error.message);
  }
}
