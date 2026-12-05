// マージ済みのマイグレーションが、書き換えられたり消されたりしていないかを確かめる。
//
//   node scripts/check-migrations.mjs [--base <コミット>] [--root <ディレクトリ>]
//
// drizzle は、当てたマイグレーションを当てた日時（_journal.json の when）で見分ける。マージ済みの
// マイグレーションを書き換えても、当て終えた DB には当たらず、新しい DB とセルフホストの DB の
// スキーマがずれる。直すときは、新しいマイグレーションを足す（AGENTS.md の「開発コマンド」）。
//
// 比べる相手（--base）のコミットと、作業ツリーを比べて、次を確かめる。書き換えを許す逃げ道は作らない。
// - migrations/*.sql と migrations/meta/*_snapshot.json は、足すことだけを許す。書き換え、削除、
//   名前の変更（削除と追加として見る）は、ファイル名を出して落とす
// - migrations/meta/_journal.json は、比べる相手にある entries が、順も中身も同じこと。足すのは
//   末尾だけ。足した件の when は前の件より大きいこと（drizzle は when で当てたかを見るため）。違えば、
//   その件の位置（entries の添え字）を出して落とす
//
// --base を渡さないときは、origin/main との分岐点と比べる（手元の pnpm check 用。分岐点が求まらない
// ときは HEAD と比べる）。CI は、PR ではマージ先（マージコミットの HEAD^1）、main への push では
// 1 つ前のコミット（HEAD^1）を --base に渡す。
//
// CI は、pnpm と依存を入れる前にこれを動かす（docs/decisions/container.md の 12 の、検査の道具の
// 書き方にそろえる）。そのため、読み込むのは Node の組み込みだけにし、外のコマンドは git だけを使う。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DIRECTORY = "migrations";
const JOURNAL = `${DIRECTORY}/meta/_journal.json`;
// 足すことだけを許すファイル
const APPEND_ONLY = [/^migrations\/[^/]+\.sql$/, /^migrations\/meta\/[^/]+_snapshot\.json$/];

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

// 比べる相手から作業ツリーまでに変わったファイル。名前の変更は、削除と追加として見る
function changedFiles(root, base) {
  const output = git(root, ["diff", "--no-renames", "--name-status", "-z", base, "--", DIRECTORY]);
  const fields = output.split("\0");
  const result = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    result.push({ status: fields[i], path: fields[i + 1] });
  }
  return result;
}

function baseJournal(root, base) {
  let text;
  try {
    text = git(root, ["show", `${base}:${JOURNAL}`]);
  } catch {
    return null; // 比べる相手に _journal.json がない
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

function describe(entry) {
  return entry && typeof entry === "object" && typeof entry.tag === "string"
    ? `（tag: ${entry.tag}）`
    : "";
}

function checkJournal(root, base, errors) {
  const before = baseJournal(root, base);
  const beforeEntries = before?.entries ?? [];
  if (beforeEntries.length === 0) return;

  const path = join(root, JOURNAL);
  if (!existsSync(path)) {
    errors.push(`${JOURNAL}: マージ済みの entries があるのに、ファイルが消された`);
    return;
  }
  let after;
  try {
    after = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    errors.push(`${JOURNAL}: JSON として読めない（${error.message}）`);
    return;
  }
  const afterEntries = Array.isArray(after?.entries) ? after.entries : [];
  for (let i = 0; i < beforeEntries.length; i += 1) {
    if (i >= afterEntries.length) {
      errors.push(
        `${JOURNAL}: entries[${i}]${describe(beforeEntries[i])}が消された。マージ済みの件は消さない`,
      );
    } else if (!sameValue(beforeEntries[i], afterEntries[i])) {
      errors.push(
        `${JOURNAL}: entries[${i}]${describe(beforeEntries[i])}が変わった。マージ済みの件は書き換えず、新しい件は末尾に足す`,
      );
    }
  }
  // 末尾に足した件の when は、前の件より大きくする。drizzle は、最後に当てた件の when より大きい件だけを
  // 当てるので、小さい件は当て終えた DB で黙って飛ばされる（並行した PR の衝突を解いたときに起きうる）
  for (let i = beforeEntries.length; i < afterEntries.length; i += 1) {
    const previous = afterEntries[i - 1]?.when;
    const when = afterEntries[i]?.when;
    if (typeof when !== "number" || typeof previous !== "number" || when <= previous) {
      errors.push(
        `${JOURNAL}: entries[${i}]${describe(afterEntries[i])}の when が、数でないか、前の件の when より大きくない。pnpm db:generate で作り直す`,
      );
    }
  }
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
  const errors = [];

  for (const { status, path } of changedFiles(options.root, base)) {
    if (status === "A") continue;
    if (!APPEND_ONLY.some((pattern) => pattern.test(path))) continue;
    const what = status === "D" ? "消された（名前の変更も含む）" : "書き換えられた";
    errors.push(`${path}: マージ済みのマイグレーションが${what}`);
  }
  checkJournal(options.root, base, errors);

  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    console.error(
      "マージ済みのマイグレーションは書き換えず、直すときは新しいマイグレーションを足す（pnpm db:generate）",
    );
    process.exitCode = 1;
  } else {
    console.log(`マイグレーションを確認した（比べる相手: ${base.slice(0, 12)}）`);
  }
}

main();
