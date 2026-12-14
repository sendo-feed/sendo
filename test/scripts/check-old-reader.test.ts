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
const marker = ["check-old-reader", "版の確かめ"].join(": ");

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
    "古い端末が送る形",
    "版を名乗らない端末",
    "古い版の端末では",
    "古い UI のために残す",
    "古いリーダーが送る",
    "前のバージョンの reader",
    "古いバージョンの画面",
    "直前の版の reader",
    "手前のバージョンの画面",
    "以前の版の画面",
    // 相手を書かずに古い版のために残す言い回し
    "互換のため残す",
    "互換性のために受ける",
    "後方互換を保つ",
    "下位互換の形",
    "kept for backward compatibility",
    "backwards-compat shim",
    "legacy",
    "the legacy shape of occurredAt",
    "LEGACY: remove later",
    "レガシーな形も受ける",
    "移行の間だけ受ける",
    "移行期間は両方を返す",
    "互換を保つため残す",
    "this is legacy.",
    "during the transition period",
    // 古いアプリ、古いフロントエンド
    "古いアプリが送る形",
    "古いアプリケーションでは",
    "古いフロントエンドのために残す",
    "前の版のフロントエンド",
    "an old app sends it",
    "older frontends omit it",
    "legacy front-end",
    // 版のヘッダーを付けない画面
    "版のヘッダーを付けない画面",
    "版を付けない画面のために",
    "版のヘッダーを送らないアプリ",
    "Sendo-Api-Version ヘッダーを付けない画面",
    "Sendo-Api-Version を付けない画面",
    "版ヘッダーを付けない画面",
    "バージョンのヘッダーを付けない画面",
    "版を名乗らず古い reader が送る",
    // 版の番号で古い reader を指す
    "reader v1 が送る形",
    "sendo-reader v12 では",
    "画面 v2 のために残す",
    "v1 の reader が送る",
    "client v3 omits it",
    "画面v2 の形",
    "リーダーv1",
    "移行中だけ古い形も返す",
    "互換を残すため受ける",
    "互換を維持するため",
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
    // 版の話ではない「前の」
    "事前のクライアント登録",
    "直前の画面の状態",
    // 互換のためでない「互換」、識別子の一部の legacy、版の番号でない v1
    "::/96（IPv4 互換、廃止済み）",
    "const legacyKey = 1",
    "LEGACY_KEY を読む",
    "GET /api/v1/activity に送る",
    "/api/v1 からの相対で書く",
    // 移行でない「移る」、DB のマイグレーション
    "誤りなら redirectTo へ移り",
    "マイグレーションを当てる（migrations/ の SQL）",
    // 最も古いアプリ、ヘッダーを付けないブラウザ
    "受け入れる最も古いアプリの版",
    "付けないブラウザでは、Origin が同じかで見る",
    // 版でないヘッダー
    "Authorization ヘッダーを付けないクライアントは 401",
    "Cookie ヘッダーを送らないアプリ",
    // データの移行、識別子やファイル名の legacy、識別子やほかの語の一部の版
    "データの移行中は書き込まない",
    "legacy-key を読む",
    "x-legacy ヘッダー",
    "legacy.ts に置く",
    "readerV2 と clientV2Schema",
    "WebUI v2 を使う",
    // DB に残った前の版の sendo が取った行の読み方は、相手を書く
    "前の版の sendo が取った行は occurredAt が null なので、そのまま読む",
  ])("言い回し「%s」は当たらない", (phrase) => {
    const root = copied();
    append(root, ADMIN, `// ${phrase}\n`);
    expect(check(root).status).toBe(0);
  });

  it("版の確かめの記述は、その行かすぐ前の行の印で通り、印のない行だけを挙げる", () => {
    const root = copied();
    append(root, ACTIVITY, `// 古い画面が頼る形を変えたら版を上げる（${marker}）\n`);
    append(root, ACTIVITY, `// ${marker}\n// 古い画面が頼る形を変えたら版を上げる\n`);
    expect(check(root).status).toBe(0);

    // 2 行前の印では通らない
    const line = append(root, ACTIVITY, `// ${marker}\n\n// 古い画面のために受ける\n`);
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${ACTIVITY}:${line}:`);
    expect(result.stderr.match(/古い sendo-reader のための言い回し/g)).toHaveLength(1);
  });

  it("src/ の下のどのファイルでも落ち、src/ の外は見ない", () => {
    for (const file of [
      "src/deep/nested/new-file.ts",
      "src/new-file.js",
      "src/new-file.mts",
      "src/new-file.json",
      "src/README.md",
    ]) {
      const root = copied({ [file]: "前の版の reader が送る形\n" });
      const result = check(root);
      expect(result.status, file).toBe(1);
      expect(result.stderr).toContain(`${file}:1:`);
    }
    const root = copied({
      "test/fake.ts": "// 前の版の reader のふり\n",
      "scripts/tool.mjs": "// 前の版の reader\n",
      "docs/note.md": "前の版の reader\n",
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
