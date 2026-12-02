import type { HealthEventRow } from "../db/health-events";
import { healthAlertText } from "../system-status/health-words";

/*
 * 管理者への健全性の知らせの中身（docs/decisions/system-status.md の 11）。ベルの通知（notify/payload.ts）と
 * 同じ形の Declarative Web Push の JSON にする。title と body は言葉のファイル（system-status/health-words.ts。
 * 決定の 14）で作り、載せるのは、その固定の文と、sendo が決めた固定の名前と数（続いた長さ、値）だけで、外から
 * 来た文字（フィード名、記事のタイトル）や、ほかの人が分かる中身は入らない。中身が小さいので、暗号化の前の
 * 上限（3993 バイト）に切り詰めずに収まる
 */

/**
 * 記録の行から、知らせの JSON（暗号化の前の中身）を作る。続いていれば悪い状態の知らせ、終えていれば解けた
 * 知らせ。どちらも同じ tag にして、端末で置き換える
 */
export function buildHealthAlertPayload(
  event: HealthEventRow,
  input: { unread: number; readerOrigin: string },
): string {
  const { title, body } = healthAlertText(event);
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
