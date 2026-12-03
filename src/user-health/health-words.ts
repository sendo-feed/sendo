/**
 * 利用者の健全性の指標の言葉（docs/decisions/user-health.md の 9）。GET /api/v1/health の説明の文は、このファイル
 * からだけ作る。管理者の言葉のファイル（src/system-status/health-words.ts）とは分ける。言葉は日本語だけで、指標と
 * 対象の名前は言葉にしない。値と、フィードの名前のような外から来た文字は入れない。指標を足すときは、同じ PR で
 * ここにも言葉を足す（test/user-health/health-words.test.ts が足し忘れを見つける）
 */
import { FIXED_VALUES } from "../platform/config-values";

/** 影響を持つ悪い状態 */
type BadState = "critical" | "warning";

/** 指標ごとの 1 組の言葉。対象の説明の文も、同じ指標なら同じ言葉で作る */
export interface UserHealthWords {
  /** 何が起きているか（「。」なし） */
  happening: string;
  /** 影響（「。」で終える文。複数の文でもよい）。状態ごと */
  impact: Record<BadState, string>;
}

/** 影響が critical と warning で同じもの */
const same = (impact: string): Record<BadState, string> => ({ critical: impact, warning: impact });

const WORDS: Record<string, UserHealthWords> = {
  "subscription-fetch-failure": {
    happening: "フィードの取得が失敗し続けています",
    impact: {
      critical: "新しい記事が届いていません。取得は週 1 回に減らしています。",
      warning: "新しい記事が届いていません。",
    },
  },
  "subscription-quiet": {
    happening: "フィードに新しい記事が長く出ていません",
    impact: same("配信が止まったか、移転したおそれがあります。"),
  },
  "bell-limited": {
    happening: "ベルの通知の一部を、上限のため送っていません",
    impact: same(
      `通知は 1 時間に ${FIXED_VALUES.bellHourlyLimitCount.value} 通までで、アカウントのすべてのベルを合わせて数えます。送らなかった記事も受信箱に未読で入っています。`,
    ),
  },
};

/** 指標の言葉。言葉がなければ undefined */
export function userHealthWords(metric: string): UserHealthWords | undefined {
  return Object.hasOwn(WORDS, metric) ? WORDS[metric] : undefined;
}

const isBad = (state: string): state is BadState => state === "critical" || state === "warning";

/**
 * 説明の文（決定の 6、9）。「何が起きているか。影響。」で、値は入れない。warning と critical のときだけ作り、
 * ok と unknown と、言葉のない指標は null。対象によらず、同じ指標なら同じ文
 */
export function describeUserHealth(metric: string, _target: string, state: string): string | null {
  if (!isBad(state)) return null;
  const words = userHealthWords(metric);
  if (words === undefined) return null;
  return `${words.happening}。${words.impact[state]}`;
}
