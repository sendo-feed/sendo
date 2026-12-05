import { reservePdfFetch } from "../db/article-pdfs";
import { findArticleByGuid, insertArticles } from "../db/articles";
import { recordBacklogProgress } from "../db/backlogs";
import { isSitemapFeed } from "../db/feeds";
import { deliverNewArticles } from "../db/inbox";
import {
  clearPageArticleBudgetDeferral,
  deferPageArticlesIfOverBudget,
  deletePageArticleCandidate,
  deleteUnsubscribedCandidate,
  findPageArticleFeedsToRepick,
  getPageArticleCandidate,
  giveUpPageArticle,
  markPageArticleBudgetDeferral,
  nextPageArticleCandidate,
  startPageArticleAttempt,
  undoPageArticleAttempt,
} from "../db/page-article-queue";
import {
  getPageContent,
  recordExtractedPageContent,
  recordFailedPageContent,
} from "../db/page-contents";
import type { PageArticleQueueRow } from "../db/schema";
import { hasPdfSignature, pdfFetchLimits, storeArticlePdf } from "../fetcher/article-pdf";
import { type FetchedPage, FetchPageError } from "../fetcher/fetch-page";
import { GateTicket } from "../fetcher/host-gate";
import {
  finishExtractedContent,
  PdfTextUnavailableError,
  readPdfText,
  youtubeMarkerContent,
} from "../fetcher/page-content";
import { MAX_SUMMARY_LENGTH, normalizeText } from "../fetcher/parse-feed";
import { politeFetchPage } from "../fetcher/polite-fetch";
import { rustWorkArea } from "../fetcher/rust-work-area";
import { youtubeVideoId } from "../fetcher/youtube";
import { fetchYoutubeOembed } from "../fetcher/youtube-oembed";
import { loggableError } from "../lib/log-error";
import { youtubeMarkerHtml } from "../lib/sanitize-html";
import type { ArticlePage, Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { enqueueArticleAnalyses } from "./article-analyses";
import { enqueueArticleLanguages } from "./article-languages";
import { enqueueArticleSearch } from "./article-search";
import { notifyBells } from "./bell-notifications";
import { enqueueFeedReclaimIfPressed } from "./feed-storage";
import { canStoreArticles, reportFeedBudgetIfReached, reportStorageRefusal } from "./storage";
import { enqueueQueuedJudges } from "./tag-judging";
import { enqueueDecideTranslations } from "./translations";

/*
 * 記事の一覧のページで見つけた URL を、記事のページを読んでから記事にする仕事（docs/decisions/page-feeds.md の
 * 2〜7）。フィードごとに 1 つ（ジョブの表の一意の枠）で、そのフィードの進めてよい待ちの行を、次に試す時刻の古い
 * 順に 1 件ずつ、1 つの仕事で 10 件まで進める。ページの側の失敗と諦めは、仕事としては成功にし、やり直しは行の
 * 回数と次に試す時刻で行う。記事のページの代わりに PDF が返ったら、PDF から文書情報のタイトルと文字を読み、記事を入れた
 * あとで PDF を保管する（決定の 11。保管と抜き直しは、ふつうのフィードの記事と同じ fetcher/article-pdf.ts と抜く仕事を使う）。
 * 保存容量の上限か、フィードの予算（docs/decisions/retention.md の 8）で取りにいかなかった・記事の行を入れられなかった
 * ときは、回数に数えず、残りの行も続きの仕事も積まずに終え、次の裏の区切りで拾う（決定の 5 の 5、7 の 1）。予算のときは、
 * フィードに後回しの印を付け、待ちの行を積み残しの遅れに数えない（決定の 8。db/page-article-queue.ts）。
 */

/** 1 つの仕事が進める待ちの行 */
const PER_JOB = FIXED_VALUES.pageArticlePerJobCount.value;

/** この回数の試みで一時的な失敗が続いたら諦める */
const MAX_ATTEMPTS = FIXED_VALUES.pageArticleMaxAttemptsCount.value;

/** 一時的な失敗の 1 回目から 4 回目のあとに、次に試すまでの長さ（ミリ秒）。5 回目の前も最後の長さにする */
const RETRY_DELAYS_MS = FIXED_VALUES.pageArticleRetryMinutes.value.map(
  (minutes) => minutes * 60_000,
);

/** 見つけた時刻からこの長さ以上あとの公開日時は、ないものとして扱う */
const FUTURE_TOLERANCE_MS = FIXED_VALUES.pageArticleFutureToleranceDays.value * 24 * 60 * 60 * 1000;

/** タイトルを切る長さ（ふつうのフィードと同じ） */
const TITLE_CHARS = FIXED_VALUES.pageArticleTitleChars.value;

/**
 * そのフィードの記事のページの仕事を積む。枠に未着手の仕事があれば積まない（着手済みの仕事があっても積み、
 * それが終わるまで取り出されない）。積めなくても呼んだ側は失敗にしない（裏の区切りの拾い直しが拾う）
 */
export async function enqueuePageArticles(
  platform: Pick<Platform, "jobs">,
  feedId: string,
): Promise<void> {
  try {
    await platform.jobs.enqueue([{ type: "fetch-page-articles", feedId }], {
      unlessWaiting: true,
    });
  } catch (error) {
    console.warn("could not enqueue page articles; retrying at the next background slot", {
      feedId,
      error: loggableError(error),
    });
  }
}

/**
 * 裏の区切りで、進めてよい待ちの行のあるフィードを PAGE_ARTICLE_REPICK_PER_SCHEDULE_COUNT まで拾い、仕事を積み
 * 直す（決定の 5）。積めなかった仕事、やり直しの行、落ちた仕事の行はここで拾う
 * @returns 拾ったフィードの数
 */
export async function enqueuePageArticleRepicks(
  platform: Pick<Platform, "db" | "jobs" | "now" | "configValues">,
): Promise<number> {
  const feedIds = await findPageArticleFeedsToRepick(platform.db, {
    now: platform.now(),
    limit: platform.configValues.pageArticleRepickPerScheduleCount,
  });
  for (const feedId of feedIds) await enqueuePageArticles(platform, feedId);
  return feedIds.length;
}

/** 1 件を進めた結果。storage は保存容量の空きを待って終えた（その仕事は残りを進めない） */
type StepOutcome = "done" | "storage";

/**
 * フィードの待ちの行を、次に試す時刻の古い順に 1 件ずつ、10 件まで進める（決定の 5）。残りがあれば、続きの仕事を
 * 積む。保存容量の空きを待って終えた件があれば、残りを進めず、続きの仕事も積まない（次の裏の区切りで拾う）
 */
export async function runPageArticles(platform: Platform, feedId: string): Promise<void> {
  const done: string[] = [];
  for (let step = 0; step < PER_JOB; step++) {
    const row = await nextPageArticleCandidate(platform.db, {
      feedId,
      now: platform.now(),
      except: done,
    });
    if (!row) return;
    done.push(row.id);
    if ((await advance(platform, row.id)) === "storage") return;
  }
  const rest = await nextPageArticleCandidate(platform.db, {
    feedId,
    now: platform.now(),
    except: [],
  });
  if (rest) await enqueuePageArticles(platform, feedId);
}

/** 取りにいく前に増やした回数と、送る前の次に試す時刻（保存容量で断られたときに戻す） */
type Attempt = { attempts: number; previousNextAttemptAt: Date };

/** 記事にする中身 */
type ArticleFields = {
  title: string;
  summary: string | null;
  publishedAt: Date;
  /** 公開時刻が分かるか（記事のページの日時を使ったときだけ） */
  timeKnown: boolean;
  /** 抜いてサニタイズした本文。抜けなければ null */
  html: string | null;
  /** YouTube の oEmbed から採ったサムネイルと作者（決定の 10）。ほかの記事は null */
  thumbnailUrl: string | null;
  author: string | null;
  /**
   * 記事のページの代わりに返った PDF（先頭が `%PDF-` であることは確かめ済み。決定の 11）。記事の行を入れたあとに
   * 保管する。ほかの記事は省く
   */
  pdf?: Uint8Array;
};

/** 待ちの行を 1 件進める（決定の 5 の 1〜7） */
async function advance(platform: Platform, id: string): Promise<StepOutcome> {
  const { db } = platform;
  // 1. 行がないか、諦めていれば何もしない
  const row = await getPageArticleCandidate(db, id);
  if (!row || row.givenUpAt !== null) return "done";
  // 2. 購読している人がいなければ、行を消す
  if (await deleteUnsubscribedCandidate(db, row.id)) {
    await recordBacklogProgress(db, "page-article");
    return "done";
  }
  // 3. 前の回が記事を入れたあとで落ちていれば、次に試す時刻によらず続きから進める
  const existing = await findArticleByGuid(db, { feedId: row.feedId, guid: row.guid });
  if (existing) return afterInsert(platform, row, existing.id, null);
  // 4. 次に試す時刻が来ていなければ、何もしない
  const now = platform.now();
  if (row.nextAttemptAt.getTime() > now.getTime()) return "done";
  // 5. 保存容量が上限に届いているか、そのフィードの使用量に記事の行の最小の見積もりを足すと予算を超えるなら、
  // 取りにいかず、回数に数えない（次の裏の区切りで拾う）。予算で取りにいかなかったフィードには後回しの印を付け、
  // 待ちの行を遅れに数えない。全体の上限のときは印を消す（決定の 8、system-status.md の 2）
  if (!(await canStoreArticles(platform))) {
    await clearPageArticleBudgetDeferral(db, row.feedId);
    return "storage";
  }
  if (await deferPageArticlesIfOverBudget(db, row.feedId)) {
    await reportFeedBudgetIfReached(platform, { feedId: row.feedId }, null);
    await enqueueFeedReclaimIfPressed(platform, row.feedId);
    return "storage";
  }
  // 予算の確かめを通っても、印はここでは消さない。記事の行が予算で断られ続けるフィードで、取りにいく間だけ遅れに
  // 数えないため。予算で断られずに終えたときに消す（決定の 8、system-status.md の 2）
  const outcome = await attemptRow(platform, row, now);
  if (outcome === "done") await clearPageArticleBudgetDeferral(db, row.feedId);
  return outcome;
}

/** 待ちの行を、取りにいく前の確かめを通ったあとから進める（決定の 5 の 6、7） */
async function attemptRow(
  platform: Platform,
  row: PageArticleQueueRow,
  now: Date,
): Promise<StepOutcome> {
  const { db } = platform;
  // 6. 5 回目の途中で落ちた行は、取りにいかずに諦める。そうでなければ、取りにいく前に回数を進める
  if (row.attempts >= MAX_ATTEMPTS) return giveUp(platform, row, null);
  const attempts = row.attempts + 1;
  const delay = RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length) - 1] ?? 0;
  const started = await startPageArticleAttempt(db, {
    id: row.id,
    attempts: row.attempts,
    nextAttemptAt: new Date(now.getTime() + delay),
  });
  if (!started) return "done";
  const attempt: Attempt = { attempts, previousNextAttemptAt: row.nextAttemptAt };

  const ticket = new GateTicket("background");
  const detail = { feedId: row.feedId, candidateId: row.id };
  // 記事の URL が YouTube の動画なら、YouTube のページを取りにいかず、oEmbed で記事にする（決定の 10）。
  // 動画の URL かどうかは、見つけたままの URL で見る
  const videoId = youtubeVideoId(row.url);
  if (videoId !== null) return advanceYoutube(platform, row, attempt, { videoId, ticket, detail });

  // 7. 記事のページを取り、本文とタイトル・公開日時・要約を一度に読む。PDF が返ったら、大きさと時間の上限を PDF の
  // ものにし、本文を読む前に、待ちの行のフィードの PDF の試みを 1 回分確保する（決定の 11、content.md の 27）
  let page: FetchedPage;
  try {
    page = await politeFetchPage(platform, row.url, ticket, {
      pdf: {
        ...pdfFetchLimits(platform),
        beforeRead: () =>
          reservePdfFetch(db, {
            feedId: row.feedId,
            perFeedPerDay: platform.configValues.pdfFetchesPerFeedPerDayCount,
          }),
      },
    });
  } catch (error) {
    if (!(error instanceof FetchPageError)) throw error;
    const transient = isTransient(error);
    console.warn("could not fetch the article page of a list page", {
      ...detail,
      code: error.code,
      ...error.detail,
      attempts,
      transient,
    });
    // 一時的な失敗は、次に試す時刻（先に送った）まで待つ。5 回目と、確かな失敗は諦める
    if (transient && attempts < MAX_ATTEMPTS) return "done";
    return giveUp(platform, row, attempt);
  }
  if (page.pdf) return advancePdf(platform, row, attempt, { page, detail });
  let read: ArticlePage;
  try {
    read = await platform.pageContent.readArticlePage({
      bytes: page.bytes,
      contentType: page.contentType,
      url: page.url,
    });
  } catch (error) {
    console.error("could not read the article page", { ...detail, error: loggableError(error) });
    read = { metadata: { title: null, publishedAt: null, description: null }, content: null };
  }
  // タイトルは一覧の見出し、og:title、<title> の順（決定の 2）。どれもなければ記事にしない
  const title = normalizeText(row.title ?? read.metadata.title ?? undefined, TITLE_CHARS);
  if (title === null) return giveUp(platform, row, attempt);
  const html = await finishExtractedContent(platform, platform.pageContent, {
    articleUrl: row.url,
    page,
    extracted: read.content,
    ticket,
    // 記事のページの仕事は外の仕事なので、照合で Rust の作業の領域を使う（docs/decisions/jobs.md の 2）
    workArea: rustWorkArea,
    detail,
  });
  // 公開日時は記事のページの日時、一覧の日付、見つけた時刻の順。印は記事のページの日時のときだけ（決定の 3）
  const pageDate = usableDate(row, read.metadata.publishedAt);
  return insertArticle(
    platform,
    row,
    {
      title,
      summary: normalizeText(read.metadata.description ?? undefined, MAX_SUMMARY_LENGTH),
      publishedAt: pageDate ?? listedOrFound(row),
      timeKnown: pageDate !== null,
      html,
      thumbnailUrl: null,
      author: null,
    },
    attempt,
  );
}

