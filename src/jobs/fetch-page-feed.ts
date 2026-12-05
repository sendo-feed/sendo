import { recordCurrentFeed } from "../db/articles";
import {
  type FoundPageArticle,
  findUnqueuedPageArticles,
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
import { decidePageLayout, decodeUrlSet, encodeUrlSet, hashPageUrl } from "./page-layout";
import { reportFeedBudgetIfReached, smallestQueueRowBytes } from "./storage";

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
    /**
     * 取り込みを保留した回（page_layout_changed）。保留の回数を 1 足す。一覧のページは、保留中にする今回の集まり
     * （jobs/page-layout.ts）を pending に持つ。サイトマップの方式（docs/decisions/page-feed-sitemaps.md の 7）は持たない
     */
    readonly pageHold?: { pending?: Uint8Array },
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
      /**
       * 1 回に入れる数の上限（PAGE_FEED_NEW_PER_FETCH_COUNT）で入れなかった URL が残ったか。残った回は、次の取得を
       * 下限の間隔にする（docs/decisions/page-feed-discovery.md の 8）
       */
      leftover: boolean;
      etag: string | null;
      lastModified: string | null;
      /** 一覧のページの名前（`<title>`、なければ `og:site_name`。500 文字で切る） */
      title: string | null;
      /** 一覧のページの URL（リダイレクトのあと） */
      siteUrl: string;
      /** 書き換える基準の集まり（docs/decisions/page-feed-discovery.md の 9。jobs/page-layout.ts） */
      baseline: Uint8Array;
    };

/** 一覧のページの見出しとフィードの名前を切る長さ */
const TITLE_CHARS = FIXED_VALUES.pageArticleTitleChars.value;

/** 1 つのページから読むカードの上限。これに届いた回は、一覧を最後まで読めたとみなさない */
const MAX_CARDS = FIXED_VALUES.pageFeedCardsCount.value;

/**
 * 一覧のページを読み、記事も待ちの行もない URL を、上から PAGE_FEED_NEW_PER_FETCH_COUNT 件まで待ちの行に入れる。
 * 行を入れたら、そのフィードの記事のページの仕事を積む（docs/decisions/page-feeds.md の 1）。
 *
 * 行を入れる前に、今回見えた URL の集まりを、フィードの行の基準の集まりと保留中の集まりと比べ、ふつうに受け入れる・
 * 新しい一覧として受け入れる・保留するを決める（docs/decisions/page-feed-discovery.md の 9。jobs/page-layout.ts）。
 * 行に書く前回の成功時刻は、ふつうに受け入れた回の、前の基準の集まりになかった URL の行だけ、この取得が始めに
 * 読んだフィードの前回の成功時刻（feed.lastSuccessfulFetchAt）にし、ほかの行は空にする（5 の後半）。
 * 集まりは、行を入れたあとで呼ぶ側が取得の記録と同じ文で書く（10）。行を入れたあとで落ちても、集まりも
 * 条件付き GET の記録も変わらないので、次の取得が同じ一覧を同じように読み直し、行を重ねて入れない
 *
 * 行を入れたあと、集まりを書く前に、見えている URL の記事に「フィードに載っている」印を付け、一覧を最後まで
 * 読めた回（カードが 200 枚の上限に届いていない回）は、見えなくなった記事の印を外す（6、10。retention.md の 3）。
 * カードが 0 件の回と保留した回は、ここまで来ずに失敗になるので、印を変えない。まだ記事にしていない行は、記事に
 * したときに印が付いている（記事の行の既定）。見えなくなってから記事にした行は、次に最後まで読めた取得が外す
 *
 * @throws PageFeedFetchError 一覧のページが取れない、robots.txt で許されていない、カードがない、取り込みを
 *   保留した（page_layout_changed。pageHold に保留中にする集まりを持つ）
 */
