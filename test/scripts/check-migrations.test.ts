import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const script = join(repository, "scripts/check-migrations.mjs");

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

type Entry = { idx: number; version: string; when: number; tag: string; breakpoints: boolean };

const entry = (idx: number, tag: string): Entry => ({
  idx,
  version: "6",
  when: 1794638126708 + idx,
  tag,
  breakpoints: true,
});

const journal = (entries: Entry[]) =>
  `${JSON.stringify({ version: "7", dialect: "sqlite", entries }, null, 2)}\n`;

// マージ先にあたる 1 つ目のコミット。マイグレーションを 2 つ持つ
const merged: Record<string, string> = {
  "migrations/0120_a.sql": "CREATE TABLE `a` (`id` integer);\n",
  "migrations/0121_b.sql": "CREATE TABLE `b` (`id` integer);\n",
  "migrations/meta/0120_snapshot.json": '{"id":"a"}\n',
  "migrations/meta/0121_snapshot.json": '{"id":"b"}\n',
  "migrations/meta/_journal.json": journal([entry(0, "0120_a"), entry(1, "0121_b")]),
};

function write(root: string, files: Record<string, string | null>) {
  for (const [file, content] of Object.entries(files)) {
    const path = join(root, file);
    if (content === null) {
      rmSync(path, { force: true });
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

// 1 つ目のコミットに base、2 つ目のコミットで change を当てた git のリポジトリを作る。
// change の値が null のファイルは消す
function repositoryWith(
  base: Record<string, string>,
  change: (root: string) => void = () => {},
): string {
  const root = mkdtempSync(join(tmpdir(), "check-migrations-"));
  directories.push(root);
  git(root, ["init", "-q"]);
  write(root, { "README.md": "# test\n", ...base });
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "merged"]);
  change(root);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "--allow-empty", "-m", "change"]);
  return root;
}

function check(root?: string, base?: string) {
  const args = [script];
  if (root) args.push("--root", root);
  if (base) args.push("--base", base);
  const result = spawnSync(process.execPath, args, { encoding: "utf8" });
  return { status: result.status, stderr: result.stderr };
}

// CI と同じく、1 つ前のコミット（マージ先）と比べる
const checkChange = (change: (root: string) => void, base = merged) =>
  check(repositoryWith(base, change), "HEAD^1");