/**
 * 記事の URL が YouTube の動画の行を、oEmbed で記事にする（決定の 10）。タイトルは一覧の見出し、なければ oEmbed の
 * title。公開日時は一覧の日付、なければ見つけた時刻（印は付けない）。要約は null、サムネイルと作者は oEmbed から。
 * 見出しがあれば、oEmbed が取れなくてもサムネイルと作者なしで記事にする。見出しがなければ、取れなかったことを
 * 4 の分け方で扱い、一時的なものはやり直し、確かなもの（title がないときを含む）は諦める。全文は、印のリンク
 * 1 つだけの全文（docs/decisions/content.md の 24）にする
 */
async function advanceYoutube(
  platform: Platform,
  row: PageArticleQueueRow,
  attempt: Attempt,
  input: { videoId: string; ticket: GateTicket; detail: Record<string, string> },
): Promise<StepOutcome> {
  const result = await fetchYoutubeOembed(platform, input.videoId, input.ticket);
  const oembed = result.ok ? result.oembed : null;
  if (!result.ok) {
    console.warn("could not fetch the youtube oembed of a list page", {
      ...input.detail,
      code: result.code,
      httpStatus: result.httpStatus,
      attempts: attempt.attempts,
      transient: result.transient,
    });
  }
  const title = row.title ?? oembed?.title ?? null;
  if (title === null) {
    // 一時的な失敗は、次に試す時刻（先に送った）まで待つ。5 回目と、確かな失敗は諦める
    if (!result.ok && result.transient && attempt.attempts < MAX_ATTEMPTS) return "done";
    return giveUp(platform, row, attempt);
  }
  return insertArticle(
    platform,
    row,
    {
      title,
      summary: null,
      publishedAt: listedOrFound(row),
      timeKnown: false,
      // 全文は、印のリンク 1 つだけ（docs/decisions/content.md の 24）。印の画像は、ここで取った oEmbed の結果で
      // 足し、取り直さない（取れなかったら画像なし。content.md の 25）
      html: youtubeMarkerContent(input.videoId, oembed?.thumbnailUrl ?? null),
      thumbnailUrl: oembed?.thumbnailUrl ?? null,
      author: oembed?.authorName ?? null,
    },
    attempt,
  );
}

