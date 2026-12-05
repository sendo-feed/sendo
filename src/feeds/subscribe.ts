import { findFeedByUrl, insertFeed, insertPageFeed, insertSitemapFeed } from "../db/feeds";
import { backfillInbox } from "../db/inbox";
import type { Feed } from "../db/schema";
import {
  getSubscription,
  type SubscriptionWithFeed,
  subscribeInWorkspace,
  subscribeMany,
} from "../db/subscriptions";
import { requireWorkspace } from "../db/workspaces";
import { DiscoverError, discoverFeed } from "../fetcher/discover";
import { normalizeText } from "../fetcher/parse-feed";
import { toFetchableUrl } from "../fetcher/url-guard";
import { enqueueQueuedJudges } from "../jobs/tag-judging";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { normalizePageFeedUrl } from "../translation/source-url";
import { PreviewError, readListPage, throwIfPastDeadline, withSubscribeRequest } from "./preview";
import { areSitemapPrefixes, canonicalSitemapPrefixes } from "./sitemap-prefixes";

/*
 * URL から購読する手続き。REST API と MCP で同じものを使う。
 */

/**
 * フィード（共有）をユーザーが購読する。新しく購読したら、すでに取り込んである最近の記事を
 * 受信箱に入れ、しばらく取得していないフィードなら取得を積む。
 */
export async function subscribeFeed(
  platform: Platform,
  input: {
    userId: string;
    feed: Feed;
    feedCreated: boolean;
    folderId: string | null;
    workspaceId?: string | null | undefined;
  },
): Promise<{ subscription: SubscriptionWithFeed; created: boolean }> {
  const { db } = platform;
  const now = platform.now();
  const { userId, folderId, workspaceId } = input;
  const feedId = input.feed.id;
  let created: boolean;
  if (workspaceId == null) {
    created = (await subscribeMany(db, { userId, rows: [{ feedId, folderId }], now })).length > 0;
  } else {
    created = await subscribeInWorkspace(db, { userId, feedId, folderId, workspaceId, now });
    if (!created) await requireWorkspace(db, userId, workspaceId);
  }
  // 新しく購読したときだけでなく、前回の補充が途中で落ちていた場合も、ここで入れ直す
  await backfillInbox(db, { userId: input.userId, feedIds: [input.feed.id], now });
  // 今の版の埋め込みのある記事が受信箱に入れば、判定待ちに積まれている（docs/decisions/auto-tagging.md の 5）
  await enqueueQueuedJudges(platform, { userId: input.userId });
  if (input.feedCreated || (created && input.feed.nextFetchAt <= now)) {
    await platform.jobs.enqueue([{ type: "fetch-feed", feedId: input.feed.id }]);
  }
  const subscription = await getSubscription(db, { userId: input.userId, feedId: input.feed.id });
  if (!subscription) throw new Error(`subscription disappeared: ${input.feed.id}`);
  return { subscription, created };
}

/**
 * フィードかサイトの URL から購読する。取りにいく URL がそのまま同じふつうのフィード（共有）がすでにあれば
 * 取得せずに購読し、なければ URL を取得してフィードを見つける。ふつうのフィードが見つからなければ、プレビューと同じくそのページを
 * 記事の一覧のページとして取り直し、記事のカードが 1 件以上あれば、一覧のページから作るフィードとして購読する
 * （docs/decisions/page-feed-discovery.md の 1、12）。入力を確かめたあと、購読の手続きの枠を取ってから進め、リクエスト
 * 全体の期限（2 分）か相手の切断（input.signal）で打ち切る（docs/decisions/long-responses.md の 2、3。feeds/preview.ts の
 * withSubscribeRequest）。打ち切ったら、フィードも購読も作らず、取れなかったときと同じ失敗にする
 * @throws UrlNotAllowedError 取得してはいけない URL（fetcher/url-guard.ts）
 * @throws DiscoverError 取得できない（fetcher/discover.ts）
 * @throws PreviewError 一覧のページとして読めない、記事のカードがない、robots.txt で許されていない、取れない、
 *   購読の手続きの同時の数が上限に達した（feeds/preview.ts）
 */
