import { rewindBackfill } from "../db/article-analysis-backfill";
import { leaseDueFeeds, MAX_LEASE } from "../db/feeds";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import type { SystemSampler } from "../system-status/sampler";
import { enqueueAnalysisBackground } from "./article-analyses";
import { enqueuePageArticleRepicks } from "./page-articles";
import { enqueueStalledTagJudging } from "./tag-judging";

/**
 * キューに積んでから取得が終わるまでの猶予。これを過ぎても取得が記録されなければ、
 * 次の定期実行でもう一度積まれる（取得の途中で落ちた場合の救済）。
 */
const LEASE_MS = FIXED_VALUES.jobLeaseMinutes.value * 60 * 1000;

/** 定期実行の間隔（分。docs/decisions/jobs.md の 12） */
const SCHEDULE_INTERVAL_MINUTES = FIXED_VALUES.scheduleIntervalMinutes.value;

/**
 * 取得の時期が来たフィードを、取得のキューに積む。定期実行（Cron）から呼ぶ。
 * @returns 積んだフィードの数
 */
export async function enqueueDueFeeds(
  platform: Pick<Platform, "db" | "jobs" | "now" | "configValues">,
): Promise<number> {
  const now = platform.now();
  // 1 回の定期実行で借りる回数の上限。1 回の定期実行が扱う量を抑え、残りは次の定期実行で積む
  // （docs/decisions/jobs.md の 4）
  const rounds = platform.configValues.feedLeaseRoundsPerScheduleCount;
  let total = await platform.jobs.enqueueDueDiscordFetches(now, MAX_LEASE * rounds);
  // 一度に借りられる数には上限があるので、時期の来たものがなくなるまで繰り返す
  for (let round = 0; round < rounds; round++) {
    const ids = await leaseDueFeeds(platform.db, {
      now,
      leaseUntil: new Date(now.getTime() + LEASE_MS),
      limit: MAX_LEASE,
    });
    if (ids.length === 0) return total;
    await platform.jobs.enqueue(ids.map((feedId) => ({ type: "fetch-feed", feedId })));
    total += ids.length;
    if (ids.length < MAX_LEASE) return total;
  }
  return total;
}

/** 未処理分は次回も拾えるので、投入の失敗で取得や起動を止めない */
export async function enqueueLanguageDetection(platform: Pick<Platform, "jobs">): Promise<void> {
  try {
    await platform.jobs.enqueue([{ type: "detect-article-languages" }]);
  } catch (error) {
    console.warn("could not enqueue language detection; retrying at the next schedule", { error });
  }
}

/**
 * 訳文の行の手入れを積む（docs/decisions/jobs.md の 12、translation.md の 1、7）。止まった翻訳を
 * 戻すのは API キーがなくても行うので、毎回積む。投入の失敗で、ほかの定期実行を止めない
 */
export async function enqueueTranslationMaintenance(
  platform: Pick<Platform, "jobs">,
): Promise<void> {
  try {
    await platform.jobs.enqueue([{ type: "maintain-translations" }]);
  } catch (error) {
    console.warn("could not enqueue translation maintenance; retrying at the next schedule", {
      error,
    });
  }
}

/**
 * 定期実行の時刻が、1 日 1 回の片付けの時刻なら、片付けの仕事を積む（docs/decisions/retention.md の 4）。時刻は設定できる値（cleanUpUtcHour。既定で日本時間の 3 時）。
 *
 * 定期実行は SCHEDULE_INTERVAL_MINUTES おきに動くので、片付けの時刻の最初のその分の間に
 * 予定された 1 回だけが積む。その回が落ちたら、その日は片付けない（翌日にまとめて片付ける）
 *
 * @param scheduledTime 定期実行が予定された時刻（実際に動き出した時刻ではない）
 * @returns 積んだら true
 */
export async function enqueueDailyCleanUp(
  platform: Pick<Platform, "jobs" | "configValues">,
  scheduledTime: Date,
): Promise<boolean> {
  if (
    scheduledTime.getUTCHours() !== platform.configValues.cleanUpUtcHour ||
    scheduledTime.getUTCMinutes() >= SCHEDULE_INTERVAL_MINUTES
  ) {
    return false;
  }
  await platform.jobs.enqueue([{ type: "clean-up" }]);
  return true;
}

