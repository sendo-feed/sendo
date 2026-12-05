// src/ の .ts のファイルが、決めた行数より大きくならないかを確かめる（行数のラチェット）。
//
//   node scripts/check-size-budget.mjs [--base <コミット>] [--allow-raise] [--root <ディレクトリ>]
//
// 決めた行数（limit）と、それを超えたファイルの今の行数（files）は、一覧（scripts/size-budget.json）に
// 書く。対象は、git が追っているか、追っていない（無視していない）src/ の TypeScript のファイル
// （.ts、.tsx、.mts、.cts）。テスト（test/）、
// scripts/、Rust（crates/）は対象にしない。src/ に生成したファイルは置かない。行数は、改行の数
// （wc -l と同じ。最後の行に改行がなければ、その行も 1 行と数える）。
//
// 次のとき落とす。
// - 一覧のファイルが、一覧の値より大きくなった
// - 一覧のファイルが、一覧の値より小さくなったのに、値を下げていない（下げた分を戻せないようにする）
// - 一覧にないファイルが、決めた行数を超えた
// - 一覧のファイルがなくなった（名前を変えた、消した）のに、一覧に残っている
// - 比べる相手（--base）の一覧と比べて、決めた行数か一覧の値を上げたか、一覧に項目を足した。
//   --allow-raise を渡せば通す。CI は、PR に size-budget-raise のラベルがあるときに渡す。
//   ラベルは人間だけが付ける（AGENTS.md の「守る規約」）
//
// --base を渡さないとき（手元の pnpm check）は、origin/main との分岐点の一覧と比べ、上げたことは
// 知らせるだけで落とさない（ラベルは PR にしかないため）。分岐点が求まらなければ比べない。
// 比べる相手に一覧がなければ（一覧を入れる PR）、比べない。
//
// CI は、pnpm と依存を入れる前にこれを動かす（docs/decisions/container.md の 12 の、検査の道具の
// 書き方にそろえる）。そのため、読み込むのは Node の組み込みだけにし、外のコマンドは git だけを使う。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BUDGET = "scripts/size-budget.json";
// .ts のほか、型の検査とバンドルが読む .tsx、.mts、.cts も数える（拡張子を変えて外せないようにする）
const TARGET = /^src\/.+\.[cm]?tsx?$/;

function parseArgs(argv) {
  const options = {
    root: fileURLToPath(new URL("../", import.meta.url)),
    base: null,
    allowRaise: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") options.root = resolve(argv[++i] ?? "");
    else if (argv[i] === "--base") options.base = argv[++i] ?? "";
    else if (argv[i] === "--allow-raise") options.allowRaise = true;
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

// 一覧を読み、形を確かめる。形が違えば、理由を投げる
function parseBudget(text) {
  const budget = JSON.parse(text);
  const isCount = (value) => Number.isInteger(value) && value > 0;
  if (!budget || typeof budget !== "object" || !isCount(budget.limit)) {
    throw new Error("limit は正の整数にする");
  }
  if (!budget.files || typeof budget.files !== "object" || Array.isArray(budget.files)) {
    throw new Error("files は、ファイルの名前から行数への対応にする");
  }
  for (const [file, lines] of Object.entries(budget.files)) {
    if (!isCount(lines)) throw new Error(`files の ${file} の値は正の整数にする`);
    // 決めた行数以下のファイルは一覧に載せない（載せると、一覧にないファイルより厳しく固定される）
    if (lines <= budget.limit) {
      throw new Error(
        `files の ${file} の値（${lines}）は、limit（${budget.limit}）より大きくする`,
      );
    }
  }
  return budget;
}

function countLines(text) {
  if (text === "") return 0;
  const newlines = text.split("\n").length - 1;
  return text.endsWith("\n") ? newlines : newlines + 1;
}

// 対象のファイルと、その行数。消したのにまだ追っているファイル（作業ツリーにないもの）は除く
function targetFiles(root) {
  const output = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "src"]);
  const result = new Map();
  for (const file of new Set(output.split("\0"))) {
    if (!TARGET.test(file)) continue;
    const path = join(root, file);
    if (!existsSync(path)) continue;
    result.set(file, countLines(readFileSync(path, "utf8")));
  }
  return result;
}

