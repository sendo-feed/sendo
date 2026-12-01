import type { HealthEventRow } from "../db/health-events";
import { formatMinutes, HEALTH_METRICS, type HealthMetric } from "../system-status/health";

/*
 * 管理者への健全性の知らせの中身（docs/decisions/system-status.md の 11）。ベルの通知（notify/payload.ts）と
 * 同じ形の Declarative Web Push の JSON にする。載せるのは、sendo が決めた固定の名前（指標の呼び名、対象）と
 * 数（続いた長さ、値）だけで、外から来た文字（フィード名、記事のタイトル）や、ほかの人が分かる中身は入らない。
 * 中身が小さいので、暗号化の前の上限（3993 バイト）に切り詰めずに収まる
 */

const STATE_WORDS: Record<string, string> = { critical: "危険", warning: "注意" };

function stateWord(state: string): string {
  return Object.hasOwn(STATE_WORDS, state) ? (STATE_WORDS[state] as string) : state;
}

function metricOf(name: string): HealthMetric | undefined {
  return HEALTH_METRICS.find((metric) => metric.name === name);
}

/** いちばん悪かった値の書き方。指標を外したあとの記録は、数と単位をそのまま */
function describeWorst(event: HealthEventRow): string | null {
  if (event.worstValue === null) return null;
  const metric = metricOf(event.metric);
  if (metric !== undefined) return metric.describeWorst(event.worstValue);
  return `値は最大 ${event.worstValue}${event.unit === null ? "" : ` ${event.unit}`}`;
}

/**
 * 記録の行から、知らせの JSON（暗号化の前の中身）を作る。続いていれば悪い状態の知らせ（今の状態と、始めてから
 * 最後に悪かった標本までの長さ）、終えていれば解けた知らせ（始めてから終えた標本までの長さ）。どちらも同じ
 * tag にして、端末で置き換える
 */
export function buildHealthAlertPayload(
  event: HealthEventRow,
  input: { unread: number; readerOrigin: string },
): string {
  const label = metricOf(event.metric)?.label ?? event.metric;
  const title = event.target === "" ? label : `${label} · ${event.target}`;
  const worst = describeWorst(event);
  const minutes = (until: Date) =>
    formatMinutes(Math.max(0, Math.floor((until.getTime() - event.startedAt.getTime()) / 60_000)));
  const body =
    event.endedAt === null
      ? `悪い状態が ${minutes(event.lastBadAt)}続き、${stateWord(event.lastState)}です${worst === null ? "" : `（${worst}）`}`
      : `解けました（悪い状態は ${minutes(event.endedAt)}続きました${worst === null ? "" : `。${worst}`}）`;
  return JSON.stringify({
    web_push: 8030,
    notification: {
      title,
      body,
      navigate: new URL("/system", input.readerOrigin).href,
      tag: `health:${event.id}`,
      data: { healthEventId: event.id },
    },
    app_badge: input.unread,
    mutable: true,
  });
}