/**
 * 記事のページの代わりに PDF が返った行を記事にする（決定の 11）。先頭が `%PDF-` でなければ、確かな失敗として諦める
 * （決定の 4）。Rust の子のプロセスで文書情報のタイトルと文字を読み、タイトルは一覧の見出し、なければ文書情報の
 * タイトル。どちらもなければ諦める。公開日時は一覧の日付、なければ見つけた時刻（印は付けない）、要約は null。
 * 子のプロセスを起こせなければ、一時的な失敗として、次に試す時刻（先に送った）まで待つ（5 回目は諦める）。文字が
 * 抜けなければ、読めたタイトルで記事にし、抜けなかったと記録する。PDF は記事の行を入れたあとに保管する
 */
async function advancePdf(
  platform: Platform,
  row: PageArticleQueueRow,
  attempt: Attempt,
  input: { page: FetchedPage; detail: Record<string, string> },
): Promise<StepOutcome> {
  const { page, detail } = input;
  if (!hasPdfSignature(page.bytes)) {
    console.warn("the pdf of a list page does not start with %PDF-", detail);
    return giveUp(platform, row, attempt);
  }
  let text: Awaited<ReturnType<typeof readPdfText>>;
  try {
    // 記事のページの仕事は外の仕事なので、子のプロセスは Rust の作業の領域を使う（docs/decisions/jobs.md の 2）
    text = await readPdfText(platform, { url: row.url, bytes: page.bytes, detail }, rustWorkArea);
  } catch (error) {
    if (!(error instanceof PdfTextUnavailableError)) throw error;
    console.warn("could not start the pdf text process for a list page", {
      ...detail,
      error: loggableError(error),
      attempts: attempt.attempts,
    });
    if (attempt.attempts < MAX_ATTEMPTS) return "done";
    return giveUp(platform, row, attempt);
  }
  // タイトルは一覧の見出し、PDF の文書情報のタイトルの順。どちらもなければ記事にしない（決定の 11）
  const title = normalizeText(row.title ?? text.title ?? undefined, TITLE_CHARS);
  if (title === null) return giveUp(platform, row, attempt);
  return insertArticle(
    platform,
    row,
    {
      title,
      summary: null,
      publishedAt: listedOrFound(row),
      timeKnown: false,
      html: text.html,
      thumbnailUrl: null,
      author: null,
      pdf: page.bytes,
    },
    attempt,
  );
}

