/**
 * 1 日 1 回の片付け（docs/decisions/jobs.md の 12、docs/decisions/retention.md の 3、5、8）。定期実行（schedule.ts）が、既定で日本時間 3:00
 * （CLEAN_UP_UTC_HOUR）に積む。
 */
import { ACTIVITY_RETENTION_MS, collectExpiredArticleActivity } from "../db/activity";
import { collectStaleCandidates, STALE_CANDIDATE_GRACE_MS } from "../db/article-analyses";
import { collectOldPdfFetchAttempts } from "../db/article-pdfs";
import { ARTICLE_TAG_REMOVAL_RETENTION_MS, collectRemovedArticleTags } from "../db/article-tags";
import { collectOldBellNotifications } from "../db/bell-notifications";
import { BELL_REMOVAL_RETENTION_MS, collectRemovedBells } from "../db/bells";
import {
  CONTENT_NOTE_GRACE_MS,
  clearUsedContentNotes,
  deleteContentNotes,
  readOldContentNotes,
} from "../db/content";
import { collectOldHealthEvents } from "../db/health-events";
import { collectGivenUpPageArticles, GIVEN_UP_RETENTION_MS } from "../db/page-article-queue";
import { collectExpiredPushRegistrations } from "../db/push-registrations";
import { collectRemovals, REMOVAL_RETENTION_MS, raiseRemovalHorizons } from "../db/retention";
import { collectDeletedSavedPages, SAVED_PAGE_REMOVAL_RETENTION_MS } from "../db/saved";
import {
  collectDeletedSettings,
  DELETED_SETTING_RETENTION_MS,
  raiseSettingHorizons,
} from "../db/settings";
import {
  ABANDONED_SITEMAP_RETENTION_MS,
  clearAbandonedSitemapBaselines,
  collectAbandonedSitemapSeen,
} from "../db/sitemap-seen";
import { collectOldJobRuns, collectOldSystemSamples } from "../db/system-status";
import { collectRemovedTags, TAG_REMOVAL_RETENTION_MS } from "../db/tags";
import type { Platform } from "../platform";
import { enqueueFeedReclaims } from "./feed-storage";
import { measureExistingContents, reclaimStorage } from "./storage";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 1 回の片付けで、それぞれを消す文の数の上限。受信箱の行は、1 行消すのに 5 行書く（消した記録を
 * 含む）ので少なめにする。1 つの仕事が扱う量を抑え、残りは翌日に回す（docs/decisions/jobs.md の 4）。
 * 通知の行だけは、残りを続きの仕事に回す（sweepBellNotifications）
 */
export const SWEEP_ROUNDS = {
  removals: 3,
  settings: 2,
  savedPages: 1,
  bells: 1,
  tags: 1,
  articleTags: 3,
  activity: 1,
  pushRegistrations: 1,
  bellNotifications: 4,
  contents: 2,
  candidates: 2,
  // PDF の試みの記録は、1 つのフィードに 24 時間で上限の回数（既定 20）までだが、フィードの数だけ増える。消しきれなければ
  // 続きの仕事に回す（sweepPdfFetchAttempts）
  pdfFetchAttempts: 4,
  // 実行の記録は 1 日に数千行増える（本番で購読 75 のとき）。消しきれなければ続きの仕事に回す
  // （sweepJobRuns。docs/decisions/system-status.md の 4）
  jobRuns: 20,
  // 標本は 1 日 144 行。残す日数を縮めた直後の分は、翌日以降に回す
  systemSamples: 4,
  // 健全性の記録はふつう 1 日に数行。待ちが 1 回に拾える数の前後を行き来すると、対象ごとに標本のたびに
  // 行ができうる（10 の対象で 1 日 720 行まで）。文の行の数の下限（100）でも、対象が増えても追いつくよう、
  // その 2 倍ほど消せる回数にする（消すものがなければ、すぐ抜ける）
  healthEvents: 16,
  // 諦めた待ちの行は、1 つのフィードに 1,000 行まで（docs/decisions/page-feeds.md の 1）
  pageArticles: 2,
  // 誰も購読していないサイトマップの方式のフィードの基準の印（フィードの数）と見た記録（1 つのフィードに 5,000 行
  // まで。docs/decisions/page-feed-sitemaps.md の 5、9）。見た記録は、既定で 1 日に 2 フィード分ほど消せる
  sitemapBaselines: 1,
  sitemapSeen: 20,
} as const;