export async function readPageFeed(
  platform: Pick<Platform, "db" | "fetch" | "now" | "jobs" | "configValues" | "pageFeed">,
  feed: Pick<
    Feed,
    | "id"
    | "url"
    | "etag"
    | "lastModified"
    | "lastSuccessfulFetchAt"
    | "pageBaseline"
    | "pagePending"
    | "pageHoldCount"
    | "pageAcceptedAt"
  >,
  startedAt: Date,
): Promise<PageFeedReadResult> {
  let page: Awaited<ReturnType<typeof politeFetchPage>>;
  try {
    page = await politeFetchPage(platform, feed.url, new GateTicket("background"), {
      conditional: { etag: feed.etag, lastModified: feed.lastModified },
    });
  } catch (error) {
    if (error instanceof FetchPageError) throw toPageFeedError(error);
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

  const hashes = await Promise.all(articles.map((article) => hashPageUrl(article.guid)));
  const baseline = decodeUrlSet(feed.pageBaseline);
  const decision = decidePageLayout(
    {
      baseline,
      pending: decodeUrlSet(feed.pagePending),
      holdCount: feed.pageHoldCount,
      acceptedAt: feed.pageAcceptedAt,
    },
    new Set(hashes),
    startedAt,
  );
  // 5 件以上あった基準の集まりと 1 件も重ならず、新しい一覧ともみなせない回は、行を入れずに保留する
  if (decision === "hold") {
    throw new PageFeedFetchError(
      "page_layout_changed",
      "the list shares no article with the last accepted list",
      undefined,
      { pending: encodeUrlSet(hashes) },
    );
  }
  // ふつうに受け入れた回は、前の基準の集まりになかった URL の行だけをベルで判定する。購読して最初の取得と、
  // 新しい一覧として受け入れた回は、どの行も判定しない
  const inBaseline = (index: number) =>
    decision === "normal" && baseline !== null && baseline.has(hashes[index] ?? "");
  const unjudged = new Set(
    articles
      .filter((_, index) => decision !== "normal" || inBaseline(index))
      .map((article) => article.guid),
  );

  const limit = platform.configValues.pageFeedNewPerFetchCount;
  const inserted = await insertPageArticleCandidates(platform.db, {
    feedId: feed.id,
    articles,
    foundAt: startedAt,
    previousSuccessAt: feed.lastSuccessfulFetchAt,
    unjudged,
    limit,
  });
  if (inserted > 0) await enqueuePageArticles(platform, feed.id);
  const unqueued = await findUnqueuedPageArticles(platform.db, {
    feedId: feed.id,
    guids: articles.map((article) => article.guid),
  });
  // 入れられなかった URL があれば、このフィードの予算に届いたかを構造化ログに出す（docs/decisions/retention.md の 8）
  if (unqueued.size > 0) {
    const rest = articles.filter((article) => unqueued.has(article.guid));
    await reportFeedBudgetIfReached(platform, { feedId: feed.id }, smallestQueueRowBytes(rest));
  }
  // 印の付け替え（決定の 6）。見えている URL は、行を入れられなかったものも含めて全部を渡す
  await recordCurrentFeed(
    platform.db,
    feed.id,
    articles.map((article) => article.guid),
    found.cards.length < MAX_CARDS,
  );
  // 基準の集まり：ふつうに受け入れた回は、見えた URL のうち、前の基準にあったものと、記事か待ちの行があるもの。
  // 上限などで入れなかった新しい URL は入れず、次の回に入れるときにベルで判定する。購読して最初の取得と、
  // 新しい一覧として受け入れた回は、見えた URL のすべて
  const nextBaseline = hashes.filter(
    (_, index) =>
      decision !== "normal" || inBaseline(index) || !unqueued.has(articles[index]?.guid ?? ""),
  );
  return {
    status: "fetched",
    inserted,
    complete: unqueued.size === 0,
    // 上限まで入れて、まだ入れていない URL が残った。上限に届かずに残ったもの（フィードごとの行の上限や保存容量で
    // 入らなかったもの）は、すぐに取り直しても入らないので、下限の間隔にはしない
    leftover: inserted >= limit && unqueued.size > 0,
    baseline: encodeUrlSet(nextBaseline),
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
 * HTML でない応答は「フィードでない」、robots.txt に届かないときは、時間切れなど今の理由のコードにする。サイトマップの
 * ファイルが一時的に取れなかったとき（429、5xx、接続できない、robots.txt に届かない）も、同じコードにする
 * （docs/decisions/page-feed-sitemaps.md の 4）
 */
export function toPageFeedError(error: FetchPageError): PageFeedFetchError {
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
    // 一覧のページの取得は PDF を受けないので、PDF の試みの上限（pdf_limit）は起きない
    case "pdf_limit":
      return new PageFeedFetchError("invalid_feed", error.message);
    default:
      return new PageFeedFetchError(error.code, error.message);
  }
}
