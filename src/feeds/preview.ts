import { DiscoverError, discoverFeed } from "../fetcher/discover";
import { FetchPageError } from "../fetcher/fetch-page";
import { GateTicket } from "../fetcher/host-gate";
import { politeFetchPage } from "../fetcher/polite-fetch";
import { comparableHost } from "../fetcher/sitemap";
import { toFetchableUrl } from "../fetcher/url-guard";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { normalizeSourceUrl } from "../translation/source-url";
import { previewSitemap, type SitemapGroup } from "./sitemap-preview";

/*
 * 購読する前のプレビュー（docs/decisions/page-feed-discovery.md の 12）。REST API と MCP で同じものを使う。
 * URL からふつうのフィードが見つかればそれを返し、見つからなければ、そのページを記事の一覧のページとして
 * 読み、見つけた記事を返す。同じホストのカードが 0 件なら、サイトマップの区切りの候補も返す
 * （docs/decisions/page-feed-sitemaps.md の 13）。状態は変えず、結果をあとで使い回さない。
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
        /**
         * サイトマップの区切りの候補（同じホストのカードが 0 件で、サイトマップから候補が見つかったか、途中で
         * 止めたときだけ）。partial は、ファイルの数か時間の上限で途中で止めたか。途中で止めたときは、groups が
         * 空のこともある
         */
        sitemap: { groups: SitemapGroup[]; partial: boolean } | null;
      };
    };

/** プレビューの失敗の理由（決定の 11、12。サイトマップの 2 つは docs/decisions/page-feed-sitemaps.md の 4、13） */
export type PreviewErrorCode =
  | "fetch_failed"
  | "robots_disallowed"
  | "no_articles"
  | "sitemap_too_large"
  | "sitemap_unreadable"
  | "preview_busy"
  /**
   * 区切りを付けた購読で、プレビューがサイトマップの区切りの候補を返さない（ふつうのフィードがある、同じホストの
   * カードがある、サイトマップがない。page-feed-sitemaps.md の 1）
   */
  | "sitemap_not_available";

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
 * @throws PreviewError フィードも記事も見つからない、取れない、robots.txt で許されていない、サイトマップが大きすぎる
 *   か一部しか読めない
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
    return { kind: "page", page: await previewListPage(platform, url, { sitemap: true }) };
  });
}

/**
 * 購読の手続きで、ふつうのフィードが見つからなかった URL を、プレビューと同じく記事の一覧のページとして取り直して
 * 読む（docs/decisions/page-feed-discovery.md の 12）。同時に進めるプレビューの数に、この読み取りも数える。
 * 区切りを選んだ購読（options.sitemap）は、プレビューと同じく、同じホストのカードが 0 件ならサイトマップも読み、
 * 区切りの候補を返すか確かめる（page-feed-sitemaps.md の 1、13）。区切りのない購読は、サイトマップを読まない
 * @throws PreviewError 記事が見つからない、取れない、robots.txt で許されていない、サイトマップが大きすぎるか一部しか
 *   読めない
 */
