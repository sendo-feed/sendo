import { DiscoverError, discoverFeed } from "../fetcher/discover";
import { FetchPageError } from "../fetcher/fetch-page";
import { GateTicket } from "../fetcher/host-gate";
import { politeFetchPage } from "../fetcher/polite-fetch";
import { toFetchableUrl } from "../fetcher/url-guard";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { normalizeSourceUrl } from "../translation/source-url";

/*
 * 購読する前のプレビュー（docs/decisions/page-feed-discovery.md の 12）。REST API と MCP で同じものを使う。
 * URL からふつうのフィードが見つかればそれを返し、見つからなければ、そのページを記事の一覧のページとして
 * 読み、見つけた記事を返す。状態は変えず、結果をあとで使い回さない。
 */

/** 一覧のページで見つけた記事 */
export type PreviewArticle = {
  /** 記事の URL（見つけたまま） */
  url: string;
  /** カードの見出し。見つからなければ null */
  title: string | null;
  /** カードの日付。なければ null */
  publishedAt: Date | null;
  /** 一覧のページと別のホストの記事か（先頭の `www.` の有無は同じとみなす） */
  otherHost: boolean;
};

export type SubscriptionPreview =
  | { kind: "feed"; feed: { url: string; title: string | null } }
  | {
      kind: "page";
      page: {
        /** 一覧のページの URL（リダイレクトのあと） */
        url: string;
        /** 一覧のページの名前（`<title>`、なければ `og:site_name`） */
        title: string | null;
        articles: PreviewArticle[];
      };
    };

/** プレビューの失敗の理由（決定の 11、12） */
export type PreviewErrorCode =
  | "fetch_failed"
  | "robots_disallowed"
  | "no_articles"
  | "preview_busy";