export type CleanUpOutcome = {
  inbox: number;
  articles: number;
  /** フィードの予算による片付けの仕事を積んだフィードの数 */
  feedReclaims: number;
  removals: number;
  settings: number;
  savedPages: number;
  bells: number;
  /** 消してから 30 日たったタグの行 */
  tags: number;
  /** 消してから 30 日たった記事のタグの行 */
  articleTags: number;
  activity: number;
  /** 期限の切れたセッションの Web Push の登録 */
  pushRegistrations: number;
  /** 作ってから 1 日たったベルの通知の行 */
  bellNotifications: number;
  /** 置き場から消した本文の数 */
  contents: number;
  /** 解析の行の世代と合わない、作ってから 1 日たった候補の行 */
  candidates: number;
  /** 24 時間より古い、PDF を読みにいった試みの記録 */
  pdfFetchAttempts: number;
  /** 残す日数より古い、仕事の実行の記録 */
  jobRuns: number;
  /** 残す日数より古い、裏の仕組みの標本 */
  systemSamples: number;
  /** 終えてから残す日数より古い、健全性の記録 */
  healthEvents: number;
  /** 諦めてから 30 日たった、記事の一覧のページで見つけた URL の待ちの行 */
  pageArticles: number;
  /**
   * 購読がなくなってから 30 日たった、サイトマップの方式のフィードの基準の印（保留の回数と受け入れている途中の印を
   * 含む。フィードの数）
   */
  sitemapBaselines: number;
  /** 購読がなくなってから 30 日たった、サイトマップの方式のフィードの見た記録 */
  sitemapSeen: number;
};

/** 消し切るか、文の数の上限に届くまで、消すのを繰り返す */
async function repeat(rounds: number, batch: number, step: () => Promise<number>): Promise<number> {
  let total = 0;
  for (let round = 0; round < rounds; round++) {
    const removed = await step();
    total += removed;
    if (removed < batch) break;
  }
  return total;
}

/**
 * 作ってから 1 日たった通知の行を消す（docs/decisions/notifications.md の 10）。行は取得の仕事ごとに
 * できるので、残りを翌日に回すと流入に追いつかないことがある。最後の文まで満杯に消したら、まだ残って
 * いるかもしれないので、通知の行だけを消す続きの仕事を積む。続きの仕事も同じように続け、満杯でない
 * 文が出たら止まる
 *
 * @returns 消した行の数
 */
export async function sweepBellNotifications(
  platform: Pick<Platform, "db" | "jobs" | "configValues">,
): Promise<number> {
  const batch = platform.configValues.cleanUpRowsPerStatementCount;
  const removed = await repeat(SWEEP_ROUNDS.bellNotifications, batch, () =>
    collectOldBellNotifications(platform.db, { limit: batch }),
  );
  if (removed === SWEEP_ROUNDS.bellNotifications * batch) {
    await platform.jobs.enqueue([{ type: "clean-up-bell-notifications" }]);
  }
  return removed;
}

/**
 * 残す日数より古い仕事の実行の記録を消す（docs/decisions/system-status.md の 4）。ちょうどその日数の
 * ものは残す。記録は保存容量に含めないので、1 日に増える量（利用者の操作でも増える。OPML の
 * インポートなど）に追いつかないと、残り続けてディスクを食う。最後の文まで満杯に消したら、続きの仕事を
 * 積む。続きの仕事も同じように続け、満杯でない文が出たら止まる
 *
 * @returns 消した行の数
 */
export async function sweepJobRuns(
  platform: Pick<Platform, "db" | "jobs" | "now" | "configValues">,
): Promise<number> {
  const batch = platform.configValues.cleanUpRowsPerStatementCount;
  const before = new Date(
    platform.now().getTime() - platform.configValues.jobRunRetentionDays * DAY_MS,
  );
  const removed = await repeat(SWEEP_ROUNDS.jobRuns, batch, () =>
    collectOldJobRuns(platform.db, { before, limit: batch }),
  );
  if (removed === SWEEP_ROUNDS.jobRuns * batch) {
    await platform.jobs.enqueue([{ type: "clean-up-job-runs" }]);
  }
  return removed;
}

/**
 * 24 時間より古い、PDF を読みにいった試みの記録を消す（docs/decisions/content.md の 27）。1 回の上限まで満杯に消したら、
 * 続きの仕事を積む（1 つの仕事が扱う量に上限を置く。docs/decisions/jobs.md の 4）。消した数を返す
 */
