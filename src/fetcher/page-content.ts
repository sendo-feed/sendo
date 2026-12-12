/**
 * 記事のページの本文（docs/decisions/content.md の 10〜21）。取得の仕事が新しい記事ごとに積む、取り込んだときに
 * 抜く仕事（extract-page）が、fetch-page.ts でページを取って抜き、読者が開いたときにまだ抜いていなければ、
 * そのリクエストの中で抜く（PDF は、そのリクエストでは取らず抜かず、抜く仕事を積む。決定の 14）。
 * サニタイズした本文は、DB の行（db/page-contents.ts の表）に入れる（置き場には置かない）。結果は全員で共有する。
 *
 * 抜く処理は緩衝層（platform.pageContent。Rust）が持つ。記事の URL が PDF なら、抜く仕事が PDF を保管し、
 * そのバイト列（保管済みなら置き場から読んだもの）から、緩衝層（platform.pdfText。抜くたびに起こす Rust の子の
 * プロセス）で文字を抜き、ページの本文と同じ行に書く（決定の 31）。子のプロセスを起こせなければ、仕事を
 * やり直す（PdfTextUnavailableError）。落ちた・止めた・形が違う・短すぎるときは、抜けなかったと記録する
 *
 * ページを取りにいくときは、同じホストへは 1 本ずつにし（決定の 17）、robots.txt を守る（決定の 18）。
 * どちらの状態も、プロセスのメモリに持つ（Sendo は 1 つのプロセスで動く）。
 *
 * 抜いたあとに積む仕事と、保存容量・開いたときの仕事の確かめは、呼ぶ側が渡す PageContentHooks で行う（作るのは
 * jobs/after-extract.ts の pageContentHooks）。fetcher は jobs を読み込まない（../../src/jobs のような回り道のパスでも。
 * biome.json の noRestrictedImports）
 */
