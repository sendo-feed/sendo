import { eq } from "drizzle-orm";
import { getPageContent } from "../db/page-contents";
import { articles } from "../db/schema";
import { configureStorage, readStorageUsage } from "../db/storage";
import {
  ARTICLE_TRANSLATION_BYTES,
  BATCH_BODY_REPAIR_TIMEOUT_MS,
  COPY_BODY,
  COPY_SUMMARY,
  COPY_TITLE,
  claimBatchBodyRepair,
  copyRetranslation,
  countTranslateFailure,
  decideTranslations,
  failBatchArticles,
  failTranslating,
  findCopies,
  finishBatchTranslation,
  finishCopiedBatchArticle,
  finishCopiedTranslating,
  finishTranslating,
  getTranslation,
  listArticleHolders,
  listBatchesToCheck,
  listBatchRows,
  listRetranslationTargets,
  listUndecidedArticles,
  markForBatch,
  NO_BODY_HASH,
  releaseStaleBatchMarks,
  revertStaleTranslating,
  setBatchBody,
  setBatchId,
  skipEmptyBatchArticles,
  unmarkBatch,
  unmarkCheckedBatch,
} from "../db/translations";
import { sanitizeHtml } from "../lib/sanitize-html";
import { notifySync } from "../lib/sync-notify";
import {
  type BatchTranslationRequest,
  type BatchTranslationResult,
  type OnDemandTier,
  type Platform,
  type TranslationSegment,
  type TranslationTier,
  type Translator,
  TranslatorError,
} from "../platform";
import type { TranslationEffort } from "../platform/config";
import { FIXED_VALUES } from "../platform/config-values";
import { storageLimits } from "../platform/resolve-config-values";
import { type BodySegmentCounts, type BodySegments, splitBody } from "../translation/segments";

/** 本文から送る文の合計の上限（Unicode の文字。docs/decisions/translation.md の 3） */
export const MAX_TRANSLATED_BODY_CHARS = FIXED_VALUES.translatedBodyChars.value;

/** 訳した本文（サニタイズしたあと）の大きさの上限（同じく 3） */
export const MAX_TRANSLATED_BODY_BYTES = FIXED_VALUES.translatedBodyBytes.value;

/** 本文の補完に送る量の上限（docs/decisions/translation.md の 4） */
const MAX_BATCH_REPAIRS = FIXED_VALUES.translationRepairArticlesCount.value;
const MAX_REPAIR_SEGMENTS = FIXED_VALUES.translationRepairSegmentsCount.value;
const MAX_REPAIR_CHARS = FIXED_VALUES.translationRepairChars.value;

type BatchRow = Awaited<ReturnType<typeof listBatchRows>>[number];
type TranslatedBatchResult = Extract<BatchTranslationResult, { status: "translated" }>;

interface BatchRepairBudget {
  translator: Translator;
  remaining: number;
}

/**
 * 記事の翻訳が変わったことを、その記事を受信箱に持つ人に知らせる（docs/decisions/sync.md の 9、10）。
 * 受信箱の行の番号は、訳文の表のトリガーが振っている。訳文は記事ごとの共有のデータなので、
 * 求めた人だけでなく、持つ人すべてに知らせる
 */
export async function notifyTranslationChanged(
  platform: Pick<Platform, "db" | "syncUpdates">,
  articleIds: readonly string[],
): Promise<void> {
  if (articleIds.length === 0) return;
  // 知らせは欠けてもよい（クライアントは定期同期も続ける）。相手を読めなくても、済んだ書き込みや
  // 応答を失敗にしない（lib/sync-notify.ts）
  let userIds: string[];
  try {
    userIds = await listArticleHolders(platform.db, articleIds);
  } catch {
    console.warn("could not read whom to notify of translation changes");
    return;
  }
  await notifySync(platform.syncUpdates.notify, userIds);
}

/**
 * 指定した記事について、訳すかどうかを決めて行を作り、持つ人に知らせる（判定のあとの連鎖。
 * docs/decisions/jobs.md の 13、translation.md の 1）。API キーがなければ何もしない
 */
export async function runDecideTranslations(
  platform: Pick<Platform, "db" | "syncUpdates" | "translator">,
  articleIds: readonly string[],
): Promise<number> {
  if (platform.translator === undefined) return 0;
  const decided = await decideTranslations(platform.db, articleIds.length, articleIds);
  await notifyTranslationChanged(
    platform,
    decided.filter((row) => row.delivered).map((row) => row.articleId),
  );
  return decided.length;
}

/**
 * 訳すかどうかを決める仕事を、その記事について積む（判定を保存したとき、ページを抜けなかったと
 * 記録したとき。docs/decisions/jobs.md の 13）。API キーがあり、まだ訳文の行がなく、取り込んでから
 * 1 日以内の、Discord でない記事（translation.md の 2）だけを 1 つの仕事にまとめる。積めなくても呼んだ
 * 側の処理は失敗にしない（5 分ごとの定期実行が拾う）
 */
