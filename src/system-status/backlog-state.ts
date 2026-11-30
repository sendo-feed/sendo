/**
 * 積み残しの遅れの状態（docs/decisions/system-status.md の 2）。口の値、sendo が起動した時刻、翻訳の API キーの
 * 有無から、遅れを測る起点と状態を 1 か所で決める。今の状態の API と標本は、ここの結果を使い、それぞれで
 * 決め直さない（遅れが続いたときの管理者への通知も、ここを使う）
 */
import type { BacklogName, BacklogReport, BacklogState, BacklogStatus } from "../db/backlogs";

/**
 * いちばん古い待ちの時刻が、待ち始めた時刻を表さない仕組み。最後に進んだ時刻と起動した時刻のうち新しいほうから
 * 測る（決定の 2 の表の「最後に進んだ時刻」）
 */
const MEASURED_FROM_PROGRESS: ReadonlySet<BacklogName> = new Set([
  "article-analysis-backfill",
  "tag-judge",
  "storage-measure",
]);

export interface BacklogStateInput {
  /** 値を集め始めた時刻。待った長さはここまでで測る */
  at: Date;
  /** sendo が起動した時刻 */
  startedAt: Date;
  /** 翻訳の API キーがあるか（なければ、翻訳の待ちを delayed にしない） */
  translationAvailable: boolean;
}

export function judgeBacklog(report: BacklogReport, input: BacklogStateInput): BacklogStatus {
  if (report.pending === 0) return { ...report, waitedSince: null, state: "idle" };
  const waitedSince = MEASURED_FROM_PROGRESS.has(report.name)
    ? new Date(Math.max(report.lastProgressAt?.getTime() ?? 0, input.startedAt.getTime()))
    : report.oldestPendingAt;
  // 境界のちょうどは遅れにしない（超えたときだけ）
  const delayed =
    waitedSince !== null &&
    input.at.getTime() - waitedSince.getTime() > report.delayAfterMinutes * 60_000 &&
    !(report.name === "translation" && !input.translationAvailable);
  const state: BacklogState = delayed
    ? "delayed"
    : report.perRunCount !== null && report.pending > report.perRunCount
      ? "delay_expected"
      : "on_schedule";
  return { ...report, waitedSince, state };
}
