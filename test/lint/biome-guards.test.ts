import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// biome.json の、再発を止める決まり（noRestrictedGlobals と noRestrictedImports と、biome-plugins/ の
// GritQL のプラグイン）のテスト。
// 今の biome.json と biome-plugins/ を一時ディレクトリに写し、確かめる中身のファイルを src/ と同じパスに置いて、Biome で lint する。
// overrides の同じ規則の options は、あとの override が前のものを置き換える（足し合わせない）ので、
// 置き換わって別の決まりが外れていないことも確かめる
const repository = fileURLToPath(new URL("../../", import.meta.url));
const biome = join(repository, "node_modules/.bin/biome");
const GUARDED_RULES = [
  "lint/style/noRestrictedGlobals",
  "lint/style/noRestrictedImports",
  "lint/correctness/noProcessGlobal",
];
// プラグインの指摘は、どれも題が plugin になるので、文で見分けて名前を付ける
const NODE_GLOBALS = "plugin/node-globals";
const BASE64_GLOBALS = "plugin/base64-globals";
const PLUGIN_MESSAGES: Record<string, string> = {
  [NODE_GLOBALS]: "Node の API（Buffer、process）は、globalThis や global を通しても",
  [BASE64_GLOBALS]: "base64 は、globalThis や global を通しても btoa と atob で書かず",
};

const BUFFER_CURSOR = 'export const cursor = Buffer.from("x").toString("base64url");\n';
const BTOA_CURSOR = 'export const cursor = btoa("x");\n';
const ATOB_CURSOR = 'export const decoded = atob("eA");\n';
const ARRAY_BUFFER = "export const bytes = new ArrayBuffer(8);\n";
const NAMESPACE_INBOX = [
  'import * as inbox from "../db/inbox";',
  "export const deliver = inbox.deliverNewArticles;",
  "",
].join("\n");
const DYNAMIC_INBOX = [
  "export async function deliver() {",
  '  const inbox = await import("../db/inbox");',
  "  return inbox.deliverNewArticles;",
  "}",
  "",
].join("\n");
// globalThis などを通して読む書き方（1 行に 1 つ）
const GLOBAL_BUFFER = [
  'export const a = globalThis.Buffer.from("x");',
  'export const b = globalThis["Buffer"];',
  "export const c = global.Buffer;",
  "const { Buffer } = globalThis;",
  "export const d = globalThis?.Buffer;",
  "let e: unknown;",
  "({ Buffer: e } = globalThis);",
  "export { Buffer, e };",
  "",
].join("\n");
const GLOBAL_BUFFER_LINES = [1, 2, 3, 4, 5, 7];
const GLOBAL_BASE64 = [
  'export const f = globalThis.btoa("x");',
  'export const g = globalThis["atob"]("eA");',
  "export const h = global.btoa;",
  "const { atob } = globalThis;",
  "export { atob };",
  "",
].join("\n");
const GLOBAL_BASE64_LINES = [1, 2, 3, 4];
const GLOBAL_PROCESS = [
  "export const i = globalThis.process.env.X;",
  "export const j = global.process;",
  "const { process } = globalThis;",
  "export { process };",
  "",
].join("\n");
// 型の位置と、名前の一部が同じもの、ほかのオブジェクトの同じ名前は通る
const GLOBAL_ALLOWED = [
  "export type Fetch = typeof globalThis.fetch;",
  "export type BufferType = typeof globalThis.Buffer;",
  "export type BtoaType = typeof globalThis.btoa;",
  "export const bytes = new ArrayBuffer(8);",
  "export const fetcher = globalThis.fetch;",
  "export const other = { Buffer: 1 }.Buffer;",
  "",
].join("\n");
// src/api/articles.ts には、上の 4 つをつないで置く
const ARTICLES = [GLOBAL_BUFFER, GLOBAL_BASE64, GLOBAL_PROCESS, GLOBAL_ALLOWED];

/** ARTICLES の 1 つの中の行を、src/api/articles.ts の行にする */
function inArticles(part: string, line: number): number {
  const index = ARTICLES.indexOf(part);
  if (index < 0) throw new Error("ARTICLES にない中身");
  return ARTICLES.slice(0, index).reduce((sum, text) => sum + text.split("\n").length - 1, line);
}