export function readListPage(
  platform: Pick<Platform, "fetch" | "now" | "pageFeed">,
  url: URL,
  options: { sitemap: boolean } = { sitemap: false },
): Promise<ListPage> {
  return withPreviewSlot(() => previewListPage(platform, url, options));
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
 * 同時に進めるプレビューの数。1 つのプレビューは、一覧のページ（3MB まで）をカードを読み終えるまで持つ。
 *
 * サイトマップを読む段は、プロセスの中で同時に 1 本だけ（sitemapGroups）なので、その分は 1 本分までになる。
 * 1 本が持つのは、ファイル 1 つずつの取ったバイト列と伸ばしたあと（10MB ずつまで）、Rust に渡す写し（10MB まで）、
 * 読んだ結果（同じホストの URL 5 万件まで。次のファイルを読む前に手放す）と、数えた URL の 53 ビットのハッシュ
 * （15 万件まで。数 MB）、区切りごとの数と例 3 件（1,000 個まで。例は 2,048 文字までなので十数 MB まで）。
 * 読んだ結果は、ふつう（ASCII の URL が 100 文字前後）なら数 MB、最悪の場合（ASCII でないパスが %XX になり、
 * ファイルの中の大きさの 3 倍の長さになる）で Rust と JS の両方に 30MB ずつ。合わせて、ふつうは数十 MB、
 * 最悪の場合で 100MB ほどまで
 */
const MAX_PREVIEWS_IN_FLIGHT = 4;
let previewsInFlight = 0;

/**
 * 記事の一覧のページとして読む。一覧のページの取得には、記事のページと同じ守り（大きさと時間の上限、
 * robots.txt、同じホストへの順番）を当てる（決定の 7、12）。利用者を待たせるので、抜く仕事より前に並べる。
 *
 * options.sitemap なら、同じホストのカードが 0 件のときにサイトマップを読み、区切りの候補を返す
 * （page-feed-sitemaps.md の 13）。同じホストのカードが 1 件以上なら、サイトマップは読まない
 */
async function previewListPage(
  platform: Pick<Platform, "fetch" | "now" | "pageFeed">,
  url: URL,
  options: { sitemap: boolean },
): Promise<ListPage> {
  // 一覧のページのバイト列は、カードを読み終えたら手放す（サイトマップを読む間に持ち続けない）
  const { pageUrl, found } = await readCards(platform, url);
  const listHost = comparableHost(pageUrl);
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
  const sitemap =
    options.sitemap && articles.every((article) => article.otherHost)
      ? await sitemapGroups(platform, pageUrl)
      : null;
  // サイトマップがなく（途中で止めたときは、候補が空でも「ある」とする）、別のホストのカードもなければ、記事は
  // 見つからない（page-feed-sitemaps.md の 13）
  if (articles.length === 0 && sitemap === null) {
    throw new PreviewError("no_articles", "no article cards were found");
  }
  return { url: pageUrl, title: found.pageTitle, articles, sitemap };
}

/** 一覧のページを取り、カードを読む。返すのは、リダイレクトのあとの URL と、読んだカードだけ */
async function readCards(
  platform: Pick<Platform, "fetch" | "now" | "pageFeed">,
  url: URL,
): Promise<{
  pageUrl: string;
  found: Awaited<ReturnType<Platform["pageFeed"]["findCards"]>>;
}> {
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
  return { pageUrl: page.url, found };
}

/**
 * サイトマップの区切りの候補。サイトマップがない（読めるファイルがない）か、区切りに合う URL がなければ null。
 * 別のホストのカードがあっても、ファイルが多すぎるか（目次の子がまた目次のときも）大きすぎるサイトと、一部の
 * ファイルしか読めないサイトは失敗にする（購読しても、サイトマップを最後まで読めない。page-feed-sitemaps.md の 4、
 * 13）
 */
async function sitemapGroups(
  platform: Pick<Platform, "fetch" | "now" | "pageFeed">,
  listUrl: string,
): Promise<Extract<SubscriptionPreview, { kind: "page" }>["page"]["sitemap"]> {
  // サイトマップを読む段（取得、伸張、Rust で読む、数える）は、プロセスの中で同時に 1 本だけ。持つ量を 1 本分まで
  // にするため、読んでいる 1 本があれば待たずに断る（あとで試せる）。カードの段はこの外
  if (readingSitemap) {
    throw new PreviewError("preview_busy", "another preview is reading a sitemap; try again later");
  }
  readingSitemap = true;
  try {
    return await readSitemapGroups(platform, listUrl);
  } finally {
    readingSitemap = false;
  }
}

/** サイトマップを読んでいるプレビューがあるか（sitemapGroups） */
let readingSitemap = false;

async function readSitemapGroups(
  platform: Pick<Platform, "fetch" | "now" | "pageFeed">,
  listUrl: string,
): Promise<Extract<SubscriptionPreview, { kind: "page" }>["page"]["sitemap"]> {
  const found = await previewSitemap(
    {
      ...platform,
      pageFeed: {
        ...platform.pageFeed,
        readSitemap: (input) => oneAtATime(() => platform.pageFeed.readSitemap(input)),
      },
    },
    listUrl,
  );
  switch (found.status) {
    case "too_large":
      throw new PreviewError("sitemap_too_large", "the sitemap has too many files or is too large");
    case "unreadable":
      throw new PreviewError("sitemap_unreadable", "some files of the sitemap could not be read");
    case "failed":
      // 一時的に取れなかった。サイトマップがないとはみなさない（page-feed-discovery.md の 11、12）
      throw new PreviewError("fetch_failed", "could not fetch the sitemap; try again later");
    case "none":
      return null;
    case "groups":
      // 途中で止めたときは、候補が空でも、ないとはみなさない（決定の 13「途中までの数と、途中であること」）。
      // 最後まで読めて同じホストの URL がなかったときだけ、候補なしにする
      return found.groups.length === 0 && !found.partial
        ? null
        : { groups: found.groups, partial: found.partial };
  }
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
    sitemap: {
      partial: boolean;
      groups: { prefix: string; count: number; examples: string[] }[];
    } | null;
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
      sitemap:
        page.sitemap === null
          ? null
          : {
              partial: page.sitemap.partial,
              groups: page.sitemap.groups.map((group) => ({
                prefix: group.prefix,
                count: group.count,
                examples: [...group.examples],
              })),
            },
    },
  };
}

function cut(text: string | null): string | null {
  return text === null ? null : [...text].slice(0, TITLE_CHARS).join("");
}

/**
 * プレビューのカードとサイトマップの読み取りは、プロセスの中で同時に 1 本だけにする。利用者が何度でも頼めるので、
 * 並べて頼まれても、Rust の処理が使うスレッドプール（ほかのネイティブの処理と外への取得が分け合う）を
 * 1 本より多く使わない
 */
let previewing: Promise<unknown> = Promise.resolve();

function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const run = previewing.then(task, task);
  previewing = run.catch(() => {});
  return run;
}
