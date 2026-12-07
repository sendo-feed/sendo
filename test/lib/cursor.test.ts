import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/*
 * src/lib/crypto.ts の base64 の関数を読み込めるモジュールの一覧（#765）。ページ送りのカーソルは
 * src/lib/cursor.ts で作り、ほかの場所で base64 のカーソルを作らない。カーソルでない base64 を使う
 * モジュールだけを、理由とともに載せる。使わなくなったら一覧から消す（消さないと落ちる）
 */
const BASE64_IMPORTERS: Record<string, string> = {
  "lib/cursor.ts": "ページ送りのカーソルの符号",
  "oauth/token.ts": "OAuth の PKCE（code_challenge の S256）",
  "oauth/index.ts": "OAuth のトークンの入口の Authorization: Basic から client_id を読む",
  "auth/oidc.ts": "OIDC の PKCE と、ID トークン（JWT）の中身と署名",
  "notify/vapid.ts": "VAPID の公開鍵と JWT",
  "notify/web-push.ts": "Push の購読の鍵（p256dh、auth）",
  "notify/registration.ts": "Push の登録で受けた鍵を確かめて、正規の形にする",
  "lib/image-url.ts": "画像の中継の URL の署名と鍵",
  "mcp/icon.ts": "MCP のアイコンの PNG",
  "api/login.ts": "ログインの state",
};

const BASE64_FUNCTIONS = new Set(["base64UrlEncode", "base64UrlDecode", "decodeBase64"]);

const SRC = path.resolve(import.meta.dirname, "../../src");
const CRYPTO = path.join(SRC, "lib/crypto");

/** src/ のファイルのうち、crypto の base64 の関数を読み込むもの（名前を問わず全部を読み込む形も含む） */
function base64Importers(): string[] {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter(
    (file) => /\.[cm]?tsx?$/.test(file) && file !== path.join("lib", "crypto.ts"),
  );
  const found: string[] = [];
  for (const file of files) {
    const text = readFileSync(path.join(SRC, file), "utf8");
    const fromCrypto = (specifier: string) =>
      specifier.startsWith(".") &&
      path.resolve(SRC, path.dirname(file), specifier).replace(/\.[cm]?[jt]sx?$/, "") === CRYPTO;
    const uses = [
      // import { a, b as c } from "…" ／ export { a } from "…" ／ import * as x from "…" ／ export * from "…"
      ...text.matchAll(/\b(?:import|export)\s+(?:type\s+)?([^;"'`]*?)\s*from\s*["']([^"']+)["']/g),
    ].some(([, clause = "", specifier = ""]) => {
      if (!fromCrypto(specifier)) return false;
      if (/\*/.test(clause)) return true;
      const names = /\{([^}]*)\}/.exec(clause)?.[1] ?? "";
      return names
        .split(",")
        .map(
          (name) =>
            name
              .trim()
              .replace(/^type\s+/, "")
              .split(/\s+as\s+/)[0],
        )
        .some((name) => name !== undefined && BASE64_FUNCTIONS.has(name));
    });
    const dynamic = [...text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)].some(
      ([, specifier = ""]) => fromCrypto(specifier),
    );
    if (uses || dynamic) found.push(file.split(path.sep).join("/"));
  }
  return found.sort();
}

describe("base64 の関数を読み込めるモジュール", () => {
  it("src/lib/crypto.ts の base64 の関数は、一覧のモジュールだけが読み込む", () => {
    expect(base64Importers()).toEqual(Object.keys(BASE64_IMPORTERS).sort());
  });
});