// 比べる相手のコミット。渡されなければ origin/main との分岐点、求まらなければ null（比べない）
function resolveBase(root, base) {
  if (base !== null) return git(root, ["rev-parse", "--verify", `${base}^{commit}`]).trim();
  try {
    return git(root, ["merge-base", "HEAD", "origin/main"]).trim();
  } catch {
    console.warn("origin/main との分岐点が求まらないので、一覧を上げたかは確かめない");
    return null;
  }
}

// 比べる相手の一覧。なければ null
function baseBudget(root, base) {
  let text;
  try {
    text = git(root, ["show", `${base}:${BUDGET}`]);
  } catch {
    return null;
  }
  return parseBudget(text);
}

function checkFiles(budget, files, errors) {
  for (const [file, allowed] of Object.entries(budget.files)) {
    const lines = files.get(file);
    if (lines === undefined) {
      errors.push(
        `${file}: ファイルがない（名前を変えたか消した）。${BUDGET} から消す（新しい名前で足すには size-budget-raise のラベルが要る）`,
      );
    } else if (lines > allowed) {
      errors.push(`${file}: ${lines} 行で、一覧の値（${allowed} 行）を超えた。分けて小さくする`);
    } else if (lines <= budget.limit) {
      errors.push(
        `${file}: ${lines} 行で、決めた行数（${budget.limit} 行）以下になったので、${BUDGET} から消す`,
      );
    } else if (lines < allowed) {
      errors.push(
        `${file}: ${lines} 行に減ったので、${BUDGET} の値を ${allowed} から ${lines} に下げる`,
      );
    }
  }
  for (const [file, lines] of files) {
    if (Object.hasOwn(budget.files, file)) continue;
    if (lines > budget.limit) {
      errors.push(
        `${file}: ${lines} 行で、決めた行数（${budget.limit} 行）を超えた。分けて小さくする`,
      );
    }
  }
}

// 比べる相手の一覧より上げたこと
function raises(before, after) {
  const result = [];
  if (after.limit > before.limit) {
    result.push(`決めた行数を ${before.limit} から ${after.limit} に上げた`);
  }
  for (const [file, lines] of Object.entries(after.files)) {
    const previous = before.files[file];
    if (previous === undefined) result.push(`${file}: 一覧に足した（${lines} 行）`);
    else if (lines > previous)
      result.push(`${file}: 一覧の値を ${previous} から ${lines} に上げた`);
  }
  return result;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const errors = [];

  let budget;
  try {
    budget = parseBudget(readFileSync(join(options.root, BUDGET), "utf8"));
  } catch (error) {
    console.error(`${BUDGET}: 読めない（${error.message}）`);
    process.exitCode = 1;
    return;
  }
  checkFiles(budget, targetFiles(options.root), errors);

  let base;
  try {
    base = resolveBase(options.root, options.base);
  } catch {
    // CI で落ちたら、比べる相手のコミットまで取ってきているか（checkout の fetch-depth）を見る
    for (const error of errors) console.error(error);
    console.error(`比べる相手のコミット（${options.base}）が見つからない`);
    process.exitCode = 1;
    return;
  }
  let before = null;
  if (base !== null) {
    try {
      before = baseBudget(options.root, base);
    } catch (error) {
      // 比べる相手の一覧が壊れていれば、上げたかを確かめられないので落とす
      errors.push(`比べる相手の ${BUDGET} が読めない（${error.message}）`);
    }
  }
  const raised = before ? raises(before, budget) : [];
  if (raised.length > 0) {
    if (options.allowRaise) {
      for (const line of raised) console.log(`${line}（size-budget-raise のラベルで通す）`);
    } else if (options.base === null) {
      for (const line of raised) console.warn(line);
      console.warn(
        "一覧を上げた。PR では、人間が size-budget-raise のラベルを付けないと CI で落ちる",
      );
    } else {
      for (const line of raised) errors.push(line);
      errors.push("一覧を上げるには、人間が PR に size-budget-raise のラベルを付ける");
    }
  }

  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  } else {
    const compared = base ? `（比べる相手: ${base.slice(0, 12)}）` : "";
    console.log(`ファイルの行数を確認した${compared}`);
  }
}

main();
