/**
 * 健全性の指標ごとの今の判定（docs/decisions/system-status.md の 6、8）。今の状態の API が、すべての指標を ok と
 * unknown を含めて返す。求め方は指標ごとに持つ（HealthMetric の currentJudgement）。求めのたびに判定する指標は
 * 今の状態の値で判定し、最後に取った標本の判定を返す指標と、見張りが判定する指標は、判定したときにプロセスの
 * メモリに置いた結果を返す。判定の処理は記録（db/health-events.ts）と同じものを使い、別に決め直さない
 */
import { HEALTH_METRICS, type HealthJudgement, type HealthMetric } from "./health";
import { describeHealth } from "./health-words";

/** 判定したときにプロセスのメモリに置いた、指標ごとの最後の判定 */
interface RememberedJudgements {
  judgements: readonly HealthJudgement[];
  judgedAt: Date;
}

/**
 * 判定する指標の一覧と、標本と見張りが最後に判定した結果。Platform ごとに 1 つ持つ。起動し直すと空に戻り、
 * 最初に判定するまで、その指標の今の判定は unknown になる
 */
export interface HealthRegistry {
  /** 判定する指標の一覧（標本、見張り、今の判定が同じものを使う） */
  readonly metrics: readonly HealthMetric[];
  /** 指標の判定を置く。記録と知らせの成否によらず、判定できたら置く */
  remember(metric: string, judgements: readonly HealthJudgement[], judgedAt: Date): void;
  /** 指標の最後の判定。まだ判定していなければ undefined */
  latest(metric: string): RememberedJudgements | undefined;
}

export function createHealthRegistry(
  metrics: readonly HealthMetric[] = HEALTH_METRICS,
): HealthRegistry {
  const remembered = new Map<string, RememberedJudgements>();
  return {
    metrics,
    remember(metric, judgements, judgedAt) {
      remembered.set(metric, { judgements: [...judgements], judgedAt });
    },
    latest(metric) {
      return remembered.get(metric);
    },
  };
}

/** 対象ごとの判定のうち、ok でないもの */
export interface CurrentHealthTarget {
  target: string;
  state: HealthJudgement["state"];
  value: number | null;
  unit: string | null;
  /** 説明の文（言葉のファイルから作る。warning と critical の対象だけ。ほかと、言葉のない対象は null） */
  description: string | null;
}

/** 指標ごとの今の判定 */
export interface CurrentHealth {
  metric: string;
  state: HealthJudgement["state"];
  value: number | null;
  unit: string | null;
  /** 判定した時刻。まだ判定していなければ null */
  judgedAt: Date | null;
  /**
   * 説明の文（決定の 6）。対象を分ける指標は、対象の一覧の先頭（いちばん悪い対象）の説明の文と同じ。対象を
   * 分けない指標は、warning と critical のときだけ言葉のファイルから作り、ほかと、言葉のない指標は null
   */
  description: string | null;
  /** ok でない対象（悪い順、値の大きい順、名前の順）。対象を分けない指標は空 */
  targets: CurrentHealthTarget[];
}

/** 悪さの順（大きいほど悪い）。まとめた状態は、状態の決まった対象（unknown でないもの）から選ぶ */
const SEVERITY: Record<HealthJudgement["state"], number> = {
  critical: 3,
  warning: 2,
  ok: 1,
  unknown: 0,
};

/** 値の比べ方。null はどの値よりも小さい（決定の 8） */
const compareValue = (a: number | null, b: number | null) => (a ?? -1) - (b ?? -1);

/**
 * 1 つの指標の、対象ごとの判定を 1 つにまとめる（決定の 6）。利用者の指標（docs/decisions/user-health.md の 6）も
 * 同じまとめ方を使う。状態は、状態の決まった対象のうちいちばん悪いもの
 * にし、状態の決まった対象がなく unknown の対象だけなら unknown。対象が 1 つもなければ ok。値と単位は、まとめた
 * 状態と同じ状態の対象のうち、値がいちばん大きいもの
 */
export function summarizeJudgements(
  metric: string,
  judgements: readonly HealthJudgement[],
  judgedAt: Date | null,
  /** 説明の文の作り方。利用者の指標（docs/decisions/user-health.md の 9）は、利用者の言葉のファイルのものを渡す */
  describe: (metric: string, target: string, state: string) => string | null = describeHealth,
): CurrentHealth {
  if (judgements.length === 0) {
    return {
      metric,
      state: "ok",
      value: null,
      unit: null,
      judgedAt,
      description: null,
      targets: [],
    };
  }
  const known = judgements.filter((judgement) => judgement.state !== "unknown");
  const state: HealthJudgement["state"] =
    known.length === 0
      ? "unknown"
      : known.reduce((worst, judgement) =>
          SEVERITY[judgement.state] > SEVERITY[worst.state] ? judgement : worst,
        ).state;
  const top = judgements
    .filter((judgement) => judgement.state === state)
    .reduce((largest, judgement) =>
      compareValue(judgement.value, largest.value) > 0 ? judgement : largest,
    );
  const targets = judgements
    .filter((judgement) => judgement.target !== "" && judgement.state !== "ok")
    .map(({ target, state, value, unit }) => ({
      target,
      state,
      value,
      unit,
      description: describe(metric, target, state),
    }))
    .sort(
      (a, b) =>
        SEVERITY[b.state] - SEVERITY[a.state] ||
        compareValue(b.value, a.value) ||
        (a.target < b.target ? -1 : a.target > b.target ? 1 : 0),
    );
  // 対象を分ける指標は対象の一覧の先頭の文。一覧が空なら（対象を分けない指標か、すべての対象が ok）、
  // 指標としてまとめた状態で作る（対象を分ける指標で ok なら null）
  const first = targets[0];
  const description = first === undefined ? describe(metric, "", state) : first.description;
  return { metric, state, value: top.value, unit: top.unit, judgedAt, description, targets };
}

/**
 * すべての指標の今の判定を、一覧の順に返す。onRequest は、求めのたびに判定する指標を、今の状態の値で判定した
 * もの（判定した時刻は at。atOf に指標の名前があれば、その指標はその時刻）。ほかの指標は、registry に置いた
 * 最後の判定を返し、まだなければ unknown
 */
export function currentHealth(
  registry: HealthRegistry,
  onRequest: {
    judgements: readonly HealthJudgement[];
    at: Date;
    atOf?: Readonly<Record<string, Date>>;
  },
): CurrentHealth[] {
  return registry.metrics.map((metric) => {
    if (metric.currentJudgement === "on_request") {
      return summarizeJudgements(
        metric.name,
        onRequest.judgements.filter((judgement) => judgement.metric === metric.name),
        onRequest.atOf?.[metric.name] ?? onRequest.at,
      );
    }
    const latest = registry.latest(metric.name);
    if (latest === undefined) {
      return {
        metric: metric.name,
        state: "unknown",
        value: null,
        unit: null,
        judgedAt: null,
        description: null,
        targets: [],
      };
    }
    return summarizeJudgements(metric.name, latest.judgements, latest.judgedAt);
  });
}
