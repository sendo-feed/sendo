import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const script = join(repository, "scripts/check-db-writes.mjs");
const REMAINING = "scripts/db-write-imports.json";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function git(root: string, args: string[]) {
  execFileSync(
    "git",
    [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
    ].concat(args),
    { cwd: root, stdio: "ignore" },
  );
}

function write(root: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

function check(args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** このリポジトリの src/ と残りの一覧を写した git のリポジトリを作り、change を 2 つ目のコミットで当てる */
function repositoryWith(change: (root: string) => void): string {
  const root = mkdtempSync(join(tmpdir(), "check-db-writes-"));
  directories.push(root);
  git(root, ["init", "-q"]);
  cpSync(join(repository, "src"), join(root, "src"), { recursive: true });
  mkdirSync(join(root, "scripts"));
  cpSync(join(repository, REMAINING), join(root, REMAINING));
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "merged"]);
  change(root);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "--allow-empty", "-m", "change"]);
  return root;
}

// CI と同じく、1 つ前のコミット（マージ先）と比べる
const checkChange = (change: (root: string) => void) =>
  check(["--root", repositoryWith(change), "--base", "HEAD^1"]);

function edit(root: string, file: string, replace: (text: string) => string) {
  const path = join(root, file);
  writeFileSync(path, replace(readFileSync(path, "utf8")));
}

const remaining = (root: string) =>
  JSON.parse(readFileSync(join(root, REMAINING), "utf8")) as Record<string, string[]>;

describe("api と mcp からの db の書き込みの読み込みの検査", () => {
  it("今のリポジトリは通る", () => {
    expect(check(["--root", repository]).status).toBe(0);
  });

  it("変えなければ通る", () => {
    expect(checkChange(() => {}).status).toBe(0);
  });

  it("src/api/folders.ts で db/folders の createFolder を読み込むと落ちる", () => {
    const result = checkChange((root) =>
      edit(
        root,
        "src/api/folders.ts",
        (text) => `import { createFolder as insertFolder } from "../db/folders";\n${text}
export const _insert = insertFolder;\n`,
      ),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/api/folders.ts: db の書き込みの関数 createFolder");
  });

  it("src/db/ に足した書き込みの関数を src/mcp/ から呼ぶと、名前の一覧を足さなくても落ちる", () => {
    const result = checkChange((root) => {
      write(root, {
        // 書き込みを直に持つ関数と、それを呼ぶだけの関数（読む名前に見えるもの）
        "src/db/scratch.ts": `import { sql } from "drizzle-orm";
import type { Database } from ".";

async function touch(db: Database, id: string) {
  await db.run(sql\`update folders set name = name where id = \${id}\`);
}

/** 読むだけに見える名前 */
export async function readScratch(db: Database, id: string) {
  await touch(db, id);
}
`,
        "src/mcp/scratch.ts": `import { readScratch } from "../db/scratch";

export const scratch = readScratch;
`,
      });
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/mcp/scratch.ts: db の書き込みの関数 readScratch");
  });

  it("SQL のテンプレートの中の書き込みも見つける", () => {
    const result = checkChange((root) => {
      write(root, {
        "src/db/scratch.ts": `import { sql } from "drizzle-orm";
import { type Database, getRow } from ".";

// update folders set name は、コメントの中なので数えない
export function getScratch(db: Database) {
  return getRow(db, sql\`delete from folders returning id\`);
}

/** コメントの中の .insert( は数えない */
export function readOnly(db: Database) {
  return getRow(db, sql\`select 1 as one\`);
}
`,
        "src/api/scratch.ts": `import { getScratch, readOnly } from "../db/scratch";

export const scratch = [getScratch, readOnly];
`,
      });
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/api/scratch.ts: db の書き込みの関数 getScratch");
    expect(result.stderr).not.toContain("readOnly");
  });

  it("型だけの読み込みと、例外に書いた関数は数えない", () => {
    const result = checkChange((root) => {
      write(root, {
        "src/api/scratch.ts": `import type { createFolder } from "../db/folders";
import { type renameFolder } from "../db/folders";
import { authenticateToken } from "../db/tokens";

export type Scratch = typeof createFolder | typeof renameFolder;
export const scratch = authenticateToken;
`,
      });
    });
    expect(result.stdout + result.stderr).not.toContain("src/api/scratch.ts");
    expect(result.status).toBe(0);
  });

  it("db をまるごと読み込むと落ちる", () => {
    const result = checkChange((root) => {
      write(root, {
        "src/mcp/scratch.ts": `import * as folders from "../db/folders";

export const scratch = folders;
`,
      });
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/mcp/scratch.ts: ../db/folders をまるごと読み込んでいる");
  });

  it("残りの一覧に 1 行足すと落ちる", () => {
    const result = checkChange((root) => {
      const list = remaining(root);
      // 読み込みも一緒に足して、一覧の項目が使われている状態にする
      list["src/api/folders.ts"] = ["createFolder"];
      write(root, { [REMAINING]: `${JSON.stringify(list, null, 2)}\n` });
      edit(
        root,
        "src/api/folders.ts",
        (text) => `import { createFolder as insertFolder } from "../db/folders";\n${text}
export const _insert = insertFolder;\n`,
      );
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `src/api/folders.ts: createFolder を ${REMAINING} に足した。一覧は減らすことしかできない`,
    );
  });

  it("移し終えた項目が一覧に残っていれば落ち、一覧から消せば通る", () => {
    // 一覧の項目の読み込みを、機能のモジュールに移したことにする
    const [file, names] = Object.entries(
      JSON.parse(readFileSync(join(repository, REMAINING), "utf8")) as Record<string, string[]>,
    )[0] ?? ["", []];
    const [name] = names;
    if (!name) throw new Error("残りの一覧が空");
    // 名前を変えて、db の書き込みの関数を読み込まないようにする（この検査は型を見ない）
    const moveAway = (root: string) =>
      edit(root, file, (text) => text.replace(new RegExp(`\\b${name}\\b`, "g"), `${name}Moved`));
    const stale = checkChange(moveAway);
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain(
      `${file}: ${name} はもう db の書き込みの関数として読み込んでいない`,
    );

    const removed = checkChange((root) => {
      moveAway(root);
      const list = remaining(root);
      const rest = (list[file] ?? []).filter((item) => item !== name);
      if (rest.length === 0) delete list[file];
      else list[file] = rest;
      write(root, { [REMAINING]: `${JSON.stringify(list, null, 2)}\n` });
    });
    expect(removed.stderr).toBe("");
    expect(removed.status).toBe(0);
  });
});