export async function enqueueDecideTranslations(
  platform: Pick<Platform, "db" | "jobs" | "translator" | "configValues">,
  articleIds: readonly string[],
): Promise<void> {
  if (platform.translator === undefined || articleIds.length === 0) return;
  try {
    const undecided = await listUndecidedArticles(platform.db, [...new Set(articleIds)]);
    // 1 つの仕事に入れる記事の数には上限がある（jobs.md の 4）。多ければ分けて積む
    const jobs = [];
    for (let i = 0; i < undecided.length; i += platform.configValues.languageDetectionPerJobCount) {
      jobs.push({
        type: "decide-translations" as const,
        articleIds: undecided.slice(i, i + platform.configValues.languageDetectionPerJobCount),
      });
    }
    if (jobs.length > 0) await platform.jobs.enqueue(jobs);
  } catch (error) {
    console.warn("could not enqueue translation decisions; retrying at the next schedule", {
      error,
    });
  }
}

type MaintainPlatform = Pick<
  Platform,
  "db" | "translator" | "syncUpdates" | "configValues" | "content"
>;

/**
 * 同じ元記事の、訳し直した訳を写し損ねた行に写し、その記事を持つ人に知らせる（docs/decisions/
 * translation.md の 16）。sourceId を渡したら、その行から写せる行だけ（訳し直した直後）。1 行ずつ
 * 写し、写す元と写す先の条件は写す文の中で確かめる。写せなかった行（容量、状態）は、次の定期実行で
 * また試す
 *
 * @returns 写した行の数
 */
export async function spreadRetranslations(
  platform: Pick<Platform, "db" | "syncUpdates" | "configValues">,
  sourceId?: string,
): Promise<number> {
  const copied: string[] = [];
  try {
    // 1 回に写す行の数（残りは次の定期実行。docs/decisions/jobs.md の 4）
    const limit = platform.configValues.retranslationCopyPerScheduleCount;
    for (const articleId of await listRetranslationTargets(platform.db, { sourceId, limit })) {
      if (await copyRetranslation(platform.db, articleId)) copied.push(articleId);
    }
  } finally {
    // 途中で落ちても、写した行は知らせる
    await notifyTranslationChanged(platform, copied);
  }
  return copied.length;
}

/**
 * 訳文の行の手入れ（docs/decisions/translation.md の 1、4、7、16）。5 分おきの定期実行が積む。
 * 止まった翻訳を戻すのと、訳し直しを写し直すのは、API キーがなくても行う（呼ばないため）。訳すか
 * どうかを決めるのと、バッチで訳すのは、キーがあるときだけ
 */
