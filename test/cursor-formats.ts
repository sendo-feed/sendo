/*
 * ページ送りのカーソルを src/lib/cursor.ts にまとめる前の、各所の符号の写し（#765）。
 * まとめたあとの実装を読み込まずに書き、まとめたあとが同じ形のカーソルを返し、同じ形のカーソルを読むことを
 * 確かめる。カーソルの形は変えない（手元に残ったカーソルが読めなくなる）ので、この写しも変えない
 */

/** 記事の一覧（REST）。JSON を btoa にして URL で使える文字に置き換え、パディングを外す */
export function articlesCursor(value: { p: number; i: string }): string {
  return btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** 同期（REST）。JSON を UTF-8 にして base64url（パディングなし）にする */
export function syncCursor(value: unknown): string {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}

/** 同期のカーソルを、まとめる前の読み方で読む */
export function readSyncCursor(cursor: string): unknown {
  const binary = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
}

/** 保存したページ（REST）と MCP。JSON を UTF-8 にして base64url（パディングなし）にする */
export function jsonBase64UrlCursor(value: unknown): string {
  return base64Url(new TextEncoder().encode(JSON.stringify(value)));
}

/** MCP のカーソルを、まとめる前の読み方で読む */
export function readJsonBase64UrlCursor(cursor: string): unknown {
  const base64 = cursor.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
}

/** 標準の base64（パディングあり）。記事の一覧と同期は、これも受ける */
export function standardBase64(cursor: string): string {
  const base64 = cursor.replaceAll("-", "+").replaceAll("_", "/");
  return base64 + "=".repeat((4 - (base64.length % 4)) % 4);
}

/** 管理の画面の一覧。「時刻.ID」 */
export function timeIdCursor(at: number, id: string): string {
  return `${at}.${id}`;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
