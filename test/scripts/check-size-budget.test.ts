import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const script = join(repository, "scripts/check-size-budget.mjs");
const BUDGET = "scripts/size-budget.json";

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

const lines = (count: number) => "x\n".repeat(count);

const budget = (limit: number, files: Record<string, number>) =>
  `${JSON.stringify({ limit, files }, null, 2)}\n`;

// マージ先にあたる 1 つ目のコミット。決めた行数は 800 で、一覧のファイルを 1 つ、一覧にないファイルを 1 つ持つ
const merged: Record<string, string> = {
  "src/big.ts": lines(900),
  "src/small.ts": lines(10),
  [BUDGET]: budget(800, { "src/big.ts": 900 }),
};

function write(root: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

// 1 つ目のコミットに merged、2 つ目のコミットで change を当てた git のリポジトリを作る
function repositoryWith(change: (root: string) => void): string {
  const root = mkdtempSync(join(tmpdir(), "check-size-budget-"));
  directories.push(root);
  git(root, ["init", "-q"]);
  write(root, merged);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "merged"]);
  change(root);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "--allow-empty", "-m", "change"]);
  return root;
}

function check(args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// CI と同じく、1 つ前のコミット（マージ先）と比べる。label は size-budget-raise のラベルがあるとき
function checkChange(change: (root: string) => void, { label = false } = {}) {
  const args = ["--root", repositoryWith(change), "--base", "HEAD^1"];
  if (label) args.push("--allow-raise");
  return check(args);
}

describe("ファイルの行数の検査", () => {
  it("今のリポジトリは通る", () => {
    // CI の checkout は origin/main を取らないので、比べない知らせが出ることがある
    const result = check([]);
    expect(result.stderr).not.toContain("超えた");
    expect(result.status).toBe(0);
  });

  it("一覧のファイルの行数が、一覧の値とちょうど同じなら通る", () => {
    const result = checkChange(() => {});
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧のファイルに 1 行足すと落ちる", () => {
    const result = checkChange((root) => write(root, { "src/big.ts": lines(901) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/big.ts: 901 行で、一覧の値（900 行）を超えた");
  });

  it("一覧のファイルから 1 行減らし、値をそのままにすると、値を下げると出して落ちる", () => {
    const result = checkChange((root) => write(root, { "src/big.ts": lines(899) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("値を 900 から 899 に下げる");
  });

  it("一覧のファイルから 1 行減らし、値も下げれば通る", () => {
    const result = checkChange((root) =>
      write(root, { "src/big.ts": lines(899), [BUDGET]: budget(800, { "src/big.ts": 899 }) }),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧にないファイルが、ちょうど 800 行なら通る", () => {
    const result = checkChange((root) => write(root, { "src/small.ts": lines(800) }));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("一覧にないファイルが 801 行なら落ちる", () => {
    const result = checkChange((root) => write(root, { "src/small.ts": lines(801) }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/small.ts: 801 行で、決めた行数（800 行）を超えた");
  });

  it("最後の行に改行がなくても 1 行と数える", () => {
    const result = checkChange((root) => write(root, { "src/small.ts": `${lines(800)}x` }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/small.ts: 801 行");
  });

  it("src/ の .ts でないファイルと、src/ の外のファイルは数えない", () => {
    const result = checkChange((root) =>
      write(root, {
        "src/data.json": lines(2000),
        "test/huge.test.ts": lines(2000),
        "scripts/huge.mjs": lines(2000),
      }),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it(".tsx、.mts、.cts も数える", () => {
    const result = checkChange((root) =>
      write(root, {
        "src/view.tsx": lines(801),
        "src/module.mts": lines(801),
        "src/common.cts": lines(801),
      }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/view.tsx: 801 行");
    expect(result.stderr).toContain("src/module.mts: 801 行");
    expect(result.stderr).toContain("src/common.cts: 801 行");
  });

  it("一覧のファイルの拡張子を変えて一覧から消しても、決めた行数を超えていれば落ちる", () => {
    const result = checkChange((root) => {
      renameSync(join(root, "src/big.ts"), join(root, "src/big.mts"));
      write(root, { [BUDGET]: budget(800, {}) });
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/big.mts: 900 行で、決めた行数（800 行）を超えた");
  });

  it("git がまだ追っていないファイルも数える", () => {
    const root = repositoryWith(() => {});
    write(root, { "src/untracked.ts": lines(801) });
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/untracked.ts: 801 行");
  });

  it("一覧のファイルが決めた行数以下になったら、一覧から消すと出して落ち、消せば通る", () => {
    const kept = checkChange((root) => write(root, { "src/big.ts": lines(800) }));
    expect(kept.status).toBe(1);
    expect(kept.stderr).toContain("src/big.ts: 800 行で、決めた行数（800 行）以下になったので");
    const removed = checkChange((root) =>
      write(root, { "src/big.ts": lines(800), [BUDGET]: budget(800, {}) }),
    );
    expect(removed.stderr).toBe("");
    expect(removed.status).toBe(0);
  });

  it("一覧のファイルの名前を変えると、古い名前が一覧に残っているとして落ちる", () => {
    const result = checkChange((root) =>
      renameSync(join(root, "src/big.ts"), join(root, "src/renamed.ts")),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/big.ts: ファイルがない");
  });

  it("名前を変えたファイルを、ラベルなしで新しい名前で一覧に足すと落ちる", () => {
    const result = checkChange((root) => {
      renameSync(join(root, "src/big.ts"), join(root, "src/renamed.ts"));
      write(root, { [BUDGET]: budget(800, { "src/renamed.ts": 900 }) });
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/renamed.ts: 一覧に足した（900 行）");
    expect(result.stderr).toContain("size-budget-raise のラベル");
  });

  it("ラベルなしで、一覧の値を上げると落ちる", () => {
    const result = checkChange((root) =>
      write(root, { "src/big.ts": lines(950), [BUDGET]: budget(800, { "src/big.ts": 950 }) }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/big.ts: 一覧の値を 900 から 950 に上げた");
  });

  it("ラベルありで、一覧の値を上げると通る", () => {
    const result = checkChange(
      (root) =>
        write(root, { "src/big.ts": lines(950), [BUDGET]: budget(800, { "src/big.ts": 950 }) }),
      { label: true },
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("ラベルなしで、決めた行数を上げると落ちる", () => {
    const result = checkChange((root) =>
      write(root, { [BUDGET]: budget(850, { "src/big.ts": 900 }) }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("決めた行数を 800 から 850 に上げた");
  });

  it("ラベルありで、決めた行数を上げると通る", () => {
    const result = checkChange(
      (root) => write(root, { [BUDGET]: budget(850, { "src/big.ts": 900 }) }),
      { label: true },
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("ラベルありでも、一覧の値を超えたファイルは落ちる", () => {
    const result = checkChange((root) => write(root, { "src/big.ts": lines(901) }), {
      label: true,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/big.ts: 901 行で、一覧の値（900 行）を超えた");
  });

  it("一覧の値を決めた行数以下にすると、一覧が読めないとして落ちる", () => {
    const result = checkChange((root) =>
      write(root, { "src/big.ts": lines(800), [BUDGET]: budget(800, { "src/big.ts": 800 }) }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("limit（800）より大きくする");
  });

  it("比べる相手のコミット（HEAD^1）を取れていなければ、見つけた超過も出して落ちる", () => {
    const root = mkdtempSync(join(tmpdir(), "check-size-budget-"));
    directories.push(root);
    git(root, ["init", "-q"]);
    write(root, { ...merged, "src/big.ts": lines(901) });
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "only"]);
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/big.ts: 901 行");
    expect(result.stderr).toContain("比べる相手のコミット（HEAD^1）が見つからない");
  });

  it("比べる相手の一覧が読めなければ落ちる", () => {
    const root = mkdtempSync(join(tmpdir(), "check-size-budget-"));
    directories.push(root);
    git(root, ["init", "-q"]);
    write(root, { "src/big.ts": lines(900), [BUDGET]: "{" });
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "broken"]);
    write(root, { [BUDGET]: budget(800, { "src/big.ts": 900 }) });
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "fixed"]);
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`比べる相手の ${BUDGET} が読めない`);
  });

  it("--base を渡さなければ、origin/main との分岐点と比べ、上げたことは知らせるだけで通す", () => {
    const root = repositoryWith((root) =>
      write(root, { "src/big.ts": lines(950), [BUDGET]: budget(800, { "src/big.ts": 950 }) }),
    );
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD^1"]);
    const result = check(["--root", root]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("src/big.ts: 一覧の値を 900 から 950 に上げた");
  });

  it("比べる相手に一覧がなければ（一覧を入れる PR）、上げたかは比べない", () => {
    const root = mkdtempSync(join(tmpdir(), "check-size-budget-"));
    directories.push(root);
    git(root, ["init", "-q"]);
    write(root, { "src/big.ts": lines(900) });
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "before"]);
    write(root, { [BUDGET]: budget(800, { "src/big.ts": 900 }) });
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "budget"]);
    const result = check(["--root", root, "--base", "HEAD^1"]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});