export class PreviewError extends Error {
  override readonly name = "PreviewError";
  constructor(
    readonly code: PreviewErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * URL を購読したときに何が入るかを返す。
 * @throws UrlNotAllowedError 取得してはいけない URL（fetcher/url-guard.ts）
 * @throws PreviewError フィードも記事も見つからない、取れない、robots.txt で許されていない
 */
export async function previewSubscription(
  platform: Pick<Platform, "fetch" | "now" | "pageFeed">,
  input: { url: string },
): Promise<SubscriptionPreview> {
  const url = toFetchableUrl(input.url);
  return withPreviewSlot(async () => {
    try {
      const feed = await discoverFeed(url, { fetch: platform.fetch });
      return { kind: "feed", feed: { url: feed.url, title: feed.title } };
    } catch (error) {
      if (!(error instanceof DiscoverError)) throw error;
      if (error.code !== "feed_not_found") throw new PreviewError("fetch_failed", error.message);
    }
    return { kind: "page", page: await previewListPage(platform, url) };
  });
}

/**
 * 購読の手続きで、ふつうのフィードが見つからなかった URL を、プレビューと同じく記事の一覧のページとして取り直して
 * 読む（docs/decisions/page-feed-discovery.md の 12）。同時に進めるプレビューの数に、この読み取りも数える
 * @throws PreviewError 記事が見つからない、取れない、robots.txt で許されていない
 */
export function readListPage(
  platform: Pick<Platform, "fetch" | "now" | "pageFeed">,
  url: URL,
): Promise<ListPage> {
  return withPreviewSlot(() => previewListPage(platform, url));
}

/** 一覧のページとして読んだ結果 */
export type ListPage = Extract<SubscriptionPreview, { kind: "page" }>["page"];

/**
 * 取ったページはプレビューが終わるまで手元に残るので、同時に進めるプレビューの数に上限を置く。
 * 上限を超えた頼みは、取りにいく前に断る（あとで試せる）
 */
async function withPreviewSlot<T>(task: () => Promise<T>): Promise<T> {
  if (previewsInFlight >= MAX_PREVIEWS_IN_FLIGHT) {
    throw new PreviewError("preview_busy", "too many previews are in progress; try again later");
  }
  previewsInFlight += 1;
  try {
    return await task();
  } finally {
    previewsInFlight -= 1;
  }
}

/**
 * 同時に進めるプレビューの数。1 つのプレビューは、取ったページ（3MB まで）をカードを読み終えるまで
 * 持つので、手元に置くページの量をこの数の分までに抑える
 */
const MAX_PREVIEWS_IN_FLIGHT = 4;
let previewsInFlight = 0;

/**
 * 記事の一覧のページとして読む。一覧のページの取得には、記事のページと同じ守り（大きさと時間の上限、
 * robots.txt、同じホストへの順番）を当てる（決定の 7、12）。利用者を待たせるので、抜く仕事より前に並べる
 */
async function previewListPage(
  platform: Pick<Platform, "fetch" | "now" | "pageFeed">,
  url: URL,
): Promise<ListPage> {
  let page: Awaited<ReturnType<typeof politeFetchPage>>;
  try {
    page = await politeFetchPage(platform, url.href, new GateTicket("interactive"));
  } catch (error) {
    if (!(error instanceof FetchPageError)) throw error;
    if (error.code === "robots_disallowed") {
      throw new PreviewError("robots_disallowed", "the page is disallowed by robots.txt");
    }
    // 相手が決める文字（Content-Type など）を返す文に入れない（MCP では、エージェントが読む文になる）
    const status =
      error.detail?.stage === "article_http" ? ` (HTTP ${error.detail.httpStatus})` : "";
    throw new PreviewError("fetch_failed", `could not fetch the page: ${error.code}${status}`);
  }
  const found = await oneAtATime(() =>
    platform.pageFeed.findCards({
      bytes: page.bytes,
      contentType: page.contentType,
      url: page.url,
    }),
  );
  if (found.tooDeep) {
    throw new PreviewError("fetch_failed", "the page is too deeply nested to read");
  }
  const listHost = comparableHost(page.url);
  const seen = new Set<string>();
  const articles: PreviewArticle[] = [];
  for (const card of found.cards) {
    // 記事は正規化した URL で見分け、サイトの最初のページは記事にしない（決定の 2）
    const key = normalizeSourceUrl(card.url);
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    articles.push({
      url: card.url,
      title: card.title === "" ? null : card.title,
      publishedAt: card.publishedAt === null ? null : new Date(card.publishedAt),
      otherHost: comparableHost(card.url) !== listHost,
    });
  }
  if (articles.length === 0) throw new PreviewError("no_articles", "no article cards were found");
  return { url: page.url, title: found.pageTitle, articles };
}

/** ホストを比べる形（小文字にし、先頭の `www.` を除く） */
function comparableHost(url: string): string {
  const host = new URL(url).hostname.toLowerCase();
  return host.startsWith("www.") ? host.slice(4) : host;
}

/** タイトルを返す長さ（ふつうのフィードの記事のタイトルと同じ。docs/decisions/page-feeds.md の 2） */
const TITLE_CHARS = FIXED_VALUES.pageArticleTitleChars.value;

/** REST API と MCP の応答の形 */
export type PreviewResponse = {
  kind: "feed" | "page";
  feed: { url: string; title: string | null } | null;
  page: {
    url: string;
    title: string | null;
    articles: {
      url: string;
      title: string | null;
      publishedAt: string | null;
      otherHost: boolean;
    }[];
  } | null;
};

export function toPreviewResponse(preview: SubscriptionPreview): PreviewResponse {
  if (preview.kind === "feed") {
    return {
      kind: "feed",
      feed: { url: preview.feed.url, title: cut(preview.feed.title) },
      page: null,
    };
  }
  const { page } = preview;
  return {
    kind: "page",
    feed: null,
    page: {
      url: page.url,
      title: cut(page.title),
      articles: page.articles.map((article) => ({
        url: article.url,
        title: cut(article.title),
        publishedAt: article.publishedAt?.toISOString() ?? null,
        otherHost: article.otherHost,
      })),
    },
  };
}

function cut(text: string | null): string | null {
  return text === null ? null : [...text].slice(0, TITLE_CHARS).join("");
}

/**
 * プレビューのカードの読み取りは、プロセスの中で同時に 1 本だけにする。利用者が何度でも頼めるので、
 * 並べて頼まれても、Rust の処理が使うスレッドプール（ほかのネイティブの処理と外への取得が分け合う）を
 * 1 本より多く使わない
 */
let previewing: Promise<unknown> = Promise.resolve();

function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const run = previewing.then(task, task);
  previewing = run.catch(() => {});
  return run;
}
