/**
 * 裏の仕事の実行状況のうち、重い読み取りで集める値（docs/decisions/system-status.md の 2、3、6）。
 * 今の状態の API が使い、標本も同じものを集める
 */
import { type BacklogReport, reportBacklogs } from "../db/backlogs";
import { countJobQueue, type JobQueueTypeCounts, readDatabaseBytes } from "../db/system-status";
import { REPICK_WINDOW_MS } from "../jobs/article-analyses";
import type { Platform } from "../platform";

export interface HeavyStatus {
  /** 数え始めた時刻 */
  at: Date;
  backlogs: BacklogReport[];
  jobQueue: JobQueueTypeCounts[];
  /** DB ファイルの大きさ（バイト） */
  databaseBytes: number;
}

/** 積み残し、ジョブの表の種類ごとの数、DB ファイルの大きさを、重い読み取りで 1 つずつ集める */
export async function collectHeavyStatus(
  platform: Pick<Platform, "heavyRead" | "now" | "languageDetection" | "articleAnalysis">,
): Promise<HeavyStatus> {
  const at = platform.now();
  const backlogs = await reportBacklogs(platform.heavyRead, {
    now: at,
    languageRevision: platform.languageDetection.pipelineRevision,
    analysisRevisions: {
      candidateRevision: platform.articleAnalysis.candidateRevision,
      embeddingRevision: platform.articleAnalysis.embeddingRevision,
    },
    analysisWindowMs: REPICK_WINDOW_MS,
  });
  const jobQueue = await countJobQueue(platform.heavyRead, at);
  const databaseBytes = await readDatabaseBytes(platform.heavyRead);
  return { at, backlogs, jobQueue, databaseBytes };
}