describe("マイグレーションの検査", () => {
  it("今のリポジトリは通る", () => {
    // CI の checkout は origin/main を取らないので、HEAD と比べる知らせが出ることがある
    const result = check();
    expect(result.stderr).not.toContain("マージ済み");
    expect(result.status).toBe(0);
  });

  it("--base を渡さなければ、origin/main との分岐点と比べ、コミット済みの書き換えも落とす", () => {
    const root = repositoryWith(merged, (root) =>
      write(root, { "migrations/0121_b.sql": "-- changed\n" }),
    );
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD^1"]);
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "migrations/0121_b.sql: マージ済みのマイグレーションが書き換え",
    );
    expect(result.stderr).not.toContain("HEAD と比べる");
  });

  it("--base を渡さず origin/main がなければ、知らせを出して HEAD と比べる", () => {
    const root = repositoryWith(merged, (root) =>
      write(root, { "migrations/0121_b.sql": "-- changed\n" }),
    );
    const committed = check(root);
    expect(committed.status).toBe(0);
    expect(committed.stderr).toContain("HEAD と比べる");

    write(root, { "migrations/0120_a.sql": "-- changed\n" });
    const uncommitted = check(root);
    expect(uncommitted.status).toBe(1);
    expect(uncommitted.stderr).toContain("migrations/0120_a.sql");
  });

  it("マイグレーションと snapshot を足し、journal の末尾に 1 件を足すと通る", () => {
    const result = checkChange((root) =>
      write(root, {
        "migrations/0122_x.sql": "CREATE TABLE `x` (`id` integer);\n",
        "migrations/meta/0122_snapshot.json": '{"id":"x"}\n',
        "migrations/meta/_journal.json": journal([
          entry(0, "0120_a"),
          entry(1, "0121_b"),
          entry(2, "0122_x"),
        ]),
      }),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("既存の .sql を 1 行書き換えると、ファイル名を出して落ちる", () => {
    const result = checkChange((root) =>
      write(root, { "migrations/0121_b.sql": "CREATE TABLE `b` (`id` text);\n" }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "migrations/0121_b.sql: マージ済みのマイグレーションが書き換え",
    );
    expect(result.stderr).not.toContain("0120_a");
  });

  it("既存の snapshot を消すと、ファイル名を出して落ちる", () => {
    const result = checkChange((root) =>
      write(root, { "migrations/meta/0120_snapshot.json": null }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "migrations/meta/0120_snapshot.json: マージ済みのマイグレーションが消された",
    );
  });

  it("既存の .sql の名前を変えると、もとのファイル名を出して落ちる", () => {
    const result = checkChange((root) =>
      renameSync(join(root, "migrations/0121_b.sql"), join(root, "migrations/0121_renamed.sql")),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "migrations/0121_b.sql: マージ済みのマイグレーションが消された",
    );
  });

  it("journal の既存の 1 件の tag を変えると、その件の位置を出して落ちる", () => {
    const result = checkChange((root) =>
      write(root, {
        "migrations/meta/_journal.json": journal([entry(0, "0120_a"), entry(1, "0121_changed")]),
      }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("entries[1]（tag: 0121_b）が変わった");
    expect(result.stderr).not.toContain("entries[0]");
  });

  it("journal の途中に 1 件を足すと、その件の位置を出して落ちる", () => {
    const result = checkChange((root) =>
      write(root, {
        "migrations/0120_z.sql": "CREATE TABLE `z` (`id` integer);\n",
        "migrations/meta/_journal.json": journal([
          entry(0, "0120_a"),
          entry(1, "0120_z"),
          entry(2, "0121_b"),
        ]),
      }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("entries[1]（tag: 0121_b）が変わった");
    expect(result.stderr).not.toContain("entries[0]");
  });

  it("journal の末尾の件を消すと、その件の位置を出して落ちる", () => {
    const result = checkChange((root) =>
      write(root, { "migrations/meta/_journal.json": journal([entry(0, "0120_a")]) }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("entries[1]（tag: 0121_b）が消された");
  });

  it("末尾に足した件の when が前の件以下なら、その件の位置を出して落ちる", () => {
    const stale = { ...entry(2, "0122_x"), when: entry(1, "0121_b").when };
    const result = checkChange((root) =>
      write(root, {
        "migrations/0122_x.sql": "CREATE TABLE `x` (`id` integer);\n",
        "migrations/meta/_journal.json": journal([entry(0, "0120_a"), entry(1, "0121_b"), stale]),
      }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "entries[2]（tag: 0122_x）の when が、数でないか、前の件の when より大きくない",
    );
  });

  it("末尾に複数の件を足すとき、when が増えていれば通り、減るか数でなければその件の位置を出して落ちる", () => {
    const added = (third: Partial<Entry> | Record<string, unknown>) => (root: string) =>
      write(root, {
        "migrations/meta/_journal.json": journal([
          entry(0, "0120_a"),
          entry(1, "0121_b"),
          entry(2, "0122_x"),
          { ...entry(3, "0123_y"), ...third } as Entry,
        ]),
      });
    expect(checkChange(added({})).status).toBe(0);

    for (const third of [{ when: entry(1, "0121_b").when }, { when: "1794638126711" }]) {
      const result = checkChange(added(third));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("entries[3]（tag: 0123_y）の when が");
      expect(result.stderr).not.toContain("entries[2]");
    }
  });

  it("journal のキーの順と整形だけが変わっても通る", () => {
    const reordered = [entry(0, "0120_a"), entry(1, "0121_b")].map(
      ({ tag, idx, version, when, breakpoints }) => ({ tag, idx, version, when, breakpoints }),
    );
    const result = checkChange((root) =>
      write(root, {
        "migrations/meta/_journal.json": JSON.stringify({
          version: "7",
          dialect: "sqlite",
          entries: reordered,
        }),
      }),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("マイグレーションに触らなければ通る", () => {
    const result = checkChange((root) => write(root, { "README.md": "# changed\n" }));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("マイグレーションのディレクトリが空なら通る", () => {
    const result = checkChange((root) => write(root, { "README.md": "# changed\n" }), {});
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("コミットしていない書き換えも、作業ツリーで見て落ちる", () => {
    const root = repositoryWith(merged);
    write(root, { "migrations/0120_a.sql": "-- changed\n" });
    const result = check(root, "HEAD");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("migrations/0120_a.sql");
  });

  it("比べる相手のコミットがなければ落ちる", () => {
    const result = check(repositoryWith(merged), "HEAD~5");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("比べる相手のコミット（HEAD~5）が見つからない");
  });
});