/**
 * 予定された時刻が、裏の仕事（言語の判定、検索の索引、解析の拾い直し、止まったタグの判定し直し）を積む
 * 区切りか（docs/decisions/jobs.md の 12）。間隔は設定できる値（backgroundIntervalMinutes。5 の倍数で、
 * 定期実行の区切りに合う）。取得の時刻とは関係がないので、定期実行を詰めても回数を増やさない
 */
export function isBackgroundSlot(
  platform: Pick<Platform, "configValues">,
  scheduledTime: Date,
): boolean {
  return scheduledTime.getTime() % (platform.configValues.backgroundIntervalMinutes * 60_000) === 0;
}

/**
 * 予定された時刻が、標本を取る区切りか（docs/decisions/system-status.md の 3）。標本は時間の変化を
 * 同じ間隔で比べるので、裏の仕事の区切りによらず、固定の 10 分ごとに取る
 */
export function isSampleSlot(scheduledTime: Date): boolean {
  return scheduledTime.getTime() % (FIXED_VALUES.systemSampleIntervalMinutes.value * 60_000) === 0;
}

/**
 * 定期実行（SCHEDULE_INTERVAL_MINUTES おき）の中身。プロセスの中のタイマー（platform/node/scheduler.ts）
 * から呼ぶ。取得の時期が来たフィードは毎回積み、言語の判定と検索の索引は裏の仕事の区切りでだけ積む
 *
 * @param scheduledTime 定期実行が予定された時刻
 * @param options.sampler 裏の仕組みの標本。固定の 10 分の区切りで、始めに走らせ、終わりを待たない
 *   （docs/decisions/system-status.md の 3）
 */
export async function runScheduled(
  platform: Pick<
    Platform,
    "db" | "jobs" | "now" | "articleAnalysis" | "syncUpdates" | "configValues"
  >,
  scheduledTime: Date,
  options: { sampler?: Pick<SystemSampler, "take"> } = {},
): Promise<void> {
  // ほかの手順の成否にかかわらず取るよう、始めに走らせる
  if (options.sampler && isSampleSlot(scheduledTime)) options.sampler.take(scheduledTime);
  if (await enqueueDailyCleanUp(platform, scheduledTime)) {
    console.info("enqueued daily clean-up");
    // 1 日 1 回の片付けのときに、記事の解析の遡及を先頭に戻す（docs/decisions/article-analysis.md の 2）。
    // 拾い直しの 1 日を過ぎて取り残された記事も、ここから拾う。容量で積まれる片付けでは戻さない
    try {
      await rewindBackfill(platform.db);
    } catch (error) {
      console.warn("could not rewind article analysis backfill", { error });
    }
  }
  const count = await enqueueDueFeeds(platform);
  if (count > 0) console.info("enqueued due feeds", { count });
  await enqueueTranslationMaintenance(platform);
  if (!isBackgroundSlot(platform, scheduledTime)) return;
  await enqueueLanguageDetection(platform);
  // 記事の解析の遡及と拾い直し（docs/decisions/article-analysis.md の 2）
  await enqueueAnalysisBackground(platform);
  // 止まった自動のタグ付けの判定し直しと、判定待ちの行が残った人の判定（docs/decisions/auto-tagging.md の 5、6）
  try {
    await enqueueStalledTagJudging(platform);
  } catch (error) {
    console.warn("could not enqueue stalled tag rejudges; retrying at the next schedule", {
      error,
    });
  }
  // 記事の一覧のページで見つけた URL のうち、進めてよい行のあるフィードの仕事を積み直す
  // （docs/decisions/page-feeds.md の 5）
  try {
    await enqueuePageArticleRepicks(platform);
  } catch (error) {
    console.warn("could not enqueue page article repicks; retrying at the next schedule", {
      error,
    });
  }
  try {
    await platform.jobs.enqueue([{ type: "index-article-search" }]);
  } catch (error) {
    console.warn("could not enqueue article search indexing; retrying at the next schedule", {
      error,
    });
  }
}