export async function sweepPdfFetchAttempts(
  platform: Pick<Platform, "db" | "jobs" | "configValues">,
): Promise<number> {
  const batch = platform.configValues.cleanUpRowsPerStatementCount;
  const removed = await repeat(SWEEP_ROUNDS.pdfFetchAttempts, batch, () =>
    collectOldPdfFetchAttempts(platform.db, { limit: batch }),
  );
  if (removed === SWEEP_ROUNDS.pdfFetchAttempts * batch) {
    await platform.jobs.enqueue([{ type: "clean-up-pdf-fetch-attempts" }]);
  }
  return removed;
}

/**
 * before より前の書き留めを見て、どの記事の行にも入っていない名前の本文を置き場から消し、
 * 書き留めを消す。行に入っている名前は、書き留めだけを消す（行がまだあるかは、消す文の中で
 * 確かめ直す）。
 *
 * 本文を消してから、書き留めを消す。間で落ちても、書き留めが残っているので、次の片付けで
 * もう一度消す（ない本文を消しても、何も起きない）
 *
 * @returns 置き場から消した本文の数
 */
async function sweepContents(
  platform: Pick<Platform, "db" | "content">,
  before: Date,
  batch: number,
): Promise<number> {
  let removed = 0;
  for (let round = 0; round < SWEEP_ROUNDS.contents; round++) {
    const notes = await readOldContentNotes(platform.db, { before, limit: batch });
    const unused = notes.filter((note) => !note.used).map((note) => note.key);
    await platform.content.delete(unused);
    await deleteContentNotes(platform.db, unused);
    // 行に入っていた名前は、消す文の中で、行がまだあるかを確かめ直す。読んだあとで記事が消えると、
    // トリガーは書き留めがもうあるので何も足さない。ここで確かめずに消すと、その本文を消す
    // 手掛かりがなくなる。行がなくなっていれば書き留めは残り、次の片付けで本文を消す
    await clearUsedContentNotes(
      platform.db,
      notes.filter((note) => note.used).map((note) => note.key),
    );
    removed += unused.length;
    if (notes.length < batch) break;
  }
  return removed;
}