const NAMED_OTHER_INBOX =
  'import { countUnread } from "../db/inbox";\nexport const count = countUnread;\n';

/** 確かめるファイル（パスは src/ と同じ）と中身 */
const FILES: Record<string, string> = {
  "src/api/buffer.ts": BUFFER_CURSOR,
  "src/api/btoa.ts": BTOA_CURSOR + ATOB_CURSOR,
  "src/api/array-buffer.ts": ARRAY_BUFFER,
  "src/platform/node/buffer.ts": BUFFER_CURSOR,
  "src/platform/node/btoa.ts": BTOA_CURSOR + ATOB_CURSOR,
  "src/lib/cursor.ts": BUFFER_CURSOR + BTOA_CURSOR.replace("cursor", "other") + ATOB_CURSOR,
  "src/lib/crypto.ts":
    BUFFER_CURSOR +
    BTOA_CURSOR.replace("cursor", "other") +
    ATOB_CURSOR +
    'export const viaGlobal = globalThis.btoa("x");\n' +
    "export const bufferViaGlobal = globalThis.Buffer;\n",
  "src/api/articles.ts": ARTICLES.join(""),
  "src/platform/node/global-buffer.ts": GLOBAL_BUFFER,
  "src/platform/node/global-base64.ts": GLOBAL_BASE64,
  "src/platform/node/global-process.ts": GLOBAL_PROCESS,
  "src/jobs/fetch-discord.ts": NAMESPACE_INBOX,
  "src/jobs/dynamic-inbox.ts": DYNAMIC_INBOX,
  "src/jobs/named-other.ts": NAMED_OTHER_INBOX,
  "src/jobs/reexport-inbox.ts": [
    'export * from "../db/inbox";',
    'export { deliverNewArticles } from "../db/inbox";',
    "export async function deliver() {",
    '  const { deliverNewArticles } = await import("../db/inbox");',
    "  return deliverNewArticles;",
    "}",
    "",
  ].join("\n"),
  "src/db/inbox-user.ts": [
    'import * as inbox from "./inbox";',
    'import { deliverNewArticles } from "./inbox.js";',
    "export const all = [inbox, deliverNewArticles];",
    "",
  ].join("\n"),
  "src/root-user.ts": NAMESPACE_INBOX.replace("../db/inbox", "./db/inbox"),
  "src/jobs/extension-inbox.ts": [
    'import { deliverNewArticles } from "../db/inbox.js";',
    'import * as inbox from "../db/inbox.ts";',
    'import { countUnread } from "../db/inbox.js";',
    "export const all = [deliverNewArticles, inbox, countUnread];",
    "",
  ].join("\n"),
  "src/jobs/after-ingest.ts": NAMESPACE_INBOX + DYNAMIC_INBOX.replace("deliver()", "deliver2()"),
  "src/fetcher/namespace-inbox.ts": NAMESPACE_INBOX,
  "src/fetcher/page-content.ts": [
    'import * as search from "../../src/jobs/article-search";',
    'import * as schedule from "../platform/../jobs/schedule";',
    'import * as jobs from "../jobs";',
    'import * as articles from "../db/articles";',
    'import * as jobRows from "../db/jobs";',
    'import * as searchJs from "../jobs/article-search.js";',
    "export const all = [search, schedule, jobs, articles, jobRows, searchJs];",
    "",
  ].join("\n"),
};