export async function subscribeToUrl(
  platform: Platform,
  input: {
    userId: string;
    url: string;
    folderId: string | null;
    workspaceId?: string | null | undefined;
    /**
     * サイトマップの区切り（docs/decisions/page-feed-sitemaps.md の 1、3）。渡せば、プレビューがサイトマップの区切りの
     * 候補を返すときだけ、サイトマップの方式のフィードとして購読する。形は呼ぶ側が areSitemapPrefixes で確かめる
     */
    sitemapPrefixes?: readonly string[] | undefined;
    /** 相手の切断の合図 */
    signal?: AbortSignal | undefined;
  },
): Promise<{ subscription: SubscriptionWithFeed; created: boolean }> {
  const url = toFetchableUrl(input.url);
  if (input.workspaceId != null) {
    await requireWorkspace(platform.db, input.userId, input.workspaceId);
  }
  if (input.sitemapPrefixes !== undefined && !areSitemapPrefixes(input.sitemapPrefixes)) {
    throw new RangeError("sitemapPrefixes must be 1 to 5 paths that start and end with /");
  }
  return withSubscribeRequest(platform, input, (scoped, signal) =>
    subscribeWithinRequest(scoped, { ...input, url, signal }),
  );
}

async function subscribeWithinRequest(
  platform: Platform,
  input: {
    userId: string;
    url: URL;
    folderId: string | null;
    workspaceId?: string | null | undefined;
    sitemapPrefixes?: readonly string[] | undefined;
    signal: AbortSignal;
  },
): Promise<{ subscription: SubscriptionWithFeed; created: boolean }> {
  const { db } = platform;
  const { url } = input;
  if (input.sitemapPrefixes !== undefined) {
    return subscribeToSitemap(platform, { ...input, sitemapPrefixes: input.sitemapPrefixes });
  }

  // 取りにいく URL がそのまま同じふつうのフィードがあれば、取得せずに購読する。記事の一覧のページのフィードには
  // 当てない（そのサイトがあとでフィードを出したら、ふつうのフィードに入れるよう、決定の 12 の順に探し直す）。
  // 一覧のページのフィードは、取り直した URL の鍵の一意制約で 1 つにまとまる（insertPageFeed）
  const existing = await findFeedByUrl(db, url.href);
  if (existing) {
    return subscribeFeed(platform, { ...input, feed: existing, feedCreated: false });
  }

  let discovered: Awaited<ReturnType<typeof discoverFeed>>;
  try {
    discovered = await discoverFeed(url, { fetch: platform.fetch });
  } catch (error) {
    if (!(error instanceof DiscoverError) || error.code !== "feed_not_found") throw error;
    return subscribeToListPage(platform, input);
  }
  throwIfPastDeadline(input.signal);
  const { feed, created: feedCreated } = await insertFeed(db, {
    id: crypto.randomUUID(),
    url: discovered.url,
    // 確かめるときに読んだタイトルを先に入れておく。取得のジョブが終わるまで、名前のない
    // フィードが一覧に並ばないように
    title: discovered.title,
    now: platform.now(),
  });
  return subscribeFeed(platform, { ...input, feed, feedCreated });
}

/**
 * ふつうのフィードが見つからなかった URL を、記事の一覧のページから作るフィードとして購読する。鍵は、一覧のページ
 * として取り直した URL（リダイレクトのあと）を正規化したもので、取りにいくのはリダイレクトのあとの URL
 * （docs/decisions/page-feed-discovery.md の 1）。名前は一覧のページの `<title>`、なければ `og:site_name`
 */
