import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// scripts/check-old-reader.mjs のテスト
const repository = fileURLToPath(new URL("../../", import.meta.url));
const script = join(repository, "scripts/check-old-reader.mjs");
const ACTIVITY = "src/api/activity.ts";
const ADMIN = "src/api/admin.ts";
// このファイルは対象の外（src/ だけを見る）だが、印の文字列は組み立てて書く
const versionMarker = ["check-old-reader", "版の確かめ"].join(": ");
const rowsMarker = ["check-old-reader", "残った行"].join(": ");

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

/** 今の src/ を写したディレクトリ（ほかのファイルも置ける） */
function copied(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "check-old-reader-"));
  directories.push(root);
  cpSync(join(repository, "src"), join(root, "src"), { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

function check(root?: string) {
  const result = spawnSync(process.execPath, [script, ...(root ? ["--root", root] : [])], {
    encoding: "utf8",
  });
  return { status: result.status, stderr: result.stderr };
}

/** ファイルの最後に足した行の行番号 */
function append(root: string, file: string, text: string): number {
  appendFileSync(join(root, file), text);
  return readFileSync(join(root, file), "utf8").split("\n").length - 1;
}

describe("古い版の sendo-reader のための分岐の検査", () => {
  it("今のリポジトリは通る", () => {
    const result = check();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("activity.ts に「前の版の reader」と書くと、ファイルと行を挙げて落ち、消すと通る", () => {
    const root = copied();
    const original = readFileSync(join(root, ACTIVITY), "utf8");
    const line = append(root, ACTIVITY, "// 前の版の reader が送る形は、誤りにせず記録しない\n");
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${ACTIVITY}:${line}: 古い sendo-reader のための言い回し`);

    writeFileSync(join(root, ACTIVITY), original);
    expect(check(root).status).toBe(0);
  });

  it.each([
    "前の版の reader が送る形",
    "前の版の Reader では",
    "古い版の reader のために受ける",
    "古い reader が送る",
    "古い sendo-reader が送る旗",
    "前の版の sendo-reader のカーソル",
    "古い画面が送る形",
    "古い版の画面では",
    "旧版の reader",
    "旧 reader に合わせる",
    "この決まりより前の画面",
    "対応する前の reader は旗を送らない",
    "版を名乗らない画面が送る形",
    "版を名乗らない古い reader",
    "古いクライアントのために残す",
    "kept for the old reader",
    "legacy clients send occurredAt",
    "an older sendo-reader omits it",
    "previous UI sends it",
  ])("言い回し「%s」で落ちる", (phrase) => {
    const root = copied();
    append(root, ACTIVITY, `// ${phrase}\n`);
    expect(check(root).status).toBe(1);
  });

  it.each([
    // DB に残った、前の版の sendo が取った行の読み方（reader を指さない）
    "前の版の sendo が取った標本では null",
    "前の版の sendo が取った行は null",
    // 受け入れる最も古い画面の版の名前
    "受け入れる最も古い画面の版より古ければ client_outdated",
    // 古い記事、古い行、古い版のカーソルなど、reader を指さないもの
    "古い記事の記事のタグを補う",
    "古い版のカーソルには最初から同期し直させる",
    "作り直した古いトークンが来た",
    "a folder named old",
  ])("言い回し「%s」は当たらない", (phrase) => {
    const root = copied();
    append(root, ADMIN, `// ${phrase}\n`);
    expect(check(root).status).toBe(0);
  });

  it("版の確かめと残った行の記述は、その行かすぐ前の行の印で通り、印のない行だけを挙げる", () => {
    const root = copied();
    append(root, ACTIVITY, `// 古い画面が頼る形を変えたら版を上げる（${versionMarker}）\n`);
    append(root, ACTIVITY, `// ${rowsMarker}\n// 古い版の reader が置いた行を読む\n`);
    expect(check(root).status).toBe(0);

    // 2 行前の印では通らない
    const line = append(root, ACTIVITY, `// ${versionMarker}\n\n// 古い画面のために受ける\n`);
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${ACTIVITY}:${line}:`);
    expect(result.stderr.match(/古い sendo-reader のための言い回し/g)).toHaveLength(1);
  });

  it("src/ の下の新しいファイル（.ts、.js、.mjs）でも落ち、対象の外の拡張子とディレクトリは見ない", () => {
    for (const file of ["src/deep/nested/new-file.ts", "src/new-file.js", "src/new-file.mjs"]) {
      const root = copied({ [file]: "// 前の版の reader のため\n" });
      const result = check(root);
      expect(result.status, file).toBe(1);
      expect(result.stderr).toContain(`${file}:1:`);
    }
    const root = copied({
      "src/new-file.json": '{"description": "前の版の reader が送る形"}\n',
      "src/README.md": "前の版の reader が送る形\n",
      "test/fake.ts": "// 前の版の reader のふり\n",
      "scripts/tool.mjs": "// 前の版の reader\n",
    });
    expect(check(root).status).toBe(0);
  });

  it("対象のディレクトリ src がなければ落ちる", () => {
    const root = copied();
    rmSync(join(root, "src"), { recursive: true });
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src: 対象のディレクトリがない");
  });
});
