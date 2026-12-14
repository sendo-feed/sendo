import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getTableName } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { toSyncFolder } from "../../src/api/sync-schemas";
import * as schema from "../../src/db/schema";
import { defineSyncTable } from "../../src/db/sync-reader";
import { syncTableSpecs } from "../../src/db/sync-tables";

/*
 * 同期する表の宣言（src/db/sync-tables.ts）の守り（#767）。
 *
 * - src/db/sync.ts と src/api/sync.ts は、宣言の一覧を回して作り、同期する表を名前で書かない。書くと、表を足す
 *   ときに直す場所が宣言の一覧の外にも増える（一覧を回す形から戻ってしまう）。名前は、宣言の項目の名前、DB の
 *   表の名前、drizzle の表の変数の名前、応答の鍵。コメントは見ない
 * - 宣言の項目から、/sync に要るもの（読み手など）を消すと、型で落ちる
 */

/** 表の名前を書かないファイル */
const FILES = ["src/db/sync.ts", "src/api/sync.ts"];

/** 名前を書いてよい箇所と、その理由（ファイル → 名前 → 理由） */
const EXCEPTIONS: Record<string, Record<string, string>> = {};

/** その宣言の項目を指す名前 */
function namesOf(spec: (typeof syncTableSpecs)[number]): string[] {
  const variable = Object.entries(schema).find(([, value]) => value === spec.table)?.[0];
  const extra = "extra" in spec.response ? [spec.response.extra.key] : [];
  return [
    spec.name,
    getTableName(spec.table),
    ...(variable ? [variable] : []),
    spec.response.key,
    ...extra,
  ];
}

/** コメントを空白に置き換える（文字列とテンプレートの中は残す） */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? source.length : end + 2;
      out += " ";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== c) j += source[j] === "\\" ? 2 : 1;
      out += source.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** source に書いた、同期する表の名前（例外を除く） */
function namedTables(file: string, source: string): string[] {
  const code = stripComments(source);
  const allowed = EXCEPTIONS[file] ?? {};
  const names = [...new Set(syncTableSpecs.flatMap(namesOf))];
  return names.filter(
    (name) => !(name in allowed) && new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(code),
  );
}

function read(file: string) {
  return readFileSync(fileURLToPath(new URL(`../../${file}`, import.meta.url)), "utf8");
}

describe("一覧を回す形（#767）", () => {
  it.each(FILES)("%s に、同期する表の名前を書いていない", (file) => {
    expect(namedTables(file, read(file)), "宣言の一覧を回して作る").toEqual([]);
  });

  it("src/api/sync.ts に表の名前を書き足すと、見つける", () => {
    const source = `${read("src/api/sync.ts")}\nconst key = "bells";\n`;
    expect(namedTables("src/api/sync.ts", source)).toEqual(["bells"]);
  });

  it("src/db/sync.ts で表の変数を使うと、見つける", () => {
    const source = `${read("src/db/sync.ts")}\nconst t = userArticles;\n`;
    expect(namedTables("src/db/sync.ts", source)).toEqual(["userArticles"]);
  });

  it("コメントの中の名前は見ない", () => {
    expect(namedTables("x.ts", "// bells\n/* tags */ const a = 1;")).toEqual([]);
  });

  it("例外は、どれも今も名前を書いているところだけにする", () => {
    for (const [file, names] of Object.entries(EXCEPTIONS)) {
      const code = stripComments(read(file));
      for (const name of Object.keys(names)) expect(code, `${file}: ${name}`).toContain(name);
    }
  });
});

describe("宣言の項目の型（#767）", () => {
  it("/sync に要るものが欠けると、型で落ちる", () => {
    const [spec] = syncTableSpecs;
    const { reader: _reader, ...withoutReader } = spec;
    const { limit: _limit, ...withoutLimit } = spec;
    const { horizon: _horizon, ...withoutHorizon } = spec;
    const { cursorKey: _cursorKey, ...withoutCursorKey } = spec;
    const { response: _response, ...withoutResponse } = spec;
    // 型の検査（pnpm typecheck）で、どれも落ちることを確かめる。落ちなければ @ts-expect-error が余って落ちる
    // @ts-expect-error 読み手がない
    defineSyncTable(withoutReader);
    // @ts-expect-error 上限がない
    defineSyncTable(withoutLimit);
    // @ts-expect-error horizon がない
    defineSyncTable(withoutHorizon);
    // @ts-expect-error カーソルの鍵がない
    defineSyncTable(withoutCursorKey);
    // @ts-expect-error 応答の鍵とスキーマがない
    defineSyncTable(withoutResponse);
    // @ts-expect-error 応答のスキーマがない
    defineSyncTable({ ...spec, response: { key: spec.response.key, toResponse: () => null } });
  });

  it("応答を作る関数が、応答のスキーマの項目を作り忘れると、型で落ちる（#824）", () => {
    const [spec] = syncTableSpecs;
    const withoutCreatedAt = (...args: Parameters<typeof toSyncFolder>) => {
      const { createdAt: _createdAt, ...rest } = toSyncFolder(...args);
      return rest;
    };
    // 型の検査（pnpm typecheck）で落ちることを確かめる。落ちなければ @ts-expect-error が余って落ちる
    defineSyncTable({
      ...spec,
      // @ts-expect-error 応答のスキーマにある createdAt を作っていない
      response: { ...spec.response, toResponse: withoutCreatedAt },
    });
    // 作るものがそろっていれば通る
    defineSyncTable({ ...spec, response: { ...spec.response, toResponse: toSyncFolder } });
  });

  it("どの項目のカーソルの鍵も 1 文字で、ほかと重ならない", () => {
    const keys = syncTableSpecs.map((spec) => spec.cursorKey);
    for (const key of keys) expect(key).toMatch(/^[a-z]$/);
    expect(keys).not.toContain("v");
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("どの項目の名前と応答の鍵も、ほかと重ならない", () => {
    const names = syncTableSpecs.map((spec) => spec.name);
    const responses = syncTableSpecs.map((spec) => spec.response.key);
    expect(new Set(names).size).toBe(names.length);
    expect(new Set(responses).size).toBe(responses.length);
    expect(responses).not.toContain("cursor");
    expect(responses).not.toContain("hasMore");
  });
});
