import { FIXED_VALUES } from "../platform/config-values";
/**
 * 仕事の実行の記録に残す、失敗の種類（docs/decisions/system-status.md の 1）。
 *
 * 例外の code（文字列のもの。SQLITE_BUSY、ECONNRESET など）、なければ原因（cause）の code、それもなければ
 * 例外の名前（TypeError など）。メッセージと stack は使わない（URL や記事の中身、文へ渡した値が入りうる）。
 * 1〜64 文字の英数字と _・-・. だけからなるものを残し、それ以外は切り詰めずに unknown にする
 */
export function errorKind(error: unknown): string {
  const kind = codeOf(error) ?? codeOf(causeOf(error)) ?? nameOf(error);
  return kind !== undefined && ERROR_KIND_PATTERN.test(kind) ? kind : UNKNOWN_ERROR_KIND;
}

export const UNKNOWN_ERROR_KIND = "unknown";

const ERROR_KIND_PATTERN = new RegExp(`^[A-Za-z0-9_.-]{1,${FIXED_VALUES.errorKindChars.value}}$`);

function codeOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function causeOf(value: unknown): unknown {
  return typeof value === "object" && value !== null
    ? (value as { cause?: unknown }).cause
    : undefined;
}

function nameOf(value: unknown): string | undefined {
  return value instanceof Error ? value.name : undefined;
}
