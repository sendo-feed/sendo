import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const script = join(repository, "scripts/check-agents.mjs");
const refsScript = join(repository, "scripts/check-decision-refs.mjs");
// このファイル自体が決定の参照の検査の対象なので、参照の書き方をそのまま書かずに組み立てる
const decisions = ["docs", "decisions"].join("/");
const marker = (name: string, number: number) =>
  `<!-- 決定で決めた文：${decisions}/${name}.md の ${number} -->`;

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

// AGENTS.md と、ほかのファイルを置いた git のリポジトリを作る。決定の参照の検査も動かせるよう、
// 本物の決定ファイルを写す
function repositoryWith(agents: string, files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "check-agents-"));
  directories.push(root);
  cpSync(join(repository, decisions), join(root, decisions), { recursive: true });
  writeFileSync(join(root, "AGENTS.md"), agents);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

function run(file: string, root?: string) {
  const result = spawnSync(process.execPath, [file, ...(root ? ["--root", root] : [])], {
    encoding: "utf8",
  });
  return { status: result.status, stderr: result.stderr };
}

const check = (root?: string) => run(script, root);

// 「## ディレクトリ」の節に items を置き、全体を total バイトに埋めた AGENTS.md
function agents(items: string[], total?: number): string {
  const head = `# sendo\n\n## ディレクトリ\n\n${items.join("\n")}\n\n## 言語\n\n`;
  if (total === undefined) return head;
  const rest = total - Buffer.byteLength(head) - 1;
  if (rest < 0) throw new Error("total が小さすぎる");
  return `${head}${"a".repeat(rest)}\n`;
}

// 「- 」の行を、バイト数がちょうど bytes になるよう埋める（日本語の 3 バイトの文字を含める）
function item(bytes: number, prefix = "- 項目："): string {
  const rest = bytes - Buffer.byteLength(prefix);
  return `${prefix}${"a".repeat(rest)}`;
}

describe("AGENTS.md の検査", () => {
  it("今のリポジトリの AGENTS.md は通る", () => {
    const result = check();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("1 項目は 400 バイトちょうどなら通り、401 バイトなら先頭の行を挙げて落ちる", () => {
    expect(Buffer.byteLength(item(400))).toBe(400);
    expect(check(repositoryWith(agents([item(400)]))).status).toBe(0);

    const result = check(repositoryWith(agents(["- 短い項目", item(401, "- 長い項目：")])));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("AGENTS.md:6: 項目が 401 バイト");
    expect(result.stderr).toContain("- 長い項目：aaa");
    expect(result.stderr).not.toContain("短い項目");
  });

  it("入れ子の項目は 1 つずつ数え、続きの行は項目に数える", () => {
    // 親の行と入れ子の行は、それぞれ 400 バイトなら通る
    expect(check(repositoryWith(agents([item(400), item(400, "  - 入れ子：")]))).status).toBe(0);

    // 続きの行を足すと、改行を含めて 401 バイトになり落ちる
    const continued = [item(390), "a".repeat(10)];
    expect(Buffer.byteLength(continued.join("\n"))).toBe(401);
    const result = check(repositoryWith(agents(continued)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("項目が 401 バイト");

    const nested = check(repositoryWith(agents(["- 親", item(401, "  - 入れ子：")])));
    expect(nested.status).toBe(1);
    expect(nested.stderr).toContain("AGENTS.md:6: 項目が 401 バイト");
  });

  it("空行で項目が切れ、次の節の行は数えない", () => {
    // 空行のあとの「- 」でない行は、前の項目に数えない
    const separated = [item(400), "", "a".repeat(10)];
    expect(check(repositoryWith(agents(separated))).status).toBe(0);

    // 次の節（## 言語）の長い項目は、ディレクトリの節の項目ではない
    const root = repositoryWith(`${agents(["- 項目"])}${item(401)}\n`);
    expect(check(root).status).toBe(0);
  });

  it("印は続きの行にあってもよい", () => {
    const decided = [item(700, "- 項目："), marker("container", 11)];
    expect(check(repositoryWith(agents(decided))).status).toBe(0);
  });

  it("git が追っていないファイルへのパスは、ディスクにあっても落ちる", () => {
    const root = repositoryWith(agents(["- `src/jobs/untracked.ts`"]));
    mkdirSync(join(root, "src/jobs"), { recursive: true });
    writeFileSync(join(root, "src/jobs/untracked.ts"), "");
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/jobs/untracked.ts がない（git が追う");
  });

  it("全体は 20,000 バイトちょうどなら通り、20,001 バイトなら落ちる", () => {
    const passing = agents(["- 項目"], 20_000);
    expect(Buffer.byteLength(passing)).toBe(20_000);
    expect(check(repositoryWith(passing)).status).toBe(0);

    const result = check(repositoryWith(agents(["- 項目"], 20_001)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("全体が 20001 バイト");
  });

  it("地図が挙げるパスがなければ落ちる", () => {
    const files = { "src/jobs/fetch-feed.ts": "", "src/platform/index.ts": "" };
    const passing = agents([
      "- `src/jobs/`：仕事。`src/jobs/fetch-feed.ts` と `src/platform`、`*.test.ts`、`api/`",
    ]);
    expect(check(repositoryWith(passing, files)).status).toBe(0);

    const result = check(repositoryWith(agents(["- 仕事は `src/jobs/nothing.ts`"]), files));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("AGENTS.md:5: src/jobs/nothing.ts がない");
  });

  it("決定で決めた文の印がある項目は、400 バイトを超えても通る", () => {
    const decided = `${item(700, "- `src/platform/`：")} ${marker("container", 11)}`;
    const files = { "src/platform/index.ts": "" };
    const root = repositoryWith(agents([decided]), files);
    expect(check(root).status).toBe(0);
    expect(run(refsScript, root).status).toBe(0);

    // 印を消すと、1 項目の上限で落ちる
    const without = check(repositoryWith(agents([item(700, "- `src/platform/`：")]), files));
    expect(without.status).toBe(1);
    expect(without.stderr).toContain("項目が 700 バイト");

    // 決定を指さない印では外さない
    const notDecision = `${item(700, "- `src/platform/`：")} <!-- 決定で決めた文：AGENTS.md -->`;
    expect(check(repositoryWith(agents([notDecision]), files)).status).toBe(1);
  });

  it("印の番号がない項を指すと、決定の参照の検査で落ちる", () => {
    const decided = `${item(700, "- `src/platform/`：")} ${marker("container", 99)}`;
    const root = repositoryWith(agents([decided]), { "src/platform/index.ts": "" });
    const result = run(refsScript, root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("AGENTS.md:5: container.md に 99 はない");
  });

  it("印を付けた項目も、全体の上限には数える", () => {
    const decided = `${item(700, "- 項目：")} ${marker("container", 11)}`;
    const result = check(repositoryWith(agents([decided], 20_001)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("全体が 20001 バイト");
  });
});