let root: string;
/** パスと行ごとの、守る規則の指摘 */
let found: Map<string, string[]>;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "biome-guards-")));
  copyFileSync(join(repository, "biome.json"), join(root, "biome.json"));
  cpSync(join(repository, "biome-plugins"), join(root, "biome-plugins"), { recursive: true });
  for (const [file, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  const result = spawnSync(
    biome,
    ["lint", "--vcs-enabled=false", "--reporter=github", "--max-diagnostics=none", "src"],
    { cwd: root, encoding: "utf8" },
  );
  if (result.error) throw result.error;
  // 設定が読めないなどで Biome が lint できなかったら、ここで分かるようにする
  if (!result.stdout.includes("::error title=lint/"))
    throw new Error(result.stderr || result.stdout);
  found = new Map();
  for (const line of result.stdout.split("\n")) {
    const match = /^::error title=([^,]+),file=([^,]+),line=(\d+),[^:]*::(.*)$/.exec(line);
    if (!match) continue;
    const rule =
      match[1] === "plugin"
        ? (Object.keys(PLUGIN_MESSAGES).find((name) =>
            match[4]?.startsWith(PLUGIN_MESSAGES[name] as string),
          ) ?? "plugin")
        : (match[1] as string);
    if (rule !== "plugin" && !GUARDED_RULES.includes(rule) && !(rule in PLUGIN_MESSAGES)) continue;
    const file = relative(root, resolve(root, match[2] as string));
    const key = `${file}:${match[3]}`;
    found.set(key, [...(found.get(key) ?? []), rule].sort());
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function flagged(file: string, line: number): string[] {
  return found.get(`${file}:${line}`) ?? [];
}

describe("biome.json の再発を止める決まり", () => {
  describe("Buffer（Node の API）", () => {
    it("src/platform/node/ の外では落ちる", () => {
      expect(flagged("src/api/buffer.ts", 1)).toEqual(["lint/style/noRestrictedGlobals"]);
      expect(flagged("src/lib/cursor.ts", 1)).toEqual(["lint/style/noRestrictedGlobals"]);
      expect(flagged("src/lib/crypto.ts", 1)).toEqual(["lint/style/noRestrictedGlobals"]);
    });

    it("src/platform/node/ の中では通る", () => {
      expect(flagged("src/platform/node/buffer.ts", 1)).toEqual([]);
    });

    it("ArrayBuffer のような、名前の一部が同じものには当たらない", () => {
      expect(flagged("src/api/array-buffer.ts", 1)).toEqual([]);
    });
  });

  describe("btoa と atob（Buffer の決まりを足しても外れない）", () => {
    it("src/lib/cursor.ts と src/lib/crypto.ts のほかでは、src/platform/node/ でも落ちる", () => {
      for (const line of [1, 2]) {
        expect(flagged("src/api/btoa.ts", line)).toEqual(["lint/style/noRestrictedGlobals"]);
        expect(flagged("src/platform/node/btoa.ts", line)).toEqual([
          "lint/style/noRestrictedGlobals",
        ]);
      }
    });

    it("src/lib/cursor.ts と src/lib/crypto.ts では通る", () => {
      for (const line of [2, 3]) {
        expect(flagged("src/lib/cursor.ts", line)).toEqual([]);
        expect(flagged("src/lib/crypto.ts", line)).toEqual([]);
      }
    });
  });

  describe("globalThis や global を通して読む書き方（biome-plugins/）", () => {
    it("Buffer は、src/api/ では落ち、src/platform/node/ では通る", () => {
      for (const line of GLOBAL_BUFFER_LINES) {
        expect(flagged("src/api/articles.ts", inArticles(GLOBAL_BUFFER, line))).toEqual([
          NODE_GLOBALS,
        ]);
        expect(flagged("src/platform/node/global-buffer.ts", line)).toEqual([]);
      }
      expect(flagged("src/api/articles.ts", inArticles(GLOBAL_BUFFER, 6))).toEqual([]);
      expect(flagged("src/api/articles.ts", inArticles(GLOBAL_BUFFER, 8))).toEqual([]);
    });

    it("btoa と atob は、src/platform/node/ を含めて落ちる", () => {
      for (const line of GLOBAL_BASE64_LINES) {
        expect(flagged("src/api/articles.ts", inArticles(GLOBAL_BASE64, line))).toEqual([
          BASE64_GLOBALS,
        ]);
        expect(flagged("src/platform/node/global-base64.ts", line)).toEqual([BASE64_GLOBALS]);
      }
    });

    it("src/lib/crypto.ts では、globalThis.btoa は通り、globalThis.Buffer は落ちる", () => {
      expect(flagged("src/lib/crypto.ts", 4)).toEqual([]);
      expect(flagged("src/lib/crypto.ts", 5)).toEqual([NODE_GLOBALS]);
    });

    it("process は、src/api/ では落ち（globalThis.process は今の noProcessGlobal でも落ちる）、src/platform/node/ では通る", () => {
      expect(flagged("src/api/articles.ts", inArticles(GLOBAL_PROCESS, 1))).toEqual(
        ["lint/correctness/noProcessGlobal", NODE_GLOBALS].sort(),
      );
      for (const line of [2, 3]) {
        expect(flagged("src/api/articles.ts", inArticles(GLOBAL_PROCESS, line))).toEqual([
          NODE_GLOBALS,
        ]);
      }
      for (const line of [1, 2, 3]) {
        expect(flagged("src/platform/node/global-process.ts", line)).toEqual([]);
      }
    });

    it("型の位置の typeof globalThis.fetch、ArrayBuffer、ほかの名前とほかのオブジェクトは通る", () => {
      for (const line of [1, 2, 3, 4, 5, 6]) {
        expect(flagged("src/api/articles.ts", inArticles(GLOBAL_ALLOWED, line))).toEqual([]);
      }
    });
  });

  describe("deliverNewArticles（後処理のモジュールのほかから読み込まない）", () => {
    it("db/inbox を名前空間で読み込むと落ちる", () => {
      expect(flagged("src/jobs/fetch-discord.ts", 1)).toEqual(["lint/style/noRestrictedImports"]);
      expect(flagged("src/fetcher/namespace-inbox.ts", 1)).toEqual([
        "lint/style/noRestrictedImports",
      ]);
    });

    it("動的な import でモジュールごと受けると落ちる", () => {
      expect(flagged("src/jobs/dynamic-inbox.ts", 2)).toEqual(["lint/style/noRestrictedImports"]);
    });

    it("再輸出と、動的な import の分割代入でも落ちる", () => {
      for (const line of [1, 2, 4]) {
        expect(flagged("src/jobs/reexport-inbox.ts", line)).toEqual([
          "lint/style/noRestrictedImports",
        ]);
      }
    });

    it("src/db の中の ./inbox と、src/ の ./db/inbox でも落ちる", () => {
      expect(flagged("src/db/inbox-user.ts", 1)).toEqual(["lint/style/noRestrictedImports"]);
      expect(flagged("src/db/inbox-user.ts", 2)).toEqual(["lint/style/noRestrictedImports"]);
      expect(flagged("src/root-user.ts", 1)).toEqual(["lint/style/noRestrictedImports"]);
    });

    it("拡張子を付けたパスでも落ちる", () => {
      expect(flagged("src/jobs/extension-inbox.ts", 1)).toEqual(["lint/style/noRestrictedImports"]);
      expect(flagged("src/jobs/extension-inbox.ts", 2)).toEqual(["lint/style/noRestrictedImports"]);
      expect(flagged("src/jobs/extension-inbox.ts", 3)).toEqual([]);
    });

    it("後処理のモジュール（src/jobs/after-ingest.ts）では通る", () => {
      expect(flagged("src/jobs/after-ingest.ts", 1)).toEqual([]);
      expect(flagged("src/jobs/after-ingest.ts", 4)).toEqual([]);
    });

    it("db/inbox のほかの関数を名前で読み込むのは通る", () => {
      expect(flagged("src/jobs/named-other.ts", 1)).toEqual([]);
    });
  });

  describe("fetcher から jobs を読み込まない", () => {
    it("回り道のパスでも落ちる", () => {
      expect(flagged("src/fetcher/page-content.ts", 1)).toEqual(["lint/style/noRestrictedImports"]);
      expect(flagged("src/fetcher/page-content.ts", 2)).toEqual(["lint/style/noRestrictedImports"]);
      expect(flagged("src/fetcher/page-content.ts", 3)).toEqual(["lint/style/noRestrictedImports"]);
      expect(flagged("src/fetcher/page-content.ts", 6)).toEqual(["lint/style/noRestrictedImports"]);
    });

    it("src/jobs のほかは、名前に jobs を含むもの（src/db/jobs）も通る", () => {
      expect(flagged("src/fetcher/page-content.ts", 4)).toEqual([]);
      expect(flagged("src/fetcher/page-content.ts", 5)).toEqual([]);
    });
  });
});