import { getArticlePdfKey, reservePdfFetch } from "../db/article-pdfs";
import { getArticlePageUrl } from "../db/articles";
import { MAX_CONTENT_BYTES } from "../db/content";
import {
  getPageContent,
  PAGE_CONTENT_RETRY_MS,
  recordExtractedPageContent,
  recordFailedPageContent,
} from "../db/page-contents";
import { longResponseSlots } from "../lib/response-slots";
import {
  findEmbedMarkers,
  findImgurPosts,
  sanitizeHtml,
  speakerdeckMarkerHtml,
  youtubeMarkerHtml,
} from "../lib/sanitize-html";
import type { ExtractedPage, PageContentExtractor, Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { pdfFetchLimits, type ReportFeedBudget, storeArticlePdf } from "./article-pdf";
import { FetchPageError, type fetchPage } from "./fetch-page";
import { GateTicket } from "./host-gate";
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
  "db" | "content" | "fetch" | "now" | "configValues" | "jobs" | "pdfText"
>;

/** 抜く前に確かめることと、抜いたあとの処理。jobs の側（jobs/after-extract.ts）が作って渡す */
export type PageContentHooks = {
  /** 保存容量が上限に届いておらず、行を書けそうか */
  canStore(): Promise<boolean>;
  /** 開いたときに積んだ、その記事の抜く仕事がまだ終わっていないか（決定の 14） */
  hasUnfinishedInteractiveExtract(articleId: string): Promise<boolean>;
  /** 抜いた本文の行を書いた */
  extracted(articleId: string): Promise<void>;
  /** 抜けなかったと記録した */
  failed(articleId: string): Promise<void>;
  /** 行（抜いた本文、PDF）を書けなかった。bytes は書こうとした行の見積もり */
  reportFeedBudget: ReportFeedBudget;
};

/**
 * ページを取りにいって抜いた結果。html は抜けなければ null。pdf は、記事の URL の PDF を保管してあるか。pdfDetected は、
 * 開いたときの抜き取りで PDF が返り、読まずにやめたか（決定の 14）
 */
type ExtractOutcome = {
  html: string | null;
  pdf: boolean;
  pdfDetected?: boolean;
  /** 抜く仕事が取って保管した PDF のバイト列。ここから文字を抜く（決定の 31） */
  pdfBytes?: Uint8Array;
};

/**
 * 誰が抜くか。request は読者が開いたときの抜き取りで、PDF を取らず、保管した PDF からも抜かない（決定の 14）。job は
 * 裏の抜く仕事で、PDF を取って保管する（決定の 27、28）
 */
type ExtractMode = "request" | "job";

/**
 * 同じ記事を、同じプロセスで同時に抜かないようにする（抜く仕事と、開いたときの抜き取りが重なった
 * とき、取りにいくのを 1 回にする）。別のプロセスとの重なりは、DB に書く文の中で確かめる
 * （db/page-contents.ts）。鍵は、誰が抜くかと記事の ID。開いたときの抜き取りは、抜く仕事の取得に相乗りする
 * （PDF を取るのは仕事の側）。抜く仕事は、開いたときの抜き取りが終わるのを待ってから、行を見て決める（そちらは PDF を
 * 保管しないので、PDF と分かってやめていれば、仕事が取りにいく）
 */
const inflight = new Map<string, { task: Promise<PageContentResult>; ticket: GateTicket }>();

const inflightKey = (mode: ExtractMode, articleId: string) => `${mode}:${articleId}`;

// サイト紹介やコメント欄の案内だけを抜いた結果を、本文として保存しないための下限。
// サニタイズ後の文字を数える。HTML の長さや、抜く処理が返す文字数は使わない。
const MIN_PAGE_TEXT_LENGTH = FIXED_VALUES.pageTextLowestChars.value;

/**
 * 読者が開いたときに、記事のページの本文を返す。抜いてあれば行から、なければ取りにいって抜く。
 * 抜けなかった記事は、PAGE_CONTENT_RETRY_MS たつまで取りにいき直さない。
 *
 * PDF は、このリクエストの中では取らず、抜かない（決定の 14）。取りにいった応答が PDF なら、読まずにやめ、開いたときの
 * 印を付けた抜く仕事を積む。PDF の行があって抜き直すときも、仕事を積むだけにする。その記事の開いたときの抜く仕事が
 * まだ終わっていなければ、取りにいかず、仕事も積まない。どちらも抜けなかったと記録せず、全文をまだ抜いていないときと
 * 同じに返す
 *
 * そのリクエストの中で抜くのは、全体で同時に 1 つまで（docs/decisions/long-responses.md の 4）。取りにいく前に枠を取り、
 * 抜き終えるか失敗したら返す。埋まっていれば取りにいかず、抜く仕事を積んで、全文をまだ抜いていないときと同じに返す。
 * 同じ記事をほかの読者が抜いている最中なら、枠を取らずにその結果を待つ。開いたときに積む仕事は、積んだ利用者
 * （userId）ごとに、まだ終わっていないものを 8 件までにする（enqueueInteractiveExtract）
 */
export async function loadPageContent(
  platform: PageContentPlatform,
  extractor: PageContentExtractor,
  hooks: PageContentHooks,
  articleId: string,
  userId: string,
): Promise<PageContentResult> {
  const row = await getPageContent(platform.db, articleId);
  const pdf = (await getArticlePdfKey(platform.db, articleId)) !== undefined;
  if (row?.status === "extracted" && row.html !== null) {
    return { status: "ok", html: row.html, pdf };
  }
  const retrying =
    row === undefined ||
    platform.now().getTime() - row.attemptedAt.getTime() >= PAGE_CONTENT_RETRY_MS;
  if (pdf) {
    // 保管した PDF から抜き直すのは、仕事だけ（決定の 14、31）。抜けていなければ、空の本文で PDF があることを伝える
    // （決定の 30）
    if (retrying) await enqueueInteractiveExtract(platform, articleId, userId);
    return { status: "ok", html: "", pdf };
  }
  if (!retrying) return { status: "unavailable" };
  // 抜く仕事が取りにいっている記事は、その結果を待つ（読者の位置へ並び直す。決定の 17）
  const running = inflight.get(inflightKey("job", articleId));
  if (running) {
    running.ticket.promote();
    // 仕事が PDF の文字を抜く子のプロセスを起こせず、やり直しになったときは、まだ抜いていないときと同じに返す
    return running.task.catch((error: unknown) => {
      if (error instanceof PdfTextUnavailableError) return { status: "unavailable" } as const;
      throw error;
    });
  }
  // 開いたときに積んだ抜く仕事がまだ終わっていなければ、取りにいかない（決定の 14）
  if (await hooks.hasUnfinishedInteractiveExtract(articleId)) {
    return { status: "unavailable" };
  }
  const article = await getArticlePageUrl(platform.db, articleId);
  if (!article?.url) return { status: "unavailable" };
  // ほかの読者が同じ記事を抜いている最中なら、枠を取らずにその結果を待つ
  const reading = inflight.get(inflightKey("request", articleId));
  if (reading) return reading.task;
  // 抜く前に、開いたときの抜き取りの枠（全体で 1 つ）を取る。埋まっていれば、抜く仕事に回す（決定の 4）
  const release = longResponseSlots(platform, "pageContentOnOpen").acquire(userId);
  if (release === null) {
    await enqueueInteractiveExtract(platform, articleId, userId);
    return { status: "unavailable" };
  }
  // 読者が待っているので、抜く仕事より前に並べる
  try {
    return await extractOnce(
      platform,
      extractor,
      hooks,
      { id: articleId, url: article.url },
      "request",
      userId,
    );
  } finally {
    release();
  }
}

/**
 * 抜く仕事（extract-page）。まだ結果の行がなければ抜く。抜けなかった記録があれば、仕事ではやり直さない（決定の 14）。
 *
 * 開いたときに積んだ仕事（interactive）は、開いたときの抜き取りの代わりに、抜けなかった記録から 1 日たっていれば
 * 取りにいき直す（PDF の行があれば、保管した PDF から抜き直す）。抜けた行があれば、どちらも何もしない
 */
export async function extractPageContentOnce(
  platform: PageContentPlatform,
  extractor: PageContentExtractor,
  hooks: PageContentHooks,
  articleId: string,
  options: { interactive?: boolean } = {},
): Promise<void> {
  // 開いたときの抜き取りが取りにいっていれば、その結果を待ってから決める（同じページを続けて取りにいかないため）。PDF と
  // 分かってやめていれば、行がないので、仕事が取りにいく
  await inflight.get(inflightKey("request", articleId))?.task.catch(() => {});
  const row = await getPageContent(platform.db, articleId);
  if (row?.status === "extracted") return;
  if (row !== undefined) {
    if (!options.interactive) return;
    if (platform.now().getTime() - row.attemptedAt.getTime() < PAGE_CONTENT_RETRY_MS) return;
  }
  const article = await getArticlePageUrl(platform.db, articleId);
  // 記事が消えた（片付けられた）か、URL がない
  if (!article?.url) return;
  await extractOnce(platform, extractor, hooks, { id: articleId, url: article.url }, "job");
}

/**
 * 開いたときの印を付けた抜く仕事を、記事ごとの枠にまだ仕事がなく、積んだ利用者のまだ終わっていない開いたときの抜く仕事が
 * 8 件未満のときだけ積む（決定の 14、docs/decisions/long-responses.md の 4）。確かめるのと積むのは同じ文で行う
 */
async function enqueueInteractiveExtract(
  platform: Pick<Platform, "jobs">,
  articleId: string,
  userId: string,
): Promise<void> {
  await platform.jobs.enqueue([{ type: "extract-page", articleId, interactive: true, userId }], {
    onlyIfIdle: true,
    perUserLimit: FIXED_VALUES.pageContentOnOpenJobsPerUserCount.value,
  });
}

/** 同じ記事を同時に抜かないようにして、抜いて記録する */
function extractOnce(
  platform: PageContentPlatform,
  extractor: PageContentExtractor,
  hooks: PageContentHooks,
  article: { id: string; url: string },
  mode: ExtractMode,
  /** 開いたときの抜き取りで、開いた利用者（PDF と分かって仕事を積むときに、中身に持たせる） */
  userId?: string,
): Promise<PageContentResult> {
  const key = inflightKey(mode, article.id);
  const running = inflight.get(key);
  if (running) return running.task;
  const ticket = new GateTicket(mode === "request" ? "interactive" : "background");
  // 抜く仕事（外の仕事）だけが Rust の作業の領域を使う（docs/decisions/jobs.md の 2）。抜く仕事が動いている記事を読者が
  // 開くと、読者はその仕事に合流する（loadPageContent）ので、照合は外の仕事として作業の領域の順を待つ
  const workArea = mode === "job" ? rustWorkArea : undefined;
  const task = extractAndRecord(
    platform,
    extractor,
    hooks,
    article,
    ticket,
    mode,
    workArea,
    userId,
  ).finally(() => inflight.delete(key));
  inflight.set(key, { task, ticket });
  return task;
}

async function extractAndRecord(
  platform: PageContentPlatform,
  extractor: PageContentExtractor,
  hooks: PageContentHooks,
  article: { id: string; url: string },
  ticket: GateTicket,
  mode: ExtractMode,
  workArea: RustWorkArea | undefined,
  userId: string | undefined,
): Promise<PageContentResult> {
  // PDF の行がある記事は、取りにいき直さず、保管した PDF から抜く（決定の 14、31）。抜く仕事だけがここに来る
  const storedPdfKey = await getArticlePdfKey(platform.db, article.id);
  if (storedPdfKey === undefined && !(await hooks.canStore())) {
    return { status: "unavailable" };
  }
  const outcome: ExtractOutcome =
    storedPdfKey !== undefined
      ? { html: null, pdf: true }
      : await extract(platform, extractor, hooks, article, ticket, mode, workArea);
  const { pdf, pdfDetected } = outcome;
  if (pdfDetected) {
    // 開いたときに PDF が返った。抜けなかったと記録せず、抜く仕事に任せる（決定の 14）。pdfDetected は開いたときの
    // 抜き取りでだけ立つので、開いた利用者がいる
    if (userId !== undefined) await enqueueInteractiveExtract(platform, article.id, userId);
    return { status: "unavailable" };
  }
  let html = outcome.html;
  if (pdf && mode === "job") {
    // 保管した PDF から文字を抜く（決定の 31）。今取った PDF はそのバイト列を、保管済みなら置き場から読む
    const bytes =
      outcome.pdfBytes ??
      (storedPdfKey !== undefined ? await platform.content.getBytes(storedPdfKey) : null);
    if (bytes === null) {
      console.warn("the stored article pdf is missing", { articleId: article.id });
    } else {
      html = await extractPdfText(
        platform,
        { articleId: article.id, url: article.url, bytes },
        workArea,
      );
    }
  }
  if (html === null) {
    // 抜けなかった。PDF を保管した記事も、文字が抜けなければ抜けなかったと記録する（決定の 30、31）
    await recordFailedPageContent(platform.db, { articleId: article.id, now: platform.now() });
    // ページの判定を待たずに訳すかどうかを決め、フィードの本文で解析する（jobs/after-extract.ts）
    await hooks.failed(article.id);
    // PDF を保管した記事は、文字が抜けなくても、空の本文で PDF があることを伝える（決定の 30）
    return pdf ? { status: "ok", html: "", pdf } : { status: "unavailable" };
  }
  // 抜く仕事と開いたときの抜き取りが重なったら、先に書いたほうが残る。残ったほうを返す
  const stored = await recordExtractedPageContent(platform.db, {
    articleId: article.id,
    html,
    now: platform.now(),
  });
  if (stored === null) {
    // 保存容量か、記事のフィードの予算で書けなかったことがある。予算なら構造化ログに出す（docs/decisions/retention.md の 8）
    await hooks.reportFeedBudget(
      article.id,
      FIXED_VALUES.extractionRowBytes.value + new TextEncoder().encode(html).length,
    );
    return { status: "unavailable" };
  }
  // 抜いた本文の言語の判定、解析、検索の索引の仕事を積む（jobs/after-extract.ts）
  await hooks.extracted(article.id);
  return { status: "ok", html: stored, pdf };
}

/**
 * ページを取りにいって本文を抜き、サニタイズする。抜けなければ html は null（理由はログにだけ出す）。記事の URL が
 * YouTube の動画なら、取りにいかずに印だけの全文を返す。PDF が返ったら、抜く仕事は保管して、文字を抜くために
 * バイト列を返し（決定の 27、28、31）、開いたときの抜き取りは読まずにやめる（pdfDetected。決定の 14）
 */
async function extract(
  platform: Pick<Platform, "db" | "content" | "fetch" | "now" | "configValues">,
  extractor: PageContentExtractor,
  hooks: Pick<PageContentHooks, "reportFeedBudget">,
  article: { id: string; url: string },
  ticket: GateTicket,
  mode: ExtractMode,
  workArea: RustWorkArea | undefined,
): Promise<ExtractOutcome> {
  const failed: ExtractOutcome = { html: null, pdf: false };
  // 記事の URL が YouTube の動画なら、YouTube のページを取りにいかず、印のリンク 1 つだけの全文にする（決定の 24）。
  // 印には、oEmbed の画像を足す（決定の 25。下限は確かめない）
  const videoId = youtubeVideoId(article.url);
  if (videoId !== null) {
    const watch = youtubeWatchUrl(videoId);
    const marker = await addEmbedImages(platform, youtubeMarkerHtml(videoId), watch, ticket);
    return { html: marker.html, pdf: false };
  }
  const detail = { articleId: article.id };
  let page: Awaited<ReturnType<typeof fetchPage>>;
  try {
    // 記事の URL が PDF なら、抜く仕事は大きさと時間の上限を PDF のものにして取る（決定の 27）。開いたときの抜き取りは
    // PDF と分かったところで読むのをやめる（決定の 14）
    page = await politeFetchPage(platform, article.url, ticket, {
      pdf:
        mode === "job"
          ? {
              ...pdfFetchLimits(platform),
              // 本文を読む前に、記事のフィードの PDF の試みを 1 回分確保する（決定の 27）
              beforeRead: () =>
                reservePdfFetch(platform.db, {
                  articleId: article.id,
                  perFeedPerDay: platform.configValues.pdfFetchesPerFeedPerDayCount,
                }),
            }
          : { detectOnly: true },
    });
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

  if (page.pdf && mode === "request") return { html: null, pdf: false, pdfDetected: true };
  if (page.pdf) {
    // 先頭のバイトを確かめてから置く。置けなければ、抜けなかったものとして記録する（決定の 27、28）
    const stored = await storeArticlePdf(
      platform,
      { articleId: article.id, bytes: page.bytes },
      hooks.reportFeedBudget,
    );
    if (stored.status !== "stored") {
      console.warn("could not store the article pdf", { ...detail, reason: stored.status });
      return failed;
    }
    return { html: null, pdf: true, pdfBytes: page.bytes };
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
    articleUrl: article.url,
    page,
    extracted,
    ticket,
    workArea,
    detail,
  });
  return { html, pdf: false };
}

/** PDF の文字を抜く子のプロセスを起こせなかった（sendo の側の問題）。仕事をやり直す（決定の 31） */
export class PdfTextUnavailableError extends Error {
  constructor(reason: string) {
    super(`could not start the pdf text process: ${reason}`);
    this.name = "PdfTextUnavailableError";
  }
}

/**
 * PDF のバイト列から文字を抜き、全文にする（決定の 31）。子のプロセスは Rust の作業の領域の 1 つを使い、子が
 * 終わってから返す（docs/decisions/jobs.md の 2）。抜いた本文はサニタイズし、256KB を超えたらページの切れ目まで
 * 戻し、下限（100 文字）を確かめる。19〜22、25 の本文の領域の判定と画像の処理は当てない。抜けなければ null
 * （理由はログにだけ出す）。子のプロセスを起こせなければ PdfTextUnavailableError を投げる（仕事のやり直し）
 */
export async function extractPdfText(
  platform: Pick<Platform, "pdfText">,
  input: { articleId: string; url: string; bytes: Uint8Array },
  workArea: RustWorkArea | undefined,
): Promise<string | null> {
  const { html } = await readPdfText(
    platform,
    { url: input.url, bytes: input.bytes, detail: { articleId: input.articleId } },
    workArea,
  );
  return html;
}

/**
 * PDF のバイト列から、全文（extractPdfText と同じ。抜けなければ null）と文書情報のタイトルを読む（決定の 31）。
 * タイトルは、子のプロセスが返したまま（空なら null）で、本文が下限に満たなくても返す。子のプロセスが落ちた・止めた・
 * 出力の形が違うときは、どちらも null。子のプロセスを起こせなければ PdfTextUnavailableError を投げる
 */
export async function readPdfText(
  platform: Pick<Platform, "pdfText">,
  input: { url: string; bytes: Uint8Array; detail: Record<string, string> },
  workArea: RustWorkArea | undefined,
): Promise<{ html: string | null; title: string | null }> {
  const { detail } = input;
  const run = () => platform.pdfText.extract(input.bytes);
  const result = await (workArea ? workArea.run(run) : run());
  if (result.status === "unavailable") throw new PdfTextUnavailableError(result.reason);
  if (result.status === "failed") {
    console.warn("could not extract the text of the article pdf", {
      ...detail,
      reason: result.reason,
    });
    return { html: null, title: null };
  }
  const title = result.title === "" ? null : result.title;
  const html = fitPdfHtml(sanitizeHtml(result.html, input.url));
  const textLength = [...(htmlToText(html, Number.POSITIVE_INFINITY) ?? "")].length;
  if (textLength < MIN_PAGE_TEXT_LENGTH) {
    console.warn("the text of the article pdf is too short", { ...detail, textLength });
    return { html: null, title };
  }
  return { html, title };
}

/** PDF のページの区切り（決定の 31）。サニタイズしても形は変わらない */
const PDF_PAGE_BREAK = "<hr>";

/**
 * サニタイズした PDF の本文が 256KB を超えたら、後ろのページから落として、超えないページの切れ目まで戻す
 * （決定の 31。子のプロセスはサニタイズする前の大きさで打ち切るので、ふつうは超えない）
 */
function fitPdfHtml(html: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(html).byteLength <= MAX_CONTENT_BYTES) return html;
  const pages = html.split(PDF_PAGE_BREAK);
  while (pages.length > 0) {
    pages.pop();
    const fitted = pages.join(PDF_PAGE_BREAK);
    if (encoder.encode(fitted).byteLength <= MAX_CONTENT_BYTES) return fitted;
  }
  return "";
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
