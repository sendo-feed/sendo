/**
 * 利用者の健全性の指標（docs/decisions/user-health.md の 1〜4）。その利用者の購読とベルから、対象ごとの状態と値を決める。
 * 形は管理者の指標（src/system-status/health.ts）の判定の 1 件と同じにし、まとめ方も同じもの
 * （summarizeJudgements）を使う。指標を足すときは、USER_HEALTH_METRICS に足し、同じ PR で言葉
 * （health-words.ts。決定の 9）も足す。状態は切り捨てる前の長さで比べ、値だけを分の切り捨ての整数にする
 */
import { type ConfigValues, FIXED_VALUES } from "../platform/config-values";
import type { HealthJudgement } from "../system-status/health";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** 受信箱に記事が 1 件もない購読を、購読を作ってから注意にするまで（決定の 3） */
const QUIET_EMPTY_MS = FIXED_VALUES.subscriptionQuietEmptyDays.value * DAY_MS;

/**
 * 上限のため送らなかった通知を数える長さ（決定の 4）。通知の行を残す長さ（docs/decisions/notifications.md の 10）で
 * 決まる。行を作った時刻 > 判定した時刻 − この長さ の行を数える
 */
export const BELL_LIMITED_PERIOD_MS = FIXED_VALUES.bellNotificationRetentionDays.value * DAY_MS;

/** 判定の材料にする、本人の有効な購読 1 つ */
export interface HealthSubscription {
  feedId: string;
  /** 購読を作った時刻 */
  createdAt: Date;
  /** フィードの取得状態（docs/decisions/jobs.md の 10。購読の API の status と同じ求め方） */
  status: "active" | "failing" | "stalled";
  /** フィードの今の失敗が続き始めた時刻（jobs.md の 9）。導入前の失敗と、失敗していなければ null */
  failureStartedAt: Date | null;
  /** 本人の受信箱にある、そのフィードの記事のいちばん新しい公開日時。記事が 1 件もなければ null */
  lastPublishedAt: Date | null;
}

/** 判定の材料にする、本人の有効なベル 1 つ */
export interface HealthBell {
  bellId: string;
  /**
   * 直近 BELL_LIMITED_PERIOD_MS に、上限のため送らなかった通知（状態が limited の通知の記事の行と通知のまとめの行）
   * の数。ワークスペースで絞ったときは、絞った後の数
   */
  limitedCount: number;
}

/** 判定の材料 */
export interface UserHealthInput {
  /** 判定した時刻（その求めで読み始めた時刻。決定の 6） */
  at: Date;
  subscriptions: readonly HealthSubscription[];
  bells: readonly HealthBell[];
  configValues: Pick<ConfigValues, "subscriptionFailingWarningHours" | "subscriptionQuietDays">;
}

export interface UserHealthMetric {
  name: string;
  judge(input: UserHealthInput): HealthJudgement[];
}

/** at までの長さ（ミリ秒）。先の時刻なら 0 */
const elapsedMs = (at: Date, since: Date) => Math.max(0, at.getTime() - since.getTime());
/** 長さを分の切り捨ての整数にする */
const toMinutes = (ms: number) => Math.floor(ms / MINUTE_MS);

/**
 * subscription-fetch-failure（決定の 2）。stalled は critical。failing は、失敗が続いた長さ（失敗の開始時刻と
 * 購読を作った時刻の遅いほうから）が目安以上なら warning、未満なら ok、開始時刻がなければ unknown。active は ok
 */
export const subscriptionFetchFailureMetric: UserHealthMetric = {
  name: "subscription-fetch-failure",
  judge({ at, subscriptions, configValues }) {
    const warningMs = configValues.subscriptionFailingWarningHours * HOUR_MS;
    return subscriptions.map((subscription) => {
      const judgement = (
        state: HealthJudgement["state"],
        failingMs: number | null,
      ): HealthJudgement => ({
        metric: "subscription-fetch-failure",
        target: subscription.feedId,
        state,
        value: failingMs === null ? null : toMinutes(failingMs),
        unit: failingMs === null ? null : "minutes",
      });
      if (subscription.status === "active") return judgement("ok", null);
      // 本人が購読を作った時刻より前にさかのぼらない（ほかの人の購読が分からないように。決定の 6）
      const failingMs =
        subscription.failureStartedAt === null
          ? null
          : elapsedMs(
              at,
              new Date(
                Math.max(subscription.failureStartedAt.getTime(), subscription.createdAt.getTime()),
              ),
            );
      if (subscription.status === "stalled") return judgement("critical", failingMs);
      if (failingMs === null) return judgement("unknown", null);
      return judgement(failingMs >= warningMs ? "warning" : "ok", failingMs);
    });
  },
};

/**
 * subscription-quiet（決定の 3）。取得状態が active の購読だけが対象。受信箱の最後の記事から目安を超えたら
 * warning、それ以外は ok。受信箱に記事が 1 件もなければ、購読を作ってから 30 日を超えたら warning、
 * 30 日以下なら unknown
 */
export const subscriptionQuietMetric: UserHealthMetric = {
  name: "subscription-quiet",
  judge({ at, subscriptions, configValues }) {
    const quietMs = configValues.subscriptionQuietDays * DAY_MS;
    return subscriptions
      .filter((subscription) => subscription.status === "active")
      .map((subscription) => {
        const empty = subscription.lastPublishedAt === null;
        const quietForMs = elapsedMs(at, subscription.lastPublishedAt ?? subscription.createdAt);
        const state: HealthJudgement["state"] = empty
          ? quietForMs > QUIET_EMPTY_MS
            ? "warning"
            : "unknown"
          : quietForMs > quietMs
            ? "warning"
            : "ok";
        return {
          metric: "subscription-quiet",
          target: subscription.feedId,
          state,
          value: toMinutes(quietForMs),
          unit: "minutes",
        };
      });
  },
};

/**
 * bell-limited（決定の 4）。本人の有効なベルが対象。直近 24 時間に上限のため送らなかった通知が 1 件以上あれば
 * warning、なければ ok。値は送らなかった通知の数（通知のまとめの行は 1 通）
 */
export const bellLimitedMetric: UserHealthMetric = {
  name: "bell-limited",
  judge({ bells }) {
    return bells.map((bell) => ({
      metric: "bell-limited",
      target: bell.bellId,
      state: bell.limitedCount > 0 ? "warning" : "ok",
      value: bell.limitedCount,
      unit: "notifications",
    }));
  },
};

/** 利用者の指標の一覧。この順に返す（決定の 1） */
export const USER_HEALTH_METRICS: readonly UserHealthMetric[] = [
  subscriptionFetchFailureMetric,
  subscriptionQuietMetric,
  bellLimitedMetric,
];
