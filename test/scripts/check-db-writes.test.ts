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

/**
 * このリポジトリの src/ と残りの一覧を写し、before を当てて 1 つ目のコミットにした git のリポジトリを作り、
 * change を 2 つ目のコミットで当てる
 */
function repositoryWith(
  change: (root: string) => void,
  before: (root: string) => void = () => {},
): string {
  const root = mkdtempSync(join(tmpdir(), "check-db-writes-"));
  directories.push(root);
  git(root, ["init", "-q"]);
  cpSync(join(repository, "src"), join(root, "src"), { recursive: true });
  mkdirSync(join(root, "scripts"));
  cpSync(join(repository, REMAINING), join(root, REMAINING));
  before(root);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "merged"]);
  change(root);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "--allow-empty", "-m", "change"]);
  return root;
}

// CI と同じく、1 つ前のコミット（マージ先）と比べる
const checkChange = (change: (root: string) => void, before?: (root: string) => void) =>
  check(["--root", repositoryWith(change, before), "--base", "HEAD^1"]);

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

  it.each([
    ["update or ignore", "update or ignore folders set name = name"],
    ["replace into", "replace into folders (id) values (1)"],
    ["引用符で囲んだ表の名前", 'update "folders" set name = name'],
  ])("SQL の %s も書き込みとする", (_, statement) => {
    const result = checkChange((root) => {
      write(root, {
        "src/db/scratch.ts": `import { sql } from "drizzle-orm";
import { type Database, getRow } from ".";

export function readScratch(db: Database) {
  return getRow(db, sql\`${statement}\`);
}
`,
        "src/api/scratch.ts": `import { readScratch } from "../db/scratch";

export const scratch = readScratch;
`,
      });
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/api/scratch.ts: db の書き込みの関数 readScratch");
  });

  it("from のない書き出しと既定の書き出しで名前を付け替えても、書き込みとする", () => {
    const result = checkChange((root) => {
      write(root, {
        "src/db/scratch.ts": `import { createFolder } from "./folders";

export { createFolder as readAlias };
export default createFolder;
`,
        "src/api/scratch.ts": `import readDefault, { readAlias } from "../db/scratch";
import other from "../db/scratch";

export const scratch = [readDefault, readAlias, other];
`,
      });
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/api/scratch.ts: db の書き込みの関数 readAlias");
    expect(result.stderr).toContain("src/api/scratch.ts: db の書き込みの関数 default");
  });

  it("db の中でほかの db のファイルをまるごと読み込むと落ちる", () => {
    const result = checkChange((root) => {
      write(root, {
        "src/db/scratch.ts": `import * as folders from "./folders";

export const readScratch = folders.createFolder;
`,
      });
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/db/scratch.ts: ./folders をまるごと読み込んでいる");
  });

  it("既定の書き出しが名前のない値なら、db の中で読み込んでも落ちる", () => {
    const result = checkChange((root) => {
      write(root, {
        "src/db/scratch-a.ts": `import { createFolder } from "./folders";

export default { createFolder };
`,
        "src/db/scratch-b.ts": `import scratch from "./scratch-a";

export const readScratch = () => scratch.createFolder;
`,
      });
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "src/db/scratch-b.ts: src/db/scratch-a.ts の default（scratch）の宣言をたどれない",
    );
  });

  it("既定とまるごとを一緒に読み込んでも、まるごとの読み込みとして落ちる", () => {
    const result = checkChange((root) => {
      write(root, {
        "src/mcp/scratch.ts": `import d, * as folders from "../db/folders";

export const scratch = [d, folders];
`,
      });
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/mcp/scratch.ts: ../db/folders をまるごと読み込んでいる");
  });

  it("api から読み込んだ db の名前の宣言をたどれなければ落ちる", () => {
    const result = checkChange((root) => {
      write(root, {
        "src/api/scratch.ts": `import { missingName } from "../db/folders";

export const scratch = missingName;
`,
      });
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "src/api/scratch.ts: ../db/folders の missingName の宣言をたどれない",
    );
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
    // マージ先で、一覧に載せた読み込みが 1 つある（src/api/scratch.ts の createFolder）
    const before = (root: string) => {
      write(root, {
        "src/api/scratch.ts": `import { createFolder } from "../db/folders";

export const scratch = createFolder;
`,
      });
      const list = remaining(root);
      list["src/api/scratch.ts"] = ["createFolder"];
      write(root, { [REMAINING]: `${JSON.stringify(list, null, 2)}\n` });
    };
    // 読み込みを機能のモジュールに移した
    const moveAway = (root: string) =>
      write(root, {
        "src/api/scratch.ts": `import { createFolder } from "../folders/folders";

export const scratch = createFolder;
`,
      });

    const stale = checkChange(moveAway, before);
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain(
      "src/api/scratch.ts: createFolder はもう db の書き込みの関数として読み込んでいない",
    );

    const removed = checkChange((root) => {
      moveAway(root);
      const list = remaining(root);
      delete list["src/api/scratch.ts"];
      write(root, { [REMAINING]: `${JSON.stringify(list, null, 2)}\n` });
    }, before);
    expect(removed.stderr).toBe("");
    expect(removed.status).toBe(0);
  });
});