async function subscribeToListPage(
  platform: Platform,
  input: {
    userId: string;
    url: URL;
    folderId: string | null;
    workspaceId?: string | null | undefined;
    signal: AbortSignal;
  },
): Promise<{ subscription: SubscriptionWithFeed; created: boolean }> {
  const page = await readListPage(platform, input.url, { sitemap: false, signal: input.signal });
  throwIfPastDeadline(input.signal);
  const pageKey = normalizePageFeedUrl(page.url);
  if (pageKey === null) throw new Error(`the list page URL cannot be a key: ${page.url}`);
  const { feed, created: feedCreated } = await insertPageFeed(platform.db, {
    id: crypto.randomUUID(),
    url: page.url,
    pageKey,
    title: normalizeText(page.title ?? undefined, TITLE_CHARS),
    now: platform.now(),
  });
  return subscribeFeed(platform, { ...input, feed, feedCreated });
}

/**
 * 区切りを選んだ購読（docs/decisions/page-feed-sitemaps.md の 1、3）。プレビューと同じ順に、ふつうのフィードを探し、
 * 見つからなければ一覧のページとして取り直し、同じホストのカードが 0 件ならサイトマップを読む。サイトマップの区切りの
 * 候補を返すときだけ、一覧のページの鍵と区切りの集まりの組で、サイトマップの方式のフィードとして購読する。名前は
 * 一覧のページの `<title>`（なければ `og:site_name`）に区切りを添える。選んだ区切りが候補の中にあるかは問わない
 * （候補は先頭の 1 段だけなので、もっと深い区切りも選べる）
 * @throws PreviewError ふつうのフィードがある、同じホストのカードがある、別のホストのカードだけでサイトマップがないか、
 *   まとめられる URL がない（sitemap_not_available）。カードもサイトマップもない（no_articles）など、ほかはプレビューと同じ
 */
async function subscribeToSitemap(
  platform: Platform,
  input: {
    userId: string;
    url: URL;
    folderId: string | null;
    workspaceId?: string | null | undefined;
    sitemapPrefixes: readonly string[];
    signal: AbortSignal;
  },
): Promise<{ subscription: SubscriptionWithFeed; created: boolean }> {
  const sitemapPrefixes = canonicalSitemapPrefixes(input.sitemapPrefixes);
  try {
    await discoverFeed(input.url, { fetch: platform.fetch });
    throw new PreviewError(
      "sitemap_not_available",
      "a feed was found at the URL; subscribe without sitemapPrefixes",
    );
  } catch (error) {
    if (!(error instanceof DiscoverError) || error.code !== "feed_not_found") throw error;
  }
  const page = await readListPage(platform, input.url, { sitemap: true, signal: input.signal });
  // 期限で打ち切ったら、途中まで読んだサイトマップの候補で購読しない
  throwIfPastDeadline(input.signal);
  if (page.sitemap === null) {
    throw new PreviewError(
      "sitemap_not_available",
      "the page offers no sitemap prefixes (it has article cards on the same host, or only cards on other hosts and no sitemap); subscribe without sitemapPrefixes",
    );
  }
  const pageKey = normalizePageFeedUrl(page.url);
  if (pageKey === null) throw new Error(`the list page URL cannot be a key: ${page.url}`);
  // 名前は区切りを添えたあとの全体で 500 文字まで（ふつうのフィードの名前と同じ上限）。長いタイトルでも区切りが
  // 消えないよう、タイトルの側を、添える区切りの長さの分だけ短く切る。区切りだけで 500 文字を超えるときは、全体を切る
  const suffix = `(${sitemapPrefixes.join(", ")})`;
  const room = TITLE_CHARS - [...suffix].length - 1;
  const name = room >= 1 ? normalizeText(page.title ?? undefined, room) : null;
  const labelled = name === null ? suffix : `${name} ${suffix}`;
  const { feed, created: feedCreated } = await insertSitemapFeed(platform.db, {
    id: crypto.randomUUID(),
    url: page.url,
    pageKey,
    sitemapPrefixes,
    title: normalizeText(labelled, TITLE_CHARS),
    now: platform.now(),
  });
  return subscribeFeed(platform, { ...input, feed, feedCreated });
}

/** フィードの名前を切る長さ（docs/decisions/page-feed-discovery.md の 1） */
const TITLE_CHARS = FIXED_VALUES.pageArticleTitleChars.value;
