/**
 * 健全性の指標（docs/decisions/system-status.md の 8）。指標ごとに、標本で集めた値から、対象ごとの状態と値を
 * 決める。指標を足すときは、判定の処理を HEALTH_METRICS に足すだけで、記録（db/health-events.ts）と記録の
 * API に載る。扱うのは、管理者が対処すべき、仕組み全体の指標だけ。合計の数と固定の名前だけから決め、誰の
 * ものかが分かる中身は使わない
 */
import type { BacklogStatus } from "../db/backlogs";
import type { HealthState } from "../db/schema";

/** 判定の材料。標本で集めた値 */
export interface HealthInput {
  /** 値を集め始めた時刻 */
  at: Date;
  /** 積み残しの口の値と、2 で決めた遅れの状態 */
  backlogs: readonly BacklogStatus[];
}

/** 判定の 1 件。状態を決められない対象は unknown（記録では、その標本を数えない） */
export interface HealthJudgement {
  /** 指標の名前（英語の固定の名前） */
  metric: string;
  /** 指標の中の対象。分けない指標は空文字 */
  target: string;
  state: HealthState | "unknown";
  /** 悪いほど大きい 0 以上の整数。求められなければ null */
  value: number | null;
  /** 値の単位（英語の固定の名前）。値がなければ null */
  unit: string | null;
}

export interface HealthMetric {
  name: string;
  /** 管理者への知らせの title に出す短い呼び名（英語。reader の Recent issues と同じ） */
  label: string;
  judge(input: HealthInput): HealthJudgement[];
  /** 管理者への知らせの本文に出す、いちばん悪かった値の書き方（日本語） */
  describeWorst(value: number): string;
}

/**
 * 積み残しの遅れ。delayed を critical、delay_expected を warning にする。起点を sendo の起動した時刻にした
 * 仕組みは、delayed でなければ分からないとする（起動し直した直後は、詰まっていても待った長さが 0 から測り
 * 直しになり、ok に見えるため）。値は待った長さ（分の切り捨て）
 */
export const backlogDelayMetric: HealthMetric = {
  name: "backlog-delay",
  label: "Backlog delay",
  describeWorst: (value) => `待った長さは最大 ${formatMinutes(value)}`,
  judge({ at, backlogs }) {
    return backlogs.map((backlog) => {
      const waitedMinutes =
        backlog.waitedSince === null
          ? null
          : Math.max(0, Math.floor((at.getTime() - backlog.waitedSince.getTime()) / 60_000));
      const state: HealthJudgement["state"] =
        backlog.state === "delayed"
          ? "critical"
          : backlog.measuredFromStartup
            ? "unknown"
            : backlog.state === "delay_expected"
              ? "warning"
              : "ok";
      return {
        metric: "backlog-delay",
        target: backlog.name,
        state,
        value: waitedMinutes,
        unit: waitedMinutes === null ? null : "minutes",
      };
    });
  },
};

/** 分を「1 日 2 時間」「3 時間 20 分」「45 分」の形にする（0 の部分は書かない。0 分は「0 分」） */
export function formatMinutes(minutes: number): string {
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor((minutes % (24 * 60)) / 60);
  const rest = minutes % 60;
  if (days > 0) return hours > 0 ? `${days} 日 ${hours} 時間` : `${days} 日`;
  if (hours > 0) return rest > 0 ? `${hours} 時間 ${rest} 分` : `${hours} 時間`;
  return `${rest} 分`;
}

/** 判定する指標の一覧 */
export const HEALTH_METRICS: readonly HealthMetric[] = [backlogDelayMetric];

/** 一覧の指標をすべて判定する */
export function judgeHealth(
  metrics: readonly HealthMetric[],
  input: HealthInput,
): HealthJudgement[] {
  return metrics.flatMap((metric) => metric.judge(input));
}