/** 同期の削除記録、設定、行のない本文を回収し、容量が圧迫していれば古い記事も片付ける */
export async function runCleanUp(
  platform: Pick<Platform, "db" | "content" | "jobs" | "now" | "configValues">,
): Promise<CleanUpOutcome> {
  const { db } = platform;
  const now = platform.now().getTime();
  const batch = platform.configValues.cleanUpRowsPerStatementCount;
  await measureExistingContents(platform);
  const { inbox, articles } = await reclaimStorage(platform);
  // フィードの予算による片付けは、フィードごとの仕事に積む（docs/decisions/retention.md の 8）
  const feedReclaims = await enqueueFeedReclaims(platform);

  // 回収の下限を先に引き上げてから、消した記録を消す
  await raiseRemovalHorizons(db, { before: new Date(now - REMOVAL_RETENTION_MS) });
  const removals = await repeat(SWEEP_ROUNDS.removals, batch, () =>
    collectRemovals(db, { limit: batch }),
  );

  // 設定の消した印の行も、回収の下限を先に引き上げてから消す
  await raiseSettingHorizons(db, { before: new Date(now - DELETED_SETTING_RETENTION_MS) });
  const settings = await repeat(SWEEP_ROUNDS.settings, batch, () =>
    collectDeletedSettings(db, { limit: batch }),
  );

  const savedPages = await repeat(SWEEP_ROUNDS.savedPages, batch, () =>
    collectDeletedSavedPages(db, {
      before: new Date(now - SAVED_PAGE_REMOVAL_RETENTION_MS),
      limit: batch,
    }),
  );

  const bells = await repeat(SWEEP_ROUNDS.bells, batch, () =>
    collectRemovedBells(db, {
      before: new Date(now - BELL_REMOVAL_RETENTION_MS),
      limit: batch,
    }),
  );

  // 消した記事のタグの行（docs/decisions/tags.md の 7）。受信箱の行が消えると印が付くので、行が多い
  const articleTagRows = await repeat(SWEEP_ROUNDS.articleTags, batch, () =>
    collectRemovedArticleTags(db, {
      before: new Date(now - ARTICLE_TAG_REMOVAL_RETENTION_MS),
      limit: batch,
    }),
  );

  // 消したタグの行（docs/decisions/tags.md の 7）。記事のタグの行が残っていないタグだけを消す。消す文の中でトリガーが回収の下限を記録する
  const tagRows = await repeat(SWEEP_ROUNDS.tags, batch, () =>
    collectRemovedTags(db, {
      before: new Date(now - TAG_REMOVAL_RETENTION_MS),
      limit: batch,
    }),
  );

  const activity = await repeat(SWEEP_ROUNDS.activity, batch, () =>
    collectExpiredArticleActivity(db, {
      before: new Date(now - ACTIVITY_RETENTION_MS),
      limit: batch,
    }),
  );

  // 期限の切れたセッションの端末には送らない（docs/decisions/web-push.md の 4）
  const pushRegistrations = await repeat(SWEEP_ROUNDS.pushRegistrations, batch, () =>
    collectExpiredPushRegistrations(db, { now: new Date(now), limit: batch }),
  );

  // 窓と上限を数え終えた通知の行。消しきれなければ、続きの仕事を積む
  const bellNotifications = await sweepBellNotifications(platform);

  // 行のない本文を、書き留めから片付ける（docs/decisions/content.md の 4）。上で消した記事の本文は、
  // トリガーが今書き留めたばかりなので、次の日に片付く
  const contents = await sweepContents(platform, new Date(now - CONTENT_NOTE_GRACE_MS), batch);

  // 印を書く前に落ちた解析や、重なって負けた解析の候補の行（docs/decisions/article-analysis.md の 5）
  const candidates = await repeat(SWEEP_ROUNDS.candidates, batch, () =>
    collectStaleCandidates(db, {
      before: new Date(now - STALE_CANDIDATE_GRACE_MS),
      limit: batch,
    }),
  );

  // 24 時間より古い、PDF を読みにいった試みの記録（docs/decisions/content.md の 27）。消しきれなければ、続きの仕事を積む
  const pdfFetchAttempts = await sweepPdfFetchAttempts(platform);

  // 残す日数より古い仕事の実行の記録。消しきれなければ、続きの仕事を積む
  const jobRuns = await sweepJobRuns(platform);

  // 残す日数より古い標本（docs/decisions/system-status.md の 4）。ちょうどその日数のものは残す
  const sampleRetentionMs = platform.configValues.systemSampleRetentionDays * DAY_MS;
  const systemSamples = await repeat(SWEEP_ROUNDS.systemSamples, batch, () =>
    collectOldSystemSamples(db, { before: new Date(now - sampleRetentionMs), limit: batch }),
  );

  // 終えてから残す日数より古い健全性の記録（docs/decisions/system-status.md の 4）。ちょうどその日数の
  // ものと、続いている記録は残す
  const healthEventRetentionMs = platform.configValues.healthEventRetentionDays * DAY_MS;
  const healthEvents = await repeat(SWEEP_ROUNDS.healthEvents, batch, () =>
    collectOldHealthEvents(db, { before: new Date(now - healthEventRetentionMs), limit: batch }),
  );

  // 諦めてから 30 日たった待ちの行（docs/decisions/page-feeds.md の 1）。積み残しの最後に進んだ時刻は記録しない
  // （決定の 8）
  const pageArticles = await repeat(SWEEP_ROUNDS.pageArticles, batch, () =>
    collectGivenUpPageArticles(db, { before: new Date(now - GIVEN_UP_RETENTION_MS), limit: batch }),
  );

  // 購読がなくなってから 30 日たったサイトマップの方式のフィードは、基準の印（と保留の回数、受け入れている途中の
  // 印）を先に消し、そのあとで見た記録を消す
  // （docs/decisions/page-feed-sitemaps.md の 9）。印を消したあとで落ちても、次の回が見た記録を消す。購読し直した
  // フィードは、最初の取得が基準を作り直す。消しきれない見た記録は、次の回に回す
  const abandonedBefore = new Date(now - ABANDONED_SITEMAP_RETENTION_MS);
  const sitemapBaselines = await repeat(SWEEP_ROUNDS.sitemapBaselines, batch, () =>
    clearAbandonedSitemapBaselines(db, { before: abandonedBefore, limit: batch }),
  );
  const sitemapSeen = await repeat(SWEEP_ROUNDS.sitemapSeen, batch, () =>
    collectAbandonedSitemapSeen(db, { before: abandonedBefore, limit: batch }),
  );

  return {
    inbox,
    articles,
    feedReclaims,
    removals,
    settings,
    savedPages,
    bells,
    tags: tagRows,
    articleTags: articleTagRows,
    activity,
    pushRegistrations,
    bellNotifications,
    contents,
    candidates,
    pdfFetchAttempts,
    jobRuns,
    systemSamples,
    healthEvents,
    pageArticles,
    sitemapBaselines,
    sitemapSeen,
  };
}
