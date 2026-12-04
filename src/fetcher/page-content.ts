/**
 * 記事のページの本文（docs/decisions/content.md の 10〜21）。取得の仕事が新しい記事ごとに積む、取り込んだときに
 * 抜く仕事（extract-page）が、fetch-page.ts でページを取って抜き、読者が開いたときにまだ抜いていなければ、
 * そのリクエストの中で抜く。
 * サニタイズした本文は、DB の行（db/page-contents.ts の表）に入れる（置き場には置かない）。結果は全員で共有する。
 *
 * 抜く処理は緩衝層（platform.pageContent。Rust）が持つ。
 *
 * ページを取りにいくときは、同じホストへは 1 本ずつにし（決定の 17）、robots.txt を守る（決定の 18）。
 * どちらの状態も、プロセスのメモリに持つ（Sendo は 1 つのプロセスで動く）。
 */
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
  findEmbedMarkers,
  findImgurPosts,
  sanitizeHtml,
  speakerdeckMarkerHtml,
  youtubeMarkerHtml,
} from "../lib/sanitize-html";
import type { ExtractedPage, PageContentExtractor, Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { FetchPageError, type fetchPage } from "./fetch-page";
import { type GatePriority, GateTicket } from "./host-gate";
import { resolveImgurPosts } from "./imgur-posts";
import { createPageFetchBudget, type PageFetchBudget, resolvePageImages } from "./page-images";
import { htmlToText } from "./parse-feed";
import { hostGate, politeFetchPage, robots } from "./polite-fetch";
import { type RustWorkArea, rustWorkArea } from "./rust-work-area";
import { speakerdeckSlidePageUrl } from "./speakerdeck";
import { fetchSpeakerdeckCover, speakerdeckCoverFromSlidePage } from "./speakerdeck-cover";
import { fetchSpeakerdeckSlideId } from "./speakerdeck-oembed";
import { youtubeVideoId, youtubeWatchUrl } from "./youtube";
import { fetchYoutubeOembed } from "./youtube-oembed";

/** 返す本文。html は保存したもの（サニタイズ済み）。返す前に、もう一度サニタイズする */
export type PageContentResult = { status: "ok"; html: string } | { status: "unavailable" };

type PageContentPlatform = Pick<
  Platform,
  "db" | "fetch" | "now" | "configValues" | "jobs" | "translator"
>;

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
  if (row?.status === "extracted" && row.html !== null) return { status: "ok", html: row.html };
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
  // 抜く仕事（外の仕事）だけが Rust の作業の領域を使う（docs/decisions/jobs.md の 2）。抜く仕事が動いている記事を読者が
  // 開くと、読者はその仕事に合流するので、照合は外の仕事として作業の領域の順を待つ
  const workArea = priority === "background" ? rustWorkArea : undefined;
  const task = extractAndRecord(platform, extractor, article, ticket, workArea).finally(() =>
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
  workArea: RustWorkArea | undefined,
): Promise<PageContentResult> {
  if (!(await canStoreArticles(platform))) return { status: "unavailable" };
  const html = await extract(platform, extractor, article, ticket, workArea);
  if (html === null) {
    await recordFailedPageContent(platform.db, { articleId: article.id, now: platform.now() });
    // ページの判定を待たずに、訳すかどうかを決める（docs/decisions/jobs.md の 13）
    await enqueueDecideTranslations(platform, [article.id]);
    // 抜けなかったと記録したら、フィードの本文で解析する（docs/decisions/article-analysis.md の 1）
    await enqueueArticleAnalyses(platform, [article.id]);
    return { status: "unavailable" };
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
  return { status: "ok", html: stored };
}

/**
 * ページを取りにいって本文を抜き、サニタイズする。抜けなければ null（理由はログにだけ出す）。記事の URL が
 * YouTube の動画なら、取りにいかずに印だけの全文を返す
 */
async function extract(
  platform: Pick<Platform, "fetch" | "now">,
  extractor: PageContentExtractor,
  article: { id: string; url: string },
  ticket: GateTicket,
  workArea: RustWorkArea | undefined,
): Promise<string | null> {
  // 記事の URL が YouTube の動画なら、YouTube のページを取りにいかず、印のリンク 1 つだけの全文にする（決定の 24）。
  // 印には、oEmbed の画像を足す（決定の 25。下限は確かめない）
  const videoId = youtubeVideoId(article.url);
  if (videoId !== null) {
    const watch = youtubeWatchUrl(videoId);
    return (await addEmbedImages(platform, youtubeMarkerHtml(videoId), watch, ticket)).html;
  }
  const detail = { articleId: article.id };
  let page: Awaited<ReturnType<typeof fetchPage>>;
  try {
    page = await politeFetchPage(platform, article.url, ticket);
  } catch (error) {
    if (error instanceof FetchPageError) {
      console.warn("could not fetch the article page", {
        ...detail,
        code: error.code,
        ...error.detail,
      });
      return null;
    }
    throw error;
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
    return null;
  }
  return finishExtractedContent(platform, extractor, {
    articleUrl: article.url,
    page,
    extracted,
    ticket,
    workArea,
    detail,
  });
}

/** 記事 1 件で、全文の印に画像を足すために取りにいく YouTube の動画と Speaker Deck のスライドの合計（決定の 25、34） */
const EMBED_IMAGE_LIMIT = FIXED_VALUES.youtubeVideosPerArticleCount.value;

/**
 * 本文の外の取得を、記事のページと同じ順番に並べ、robots.txt を守って行うための口（決定の 17、18、20、22、34）
 */
function politeRunner(platform: Pick<Platform, "now">, ticket: GateTicket) {
  return {
    isAllowed: (target: URL, fetcher: typeof fetch, signal: AbortSignal) =>
      robots.isAllowed(target, { fetch: fetcher, now: platform.now(), signal }),
    run: <T>(url: string, task: () => Promise<T>) => {
      if (!URL.canParse(url)) return task();
      return hostGate.run(new URL(url).hostname, ticket, task);
    },
  };
}

/**
 * 全文の中の YouTube の印に oEmbed の thumbnail_url の画像を、Speaker Deck の印に表紙の画像を足す（決定の 25、34）。
 * html はサニタイズした本文。knownCovers は、33 の oEmbed で ID を知ったスライドの、スライドのページの og:image
 * （使えなければ null）で、そのスライドのプレイヤーのページは取らない。ほかの印は、本文に出る順で最初の
 * EMBED_IMAGE_LIMIT 件まで、1 件ずつ取る。上限（budget）は 22、20、21 と分け合い、なければここで作る（期限はここから
 * 数える）。使い切ったら取りにいかない。足したあとの本文が 256KB を超えたら、足す前の本文を使う。取りにいく印が
 * なければ、上限も作らない
 */
async function addEmbedImages(
  platform: Pick<Platform, "fetch" | "now">,
  html: string,
  baseUrl: string,
  ticket: GateTicket,
  budget?: PageFetchBudget,
  knownCovers: ReadonlyMap<string, string | null> = new Map(),
): Promise<{ html: string; budget: PageFetchBudget | undefined }> {
  const youtubeThumbnails = new Map<string, string>();
  const speakerdeckCovers = new Map<string, string>();
  for (const [slideId, cover] of knownCovers) {
    if (cover !== null) speakerdeckCovers.set(slideId, cover);
  }
  const targets = findEmbedMarkers(html, baseUrl)
    .filter((embed) => !(embed.service === "speakerdeck" && knownCovers.has(embed.id)))
    .slice(0, EMBED_IMAGE_LIMIT);
  let shared = budget;
  if (targets.length > 0) {
    shared ??= createPageFetchBudget(platform.fetch);
    const runner = politeRunner(platform, ticket);
    for (const embed of targets) {
      if (shared.exhausted()) break;
      if (embed.service === "speakerdeck") {
        const cover = await fetchSpeakerdeckCover(embed.id, { budget: shared, ...runner });
        if (cover !== null) speakerdeckCovers.set(embed.id, cover);
        continue;
      }
      const result = await fetchYoutubeOembed(platform, embed.id, ticket, { budget: shared });
      if (!result.ok) {
        // 非公開・削除済み、時間切れ、上限切れなどでも、印は画像なしで残す。理由はログにだけ出す
        console.warn("could not fetch the youtube oembed of a video in the content", {
          code: result.code,
          httpStatus: result.httpStatus,
        });
        continue;
      }
      if (result.oembed.thumbnailUrl !== null) {
        youtubeThumbnails.set(embed.id, result.oembed.thumbnailUrl);
      }
    }
  }
  return {
    html: withEmbedImages(html, baseUrl, { youtubeThumbnails, speakerdeckCovers }),
    budget: shared,
  };
}

/**
 * サニタイズした本文の印に、決めた画像（YouTube は動画の ID → 画像の URL、Speaker Deck はスライドの ID → 画像の URL）を
 * 足す（決定の 25、34）。足したあとの本文が 256KB を超えたら、足す前の本文を返す
 */
function withEmbedImages(
  html: string,
  baseUrl: string,
  images: {
    youtubeThumbnails: ReadonlyMap<string, string>;
    speakerdeckCovers: ReadonlyMap<string, string>;
  },
): string {
  if (images.youtubeThumbnails.size === 0 && images.speakerdeckCovers.size === 0) return html;
  const withImages = sanitizeHtml(html, baseUrl, images);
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
  return withEmbedImages(html, youtubeWatchUrl(videoId), {
    youtubeThumbnails: new Map([[videoId, thumbnailUrl]]),
    speakerdeckCovers: new Map(),
  });
}

/**
 * 記事の URL が Speaker Deck のスライドのページなら、oEmbed でスライドの ID を知り、本文の先頭に印の段落を 1 つ足す
 * （決定の 33）。html はサニタイズした本文（22 のあと）。oEmbed が取れない・形が合わない、足したあとの本文が 256KB を
 * 超える、のどれも、足す前の本文を返す。スライドのページでなければ、取りにいかない。
 *
 * ID を知ったら、抜くために取ったスライドのページ（pageBytes）の og:image を、その ID の印の表紙の画像として返す
 * （決定の 34。256KB で印を足せなかったときも。使えなければ null）
 */
async function addSpeakerdeckMarker(
  platform: Pick<Platform, "fetch" | "now">,
  html: string,
  input: { articleUrl: string; baseUrl: string; pageBytes: Uint8Array },
  ticket: GateTicket,
  detail: Record<string, unknown>,
): Promise<{ html: string; knownCovers: Map<string, string | null> }> {
  const knownCovers = new Map<string, string | null>();
  const slidePage = speakerdeckSlidePageUrl(input.articleUrl);
  if (slidePage === null) return { html, knownCovers };
  const slideId = await fetchSpeakerdeckSlideId(platform, slidePage, ticket, detail);
  if (slideId === null) return { html, knownCovers };
  const cover = speakerdeckCoverFromSlidePage(new TextDecoder().decode(input.pageBytes), slideId);
  if (cover === null) console.warn("the speaker deck slide page has no usable og:image", detail);
  knownCovers.set(slideId, cover);
  const withMarker = sanitizeHtml(`${speakerdeckMarkerHtml(slideId)}\n${html}`, input.baseUrl);
  return {
    html: new TextEncoder().encode(withMarker).byteLength <= MAX_CONTENT_BYTES ? withMarker : html,
    knownCovers,
  };
}

/**
 * 抜いた本文をサニタイズし、大きさの上限と下限を確かめ、記事の URL が Speaker Deck のスライドのページならスライドの
 * 印を先頭に足し、本文の外の取得（Imgur の投稿のページ、YouTube の oEmbed、Speaker Deck のプレイヤーのページ、本文の
 * 画像）で画像を足す・替える（決定の 2、19〜22、25、33、34）。抜けなければ null（理由はログにだけ出す）。記事の一覧のページから作る
 * フィードの記事を作る仕事も、取ったページから抜いた本文をここに通す（docs/decisions/page-feeds.md の 6）
 */
export async function finishExtractedContent(
  platform: Pick<Platform, "fetch" | "now">,
  extractor: PageContentExtractor,
  input: {
    /** 記事の URL（記事の一覧のページから作るフィードでは、見つけたままの URL）。スライドのページかを見る（決定の 33） */
    articleUrl: string;
    /** 取ったページ。記事の URL がスライドのページなら、bytes から og:image を読む（決定の 34） */
    page: { url: string; bytes: Uint8Array };
    extracted: ExtractedPage | null;
    ticket: GateTicket;
    /**
     * 本文の画像の照合で使う Rust の作業の領域（docs/decisions/jobs.md の 2）。外の仕事（抜く仕事、記事の一覧のページ
     * から作るフィードの記事のページの仕事）だけが渡す。読者が開いたときの抜き取りは渡さない
     */
    workArea?: RustWorkArea | undefined;
    /** ログに添える情報 */
    detail: Record<string, unknown>;
  },
): Promise<string | null> {
  const { page, extracted, ticket, workArea, detail } = input;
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
  // 本文の外の取得（Imgur の投稿のページ、Speaker Deck のプレイヤーのページ、本文の画像）は、記事のページと同じ順番に
  // 並び、robots.txt を守る（決定の 17、18、20、22、34）。YouTube の oEmbed も同じ順番に並ぶが、robots.txt は当てない
  // （決定の 25）
  const { isAllowed, run } = politeRunner(platform, ticket);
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
  // 記事の URL が Speaker Deck のスライドのページなら、先頭にスライドの印を足す（決定の 33）。20 の上限には数えない
  const marked = await addSpeakerdeckMarker(
    platform,
    html,
    { articleUrl: input.articleUrl, baseUrl: page.url, pageBytes: page.bytes },
    ticket,
    detail,
  );
  html = marked.html;
  // YouTube の印には oEmbed の画像を、Speaker Deck の印には表紙の画像を足す（決定の 25、34）。上限は 22 のあと、
  // 20 の前に使う
  ({ html, budget } = await addEmbedImages(
    platform,
    html,
    page.url,
    ticket,
    budget,
    marked.knownCovers,
  ));
  if (extractor.images) {
    const original = html;
    html = await resolvePageImages(html, page.url, extractor.images, {
      fetch: platform.fetch,
      isAllowed,
      run,
      budget,
      workArea,
    });
    html = sanitizeHtml(html, page.url);
    if (new TextEncoder().encode(html).byteLength > MAX_CONTENT_BYTES) html = original;
  }
  return html;
}