/**
 * 諦める（決定の 4）。一覧の見出しがあれば、その見出しと一覧の日付（なければ見つけた時刻）で記事にし、本文は
 * 抜けなかったと記録する（記事の URL が YouTube の動画なら、印のリンク 1 つだけの全文にする。docs/decisions/content.md
 * の 24）。見出しがなければ、記事にせず諦めた時刻を書く
 */
async function giveUp(
  platform: Platform,
  row: PageArticleQueueRow,
  attempt: Attempt | null,
): Promise<StepOutcome> {
  if (row.title === null) {
    if (await giveUpPageArticle(platform.db, { id: row.id, now: platform.now() })) {
      await recordBacklogProgress(platform.db, "page-article");
    }
    return "done";
  }
  const videoId = youtubeVideoId(row.url);
  return insertArticle(
    platform,
    row,
    {
      title: row.title,
      summary: null,
      publishedAt: listedOrFound(row),
      timeKnown: false,
      html: videoId === null ? null : youtubeMarkerHtml(videoId),
      thumbnailUrl: null,
      author: null,
    },
    attempt,
  );
}

/**
 * 記事の行を入れ、抜いた結果の行を書き、入口を通して待ちの行を消す（決定の 5 の 7）。記事の行が保存容量で
 * 断られたら、待ちの行は残し、増やした回数と次に試す時刻を戻して終える
 */
