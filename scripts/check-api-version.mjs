// spec/openapi.json を変えたのに、API の版（info.version）を上げていない変更を止める
// （docs/decisions/api-version.md の 4）。
//
//   node scripts/check-api-version.mjs [--base <コミット>] [--root <ディレクトリ>]
//
// 比べる相手（--base）のコミットの spec/openapi.json と、作業ツリーのものを比べて、次を確かめる。
// - 作業ツリーの info.version は、先頭に 0 のない 10 進の正の整数（9 桁まで）の文字列であること
// - info.version を除いた中身が変わっていれば、info.version が比べる相手より大きいこと。説明の文だけの
//   変更も見分けない（決定の 4）
// - 中身が変わっていなくても、info.version は比べる相手より小さくしないこと
// 比べる相手の info.version が整数でなければ（版を決める前の "0.0.0"）、0 として比べる。比べる相手に
// spec/openapi.json がなければ、形の検査だけをする。
//
// --base を渡さないときは、origin/main との分岐点と比べる（手元の pnpm check 用。分岐点が求まらない
// ときは HEAD と比べる）。CI は、PR ではマージ先（マージコミットの HEAD^1）、main への push では
// 1 つ前のコミット（HEAD^1）を --base に渡す。並んだ 2 本の PR が同じ版に上げたまま両方入るのは、main の
// 設定（ブランチを最新にしてから、この検査を含む必須のチェックを通さないとマージできない）で防ぐ。防げるのは
// spec/openapi.json の版のほかも変えた PR で、版だけを上げた PR（決定の 5 の意味だけの変更）は、main を
// 取り込んでもこの検査を通る。そのため、取り込んだあとに API の版が main より上かを、変える人とレビューが
// 確かめる（決定の 4）。main への push で確かめるのは、それでも同じ版で入ったのを見つけるため（info.version の
// 行が同じなので衝突しない）。見つけられるのは、どちらも spec/openapi.json の版のほかを変えた 2 本が重なった
// ときだけ。見つけたら、次の PR で API の版をもう 1 つ上げる。入った 2 本のどちらかが受け入れる最も古い画面の
// 版を上げていたら、どちらが先に入ったかによらず、同じ PR で、それも上げ直した API の版まで上げる（決定の 4）。
//
// CI は、pnpm と依存を入れる前にこれを動かす（docs/decisions/container.md の 12 の、検査の道具の
// 書き方にそろえる）。そのため、読み込むのは Node の組み込みだけにし、外のコマンドは git だけを使う。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SPEC = "spec/openapi.json";
const VERSION_PATTERN = /^[1-9][0-9]{0,8}$/;
const HINT =
  "spec/openapi.json を変えたら、src/api/api-versions.ts の API_VERSION を 1 つ上げ、pnpm openapi:generate を実行してコミットする";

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

function baseSpec(root, base) {
  let text;
  try {
    text = git(root, ["show", `${base}:${SPEC}`]);
  } catch {
    return null; // 比べる相手に spec/openapi.json がない
  }
  return JSON.parse(text);
}

// 2 つの JSON の値が、キーの順によらず同じか
function sameValue(a, b) {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]));
}

// info.version を除いた中身
function withoutVersion(spec) {
  const { version: _version, ...info } = spec?.info ?? {};
  return { ...spec, info };
}

function versionOf(spec) {
  const version = spec?.info?.version;
  return typeof version === "string" && VERSION_PATTERN.test(version) ? Number(version) : null;
}

function check(root, base) {
  const path = join(root, SPEC);
  if (!existsSync(path)) return [`${SPEC} がない`];
  let after;
  try {
    after = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return [`${SPEC}: JSON として読めない（${error.message}）`];
  }
  const version = versionOf(after);
  if (version === null) {
    return [
      `${SPEC}: info.version（${JSON.stringify(after?.info?.version)}）が、先頭に 0 のない 10 進の正の整数（9 桁まで）の文字列でない`,
    ];
  }
  const before = baseSpec(root, base);
  if (before === null) return [];
  // 版を決める前の "0.0.0" などは 0 として比べる
  const baseVersion = versionOf(before) ?? 0;
  if (!sameValue(withoutVersion(before), withoutVersion(after))) {
    if (version <= baseVersion) {
      return [
        `${SPEC}: 中身が変わったのに、API の版が上がっていない（比べる相手: ${baseVersion}、今: ${version}）`,
      ];
    }
  } else if (version < baseVersion) {
    return [`${SPEC}: API の版が下がった（比べる相手: ${baseVersion}、今: ${version}）`];
  }
  return [];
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
    errors = [`比べる相手の ${SPEC} が読めない（${error.message}）`];
  }
  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    console.error(HINT);
    process.exitCode = 1;
  } else {
    console.log(`API の版を確認した（比べる相手: ${base.slice(0, 12)}）`);
  }
}

main();
