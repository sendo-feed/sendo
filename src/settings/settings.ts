import { applySettings, type DeviceType, type SettingInput } from "../db/settings";
import type { Platform } from "../platform";

/*
 * クライアントの設定の書き込みの手続き（REST API の書き込みの入口。docs/tech-deck.md の
 * 「6. ディレクトリ構成」。設定の決まりは docs/decisions/settings.md）。
 *
 * 名前と値の形の確かめ、本文の大きさの上限、誤りのコードと文は入口（api/settings.ts）に残す。
 * 時刻は platform.now() を使う。
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * その端末の種類の項目を、まとめて置く ／ 消す（db/settings.ts の applySettings）。
 * @returns 置いた ／ 消した（applied）か、項目の数か合計の上限を超えるので 1 つも置かなかった（full。remove は済んでいる）
 */
export function updateSettings(
  platform: Platform,
  input: {
    userId: string;
    deviceType: DeviceType;
    put: readonly SettingInput[];
    remove: readonly string[];
  },
): Promise<"applied" | "full"> {
  return applySettings(platform.db, { ...input, now: platform.now() });
}