export async function maintainTranslations(platform: MaintainPlatform): Promise<{
  reverted: number;
  spread: number;
  decided: number;
  written: number;
  sent: number;
}> {
  // 戻したことは、決める前に知らせる（決めるところで落ちても、戻した記事の知らせを欠かない）
  const reverted = await revertStaleTranslating(platform.db);
  await notifyTranslationChanged(platform, reverted);
  // 写すところで落ちても、ほかの手入れを止めない（写し損ねた行は次の定期実行で写す）
  let spread = 0;
  try {
    spread = await spreadRetranslations(platform);
  } catch (error) {
    console.warn("could not spread retranslations; retrying at the next schedule", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const { translator } = platform;
  if (translator === undefined) {
    return { reverted: reverted.length, spread, decided: 0, written: 0, sent: 0 };
  }
  const decided = await decideTranslations(
    platform.db,
    platform.configValues.translationDecidePerJobCount,
  );
  await notifyTranslationChanged(
    platform,
    decided.filter((row) => row.delivered).map((row) => row.articleId),
  );
  // 結果を先に書く（送るところで落ちても、返った訳文を書き損ねない）
  const written = await checkBatches(platform, translator);
  const sent = await sendBatch(platform, translator);
  return { reverted: reverted.length, spread, decided: decided.length, written, sent };
}

/** 訳す記事のタイトル・要約と、本文の置き場の名前 */
function readArticle(platform: Pick<Platform, "db">, articleId: string) {
  return platform.db
    .select({ title: articles.title, summary: articles.summary, contentKey: articles.contentKey })
    .from(articles)
    .where(eq(articles.id, articleId))
    .get();
}

/**
 * queued の記事を、1 つのバッチにして送る（docs/decisions/translation.md の 4）。1 時間たっても
 * バッチの ID がない印は、先に外して待ちに戻す。容量が足りなければ送らない。送れなければ印を残し、
 * 1 時間たったら待ちに戻る（作れたかどうか分からないときに、2 回送らないため）
 *
 * @returns 送った記事の数
 */
async function sendBatch(platform: MaintainPlatform, translator: Translator): Promise<number> {
  const { db } = platform;
  await releaseStaleBatchMarks(db);
  const key = crypto.randomUUID();
  const ids = await markForBatch(db, key, platform.configValues.translationSendPerJobCount);
  if (ids.length === 0) return 0;
  const requests: BatchTranslationRequest[] = [];
  const empty: string[] = [];
  const copied: string[] = [];
  let bodyBytes = 0;
  for (const id of ids) {
    const article = await readArticle(platform, id);
    const body =
      article === undefined ? null : await bodyToTranslate(platform, id, article.contentKey);
    const bodyHash = await bodyFingerprint(body);
    // 同じ元記事から写せる部分は送らず、結果を書く文の中で写す（決定の 16）
    const copies =
      article === undefined ? 0 : copiesFor(article, await findCopies(db, id, bodyHash));
    const segments = [
      ...(article === undefined ? [] : segmentsOf(article, copies)),
      ...((copies & COPY_BODY) === 0 ? (body?.segments.segments ?? []) : []),
    ];
    if (segments.length === 0) {
      if (copies === 0 || article === undefined) {
        empty.push(id);
        continue;
      }
      // すべて写せる。送らずに、この文の中で写す元を選び直して写す。写す元がなくなっていた、容量が
      // 足りないときは、書かずに待ちに戻す
      const written = await finishCopiedBatchArticle(db, {
        articleId: id,
        key,
        copies,
        originalTitle: article.title,
        originalSummary: article.summary,
        bodySource: body?.source ?? null,
        bodyHash,
      });
      if (written) copied.push(id);
      else await unmarkBatch(db, key, [id]);
      continue;
    }
    // 送る本文の文字数で段階を決める（写す本文と、本文を送らない記事は 0。決定の 9）
    const sentBodyChars = body !== null && (copies & COPY_BODY) === 0 ? body.segments.length : 0;
    const tier = translator.batchTier(sentBodyChars);
    // 結果を組み立てるときに、同じ本文で分け直し、送った断片と同じかを照らす。写す部分と、送った条件
    // （結果を書くときに訳したときの条件に写す。決定の 9、18）も覚えておく
    await setBatchBody(db, id, key, {
      source: body?.source ?? null,
      hash: body === null ? null : await segmentsHash(body.segments.segments),
      copies,
      tier,
      ...translator.conditions(tier),
    });
    if (body !== null && (copies & COPY_BODY) === 0) {
      bodyBytes += new TextEncoder().encode(body.html).length;
    }
    requests.push({ id, segments, tier });
  }
  await notifyTranslationChanged(platform, copied);
  // 訳すものがない記事は、訳せないものとして待ちから外す
  const skipped = await skipEmptyBatchArticles(db, key, empty);
  await notifyTranslationChanged(platform, skipped);
  if (requests.length === 0) return 0;
  const all = requests.flatMap((request) => request.segments);
  if (!(await hasRoomForTranslation(platform, all, bodyBytes))) {
    await unmarkBatch(db, key);
    return 0;
  }
  let batchId: string;
  try {
    batchId = await translator.createBatch(requests);
  } catch (error) {
    console.warn("could not send a translation batch", {
      articles: requests.length,
      error: error instanceof Error ? error.message : String(error),
    });
    // 断られた（認証、利用上限など）なら作られていないので、すぐ待ちに戻して次の定期実行で送る。
    // 届かない・時間切れは作れたか分からないので、印を残す（1 時間たったら待ちに戻る）
    if (error instanceof TranslatorError && error.responded) await unmarkBatch(db, key);
    return 0;
  }
  await setBatchId(db, key, batchId);
  return requests.length;
}

/**
 * 送ったバッチを、古い順に見にいき、終わっていれば結果を書く（docs/decisions/translation.md の 4）。
 * 見にいけなければ印を残す。訳せなかった記事と、結果のない記事は、印を外して待ちに戻す。容量が
 * 足りなかった記事やまだ補完中の記事は、印を残して次の定期実行で見直す
 *
 * @returns 訳文を書いた記事の数
 */
async function checkBatches(platform: MaintainPlatform, translator: Translator): Promise<number> {
  const { db } = platform;
  // 書く文の容量のトリガーが、今の上限で確かめるようにする（docs/decisions/translation.md の 12）
  await configureStorage(db, storageLimits(platform.configValues));
  let count = 0;
  const repairBudget = { translator, remaining: MAX_BATCH_REPAIRS };
  const batchIds = await listBatchesToCheck(
    db,
    platform.configValues.translationBatchChecksPerScheduleCount,
  );
  for (const batchId of batchIds) {
    try {
      count += await checkBatch(platform, repairBudget, batchId);
    } catch (error) {
      // 1 つのバッチで落ちても、ほかのバッチと、送るほうを止めない（印は残り、次に見直す）
      console.warn("could not write a translation batch", {
        batchId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return count;
}

/** 1 つのバッチを見にいき、終わっていれば結果を書く。訳文を書いた記事の数を返す */
async function checkBatch(
  platform: MaintainPlatform,
  repairBudget: BatchRepairBudget,
  batchId: string,
): Promise<number> {
  const { db } = platform;
  let status: Awaited<ReturnType<Translator["checkBatch"]>>;
  try {
    status = await repairBudget.translator.checkBatch(batchId);
  } catch (error) {
    console.warn("could not check a translation batch", {
      batchId,
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
  if (status.status === "in_progress") return 0;
  if (status.status === "gone") {
    // もう見られない（結果の期限が過ぎた）。どの記事も訳せなかったものとして数える（決定の 8）
    const changed = await failBatchArticles(db, batchId, { count: true, refused: null });
    await notifyTranslationChanged(platform, changed);
    return 0;
  }
  const rows = new Map((await listBatchRows(db, batchId)).map((row) => [row.articleId, row]));
  const written: string[] = [];
  const keep: string[] = [];
  const failed: string[] = [];
  for (const result of status.results) {
    const row = rows.get(result.id);
    // 知らない記事と、重なった結果は使わない
    if (row === undefined) continue;
    rows.delete(result.id);
    if (result.status !== "translated") {
      const changed = await failBatchArticles(db, batchId, {
        articleId: result.id,
        ...batchFailure(result),
      });
      failed.push(...changed);
      continue;
    }
    try {
      const outcome = await writeBatchResult(platform, batchId, row, result, repairBudget);
      if (outcome === "written") written.push(result.id);
      else if (outcome === "keep") keep.push(result.id);
    } catch (error) {
      // この記事は印を残して次の定期実行で書き直し、ほかの記事は書き続ける
      keep.push(result.id);
      console.warn("could not write a translation batch result", {
        batchId,
        articleId: result.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // 結果のなかった記事は、数えずに待ちに戻す
  await unmarkCheckedBatch(db, batchId, keep);
  await notifyTranslationChanged(platform, [...written, ...failed]);
  return written.length;
}

/**
 * バッチで訳せなかった結果の扱い（docs/decisions/translation.md の 4、8）。拒否はその回で諦める。
 * 待てば通る誤り（一時的な種類）と、モデルを外す判断に数えた要求の形の誤り（決定の 9）は数えない。
 * ほか（上限で切れた・読めない応答、ほかの誤り、expired、canceled）は数える
 */
function batchFailure(result: BatchTranslationResult): {
  count: boolean;
  refused: { category: string | null } | null;
} {
  switch (result.status) {
    case "refused":
      return { count: false, refused: { category: result.category } };
    case "errored":
      // 要求の形の誤りは、モデルを外す判断に数えたときだけ数えない（一度訳せたモデルでの誤りは、
      // 記事の中身によるものとして数える）
      if (result.errorType === "invalid_request_error") {
        return { count: !result.countedForModel, refused: null };
      }
      return {
        count: result.errorType === null || !UNCOUNTED_BATCH_ERRORS.has(result.errorType),
        refused: null,
      };
    default:
      return { count: true, refused: null };
  }
}

/** 回数に数えない、バッチの結果の一時的な誤りの種類（429、529、5xx、時間切れ。決定の 8） */
const UNCOUNTED_BATCH_ERRORS = new Set([
  "rate_limit_error",
  "overloaded_error",
  "api_error",
  "timeout_error",
]);

/**
 * バッチの 1 件の訳を書く。written は書いた、keep は容量不足または補完中で書けなかった、
 * requeue は書かずに待ちに戻す（記事が消えた、送ったときと分け方が違う。ほかの書き込みで訳文が入った）
 */
async function writeBatchResult(
  platform: MaintainPlatform,
  batchId: string,
  row: BatchRow,
  result: TranslatedBatchResult,
  repairBudget: BatchRepairBudget,
): Promise<"written" | "keep" | "requeue"> {
  const { db } = platform;
  const article = await readArticle(platform, result.id);
  if (article === undefined) return "requeue";
  const body =
    row.contentSource === null
      ? null
      : await bodyToTranslate(platform, result.id, article.contentKey, row.contentSource);
  const copies = copiesFor(article, row.copies);
  // 分け方が送ったときと違えば（その間のデプロイ）、訳がずれるので書かずに待ちに戻し、今の分け方で
  // 送り直す
  if (body !== null && (await segmentsHash(body.segments.segments)) !== row.bodyHash) {
    console.warn("the article body was split differently from the sent batch", {
      articleId: result.id,
    });
    return "requeue";
  }
  // 送った断片の訳だけを使う。補完でも使えなかった断片は原文で残す（決定の 4、10）
  const sent = new Set(sentSegments(article, body, copies).map((segment) => segment.id));
  const translated = new Map(
    result.segments.filter((s) => sent.has(s.id)).map((s) => [s.id, s.text]),
  );
  const assembly =
    body === null || (copies & COPY_BODY) !== 0 ? null : assembleBody(body, translated);
  const save = {
    articleId: result.id,
    batchId,
    title: article.title == null ? null : (translated.get("title") ?? article.title),
    summary: article.summary == null ? null : (translated.get("summary") ?? article.summary),
    content: assembly?.content ?? null,
    model: result.model,
    usage: result.usage,
    copies,
    originalTitle: article.title,
    originalSummary: article.summary,
    bodySource: body?.source ?? null,
    bodyHash: await bodyFingerprint(body),
  };
  const repair =
    body !== null && assembly?.content != null
      ? await tryBatchBodyRepair(db, repairBudget, {
          save,
          row,
          body,
          rejected: assembly.rejected,
          translated,
        })
      : null;
  const ownedSave = repair === null ? save : { ...save, repairStartedAt: repair.startedAt };
  let adopted = 0;
  let saved: Awaited<ReturnType<typeof finishBatchTranslation>>;
  if (repair !== null && repair.result !== null) {
    saved = await finishBatchTranslation(db, {
      ...ownedSave,
      content: repair.result.content,
      usage: {
        inputTokens: save.usage.inputTokens + (repair.usage?.inputTokens ?? 0),
        outputTokens: save.usage.outputTokens + (repair.usage?.outputTokens ?? 0),
      },
      repaired: true,
    });
    if (saved !== undefined) adopted = repair.result.adopted;
  }
  // 補った訳を期限・容量・競合で書けなければ、バッチの結果で保存を試す（決定の 4）
  saved ??= await finishBatchTranslation(db, ownedSave);
  if (saved !== undefined) {
    if ((copies & COPY_BODY) === 0) {
      // 送った本文を復元できなかった場合は、本文を送らなかった場合（0 件）と分ける。
      logBodyTranslation(
        {
          articleId: result.id,
          path: "batch",
          model: result.model,
          tier: row.tier,
          effort: row.effort,
          promptVersion: row.promptVersion,
          bodyStored: assembly?.content != null,
        },
        assembly?.counts ?? (row.contentSource === null ? NO_BODY_SEGMENTS : null),
        {
          repairSentBodySegments: repair?.sent ?? (saved.repairStartedAt === null ? 0 : null),
          repairAdoptedBodySegments: adopted,
          repairInputTokens: repair?.usage?.inputTokens ?? null,
          repairOutputTokens: repair?.usage?.outputTokens ?? null,
        },
      );
    }
    return "written";
  }
  // 行がまだそのバッチの印を持ち訳文がないなら、容量不足かほかの処理が補完中。次に書き直す
  const current = await getTranslation(db, result.id);
  return current?.batchId === batchId && current.translatedAt === null ? "keep" : "requeue";
}

/** バッチの結果を保ったまま、今回用に補えた本文を組み立てる（決定の 4、10） */
async function tryBatchBodyRepair(
  db: Platform["db"],
  budget: BatchRepairBudget,
  input: {
    save: Parameters<typeof finishBatchTranslation>[1];
    row: BatchRow;
    body: Body;
    rejected: readonly TranslationSegment[];
    translated: ReadonlyMap<string, string>;
  },
) {
  const { row, rejected, save } = input;
  const { translator } = budget;
  if (
    budget.remaining === 0 ||
    row.repairStartedAt !== null ||
    row.tier === null ||
    row.effort === null ||
    row.promptVersion !== translator.conditions(row.tier).promptVersion ||
    rejected.length === 0 ||
    rejected.length > MAX_REPAIR_SEGMENTS ||
    rejected.reduce((length, segment) => length + [...segment.text].length, 0) > MAX_REPAIR_CHARS
  ) {
    return null;
  }
  const encoder = new TextEncoder();
  const batchBytes = [save.title, save.summary, save.model, save.content?.html].reduce(
    (bytes, value) => bytes + encoder.encode(value ?? "").length,
    0,
  );
  // 訳文の行そのものは計上済みなので、書くときに増える分を見積もる
  const estimatedBytes = estimateTranslationBytes(rejected, batchBytes) - ARTICLE_TRANSLATION_BYTES;
  // 試行時刻を書く前の時点から測り、DB の応答を待った時間も含めて送受信を打ち切る
  const beforeClaim = performance.now();
  const claim = await claimBatchBodyRepair(db, save.articleId, save.batchId, estimatedBytes);
  if (claim === undefined) return null;
  budget.remaining--;
  const timeoutMs = BATCH_BODY_REPAIR_TIMEOUT_MS - Math.ceil(performance.now() - beforeClaim);
  if (timeoutMs <= 0) return { ...claim, sent: 0, usage: null, result: null };
  let reply: Awaited<ReturnType<Translator["repairBatchBody"]>>;
  try {
    reply = await translator.repairBatchBody(rejected, {
      model: save.model,
      effort: row.effort,
      timeoutMs,
    });
  } catch (error) {
    // 受け付けずに断った応答があれば送った数が分かる。応答がなくても補完は繰り返さない
    const sent = error instanceof TranslatorError && error.responded ? rejected.length : null;
    return { ...claim, sent, usage: null, result: null };
  }
  const replacements = new Map(reply.segments.map(({ id, text }) => [id, text]));
  const translated = new Map(input.translated);
  for (const { id } of rejected) {
    const text = replacements.get(id);
    if (text !== undefined) translated.set(id, text);
  }
  const repaired = assembleBody(input.body, translated);
  const adopted = rejected.length - repaired.rejected.length;
  return {
    ...claim,
    sent: rejected.length,
    usage: reply.usage,
    result:
      repaired.content === null || adopted === 0 ? null : { content: repaired.content, adopted },
  };
}

/**
 * 送る本文の指紋（サニタイズした HTML の SHA-256 の 16 進。本文を送らないなら "none"。決定の 16）。
 * 同じ元記事の本文を写すかを、これで決める
 */
async function bodyFingerprint(body: { html: string } | null): Promise<string> {
  return body === null ? NO_BODY_HASH : sha256Hex(body.html);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 送る断片（写す部分を除く。決定の 16） */
function sentSegments(
  article: { title: string | null; summary: string | null },
  body: Body | null,
  copies: number,
): TranslationSegment[] {
  return [
    ...segmentsOf(article, copies),
    ...((copies & COPY_BODY) === 0 ? (body?.segments.segments ?? []) : []),
  ];
}

/** 写す部分のうち、その記事に原文のあるものだけ（原文のないタイトル・要約は写さない） */
function copiesFor(article: { title: string | null; summary: string | null }, copies: number) {
  let result = copies;
  if (!article.title?.trim()) result &= ~COPY_TITLE;
  if (!article.summary?.trim()) result &= ~COPY_SUMMARY;
  return result;
}

/** 送る断片の指紋（SHA-256 の 16 進） */
async function segmentsHash(segments: readonly TranslationSegment[]): Promise<string> {
  const data = new TextEncoder().encode(JSON.stringify(segments.map((s) => [s.id, s.text])));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * 訳したあとの大きさの見積もり。日本語は UTF-8 で 1 文字 3 バイトなので、送る文は入力の倍とみる。
 * 本文は、送らないタグや URL の分（もとの HTML の大きさ）も足す
 */
function estimateTranslationBytes(
  segments: readonly TranslationSegment[],
  bodyHtmlBytes = 0,
): number {
  const input = segments.reduce((sum, s) => sum + new TextEncoder().encode(s.text).length, 0);
  return ARTICLE_TRANSLATION_BYTES + input * 2 + bodyHtmlBytes;
}

/**
 * 容量が足りるか（docs/decisions/translation.md の 12）。送る前と呼ぶ前に確かめる
 */
export async function hasRoomForTranslation(
  platform: Pick<Platform, "db" | "configValues">,
  segments: readonly TranslationSegment[],
  bodyHtmlBytes = 0,
): Promise<boolean> {
  await configureStorage(platform.db, storageLimits(platform.configValues));
  const usage = await readStorageUsage(platform.db);
  return usage.bytes + estimateTranslationBytes(segments, bodyHtmlBytes) <= usage.limitBytes;
}

/** 訳す本文。ページの本文が抜けていればそれ、なければフィードの本文（決定の 3） */
interface Body {
  source: "feed" | "page";
  html: string;
  segments: BodySegments;
}

/**
 * 訳す本文を読み、断片に分ける。本文がない記事と、送る文の合計が上限を超える記事は null
 * （タイトルと要約だけを訳す）。source を渡すと、その出どころだけを読む（バッチの結果を、送ったときと
 * 同じ本文で組み立てる）
 */
async function bodyToTranslate(
  platform: Pick<Platform, "db" | "content">,
  articleId: string,
  contentKey: string | null,
  source?: "feed" | "page",
): Promise<Body | null> {
  const page = source === "feed" ? undefined : await getPageContent(platform.db, articleId);
  let stored: { source: "feed" | "page"; html: string } | null = null;
  if (page?.html != null) stored = { source: "page", html: page.html };
  else if (contentKey !== null && source !== "page") {
    const feed = await platform.content.get(contentKey);
    if (feed !== null) stored = { source: "feed", html: feed };
  }
  if (stored === null) return null;
  // 保存の前にサニタイズしてあるが、今の決まりをもう一度当ててから分ける（URL は絶対にしてある）
  const html = sanitizeHtml(stored.html, "about:blank");
  let segments: BodySegments;
  try {
    segments = splitBody(html);
  } catch (error) {
    // 本文を分けられなくても、タイトルと要約は訳す
    console.warn("could not split the article body for translation", {
      articleId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  if (segments.segments.length === 0 || segments.length > MAX_TRANSLATED_BODY_CHARS) return null;
  return { source: stored.source, html, segments };
}

/**
 * 訳から本文を組み立て、もう一度サニタイズする（決定の 10）。上限を超えたら本文は置かず、件数を返す
 */
function assembleBody(body: Body, translated: ReadonlyMap<string, string>) {
  const assembled = body.segments.assemble(translated);
  const html = sanitizeHtml(assembled.html, "about:blank");
  const content =
    new TextEncoder().encode(html).length > MAX_TRANSLATED_BODY_BYTES
      ? null
      : { html, source: body.source };
  return { content, counts: assembled.counts, rejected: assembled.rejected };
}

const NO_BODY_SEGMENTS: BodySegmentCounts = { sent: 0, missing: 0, invalidMarkers: 0 };

function logBodyTranslation(
  detail: {
    articleId: string;
    path: "batch" | "on_demand" | "retranslation";
    model: string;
    tier: TranslationTier | null;
    effort: TranslationEffort | null;
    promptVersion: number | null;
    bodyStored: boolean;
  },
  counts: BodySegmentCounts | null,
  repair?: {
    repairSentBodySegments: number | null;
    repairAdoptedBodySegments: number;
    repairInputTokens: number | null;
    repairOutputTokens: number | null;
  },
): void {
  console.info(
    "saved article translation body segment counts",
    JSON.stringify({
      ...detail,
      sentBodySegments: counts?.sent ?? null,
      missingBodySegments: counts?.missing ?? null,
      invalidMarkerBodySegments: counts?.invalidMarkers ?? null,
      ...repair,
    }),
  );
}

/** 訳す断片（タイトルと要約）。空のものと、同じ元記事から写すもの（決定の 16）は送らない */
export function segmentsOf(
  article: { title: string | null; summary: string | null },
  copies = 0,
): TranslationSegment[] {
  const segments: TranslationSegment[] = [];
  if (article.title?.trim() && (copies & COPY_TITLE) === 0) {
    segments.push({ id: "title", text: article.title });
  }
  if (article.summary?.trim() && (copies & COPY_SUMMARY) === 0) {
    segments.push({ id: "summary", text: article.summary });
  }
  return segments;
}

/**
 * その場の翻訳と訳し直しの仕事（docs/decisions/translation.md の 5、6、8）。始めた時刻が今の行と
 * 同じときだけ動く。訳し直しは Opus のモデルで訳し、書く文で訳し直しの印を付ける。
 *
 * やり直せる失敗は、行の回数を 1 つ数えてから例外を投げ、仕事の表にやり直させる。3 回目で
 * 訳せなかったものとして戻す（訳し直しなら、もとの訳文のまま translated）。拒否・上限で切れた応答・
 * 読めない応答・要求の形の誤りは、すぐに戻す
 */
export async function runTranslateArticle(
  platform: Pick<Platform, "db" | "translator" | "configValues" | "syncUpdates" | "content">,
  articleId: string,
  startedAt: Date,
  options: { retranslation?: boolean } = {},
): Promise<void> {
  // やり直せる失敗で例外を投げるときは、回数しか変えていないので知らせない
  const retranslation = options.retranslation === true;
  if (!(await translateArticle(platform, articleId, startedAt, retranslation))) return;
  await notifyTranslationChanged(platform, [articleId]);
  if (!retranslation) return;
  // 訳し直した直後に、同じ元記事のほかの行に写す（決定の 16）。写せなければ（訳し直せずに戻した、
  // 写すところで落ちた）定期実行が写し直すので、仕事を失敗にしない
  try {
    await spreadRetranslations(platform, articleId);
  } catch (error) {
    console.warn("could not spread the retranslation; retrying at the next schedule", {
      articleId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** @returns 行の状態を変えたら true */
async function translateArticle(
  platform: Pick<Platform, "db" | "translator" | "configValues" | "content">,
  articleId: string,
  startedAt: Date,
  retranslation: boolean,
): Promise<boolean> {
  const { db, translator } = platform;
  const row = await getTranslation(db, articleId);
  if (row?.status !== "translating" || row.startedAt?.getTime() !== startedAt.getTime()) {
    return false;
  }
  if (translator === undefined) {
    // キーを外した
    return failTranslating(db, articleId, startedAt);
  }
  const article = await readArticle(platform, articleId);
  // 訳し直しで、もとの訳文に本文があれば、同じ出どころの本文を訳す。それでも本文を置けなければ、
  // 呼ばずに失敗にする（訳文を減らさない。決定の 6）
  const keepBody = retranslation && row.content !== null && row.contentSource !== null;
  const body =
    article === undefined
      ? null
      : await bodyToTranslate(
          platform,
          articleId,
          article.contentKey,
          keepBody ? (row.contentSource ?? undefined) : undefined,
        );
  if (keepBody && body === null) {
    console.warn("retranslation cannot keep the translated body", { articleId });
    return failTranslating(db, articleId, startedAt);
  }
  const bodyHash = await bodyFingerprint(body);
  // その場の翻訳は、同じ元記事から写せる部分を呼ばずに写す（決定の 16。待たない）。訳し直しは
  // 写さない（品質優先の段階で訳し直す）
  let copies =
    retranslation || article === undefined
      ? 0
      : copiesFor(article, await findCopies(db, articleId, bodyHash));
  if (copies !== 0 && article !== undefined && sentSegments(article, body, copies).length === 0) {
    const copied = await finishCopiedTranslating(db, {
      articleId,
      startedAt,
      copies,
      originalTitle: article.title,
      originalSummary: article.summary,
      bodySource: body?.source ?? null,
      bodyHash,
    });
    if (copied) return true;
    // 書けなかった（写す元がなくなった、容量が足りない、行が変わった）。行が変わっていなければ、写さず
    // にすべて送り直す（決定の 16）。容量が足りなければ、下の見積もりで呼ばずに失敗にする（決定の 12）
    const current = await getTranslation(db, articleId);
    if (current?.status !== "translating" || current.startedAt?.getTime() !== startedAt.getTime()) {
      return false;
    }
    copies = 0;
  }
  const segments =
    article === undefined
      ? [...(body?.segments.segments ?? [])]
      : sentSegments(article, body, copies);
  // 写す本文も、書くときに容量を使うので見積もりに入れる（呼んでから容量に当たって捨てないため）
  const bodyBytes = body === null ? 0 : new TextEncoder().encode(body.html).length;
  if (segments.length === 0 || !(await hasRoomForTranslation(platform, segments, bodyBytes))) {
    return failTranslating(db, articleId, startedAt);
  }

  // 訳し直しは品質優先、その場の翻訳は長くても通常の段階（決定の 9）
  const tier: OnDemandTier = retranslation ? "quality" : "normal";
  let result: Awaited<ReturnType<typeof translator.translate>>;
  try {
    result = await translator.translate(segments, { tier });
  } catch (error) {
    if (error instanceof TranslatorError && !error.retryable) {
      console.warn("translation request was rejected", { articleId, error: error.message });
      return failTranslating(db, articleId, startedAt);
    }
    const outcome = await countTranslateFailure(db, articleId, startedAt);
    if (outcome === "retry") throw error;
    console.warn("translation failed; giving up", {
      articleId,
      error: error instanceof Error ? error.message : String(error),
    });
    return outcome === "failed";
  }
  if (result.status !== "translated") {
    console.warn("translation was not usable", { articleId, status: result.status });
    // 拒否なら、その拒否の種類を理由に残す（docs/decisions/translation.md の 17）
    return failTranslating(
      db,
      articleId,
      startedAt,
      result.status === "refused"
        ? { kind: "refused", category: result.category, stage: "on_demand" }
        : undefined,
    );
  }
  // 返ってこなかった断片は、原文のまま残す（docs/decisions/translation.md の 10）
  const translated = new Map(result.segments.map((s) => [s.id, s.text]));
  const assembly =
    body === null || (copies & COPY_BODY) !== 0 ? null : assembleBody(body, translated);
  const content = assembly?.content ?? null;
  if (keepBody && content === null) {
    // 組み立てた本文が上限を超えた。呼び直さずに失敗にする（決定の 6、8）
    console.warn("retranslation cannot keep the translated body", { articleId });
    return failTranslating(db, articleId, startedAt);
  }
  const conditions = translator.conditions(tier);
  const written = await finishTranslating(db, {
    articleId,
    startedAt,
    title: article?.title == null ? null : (translated.get("title") ?? article.title),
    summary: article?.summary == null ? null : (translated.get("summary") ?? article.summary),
    content,
    model: result.model,
    // 訳したときの条件（決定の 18）。条件は呼んだ段階のもの、トークン数は応答のもの
    tier,
    ...conditions,
    usage: result.usage,
    retranslation,
    bodyHash,
    copies,
    originalTitle: article?.title ?? null,
    originalSummary: article?.summary ?? null,
    bodySource: body?.source ?? null,
  });
  if (written) {
    if ((copies & COPY_BODY) === 0) {
      logBodyTranslation(
        {
          articleId,
          path: retranslation ? "retranslation" : "on_demand",
          model: result.model,
          tier,
          ...conditions,
          bodyStored: content !== null,
        },
        assembly?.counts ?? NO_BODY_SEGMENTS,
      );
    }
    return true;
  }
  // 行がまだ同じなら、容量のトリガーが書かなかった。呼び直さずに戻す（決定の 12）
  return failTranslating(db, articleId, startedAt);
}