async function insertArticle(
  platform: Platform,
  row: PageArticleQueueRow,
  fields: ArticleFields,
  attempt: Attempt | null,
): Promise<StepOutcome> {
  const { db } = platform;
  const articleId = crypto.randomUUID();
  // サイトマップの方式の記事には「フィードに載っている」印を付けない（docs/decisions/page-feed-sitemaps.md の 11）。
  // カードの方式の記事は、印を付けて作る（記事の行の既定。一覧から消えたら、次に最後まで読めた取得が外す）
  const sitemap = await isSitemapFeed(db, row.feedId);
  const inserted = await insertArticles(db, [
    {
      id: articleId,
      feedId: row.feedId,
      guid: row.guid,
      url: row.url,
      title: fields.title,
      summary: fields.summary,
      author: fields.author,
      thumbnailUrl: fields.thumbnailUrl,
      publishedAt: fields.publishedAt,
      publishedTimeKnown: fields.timeKnown,
      ...(sitemap && { inCurrentFeed: false }),
    },
  ]);
  if (inserted.length === 0) {
    const existing = await findArticleByGuid(db, { feedId: row.feedId, guid: row.guid });
    // 同じ組の記事がすでにあった。その記事で続きを進める
    if (existing) return afterInsert(platform, row, existing.id, null);
    // 保存容量か、フィードの予算（docs/decisions/retention.md の 8）で断られた。容量の空きを待つのは取得先の失敗では
    // ないので、やり直しの間隔を当てない（docs/decisions/page-feeds.md の 7 の 1）
    if (attempt) {
      await undoPageArticleAttempt(db, {
        id: row.id,
        attempts: attempt.attempts,
        nextAttemptAt: attempt.previousNextAttemptAt,
      });
    }
    // 全体の上限で断られたときだけ、全体の片付けを積む。フィードの予算なら、後回しの印を付け（遅れに数えない。決定の
    // 8）、そのフィードの片付けを積む（retention.md の 8）
    if ((await reportStorageRefusal(platform, row.feedId)) === "storage") {
      await clearPageArticleBudgetDeferral(db, row.feedId);
      await platform.jobs.enqueue([{ type: "clean-up" }]);
    } else {
      await markPageArticleBudgetDeferral(db, row.feedId);
      await enqueueFeedReclaimIfPressed(platform, row.feedId);
    }
    return "storage";
  }
  let html = fields.html;
  if (fields.pdf) {
    // 記事の行を入れたあとに PDF を置き、抜いた結果の行の前に PDF の行を書く（決定の 11）。保存容量か PDF の合計の
    // 上限で置けなければ、ふつうのフィードの記事と同じく、PDF なしの記事のまま抜けなかったと記録する（content.md の 28）
    const stored = await storeArticlePdf(platform, { articleId, bytes: fields.pdf });
    if (stored.status !== "stored") {
      console.warn("could not store the pdf of a list page", {
        feedId: row.feedId,
        candidateId: row.id,
        articleId,
        reason: stored.status,
      });
      html = null;
    }
  }
  // 抜いた結果の行を書く（docs/decisions/content.md の 13、14）
  const now = platform.now();
  if (html === null) {
    await recordFailedPageContent(db, { articleId, now });
  } else {
    await recordExtractedPageContent(db, { articleId, html, now });
  }
  return afterInsert(platform, row, articleId, {
    title: fields.title,
    summary: fields.summary,
    publishedAt: fields.publishedAt,
    dated: fields.timeKnown,
  });
}

