// 同期する表を足したのに、受け入れる最も古い画面の版（MIN_CLIENT_API_VERSION）を上げていない変更を止める
// （docs/decisions/api-version.md の 6、docs/decisions/sync.md の 2）。
//
//   node scripts/check-sync-tables-version.mjs [--base <コミット>] [--root <ディレクトリ>]
//
// 記録（spec/sync-tables.json）は、同期する表の宣言の一覧（src/db/sync-tables.ts）の表の名前と、そのときの
// MIN_CLIENT_API_VERSION を持つ。記録が今の宣言の一覧と版に合っていることは、test/db/sync-tables-version.test.ts が
// 確かめる（表を足すか版を変えたら、記録を書き直さないと落ちる）。この検査は、比べる相手（--base）のコミットの
// 記録と作業ツリーの記録を比べ、次を確かめる。記録を同じ変更の中で書き直しても、比べる相手は書き直せない。
// - 作業ツリーの記録の形（minClientApiVersion は正の整数、tables は重ならない文字列の配列）
// - 比べる相手にない表があれば、minClientApiVersion が比べる相手より大きく、表を足した API の版
//   （作業ツリーの spec/openapi.json の info.version）と同じこと（決定の 6 の「表を足した API の版にそろえ」）
// 表を足さずに API の版や最も古い画面の版を上げるのは、ここでは止めない。比べる相手に記録がなければ、
// 形の検査だけをする。
//
// --base を渡さないときは、origin/main との分岐点と比べる（手元の pnpm check 用。分岐点が求まらないときは
// HEAD と比べる）。CI は --base HEAD^1 を渡す（scripts/check-api-version.mjs と同じ）。手元の origin/main が
// 古いと、比べる範囲に「表を足して版を上げた」あとに API の版だけを上げた変更が入り、正しくても版が同じでないと
// 落ちることがある。そのときは origin/main を fetch し直す。
//
// 並んだ 2 本の PR が同じ版で両方入るのを防ぐ main の設定と、それでも入ったときの上げ直し（API の版と、
// 受け入れる最も古い画面の版）は、docs/decisions/api-version.md の 4 と scripts/check-api-version.mjs の
// 説明による。どちらも表を足して同じ版にした 2 本なら、後の 1 本は、ブランチを最新にしたときも main への
// push でも、この検査で落ちる（比べる相手の記録に先の表が入り、最も古い画面の版が比べる相手より大きくない）。
// 片方だけが表を足した 2 本は、この検査では見つけられない（API の版の検査と、決定の 4 による）。
//
// CI は、pnpm と依存を入れる前にこれを動かす（docs/decisions/container.md の 12）。そのため、読み込むのは
// Node の組み込みだけにし、外のコマンドは git だけを使う。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const RECORD = "spec/sync-tables.json";
const SPEC = "spec/openapi.json";
const HINT =
  "同期する表を足したら、src/api/api-versions.ts の MIN_CLIENT_API_VERSION を API_VERSION と同じ値に上げ、spec/sync-tables.json を今の一覧と版に書き直す";

function parseArgs(argv) {
  const options = { root: fileURLToPath(new URL("../", import.meta.url)), base: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") options.root = resolve(argv[++i] ?? "");
    else if (argv[i] === "--base") options.base = argv[++i] ?? "";
    else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

function git(root, args) {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// 比べる相手のコミット。渡されなければ origin/main との分岐点、それも求まらなければ HEAD
function resolveBase(root, base) {
  if (base !== null) return git(root, ["rev-parse", "--verify", `${base}^{commit}`]).trim();
  try {
    return git(root, ["merge-base", "HEAD", "origin/main"]).trim();
  } catch {
    console.warn(
      "origin/main との分岐点が求まらないので、HEAD と比べる（コミットしていない変更だけを見る）",
    );
    return git(root, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
  }
}

// 記録の形の誤り。正しければ null
function shapeError(record) {
  const version = record?.minClientApiVersion;
  if (!Number.isInteger(version) || version < 1) {
    return `minClientApiVersion（${JSON.stringify(version)}）が正の整数でない`;
  }
  const tables = record?.tables;
  if (!Array.isArray(tables) || !tables.every((name) => typeof name === "string" && name !== "")) {
    return "tables が空でない文字列の配列でない";
  }
  if (new Set(tables).size !== tables.length) return "tables に同じ名前が重なっている";
  return null;
}

function baseRecord(root, base) {
  let text;
  try {
    text = git(root, ["show", `${base}:${RECORD}`]);
  } catch {
    return null; // 比べる相手に記録がない
  }
  return JSON.parse(text);
}

function apiVersion(root) {
  const version = JSON.parse(readFileSync(join(root, SPEC), "utf8"))?.info?.version;
  return typeof version === "string" && /^[1-9][0-9]{0,8}$/.test(version) ? Number(version) : null;
}

function check(root, base) {
  const path = join(root, RECORD);
  if (!existsSync(path)) return [`${RECORD} がない`];
  let after;
  try {
    after = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return [`${RECORD}: JSON として読めない（${error.message}）`];
  }
  const shape = shapeError(after);
  if (shape !== null) return [`${RECORD}: ${shape}`];
  const before = baseRecord(root, base);
  if (before === null) return [];
  const beforeShape = shapeError(before);
  if (beforeShape !== null) return [`比べる相手の ${RECORD}: ${beforeShape}`];
  const added = after.tables.filter((name) => !before.tables.includes(name));
  if (added.length === 0) return [];
  const errors = [];
  if (after.minClientApiVersion <= before.minClientApiVersion) {
    errors.push(
      `${RECORD}: 同期する表（${added.join("、")}）を足したのに、最も古い画面の版が上がっていない（比べる相手: ${before.minClientApiVersion}、今: ${after.minClientApiVersion}）`,
    );
  }
  const version = apiVersion(root);
  if (after.minClientApiVersion !== version) {
    errors.push(
      `${RECORD}: 同期する表（${added.join("、")}）を足したのに、最も古い画面の版（${after.minClientApiVersion}）が、表を足した API の版（${SPEC} の info.version: ${version ?? "読めない"}）と同じでない（手元で比べる相手の origin/main が古ければ、fetch し直す）`,
    );
  }
  return errors;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  let base;
  try {
    base = resolveBase(options.root, options.base);
  } catch {
    // CI で落ちたら、比べる相手のコミットまで取ってきているか（checkout の fetch-depth）を見る
    console.error(`比べる相手のコミット（${options.base ?? "HEAD"}）が見つからない`);
    process.exitCode = 1;
    return;
  }
  let errors;
  try {
    errors = check(options.root, base);
  } catch (error) {
    errors = [`${RECORD} か ${SPEC} が読めない（${error.message}）`];
  }
  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    console.error(HINT);
    process.exitCode = 1;
  } else {
    console.log(`同期する表と最も古い画面の版を確認した（比べる相手: ${base.slice(0, 12)}）`);
  }
}

main();
