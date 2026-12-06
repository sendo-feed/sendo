import { DiscoverError, discoverFeed } from "../fetcher/discover";
import { FetchPageError } from "../fetcher/fetch-page";
import { GateTicket } from "../fetcher/host-gate";
import { politeFetchPage } from "../fetcher/polite-fetch";
import { comparableHost } from "../fetcher/sitemap";
import { toFetchableUrl } from "../fetcher/url-guard";
import {
  abortableFetch,
  LONG_RESPONSE_TIMEOUT_MS,
  longResponseSlots,
  startRequestDeadline,
} from "../lib/response-slots";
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
  /** 購読の手続きの同時の数が上限に達した（docs/decisions/long-responses.md の 2） */
  | "too_many_subscribe_requests"
  /**
   * 区切りを付けた購読で、プレビューがサイトマップの区切りの候補を返さない（ふつうのフィードがある、同じホストの
   * カードがある、サイトマップがない。page-feed-sitemaps.md の 1）
   */
  | "sitemap_not_available"
  /**
   * 新しい購読で、利用者ごとの有効な購読の数が上限に達している（購読の手続きだけ。docs/decisions/subscriptions.md の 3）
   */
  | "subscription_limit_reached";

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
 * URL を購読したときに何が入るかを返す。購読の手続きの枠を取ってから取りにいく（withSubscribeRequest）。
 * @throws UrlNotAllowedError 取得してはいけない URL（fetcher/url-guard.ts）
 * @throws PreviewError フィードも記事も見つからない、取れない（リクエスト全体の期限で打ち切ったときも）、robots.txt で
 *   許されていない、サイトマップが大きすぎるか一部しか読めない、購読の手続きの同時の数が上限に達した
 */
export async function previewSubscription(
  platform: Pick<Platform, "fetch" | "now" | "pageFeed">,
  input: { url: string; userId: string; signal?: AbortSignal | undefined },
): Promise<SubscriptionPreview> {
  const url = toFetchableUrl(input.url);
  return withSubscribeRequest(platform, input, async (scoped, signal) => {
    try {
      const feed = await discoverFeed(url, { fetch: scoped.fetch });
      return { kind: "feed", feed: { url: feed.url, title: feed.title } };
    } catch (error) {
      if (!(error instanceof DiscoverError)) throw error;
      if (error.code !== "feed_not_found") throw new PreviewError("fetch_failed", error.message);
    }
    const page = await previewListPage(scoped, url, { sitemap: true, signal });
    // 期限で打ち切ったら、途中まで読んだサイトマップの候補を返さず、取れなかったときと同じ失敗にする
    throwIfPastDeadline(signal);
    return { kind: "page", page };
  });
}

/**
 * 購読の手続きで、ふつうのフィードが見つからなかった URL を、プレビューと同じく記事の一覧のページとして取り直して
 * 読む（docs/decisions/page-feed-discovery.md の 12）。購読の手続きの枠（withSubscribeRequest）の中で呼び、ほかに
 * 数えない。signal は、その手続きの期限。
 * 区切りを選んだ購読（options.sitemap）は、プレビューと同じく、同じホストのカードが 0 件ならサイトマップも読み、
 * 区切りの候補を返すか確かめる（page-feed-sitemaps.md の 1、13）。区切りのない購読は、サイトマップを読まない
 * @throws PreviewError 記事が見つからない、取れない、robots.txt で許されていない、サイトマップが大きすぎるか一部しか
 *   読めない
 */
export function readListPage(
  platform: Pick<Platform, "fetch" | "now" | "pageFeed">,
  url: URL,
  options: { sitemap: boolean; signal: AbortSignal },
): Promise<ListPage> {
  return previewListPage(platform, url, options);
}

/** 一覧のページとして読んだ結果 */
export type ListPage = Extract<SubscriptionPreview, { kind: "page" }>["page"];

/**
 * 購読の手続き（REST の購読・フィードの候補・プレビューと、MCP の subscribe・preview_subscription）の枠を取って task を
 * 動かす（docs/decisions/long-responses.md の 2、3）。上限なら取りにいかずに too_many_subscribe_requests で断る。
 *
 * task には、枠を取ってからリクエスト全体の期限（2 分）か相手の切断（input.signal）で中断される signal と、その signal
 * で取得をやめる fetch に替えた platform を渡す。同じホストの順番を待つ間も、この signal で待つのをやめる。task が
 * 終わってから（持っているものを閉じてから）枠を返す
 */
export async function withSubscribeRequest<P extends Pick<Platform, "fetch">, T>(
  platform: P,
  input: { userId: string; signal?: AbortSignal | undefined },
  task: (scoped: P, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const release = longResponseSlots(platform, "subscribe").acquire(input.userId);
  if (release === null) {
    throw new PreviewError(
      "too_many_subscribe_requests",
      "too many subscription requests are in progress; try again later",
    );
  }
  const deadline = startRequestDeadline(LONG_RESPONSE_TIMEOUT_MS.subscribe, input.signal);
  try {
    const scoped = { ...platform, fetch: abortableFetch(platform.fetch, deadline.signal) };
    return await task(scoped, deadline.signal);
  } finally {
    deadline.dispose();
    release();
  }
}

/** 購読の手続きを期限で打ち切っていたら、相手から取れなかったときと同じ失敗にする（決定の 3） */
export function throwIfPastDeadline(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new PreviewError("fetch_failed", "the request took too long; try again later");
  }
}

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
  options: { sitemap: boolean; signal: AbortSignal },
): Promise<ListPage> {
  // 一覧のページのバイト列は、カードを読み終えたら手放す（サイトマップを読む間に持ち続けない）
  const { pageUrl, found } = await readCards(platform, url, options.signal);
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
      ? await sitemapGroups(platform, pageUrl, options.signal)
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
  signal: AbortSignal,
): Promise<{
  pageUrl: string;
  found: Awaited<ReturnType<Platform["pageFeed"]["findCards"]>>;
}> {
  let page: Awaited<ReturnType<typeof politeFetchPage>>;
  try {
    // 手続きの期限が来たら、同じホストの順番を待つのもやめる（timeout の失敗になる）
    page = await politeFetchPage(platform, url.href, new GateTicket("interactive"), {
      queueSignal: signal,
      signal,
    });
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
  signal: AbortSignal,
): Promise<Extract<SubscriptionPreview, { kind: "page" }>["page"]["sitemap"]> {
  // サイトマップを読む段（取得、伸張、Rust で読む、数える）は、プロセスの中で同時に 1 本だけ。持つ量を 1 本分まで
  // にするため、読んでいる 1 本があれば待たずに断る（あとで試せる）。カードの段はこの外
  if (readingSitemap) {
    throw new PreviewError("preview_busy", "another preview is reading a sitemap; try again later");
  }
  readingSitemap = true;
  try {
    return await readSitemapGroups(platform, listUrl, signal);
  } finally {
    readingSitemap = false;
  }
}

/** サイトマップを読んでいるプレビューがあるか（sitemapGroups） */
let readingSitemap = false;

async function readSitemapGroups(
  platform: Pick<Platform, "fetch" | "now" | "pageFeed">,
  listUrl: string,
  signal: AbortSignal,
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
    signal,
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