/**
 * 記事を入れたあとの続き（決定の 5 の 7 の 2〜4、7）。抜いた結果の行がなければ（落ちた、保存容量で断られた）
 * 抜く仕事を積む。受信箱に配り、タグの判定の仕事を積む。この仕事が記事を入れた回（judged）だけ、ベルで判定し、
 * 言語の判定・訳すか・解析を積む（落ちたあとの続きでは、ベルはやり直さず、言語の判定と解析はそれぞれの拾い直しが
 * 拾う）。最後に待ちの行を消す。ここで落ちたら、ジョブの表のやり直しか裏の区切りの拾い直しが、記事のある行
 * として続きから進める（決定の 5 の 3、7）
 */
async function afterInsert(
  platform: Platform,
  row: PageArticleQueueRow,
  articleId: string,
  judged: { title: string; summary: string | null; publishedAt: Date; dated: boolean } | null,
): Promise<StepOutcome> {
  const { db } = platform;
  const content = await getPageContent(db, articleId);
  if (!content) await platform.jobs.enqueue([{ type: "extract-page", articleId }]);
  await deliverNewArticles(db, { feedId: row.feedId }, platform.syncUpdates.notify);
  // 今の版の埋め込みのある記事が受信箱に入れば、判定待ちに積まれている（docs/decisions/auto-tagging.md の 5）
  await enqueueQueuedJudges(platform, { feedId: row.feedId });
  if (judged) {
    // 前回の成功時刻は、見つけた一覧の取得が始めに読んだ値（docs/decisions/notifications.md の 8）
    await notifyBells(platform, {
      previousSuccessAt: row.previousSuccessAt,
      articles: [{ id: articleId, ...judged, body: null }],
    });
    // 言語の判定（feed・metadata・page）。抜く仕事を積んだときは、抜き終えたときにも積まれる
    await enqueueArticleLanguages(platform, [articleId]);
    if (content?.status === "failed") {
      // ページの判定を待たずに、訳すかどうかを決める（docs/decisions/jobs.md の 13）
      await enqueueDecideTranslations(platform, [articleId]);
    }
    if (content) await enqueueArticleAnalyses(platform, [articleId]);
    // 記事の行を入れた文の中で、索引の待ちに入っている。索引の仕事を積む（docs/decisions/article-search.md の 3）。
    // 積めなければ定期実行が拾う
    await enqueueArticleSearch(platform);
  }
  await deletePageArticleCandidate(db, row.id);
  await recordBacklogProgress(db, "page-article");
  return "done";
}

