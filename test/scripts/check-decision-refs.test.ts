import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const script = join(repository, "scripts/check-decision-refs.mjs");
// このファイル自体が検査の対象なので、参照の書き方をそのまま書かずに組み立てる
const decisions = ["docs", "decisions"].join("/");
const ref = (name: string, numbers?: string) =>
  `${decisions}/${name}.md${numbers === undefined ? "" : ` の ${numbers}`}`;
const readerPrefix = ["sendo-reader", "の", ""].join(" ");
const readerUrl = "https://github.com/sendo-feed/sendo-reader/blob/main/";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function temporary(): string {
  const directory = mkdtempSync(join(tmpdir(), "decision-refs-"));
  directories.push(directory);
  return directory;
}

// 本物の決定ファイルを写した git のリポジトリを作り、ファイルを足す（決定ファイルには書き足す）。
// sendo-reader の決定で確かめるときは、写した決定ファイルの中の sendo-reader への参照が混ざらないよう、
// 写さない
function repositoryWith(files: Record<string, string>, { copyDecisions = true } = {}): string {
  const root = temporary();
  if (copyDecisions)
    cpSync(join(repository, decisions), join(root, decisions), { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    appendFileSync(join(root, file), content);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

// sendo-reader の決定のかわりに、項を 1〜count だけ持つ ui.md を置く
function readerWith(count: number): string {
  const root = temporary();
  mkdirSync(join(root, decisions), { recursive: true });
  const items = Array.from({ length: count }, (_, i) => `${i + 1}. **項。**`).join("\n");
  writeFileSync(
    join(root, decisions, "ui.md"),
    `# 画面\n\n## 決定\n\n${items}\n\n## 理由\n\n1. 理由\n`,
  );
  return root;
}

function check(args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("決定の参照の検査", () => {
  it("今のリポジトリの参照は、どれも sendo の決定で引ける", () => {
    const result = check([]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("ない項への参照は、ファイルと行とない番号を出して落ちる", () => {
    const root = repositoryWith({
      "src/jobs/fetch-feed.ts": `// 1 行目\n// 取得の間隔（${ref("jobs", "99")}）\n`,
    });
    const result = check(["--root", root]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/jobs/fetch-feed.ts:2:");
    expect(result.stderr).toContain("jobs.md に 99 はない");
  });

  it("区切りと範囲は、端のちょうどまで確かめる", () => {
    const passing = repositoryWith({
      "src/a.ts": [
        `// ${ref("jobs", "7、8、11")}`,
        `// ${ref("content", "10〜21")}`,
        `// ${ref("jobs", "12〜13")}`,
        `// ${ref("jobs", "1・13")}`,
      ].join("\n"),
    });
    expect(check(["--root", passing]).status).toBe(0);

    const failing = repositoryWith({ "src/a.ts": `// ${ref("jobs", "12〜14")}\n` });
    const result = check(["--root", failing]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("jobs.md に 14 はない");
    expect(result.stderr).not.toContain("に 12");
    expect(result.stderr).not.toContain("13 はない");
  });

  it("逆向きの範囲は端を、大きな範囲は止まらずに確かめる", () => {
    const reversed = repositoryWith({
      "src/a.ts": `// ${ref("jobs", "13〜1")}\n// ${ref("jobs", "14〜1")}\n`,
    });
    const result = check(["--root", reversed]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/a.ts:2: jobs.md に 14 はない");
    expect(result.stderr).not.toContain("src/a.ts:1:");

    const huge = repositoryWith({ "src/a.ts": `// ${ref("jobs", "1〜100000000")}\n` });
    const hugeResult = check(["--root", huge]);
    expect(hugeResult.status).toBe(1);
    expect(hugeResult.stderr).toContain("jobs.md に 14、100000000 はない");
  });

  it("アンカー付きの参照も確かめる", () => {
    const root = repositoryWith({ "src/a.ts": `// ${decisions}/jobs.md#決定 の 99\n` });
    expect(check(["--root", root]).stderr).toContain("jobs.md に 99 はない");
  });

  it("範囲の間の抜けた番号も落ちる", () => {
    // content.md の決定には 9 の項がない
    const root = repositoryWith({ "src/a.ts": `// ${ref("content", "8〜10")}\n` });
    const result = check(["--root", root]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("content.md に 9 はない");
  });

  it("バッククォートやリンクで囲んだ参照も確かめる", () => {
    for (const line of [
      `\`${ref("jobs", "99")}\``,
      `\`${ref("jobs")}\` の 99`,
      `[仕事](${ref("jobs")})の 99`,
      `[仕事](${ref("jobs")})（99）`,
    ]) {
      const root = repositoryWith({ "README.md": `${line}\n` });
      const result = check(["--root", root]);
      expect(result.status, line).toBe(1);
      expect(result.stderr, line).toContain("jobs.md に 99 はない");
    }
  });

  it("ないファイルへの参照は落ちる", () => {
    const root = repositoryWith({ "docs/notes.md": `${ref("nothing")} を読む\n` });
    const result = check(["--root", root]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`docs/notes.md:1: ${ref("nothing")} がない`);
  });

  it("決定ファイルの中のリンクの番号を確かめる", () => {
    const root = repositoryWith({
      [`${decisions}/sync.md`]: "\n- 関連：[仕事の流し方](jobs.md)（1、14）\n",
    });
    const result = check(["--root", root]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/docs\/decisions\/sync\.md:\d+: jobs\.md に 14 はない/);

    const withNo = repositoryWith({ [`${decisions}/sync.md`]: "\n[仕事の流し方](jobs.md)の 14\n" });
    expect(check(["--root", withNo]).stderr).toContain("jobs.md に 14 はない");
  });

  it("決定ファイルの外のリンクは、パスで書いたものだけを確かめる", () => {
    const root = repositoryWith({ "docs/notes.md": "[仕事の流し方](jobs.md)（14）\n" });
    expect(check(["--root", root]).status).toBe(0);
  });

  it("lockfile と、テキストでないファイルは確かめない", () => {
    const root = repositoryWith({
      "pnpm-lock.yaml": `# ${ref("jobs", "99")}\n`,
      "data.bin": `\0${ref("jobs", "99")}\n`,
    });
    expect(check(["--root", root]).status).toBe(0);
  });

  it("sendo-reader の決定への参照は、sendo-reader の決定で確かめる", () => {
    const root = repositoryWith(
      {
        "AGENTS.md": [
          `${readerPrefix}${ref("ui", "5")}`,
          `${readerPrefix}\`${ref("ui", "5")}\``,
          `[画面](${readerUrl}${ref("ui")})の 5`,
        ].join("\n"),
      },
      { copyDecisions: false },
    );
    // sendo の検査では数えず、通る
    expect(check(["--root", root]).status).toBe(0);
    expect(check(["--root", root, "--reader", readerWith(5)]).status).toBe(0);

    const result = check(["--root", root, "--reader", readerWith(4)]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("AGENTS.md:1: sendo-reader の ui.md に 5 はない");
    expect(result.stderr).toContain("AGENTS.md:2:");
    expect(result.stderr).toContain("AGENTS.md:3:");
  });

  it("sendo-reader の と書かなければ、sendo の決定として確かめる", () => {
    const root = repositoryWith(
      { "AGENTS.md": `（${ref("ui", "5")}）\n` },
      { copyDecisions: false },
    );
    const result = check(["--root", root]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`AGENTS.md:1: ${ref("ui")} がない`);
    // sendo-reader の検査では数えない
    expect(check(["--root", root, "--reader", readerWith(5)]).status).toBe(0);
  });

  it("sendo-reader の決定のディレクトリがなければ落ちる", () => {
    const root = repositoryWith({});
    const result = check(["--root", root, "--reader", join(temporary(), "missing")]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("sendo-reader の決定のディレクトリがない");
  });
});
