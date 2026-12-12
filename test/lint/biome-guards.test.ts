import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// biome.json の、再発を止める決まり（noRestrictedGlobals と noRestrictedImports）のテスト。
// 今の biome.json を一時ディレクトリに写し、確かめる中身のファイルを src/ と同じパスに置いて、Biome で lint する。
// overrides の同じ規則の options は、あとの override が前のものを置き換える（足し合わせない）ので、
// 置き換わって別の決まりが外れていないことも確かめる
const repository = fileURLToPath(new URL("../../", import.meta.url));
const biome = join(repository, "node_modules/.bin/biome");
const GUARDED_RULES = ["lint/style/noRestrictedGlobals", "lint/style/noRestrictedImports"];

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
  "src/lib/crypto.ts": BUFFER_CURSOR + BTOA_CURSOR.replace("cursor", "other") + ATOB_CURSOR,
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
    const match = /^::error title=([^,]+),file=([^,]+),line=(\d+)/.exec(line);
    if (!match || !GUARDED_RULES.includes(match[1] as string)) continue;
    const file = relative(root, resolve(root, match[2] as string));
    const key = `${file}:${match[3]}`;
    found.set(key, [...(found.get(key) ?? []), match[1] as string]);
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