/** 記事のページの日時のうち、見つけた時刻より 1 日以上あとでないもの。なければ null */
function usableDate(row: PageArticleQueueRow, ms: number | null): Date | null {
  if (ms === null || ms >= row.foundAt.getTime() + FUTURE_TOLERANCE_MS) return null;
  return new Date(ms);
}

/** 一覧の日付（見つけた時刻より 1 日以上あとなら使わない）、なければ見つけた時刻 */
function listedOrFound(row: PageArticleQueueRow): Date {
  return usableDate(row, row.listedAt?.getTime() ?? null) ?? row.foundAt;
}

/**
 * 一時的な失敗か（決定の 4）。確かなもの：429 を除く 4xx、HTML でも PDF でもない、大きさの上限（記事のページは 3MB、
 * PDF は PDF_MAX_MIB）を超える、リダイレクトが多すぎる、SSRF の守りで止まる、robots.txt で許されていない。PDF の
 * フィードごとの試みの上限で本文を読まなかった（pdf_limit）のは一時的なもの（決定の 11）。どちらにも入らないものは
 * 一時的なものとして扱う
 */
function isTransient(error: FetchPageError): boolean {
  switch (error.code) {
    case "blocked_url":
    case "robots_disallowed":
    case "not_html":
    case "too_large":
    case "too_many_redirects":
      return false;
    case "pdf_limit":
      return true;
    case "http_status": {
      const status = error.detail?.stage === "article_http" ? error.detail.httpStatus : undefined;
      return status === undefined || status === 429 || status < 400 || status >= 500;
    }
    default:
      return true;
  }
}
