import type { z } from "zod";
import { base64UrlDecode, base64UrlEncode } from "./crypto";

/*
 * ページ送りのカーソルを作る ／ 読む。カーソルの文字は、ここで作ってここで読む。
 *
 * - カーソルの中身（どの鍵に何を入れるか）は、使う側がスキーマで決める。ここが持つのは、中身を文字にする
 *   符号と、読めなかったときの扱い（null を返す）。使う側は、null を今の誤り（REST は 400、MCP は誤りの文）
 *   にする
 * - 符号は 3 つある。どれも、作るカーソルの形を変えない（変えると、手元に残ったカーソルが読めなくなる）
 *   - JSON を base64url（パディングなし）にしたもの（jsonCursor）。読むときに受ける形は、使う場所ごとに
 *     今のままにする（JsonCursorFormat）
 *   - 「時刻.ID」（timeIdCursor）。管理の画面の一覧
 *   - 行の ID をそのまま使うもの（idCursor）。ワークスペースの間の移動の確認
 * - base64 を扱う btoa と atob は、src/ ではここと src/lib/crypto.ts でだけ使う。Node の Buffer は、src/ では
 *   src/platform/node/ の外で使わない（どちらも biome.json の noRestrictedGlobals。globalThis や global を通した
 *   書き方は biome-plugins/ のプラグイン）。src/lib/crypto.ts の base64 の
 *   関数を読み込めるモジュールは、test/lib/cursor.test.ts の一覧で縛る。カーソルを作る ／ 読む処理を、ほかの場所に書かないため
 */

export interface CursorCodec<T> {
  encode(value: T): string;
  /** 読めなければ（符号が違う、JSON でない、スキーマに合わない、空）null */
  decode(text: string): T | null;
}

/**
 * JSON のカーソルの符号。どれも、作るときは base64url（パディングなし）にする。
 * - `base64url`：読むときも base64url だけを受ける（パディングはあってもなくてもよい）。保存したページ、MCP
 * - `base64-utf8`：読むときに標準の base64（`+`、`/`、パディング）も受け、バイト列を UTF-8 として読む。同期
 * - `base64-latin1`：読むときに標準の base64 も受ける。JSON を 1 文字 1 バイトで符号にする（btoa ／ atob の
 *   ままの文字）。記事の一覧
 */
export type JsonCursorFormat = "base64url" | "base64-utf8" | "base64-latin1";

/** 中身を JSON にして符号にするカーソル。中身はスキーマで確かめてから返す */
export function jsonCursor<T>(schema: z.ZodType<T>, format: JsonCursorFormat): CursorCodec<T> {
  return {
    encode: (value) => encodeJson(JSON.stringify(value), format),
    decode: (text) => {
      try {
        const json = decodeJson(text, format);
        if (json === undefined) return null;
        const parsed = schema.safeParse(JSON.parse(json));
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },
  };
}

function encodeJson(json: string, format: JsonCursorFormat): string {
  if (format === "base64-latin1") {
    return btoa(json).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  }
  return base64UrlEncode(new TextEncoder().encode(json));
}

/** 符号を解いた JSON の文字。符号が違えば undefined か例外 */
function decodeJson(text: string, format: JsonCursorFormat): string | undefined {
  if (format === "base64url") {
    const bytes = base64UrlDecode(text);
    return bytes && new TextDecoder().decode(bytes);
  }
  // atob は、標準の base64 も、パディングのないものも受ける
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  if (format === "base64-latin1") return binary;
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

/** 前のページの最後の行の時刻（ミリ秒）と ID */
export interface TimeIdPosition {
  at: number;
  id: string;
}

/** 「時刻.ID」のカーソル。時刻は 15 桁までの 0 以上の整数、ID は UUID の形 */
export const timeIdCursor: CursorCodec<TimeIdPosition> = {
  encode: ({ at, id }) => `${at}.${id}`,
  decode: (text) => {
    const match = /^(\d{1,15})\.([0-9a-f-]{36})$/.exec(text);
    const [, at, id] = match ?? [];
    if (at === undefined || id === undefined) return null;
    return { at: Number(at), id };
  },
};

/** 行の ID をそのまま使うカーソル。形（長さなど）は、受け取る側の入力のスキーマで確かめる */
export const idCursor = {
  encode: (id: string): string => id,
  decode: (text: string): string => text,
};
