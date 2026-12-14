import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const script = join(repository, "scripts/check-sync-tables-version.mjs");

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

const RECORD = "spec/sync-tables.json";
const SPEC = "spec/openapi.json";

/** 記録と spec/openapi.json の中身。最も古い画面の版、表、API の版を変えて作る */
function files(minClientApiVersion: number, tables: string[], apiVersion: number) {
  return {
    [RECORD]: `${JSON.stringify({ minClientApiVersion, tables }, null, 2)}\n`,
    [SPEC]: `${JSON.stringify({ openapi: "3.1.0", info: { version: String(apiVersion) } })}\n`,
  };
}

function write(root: string, contents: Record<string, string>) {
  for (const [file, content] of Object.entries(contents)) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

/** コミットを順に積んだ git のリポジトリを作る。1 つ目のコミットが比べる相手（マージ先）になる */
function repositoryWith(...commits: Record<string, string>[]): string {
  const root = mkdtempSync(join(tmpdir(), "check-sync-tables-version-"));
  directories.push(root);
  git(root, ["init", "-q"]);
  for (const [i, contents] of commits.entries()) {
    write(root, { "README.md": `# test ${i}\n`, ...contents });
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

const TABLES = ["folders", "subscriptions"];
const merged = files(1, TABLES, 3);

describe("同期する表と最も古い画面の版の検査（#824）", () => {
  it("今のリポジトリは通る", () => {
    const result = check();
    expect(result.stderr).not.toContain("足したのに");
    expect(result.status).toBe(0);
  });

  it("表を足して、最も古い画面の版を上げないと落ちる", () => {
    const root = repositoryWith(merged, files(1, [...TABLES, "notes"], 4));
    const result = check(root, "HEAD^1");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "同期する表（notes）を足したのに、最も古い画面の版が上がっていない（比べる相手: 1、今: 1）",
    );
  });

  it("表を足して、最も古い画面の版を表を足した API の版に上げると通る", () => {
    const root = repositoryWith(merged, files(4, [...TABLES, "notes"], 4));
    const result = check(root, "HEAD^1");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("表を足して、最も古い画面の版を上げても、表を足した API の版より低いと落ちる", () => {
    const root = repositoryWith(merged, files(2, [...TABLES, "notes"], 4));
    const result = check(root, "HEAD^1");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("表を足した API の版（spec/openapi.json の info.version: 4）");
  });

  it("表を足して、最も古い画面の版を API の版より高くすると落ちる", () => {
    const root = repositoryWith(merged, files(5, [...TABLES, "notes"], 4));
    const result = check(root, "HEAD^1");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("と同じでない");
  });

  it("表を足さずに API の版だけを上げても落ちない", () => {
    const root = repositoryWith(merged, files(1, TABLES, 4));
    const result = check(root, "HEAD^1");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("表を消すか並べ替えるだけなら、版を上げなくても落ちない", () => {
    const removed = repositoryWith(merged, files(1, ["subscriptions"], 3));
    expect(check(removed, "HEAD^1").status).toBe(0);
    const reordered = repositoryWith(merged, files(1, ["subscriptions", "folders"], 3));
    expect(check(reordered, "HEAD^1").status).toBe(0);
  });

  it("比べる相手に記録がなければ、形だけを確かめる", () => {
    const root = repositoryWith({ "src/a.ts": "export {};\n" }, files(1, TABLES, 3));
    expect(check(root, "HEAD^1").status).toBe(0);
  });

  it("--base を渡さなければ、origin/main との分岐点と比べる", () => {
    const root = repositoryWith(merged, files(4, [...TABLES, "notes"], 4), {
      ...files(4, [...TABLES, "notes", "marks"], 5),
    });
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD~2"]);
    expect(check(root).stderr).toContain("（notes、marks）を足したのに");
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD~1"]);
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "同期する表（marks）を足したのに、最も古い画面の版が上がっていない",
    );
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    expect(check(root).status).toBe(0);
  });

  it.each([
    ["版が 0", { minClientApiVersion: 0, tables: TABLES }, "正の整数"],
    ["版が文字列", { minClientApiVersion: "1", tables: TABLES }, "正の整数"],
    ["表が配列でない", { minClientApiVersion: 1, tables: "folders" }, "文字列の配列"],
    ["記録が JSON でない", "{", "JSON として読めない"],
    ["表が重なる", { minClientApiVersion: 1, tables: ["folders", "folders"] }, "重なっている"],
  ])("記録の形が違えば落ちる（%s）", (_name, value, message) => {
    const root = repositoryWith(merged, {
      [RECORD]: typeof value === "string" ? value : JSON.stringify(value),
    });
    const result = check(root, "HEAD^1");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });
});
