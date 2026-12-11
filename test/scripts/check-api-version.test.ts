import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const script = join(repository, "scripts/check-api-version.mjs");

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

/** spec/openapi.json の中身。paths の中身と版を変えて作る */
const spec = (version: string, summary: string) =>
  `${JSON.stringify(
    {
      openapi: "3.1.0",
      info: { title: "Sendo API", version },
      paths: { "/feeds": { get: { summary } } },
    },
    null,
    2,
  )}\n`;

function write(root: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

/** コミットを順に積んだ git のリポジトリを作る。1 つ目のコミットが比べる相手（マージ先）になる */
function repositoryWith(...commits: Record<string, string>[]): string {
  const root = mkdtempSync(join(tmpdir(), "check-api-version-"));
  directories.push(root);
  git(root, ["init", "-q"]);
  for (const [i, files] of commits.entries()) {
    write(root, { "README.md": `# test ${i}\n`, ...files });
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", `commit ${i}`]);
  }
  return root;
}

function check(root?: string, base?: string) {
  const args = [script];
  if (root) args.push("--root", root);
  if (base) args.push("--base", base);
  const result = spawnSync(process.execPath, args, { encoding: "utf8" });
  return { status: result.status, stderr: result.stderr };
}

const SPEC = "spec/openapi.json";
const merged = { [SPEC]: spec("1", "一覧") };

describe("API の版の検査", () => {
  it("今のリポジトリは通る", () => {
    const result = check();
    expect(result.stderr).not.toContain("上がっていない");
    expect(result.status).toBe(0);
  });

  it("spec/openapi.json を変えて版を上げないと落ちる", () => {
    const result = check(repositoryWith(merged, { [SPEC]: spec("1", "フィードの一覧") }), "HEAD^1");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("API の版が上がっていない（比べる相手: 1、今: 1）");
  });

  it("spec/openapi.json を変えて版を上げれば通る", () => {
    const result = check(repositoryWith(merged, { [SPEC]: spec("2", "フィードの一覧") }), "HEAD^1");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("spec/openapi.json を変えなければ、版を上げなくても通る", () => {
    const result = check(repositoryWith(merged, { "src/a.ts": "export {};\n" }), "HEAD^1");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("main への push で、1 つ前のコミットから中身が変わったのに版が同じ（並んだ 2 本の PR が同じ版に上げた）と落ちる", () => {
    const root = repositoryWith(
      merged,
      { [SPEC]: spec("2", "フィードの一覧") },
      { [SPEC]: spec("2", "購読の一覧") },
    );
    const result = check(root, "HEAD^1");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("（比べる相手: 2、今: 2）");
  });

  it("--base を渡さなければ、origin/main との分岐点と比べる", () => {
    const root = repositoryWith(
      merged,
      { [SPEC]: spec("2", "フィードの一覧") },
      {
        [SPEC]: spec("2", "購読の一覧"),
      },
    );
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD~2"]);
    expect(check(root).status).toBe(0);
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD^1"]);
    expect(check(root).status).toBe(1);
  });

  it("版を決める前の 0.0.0 からは、整数の版に上げれば通る", () => {
    const result = check(
      repositoryWith({ [SPEC]: spec("0.0.0", "一覧") }, { [SPEC]: spec("1", "フィードの一覧") }),
      "HEAD^1",
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it.each([["0"], ["01"], ["1.0"], ["1000000000"], [""]])(
    "info.version が先頭に 0 のない正の整数（9 桁まで）でなければ（%j）落ちる",
    (version) => {
      const result = check(repositoryWith(merged, { [SPEC]: spec(version, "一覧") }), "HEAD^1");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("正の整数");
    },
  );

  it("版を下げると、中身が同じでも落ちる", () => {
    const result = check(
      repositoryWith({ [SPEC]: spec("3", "一覧") }, { [SPEC]: spec("2", "一覧") }),
      "HEAD^1",
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("API の版が下がった");
  });
});
