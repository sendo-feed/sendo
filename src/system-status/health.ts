/**
 * 健全性の指標（docs/decisions/system-status.md の 8、12）。指標ごとに、標本で集めた値から、対象ごとの状態と
 * 値を決める。指標を足すときは、判定の処理を HEALTH_METRICS に足すだけで、記録（db/health-events.ts）と記録の
 * API と管理者への知らせに載る（同じ PR で、言葉（health-words.ts。決定の 14）も足す）。扱うのは、管理者が対処すべき、仕組み全体の指標だけ。合計の数と固定の名前だけ
 * から決め、誰のものかが分かる中身は使わない。状態は切り捨てる前の値で比べ、記録の値だけを切り捨てる（12）
 */
import type { BacklogStatus } from "../db/backlogs";
import type { HealthState } from "../db/schema";
import type { FeedActivity, GaveUpRunCounts, JobQueueTypeCounts } from "../db/system-status";
import type { Job } from "../jobs/job";
import { type ConfigValues, FIXED_VALUES } from "../platform/config-values";
import type { ExternalCallCounts } from "./external-calls";

/** 判定の材料。標本で集めた値 */
export interface HealthInput {
  /** 値を集め始めた時刻 */
  at: Date;
  /** 積み残しの口の値と、2 で決めた遅れの状態 */
  backlogs: readonly BacklogStatus[];
  /** ジョブの表の種類ごとの数 */
  jobQueue: readonly JobQueueTypeCounts[];
  /** 直近 60 分に諦めた仕事の、種類ごとの数 */
  gaveUpRuns: readonly GaveUpRunCounts[];
  /** 記事の取り込みと、直近 60 分のフィードの取得の結果 */
  feedActivity: FeedActivity;
  /** 前に取った標本のあとからの、外のサービスへの要求と失敗の数 */
  externalCalls: readonly ExternalCallCounts[];
  /** 保存容量の見積もりの使用量と上限、使用量の集計が終わったか */
  storage: { usedBytes: number; limitBytes: number; measured: boolean };
  /** sendo のプロセスの RSS（バイト） */
  rssBytes: number;
  /** 目安の数の値 */
  configValues: Pick<
    ConfigValues,
    | "jobQueueDelayMinutes"
    | "memoryRssCriticalMib"
    | "jobGaveUpCriticalCount"
    | "articleIntakeStallMinutes"
  >;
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

/**
 * 今の状態の API で返す今の判定（決定の 6）の求め方（決定の 8）。on_request は求めのたびに今の状態の値で判定し、
 * last_sample は最後に取った標本の判定を、watchdog は見張りの最後の判定を返す
 */
export type CurrentJudgement = "on_request" | "last_sample" | "watchdog";

export interface HealthMetric {
  name: string;
  /**
   * 今の判定の求め方。標本の間に数えた値（前に取った標本のあとからの数）を材料にする指標は last_sample
   * （区切りの途中の数では決められない）、見張りが判定する指標は watchdog、ほかは on_request
   */
  currentJudgement: CurrentJudgement;
  /**
   * 短い呼び名（英語。決定の 12 の括弧の中）。言葉（health-words.ts）のない指標と対象の知らせの title にだけ使う
   */
  label: string;
  judge(input: HealthInput): HealthJudgement[];
  /**
   * いちばん悪かった値の書き方（決定の 12 の括弧の中）。言葉（health-words.ts）のない指標と対象の知らせの body に
   * だけ使う。言葉のある指標と対象の値の書き方は、言葉のファイルが持つ
   */
  describeWorst(value: number): string;
}

/**
 * 積み残しの遅れ。delayed を critical、delay_expected を warning にする。起点を sendo の起動した時刻にした
 * 仕組みは、delayed でなければ分からないとする（起動し直した直後は、詰まっていても待った長さが 0 から測り
 * 直しになり、ok に見えるため）。値は待った長さ（分の切り捨て）
 */
export const backlogDelayMetric: HealthMetric = {
  name: "backlog-delay",
  currentJudgement: "on_request",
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

const MINUTE_MS = 60_000;
const MIB = 1024 * 1024;

/**
 * 保存容量。上限の 90% 以上（片付けが始まり、自動の行を書かなくなる）を critical、80% を超える（索引と解析の
 * 拾い直し・遡及を後回しにする）を warning にする。割合は retention.md の 3 と article-search.md の 3 の値を
 * そのまま使う。集計が終わる前の使用量は小さく見えるので、分からないとする
 */
export const storageUsageMetric: HealthMetric = {
  name: "storage-usage",
  currentJudgement: "on_request",
  label: "Storage usage",
  describeWorst: (value) => `使用量は最大で上限の ${value}%`,
  judge({ storage }) {
    if (!storage.measured || storage.limitBytes <= 0) {
      return [{ metric: "storage-usage", target: "", state: "unknown", value: null, unit: null }];
    }
    const ratio = storage.usedBytes / storage.limitBytes;
    const state: HealthJudgement["state"] =
      ratio >= FIXED_VALUES.storageReclaimStartRatio.value
        ? "critical"
        : ratio > FIXED_VALUES.searchIndexStorageRatio.value
          ? "warning"
          : "ok";
    return [
      {
        metric: "storage-usage",
        target: "",
        state,
        value: Math.max(0, Math.floor((storage.usedBytes * 100) / storage.limitBytes)),
        unit: "percent",
      },
    ];
  },
};

/** メモリ。RSS が目安（MEMORY_RSS_CRITICAL_MIB）を超えれば critical。値は MiB の切り捨て */
export const memoryMetric: HealthMetric = {
  name: "memory",
  currentJudgement: "on_request",
  label: "Memory",
  describeWorst: (value) => `RSS は最大 ${value.toLocaleString("en-US")} MiB`,
  judge({ rssBytes, configValues }) {
    return [
      {
        metric: "memory",
        target: "",
        state: rssBytes > configValues.memoryRssCriticalMib * MIB ? "critical" : "ok",
        value: Math.floor(rssBytes / MIB),
        unit: "mebibytes",
      },
    ];
  },
};

/**
 * ジョブの表の遅れ。仕事の種類ごとに、取り出したことのない、時期の来た行のいちばん古い時期（Discord の待機の
 * 行を除く）から、値を集め始めた時刻までの長さが目安（JOB_QUEUE_DELAY_MINUTES）を超えれば critical。そういう
 * 行のない種類は判定に出さない（続いている行は記録の側で終える）
 */
export const jobQueueDelayMetric: HealthMetric = {
  name: "job-queue-delay",
  currentJudgement: "on_request",
  label: "Job queue delay",
  describeWorst: (value) => `待った長さは最大 ${formatMinutes(value)}`,
  judge({ at, jobQueue, configValues }) {
    return jobQueue.flatMap((row): HealthJudgement[] => {
      if (row.oldestRunnableDueAt === null) return [];
      const waitedMs = Math.max(0, at.getTime() - row.oldestRunnableDueAt.getTime());
      return [
        {
          metric: "job-queue-delay",
          target: row.type,
          state: waitedMs > configValues.jobQueueDelayMinutes * MINUTE_MS ? "critical" : "ok",
          value: Math.floor(waitedMs / MINUTE_MS),
          unit: "minutes",
        },
      ];
    });
  },
};

/**
 * 諦めた仕事のうち、数えない種類。Web Push を送る仕事は、1 つの端末のプッシュサービスが失敗し続けるだけで
 * 諦めが重なり、端末ごとの問題と見分けられない（送る失敗は external-service で見る）
 */
const UNCOUNTED_GAVE_UP_TYPES: ReadonlySet<string> = new Set<Job["type"]>([
  "send-bell-notification",
  "send-health-alert",
]);

/**
 * 諦めた仕事。仕事の種類ごとに、直近 60 分に gave_up で終えた記録（lease_expired を除く。invalid_job を
 * 含む）が JOB_GAVE_UP_CRITICAL_COUNT 以上なら critical、1 件以上なら warning。数が 0 の種類は判定に出さない
 */
export const jobGaveUpMetric: HealthMetric = {
  name: "job-gave-up",
  currentJudgement: "on_request",
  label: "Job gave up",
  describeWorst: (value) => `直近 1 時間に諦めた仕事は最大 ${value} 件`,
  judge({ gaveUpRuns, configValues }) {
    return gaveUpRuns.flatMap((row): HealthJudgement[] =>
      row.gaveUp === 0 || UNCOUNTED_GAVE_UP_TYPES.has(row.type)
        ? []
        : [
            {
              metric: "job-gave-up",
              target: row.type,
              state: row.gaveUp >= configValues.jobGaveUpCriticalCount ? "critical" : "warning",
              value: row.gaveUp,
              unit: "runs",
            },
          ],
    );
  },
};

/**
 * 途中で落ちた仕事。仕事の種類ごとに、直近 60 分に gave_up で、失敗の種類が lease_expired の記録（取り出した
 * まま落ちるか、借りの期限を超えて動くことが続き、動かさずに消した仕事）が 1 件以上なら critical
 */
export const jobLeaseExpiredMetric: HealthMetric = {
  name: "job-lease-expired",
  currentJudgement: "on_request",
  label: "Job lease expired",
  describeWorst: (value) => `直近 1 時間に途中で落ちて消した仕事は最大 ${value} 件`,
  judge({ gaveUpRuns }) {
    return gaveUpRuns.flatMap((row): HealthJudgement[] =>
      row.leaseExpired === 0
        ? []
        : [
            {
              metric: "job-lease-expired",
              target: row.type,
              state: "critical",
              value: row.leaseExpired,
              unit: "runs",
            },
          ],
    );
  },
};

/**
 * 記事の取り込み。購読中のフィードがあるのに、最後に記事を取り込んでから ARTICLE_INTAKE_STALL_MINUTES を超えたら
 * critical。購読中のフィードがなければ ok（入らないのが正しい）、記事が 1 件もなければ分からない。公開フィードと
 * Discord の記事を合わせて見る
 */
export const articleIntakeMetric: HealthMetric = {
  name: "article-intake",
  currentJudgement: "on_request",
  label: "Article intake",
  describeWorst: (value) => `最後の取り込みから最大 ${formatMinutes(value)}`,
  judge({ at, feedActivity, configValues }) {
    const judgement = (state: HealthJudgement["state"], value: number | null): HealthJudgement => ({
      metric: "article-intake",
      target: "",
      state,
      value,
      unit: value === null ? null : "minutes",
    });
    if (feedActivity.lastArticleAt === null) {
      return [judgement(feedActivity.subscribedFeeds === 0 ? "ok" : "unknown", null)];
    }
    const sinceMs = Math.max(0, at.getTime() - feedActivity.lastArticleAt.getTime());
    const stalled =
      feedActivity.subscribedFeeds > 0 &&
      sinceMs > configValues.articleIntakeStallMinutes * MINUTE_MS;
    return [judgement(stalled ? "critical" : "ok", Math.floor(sinceMs / MINUTE_MS))];
  },
};

/**
 * 取得の失敗の割合。購読中のフィードのうち、直近 60 分に取得を試したものの中で、最後の試行が失敗したものの割合が
 * 50% 以上なら critical、25% 以上なら warning。試したものが 10 未満なら分からない。管理者には割合だけを出し、
 * どのフィードかは出さない（決定の 6）
 */
export const feedFetchFailureMetric: HealthMetric = {
  name: "feed-fetch-failure",
  currentJudgement: "on_request",
  label: "Feed fetch failure",
  describeWorst: (value) => `取得を試したフィードの最大 ${value}% が失敗`,
  judge({ feedActivity }) {
    const { fetchAttempted: attempted, fetchFailed: failed } = feedActivity;
    if (attempted < FIXED_VALUES.feedFailureLowestCount.value) {
      return [
        { metric: "feed-fetch-failure", target: "", state: "unknown", value: null, unit: null },
      ];
    }
    const ratio = failed / attempted;
    return [
      {
        metric: "feed-fetch-failure",
        target: "",
        state:
          ratio >= FIXED_VALUES.feedFailureCriticalRatio.value
            ? "critical"
            : ratio >= FIXED_VALUES.feedFailureWarningRatio.value
              ? "warning"
              : "ok",
        value: Math.floor((failed * 100) / attempted),
        unit: "percent",
      },
    ];
  },
};

/**
 * 外のサービスの失敗。サービスごとに、前に取った標本のあとからの要求がなければ分からない（間が空く要求で、
 * 続いている行を終えない）、すべて失敗なら critical、一部が失敗なら warning、失敗がなければ ok。web-push は、
 * 失敗した要求の送り先の登録が 1 つだけなら、すべて失敗でも warning にとどめる（エンドポイントもプッシュ
 * サービスも端末ごとに違い、1 つの端末の問題と見分けられないため）。値は失敗した要求の数
 */
export const externalServiceMetric: HealthMetric = {
  name: "external-service",
  currentJudgement: "last_sample",
  label: "External service",
  describeWorst: (value) => `標本の間に失敗した要求は最大 ${value} 件`,
  judge({ externalCalls }) {
    return externalCalls.map((calls): HealthJudgement => {
      if (calls.requests === 0) {
        return {
          metric: "external-service",
          target: calls.service,
          state: "unknown",
          value: null,
          unit: null,
        };
      }
      const failed = Object.values(calls.failures).reduce((sum, count) => sum + count, 0);
      const allFailed = failed >= calls.requests;
      const state: HealthJudgement["state"] =
        failed === 0
          ? "ok"
          : allFailed && !(calls.service === "web-push" && calls.failedRegistrations <= 1)
            ? "critical"
            : "warning";
      return {
        metric: "external-service",
        target: calls.service,
        state,
        value: failed,
        unit: "requests",
      };
    });
  },
};

/** 標本の止まりの指標の名前。標本ではなく見張り（watchdog.ts）が判定し、記録する */
export const SAMPLING_STALL = "sampling-stall";

/**
 * 標本の止まり（決定の 13）。標本の判定（judge）では何も返さず、見張りが judgeSamplingStall で判定する。一覧に
 * 載せるのは、知らせの呼び名と本文の値の書き方を引くため
 */
export const samplingStallMetric: HealthMetric = {
  name: SAMPLING_STALL,
  currentJudgement: "watchdog",
  label: "Sampling stalled",
  describeWorst: (value) => `最後の標本から最大 ${formatMinutes(value)}`,
  judge: () => [],
};

/**
 * 区切りの時刻 boundary に、最後に取った標本の時刻（その区切りより前のもの）と sendo が起動した時刻のうち
 * 新しいほうから測った長さで、標本の止まりを決める。20 分を超えれば critical、標本の間隔（10 分）を超えれば
 * warning、それ以外は ok。起動した時刻から測ったときは、critical でなければ分からない（起動し直した直後に、
 * 続いている行を終えない）
 */
export function judgeSamplingStall(input: {
  boundary: Date;
  lastTakenAt: Date | null;
  startedAt: Date;
}): HealthJudgement {
  const fromStartup =
    input.lastTakenAt === null || input.lastTakenAt.getTime() < input.startedAt.getTime();
  const from = fromStartup ? input.startedAt : (input.lastTakenAt as Date);
  const gapMs = Math.max(0, input.boundary.getTime() - from.getTime());
  const state: HealthJudgement["state"] =
    gapMs > FIXED_VALUES.samplingStallMinutes.value * MINUTE_MS
      ? "critical"
      : fromStartup
        ? "unknown"
        : gapMs > FIXED_VALUES.systemSampleIntervalMinutes.value * MINUTE_MS
          ? "warning"
          : "ok";
  return {
    metric: SAMPLING_STALL,
    target: "",
    state,
    value: Math.floor(gapMs / MINUTE_MS),
    unit: "minutes",
  };
}

/** 分を「1 日 2 時間」「3 時間 20 分」「45 分」の形にする（0 の部分は書かない。0 分は「0 分」） */
export function formatMinutes(minutes: number): string {
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor((minutes % (24 * 60)) / 60);
  const rest = minutes % 60;
  if (days > 0) return hours > 0 ? `${days} 日 ${hours} 時間` : `${days} 日`;
  if (hours > 0) return rest > 0 ? `${hours} 時間 ${rest} 分` : `${hours} 時間`;
  return `${rest} 分`;
}

/** 判定する指標の一覧。今の判定（決定の 6）は、この順（決定の 12 に挙げた順）に返す */
export const HEALTH_METRICS: readonly HealthMetric[] = [
  backlogDelayMetric,
  storageUsageMetric,
  jobQueueDelayMetric,
  jobGaveUpMetric,
  jobLeaseExpiredMetric,
  memoryMetric,
  articleIntakeMetric,
  feedFetchFailureMetric,
  externalServiceMetric,
  samplingStallMetric,
];

/** 一覧の指標をすべて判定する */
export function judgeHealth(
  metrics: readonly HealthMetric[],
  input: HealthInput,
): HealthJudgement[] {
  return metrics.flatMap((metric) => metric.judge(input));
}
