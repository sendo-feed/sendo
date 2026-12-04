/**
 * 記事のページの本文（docs/decisions/content.md の 10〜18）。取り込んだときに抜く仕事（extract-page）が
 * 抜き、読者が開いたときにまだ抜いていなければ、そのリクエストの中で抜く。
 * サニタイズした本文は、DB の行に入れる（置き場には置かない）。結果は全員で共有する。
 *
 * 抜く処理は緩衝層（platform.pageContent。Rust）が持つ。
 *
 * ページを取りにいくときは、同じホストへは 1 本ずつにし（決定の 17）、robots.txt を守る（決定の 18）。
 * どちらの状態も、プロセスのメモリに持つ（Sendo は 1 つのプロセスで動く）。
 */
import { getArticlePdfKey } from "../db/article-pdfs";
import { getArticlePageUrl } from "../db/articles";
import { MAX_CONTENT_BYTES } from "../db/content";
import {
  getPageContent,
  PAGE_CONTENT_RETRY_MS,
  recordExtractedPageContent,
  recordFailedPageContent,
} from "../db/page-contents";
import { enqueueArticleAnalyses } from "../jobs/article-analyses";
import { enqueueArticleLanguages } from "../jobs/article-languages";
import { enqueueArticleSearch } from "../jobs/article-search";
import { canStoreArticles } from "../jobs/storage";
import { enqueueDecideTranslations } from "../jobs/translations";
import {
  findImgurPosts,
  findYoutubeVideos,
  sanitizeHtml,
  youtubeMarkerHtml,
} from "../lib/sanitize-html";
import type { ExtractedPage, PageContentExtractor, Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { pdfFetchLimits, storeArticlePdf } from "./article-pdf";
import { FetchPageError, type fetchPage } from "./fetch-page";
import { type GatePriority, GateTicket } from "./host-gate";
import { resolveImgurPosts } from "./imgur-posts";
import { createPageFetchBudget, type PageFetchBudget, resolvePageImages } from "./page-images";
import { htmlToText } from "./parse-feed";
import { hostGate, politeFetchPage, robots } from "./polite-fetch";
import { youtubeVideoId, youtubeWatchUrl } from "./youtube";
import { resolveYoutubeThumbnails } from "./youtube-oembed";

/**
 * 返す本文。html は保存したもの（サニタイズ済み）。返す前に、もう一度サニタイズする。pdf は、記事の URL の PDF を
 * 保管してあるか（docs/decisions/content.md の 30）。PDF を保管した記事は、文字が抜けていなくても ok で、html を
 * 空にして返す
 */
export type PageContentResult =
  | { status: "ok"; html: string; pdf: boolean }
  | { status: "unavailable" };

type PageContentPlatform = Pick<
  Platform,
  "db" | "content" | "fetch" | "now" | "configValues" | "jobs" | "translator"
>;

/** ページを取りにいって抜いた結果。html は抜けなければ null。pdf は、記事の URL の PDF を保管してあるか */
type ExtractOutcome = { html: string | null; pdf: boolean };

/**
 * 同じ記事を、同じプロセスで同時に抜かないようにする（抜く仕事と、開いたときの抜き取りが重なった
 * とき、取りにいくのを 1 回にする）。別のプロセスとの重なりは、DB に書く文の中で確かめる
 * （db/page-contents.ts）
 */
const inflight = new Map<string, { task: Promise<PageContentResult>; ticket: GateTicket }>();

// サイト紹介やコメント欄の案内だけを抜いた結果を、本文として保存しないための下限。
// サニタイズ後の文字を数える。HTML の長さや、抜く処理が返す文字数は使わない。
const MIN_PAGE_TEXT_LENGTH = FIXED_VALUES.pageTextLowestChars.value;

/**
 * 読者が開いたときに、記事のページの本文を返す。抜いてあれば行から、なければ取りにいって抜く。
 * 抜けなかった記事は、PAGE_CONTENT_RETRY_MS たつまで取りにいき直さない
 */
export async function loadPageContent(
  platform: PageContentPlatform,
  extractor: PageContentExtractor,
  articleId: string,
): Promise<PageContentResult> {
  const row = await getPageContent(platform.db, articleId);
  const pdf = (await getArticlePdfKey(platform.db, articleId)) !== undefined;
  if (row?.status === "extracted" && row.html !== null) {
    return { status: "ok", html: row.html, pdf };
  }
  // PDF を保管した記事は、取りにいき直さない（決定の 14）。文字が抜けていなければ、空の本文で PDF があることを伝える
  // （決定の 30）
  if (row !== undefined && pdf) return { status: "ok", html: "", pdf };
  if (
    row?.status === "failed" &&
    platform.now().getTime() - row.attemptedAt.getTime() < PAGE_CONTENT_RETRY_MS
  ) {
    return { status: "unavailable" };
  }
  const article = await getArticlePageUrl(platform.db, articleId);
  if (!article?.url) return { status: "unavailable" };
  // 読者が待っているので、抜く仕事より前に並べる
  return extractOnce(platform, extractor, { id: articleId, url: article.url }, "interactive");
}

/**
 * 取り込んだあとの、抜く仕事（extract-page）。まだ結果の行がなければ抜く。抜けなかった記録があれば、
 * 仕事ではやり直さない（決定の 14。開いたときに、1 日たってから取りにいき直す）
 */
export async function extractPageContentOnce(
  platform: PageContentPlatform,
  extractor: PageContentExtractor,
  articleId: string,
): Promise<void> {
  if (await getPageContent(platform.db, articleId)) return;
  const article = await getArticlePageUrl(platform.db, articleId);
  // 記事が消えた（片付けられた）か、URL がない
  if (!article?.url) return;
  await extractOnce(platform, extractor, { id: articleId, url: article.url }, "background");
}

/** 同じ記事を同時に抜かないようにして、抜いて記録する */
function extractOnce(
  platform: PageContentPlatform,
  extractor: PageContentExtractor,
  article: { id: string; url: string },
  priority: GatePriority,
): Promise<PageContentResult> {
  const running = inflight.get(article.id);
  if (running) {
    // 抜く仕事が順番を待っている記事を読者が開いたら、読者の位置へ並び直す（決定の 17）
    if (priority === "interactive") running.ticket.promote();
    return running.task;
  }
  const ticket = new GateTicket(priority);
  const task = extractAndRecord(platform, extractor, article, ticket).finally(() =>
    inflight.delete(article.id),
  );
  inflight.set(article.id, { task, ticket });
  return task;
}

async function extractAndRecord(
  platform: PageContentPlatform,
  extractor: PageContentExtractor,
  article: { id: string; url: string },
  ticket: GateTicket,
): Promise<PageContentResult> {
  // PDF を保管したあとで落ちて、結果の行がない記事は、取りにいき直さない（決定の 14）
  const storedPdf = (await getArticlePdfKey(platform.db, article.id)) !== undefined;
  if (!storedPdf && !(await canStoreArticles(platform))) return { status: "unavailable" };
  const { html, pdf }: ExtractOutcome = storedPdf
    ? { html: null, pdf: true }
    : await extract(platform, extractor, article, ticket);
  if (html === null) {
    // PDF の文字を抜くのは、まだしない。PDF を保管した記事も、文字は抜けなかったと記録する
    await recordFailedPageContent(platform.db, { articleId: article.id, now: platform.now() });
    // ページの判定を待たずに、訳すかどうかを決める（docs/decisions/jobs.md の 13）
    await enqueueDecideTranslations(platform, [article.id]);
    // 抜けなかったと記録したら、フィードの本文で解析する（docs/decisions/article-analysis.md の 1）
    await enqueueArticleAnalyses(platform, [article.id]);
    // PDF を保管した記事は、文字が抜けなくても、空の本文で PDF があることを伝える（決定の 30）
    return pdf ? { status: "ok", html: "", pdf } : { status: "unavailable" };
  }
  // 抜く仕事と開いたときの抜き取りが重なったら、先に書いたほうが残る。残ったほうを返す
  const stored = await recordExtractedPageContent(platform.db, {
    articleId: article.id,
    html,
    now: platform.now(),
  });
  if (stored === null) return { status: "unavailable" };
  // 抜いた本文の言語の判定を積む（docs/decisions/jobs.md の 13）。積めなければ定期実行が拾う
  await enqueueArticleLanguages(platform, [article.id]);
  // 抜いた本文で解析する（docs/decisions/article-analysis.md の 1）。積めなければ拾い直しが拾う
  await enqueueArticleAnalyses(platform, [article.id]);
  // 抜いた本文の行を入れた文の中で、索引の待ちに入っている。索引の仕事を積む
  // （docs/decisions/article-search.md の 3）。積めなければ定期実行が拾う
  await enqueueArticleSearch(platform);
  return { status: "ok", html: stored, pdf };
}

/**
 * ページを取りにいって本文を抜き、サニタイズする。抜けなければ html は null（理由はログにだけ出す）。記事の URL が
 * YouTube の動画なら、取りにいかずに印だけの全文を返す。PDF が返ったら、保管する（決定の 27、28）
 */
async function extract(
  platform: Pick<Platform, "db" | "content" | "fetch" | "now" | "configValues">,
  extractor: PageContentExtractor,
  article: { id: string; url: string },
  ticket: GateTicket,
): Promise<ExtractOutcome> {
  const failed: ExtractOutcome = { html: null, pdf: false };
  // 記事の URL が YouTube の動画なら、YouTube のページを取りにいかず、印のリンク 1 つだけの全文にする（決定の 24）。
  // 印には、oEmbed の画像を足す（決定の 25。下限は確かめない）
  const videoId = youtubeVideoId(article.url);
  if (videoId !== null) {
    const watch = youtubeWatchUrl(videoId);
    const marker = await addYoutubeThumbnails(platform, youtubeMarkerHtml(videoId), watch, ticket);
    return { html: marker.html, pdf: false };
  }
  const detail = { articleId: article.id };
  let page: Awaited<ReturnType<typeof fetchPage>>;
  try {
    // 記事の URL が PDF なら、大きさと時間の上限を PDF のものにして取る（決定の 27）
    page = await politeFetchPage(platform, article.url, ticket, { pdf: pdfFetchLimits(platform) });
  } catch (error) {
    if (error instanceof FetchPageError) {
      console.warn("could not fetch the article page", {
        ...detail,
        code: error.code,
        ...error.detail,
      });
      return failed;
    }
    throw error;
  }

  if (page.pdf) {
    // 先頭のバイトを確かめてから置く。置けなければ、抜けなかったものとして記録する（決定の 27、28）
    const stored = await storeArticlePdf(platform, { articleId: article.id, bytes: page.bytes });
    if (stored.status !== "stored") {
      console.warn("could not store the article pdf", { ...detail, reason: stored.status });
      return failed;
    }
    return { html: null, pdf: true };
  }

  let extracted: Awaited<ReturnType<PageContentExtractor["extract"]>>;
  try {
    extracted = await extractor.extract({
      bytes: page.bytes,
      contentType: page.contentType,
      url: page.url,
    });
  } catch (error) {
    console.error("could not extract the article page", { ...detail, error });
    return failed;
  }
  const html = await finishExtractedContent(platform, extractor, {
    page,
    extracted,
    ticket,
    detail,
  });
  return { html, pdf: false };
}

/**
 * 全文の中の YouTube の印に、oEmbed の thumbnail_url の画像を足す（決定の 25）。html はサニタイズした本文。
 * 上限（budget）は 22、20、21 と分け合い、なければここで作る（期限はここから数える）。足したあとの本文が 256KB を
 * 超えたら、足す前の本文を使う。印がなければ、取りにいかず、上限も作らない
 */
async function addYoutubeThumbnails(
  platform: Pick<Platform, "fetch" | "now">,
  html: string,
  baseUrl: string,
  ticket: GateTicket,
  budget?: PageFetchBudget,
): Promise<{ html: string; budget: PageFetchBudget | undefined }> {
  const videos = findYoutubeVideos(html, baseUrl);
  if (videos.length === 0) return { html, budget };
  const shared = budget ?? createPageFetchBudget(platform.fetch);
  const thumbnails = await resolveYoutubeThumbnails(platform, videos, ticket, shared);
  return { html: withYoutubeThumbnails(html, baseUrl, thumbnails), budget: shared };
}

/**
 * サニタイズした本文の YouTube の印に、取った画像（動画の ID → 画像の URL）を足す（決定の 25）。足したあとの本文が
 * 256KB を超えたら、足す前の本文を返す
 */
function withYoutubeThumbnails(
  html: string,
  baseUrl: string,
  thumbnails: ReadonlyMap<string, string>,
): string {
  if (thumbnails.size === 0) return html;
  const withImages = sanitizeHtml(html, baseUrl, { youtubeThumbnails: thumbnails });
  return new TextEncoder().encode(withImages).byteLength <= MAX_CONTENT_BYTES ? withImages : html;
}

/**
 * 記事の URL が YouTube の動画の記事の、印だけの全文（決定の 24）に、すでに取った oEmbed の画像を足す（決定の 25）。
 * 記事の一覧のページから作るフィードの記事で、記事を作るときに取った oEmbed の結果を使う（取り直さない。
 * docs/decisions/page-feeds.md の 10）。thumbnailUrl が null（取れなかった、使えない）なら、画像なしの印のまま
 */
export function youtubeMarkerContent(videoId: string, thumbnailUrl: string | null): string {
  const html = youtubeMarkerHtml(videoId);
  if (thumbnailUrl === null) return html;
  return withYoutubeThumbnails(html, youtubeWatchUrl(videoId), new Map([[videoId, thumbnailUrl]]));
}

/**
 * 抜いた本文をサニタイズし、大きさの上限と下限を確かめ、本文の外の取得（Imgur の投稿のページ、YouTube の oEmbed、
 * 本文の画像）で画像を足す・替える（決定の 2、19〜22、25）。抜けなければ null（理由はログにだけ出す）。記事の一覧のページから作る
 * フィードの記事を作る仕事も、取ったページから抜いた本文をここに通す（docs/decisions/page-feeds.md の 6）
 */
export async function finishExtractedContent(
  platform: Pick<Platform, "fetch" | "now">,
  extractor: PageContentExtractor,
  input: {
    page: { url: string };
    extracted: ExtractedPage | null;
    ticket: GateTicket;
    /** ログに添える情報 */
    detail: Record<string, unknown>;
  },
): Promise<string | null> {
  const { page, extracted, ticket, detail } = input;
  if (extracted === null) {
    console.warn("no readable content in the article page", detail);
    return null;
  }

  // 抜いた HTML は、外から来たもの。保存する前にサニタイズする（決定の 2）
  let html = sanitizeHtml(extracted.html, page.url);
  const text = htmlToText(html, Number.POSITIVE_INFINITY) ?? "";
  const textLength = [...text].length;
  if (textLength < MIN_PAGE_TEXT_LENGTH) {
    console.warn("the extracted content is too short after sanitizing", { ...detail, textLength });
    return null;
  }
  if (new TextEncoder().encode(html).length > MAX_CONTENT_BYTES) {
    console.warn("the extracted content is too large", detail);
    return null;
  }
  // 本文の外の取得（Imgur の投稿のページ、本文の画像）は、記事のページと同じ順番に並び、
  // robots.txt を守る（決定の 17、18、20、22）。YouTube の oEmbed も同じ順番に並ぶが、robots.txt は当てない（決定の 25）
  const isAllowed = (target: URL, fetcher: typeof fetch, signal: AbortSignal) =>
    robots.isAllowed(target, { fetch: fetcher, now: platform.now(), signal });
  const run = <T>(url: string, task: () => Promise<T>) => {
    if (!URL.canParse(url)) return task();
    return hostGate.run(new URL(url).hostname, ticket, task);
  };
  // 投稿のページを書いた Imgur の公式埋め込みは、投稿のページを調べて画像を足す（決定の 22）。
  // 見分ける手掛かりの class は抜いた HTML にしかないので、抜いた HTML をサニタイズし直して足す。
  // 上限は、拡大画像（20）と導入の画像（21）と分け合い、ここが先に使う
  let budget: PageFetchBudget | undefined;
  const posts = findImgurPosts(extracted.html, page.url);
  if (posts.length > 0) {
    budget = createPageFetchBudget(platform.fetch);
    const images = await resolveImgurPosts(posts, { budget, isAllowed, run });
    if (images.size > 0) {
      const withImages = sanitizeHtml(extracted.html, page.url, { imgurPostImages: images });
      if (new TextEncoder().encode(withImages).byteLength <= MAX_CONTENT_BYTES) html = withImages;
    }
  }
  // YouTube の印には、oEmbed の画像を足す（決定の 25）。上限は 22 のあと、20 の前に使う
  ({ html, budget } = await addYoutubeThumbnails(platform, html, page.url, ticket, budget));
  if (extractor.images) {
    const original = html;
    html = await resolvePageImages(html, page.url, extractor.images, {
      fetch: platform.fetch,
      isAllowed,
      run,
      budget,
    });
    html = sanitizeHtml(html, page.url);
    if (new TextEncoder().encode(html).byteLength > MAX_CONTENT_BYTES) html = original;
  }
  return html;
}
