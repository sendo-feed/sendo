/**
 * 裏の仕事の実行状況のうち、重い読み取りで集める値（docs/decisions/system-status.md の 2、3、6）。
 * 今の状態の API が使い、標本も同じものを集める
 */
import { type BacklogStatus, backlogLimits, reportBacklogs } from "../db/backlogs";
import {
  countGaveUpJobRuns,
  countJobQueue,
  type FeedActivity,
  type GaveUpRunCounts,
  type JobQueueTypeCounts,
  readDatabaseBytes,
  readFeedActivity,
} from "../db/system-status";
import { REPICK_WINDOW_MS } from "../jobs/article-analyses";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { judgeBacklog } from "./backlog-state";

/** 重い読み取りで集める値のうち、ジョブの表の数を除いたもの（今の状態の API が 15 秒使い回す。決定の 6） */
export interface ReusedStatus {
  /** 数え始めた時刻 */
  at: Date;
  /** 積み残しの口の値と、集め始めた時刻で決めた遅れの状態 */
  backlogs: BacklogStatus[];
  /** DB ファイルの大きさ（バイト） */
  databaseBytes: number;
  /** 直近 60 分に諦めた仕事の、種類ごとの数 */
  gaveUpRuns: GaveUpRunCounts[];
  /** 記事の取り込みと、直近 60 分のフィードの取得の結果 */
  feedActivity: FeedActivity;
}

/** 標本が集める値（ジョブの表の数も、同じ時刻で数える） */
export interface HeavyStatus extends ReusedStatus {
  jobQueue: JobQueueTypeCounts[];
}

type CollectPlatform = Pick<
  Platform,
  | "heavyRead"
  | "now"
  | "languageDetection"
  | "articleAnalysis"
  | "configValues"
  | "startedAt"
  | "translator"
>;

/**
 * 積み残し、DB ファイルの大きさ、直近に諦めた仕事の数、記事の取り込みと取得の結果を、重い読み取りで 1 つずつ
 * 集める。積み残しの遅れの状態は、数え始めた時刻で決める（今の状態の API が 15 秒使い回す間も同じものを返す）。
 * ジョブの表の数は数えない（今の状態の API は 1 秒だけ使い回すので別に数える。決定の 6）
 */
export async function collectReusedStatus(platform: CollectPlatform): Promise<ReusedStatus> {
  const at = platform.now();
  return collectAt(platform, at);
}

/** 標本の値。ReusedStatus と、同じ時刻で数えたジョブの表の種類ごとの数 */
export async function collectHeavyStatus(platform: CollectPlatform): Promise<HeavyStatus> {
  const at = platform.now();
  const status = await collectAt(platform, at);
  const { counts } = await countJobQueue(platform.heavyRead, at);
  return { ...status, jobQueue: counts };
}

async function collectAt(platform: CollectPlatform, at: Date): Promise<ReusedStatus> {
  const reports = await reportBacklogs(platform.heavyRead, {
    now: at,
    languageRevision: platform.languageDetection.pipelineRevision,
    analysisRevisions: {
      candidateRevision: platform.articleAnalysis.candidateRevision,
      embeddingRevision: platform.articleAnalysis.embeddingRevision,
    },
    analysisWindowMs: REPICK_WINDOW_MS,
    configValues: platform.configValues,
  });
  const limits = backlogLimits(platform.configValues);
  const backlogs = reports.map((report) =>
    judgeBacklog(report, {
      at,
      startedAt: platform.startedAt,
      translationAvailable: platform.translator !== undefined,
      measuredFrom: limits[report.name].measuredFrom,
    }),
  );
  const databaseBytes = await readDatabaseBytes(platform.heavyRead);
  const windowMs = FIXED_VALUES.healthWindowMinutes.value * 60_000;
  const gaveUpRuns = await countGaveUpJobRuns(platform.heavyRead, { until: at, windowMs });
  const feedActivity = await readFeedActivity(platform.heavyRead, { until: at, windowMs });
  return { at, backlogs, databaseBytes, gaveUpRuns, feedActivity };
}
