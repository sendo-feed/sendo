// 速さを確かめるテスト（実の時間を測って上限と比べるテスト）が、ほかのテストと並べない組で流れるかを
// 確かめる。組の分け方は test/timing.ts。
//
//   node scripts/check-timing-tests.mjs [--root <ディレクトリ>]
//
// 実の時間を測って上限と比べる expect は、次の形で見つける（test/ の *.test.ts）。
// - 上限の比べ方（toBeLessThan、toBeLessThanOrEqual）の expect の中身に、Date.now() か performance.now()
//   がある
// - または、中身に、経過の名前がある。経過の名前は、同じファイルで「Date.now() か performance.now() から
//   何かを引いた値」を入れた名前（`x = …now() - a`、`x: …now() - a`、`x.push(…now() - a)`）
//
// 次のとき落とす。
// - 見つけた expect が、timingTest か timingDescribe の呼び出しの中（引数の関数の中）にない
// - timingTest か timingDescribe を使うファイルが、一覧（test/timing-tests.json）にない（timing の組で流れず、
//   default の組では飛ばすので、どこでも流れない）
// - 一覧のファイルがない（名前を変えた、消した）か、timingTest と timingDescribe を使っていない（timing の組で、
//   ほかのテストまで流れる）
// - 一覧の形が違う（文字列の配列でない、重なりがある）
//
// Date.now() は偽の時計（vi.useFakeTimers、runWithFakeClock）の中では実の時間ではない。偽の時計の上の長さを
// 上限と比べる expect は、その行か 1 つ前の行に `check-timing-tests: 偽の時計` を書いて外す。
//
// CI は、pnpm と依存を入れる前にこれを動かす（docs/decisions/container.md の 12 の、検査の道具の
// 書き方にそろえる）。そのため、読み込むのは Node の組み込みだけにする。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LIST = "test/timing-tests.json";
const FAKE_CLOCK_MARK = "check-timing-tests: 偽の時計";
const NOW = /\b(?:Date|performance)\.now\(\)/;
const UPPER_BOUND = /\)\s*\.\s*(?:toBeLessThan|toBeLessThanOrEqual)\s*\(/g;
const ELAPSED = [
  /\b([A-Za-z_$][\w$]*)\s*=\s*(?:Date|performance)\.now\(\)\s*-/g,
  /\b([A-Za-z_$][\w$]*)\s*:\s*(?:Date|performance)\.now\(\)\s*-/g,
  /\b([A-Za-z_$][\w$]*)\.push\(\s*(?:Date|performance)\.now\(\)\s*-/g,
];
/** 呼び出しの中なら timing の組で流れる名前（timingTest(、timingTest.concurrent( など） */
const TIMING_CALL = /\b(?:timingTest|timingDescribe)(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*$/;
const TIMING_USE = /\b(?:timingTest|timingDescribe)\b/;

function parseArgs(argv) {
  const options = { root: fileURLToPath(new URL("../", import.meta.url)) };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") options.root = resolve(argv[++i] ?? "");
    else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

function readList(root) {
  const list = JSON.parse(readFileSync(join(root, LIST), "utf8"));
  if (!Array.isArray(list) || !list.every((file) => typeof file === "string")) {
    throw new Error(`${LIST} は、ファイルの名前（文字列）の配列にする`);
  }
  if (new Set(list).size !== list.length) throw new Error(`${LIST} に同じファイルが 2 回ある`);
  return list;
}

function testFiles(root) {
  const files = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(path);
      } else if (entry.name.endsWith(".test.ts")) {
        files.push(relative(root, path).replaceAll("\\", "/"));
      }
    }
  };
  if (existsSync(join(root, "test"))) walk(join(root, "test"));
  return files.sort();
}

/**
 * コメントと、文字列（'、"、`）の中身を、同じ長さの空白に置き換える（改行と引用符は残す）。括弧を数えるときに、
 * 文字列やコメントの中の括弧を数えないため。テンプレートの ${…} の中も文字列として空白にする
 */
function blankCommentsAndStrings(text) {
  let out = "";
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === "\\") {
        out += text[i + 1] === "\n" ? " \n" : "  ";
        i += 1;
      } else if (char === quote) {
        out += char;
        quote = null;
      } else {
        out += char === "\n" ? "\n" : " ";
      }
    } else if (char === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end;
      out += " ".repeat(stop - i);
      i = stop - 1;
    } else if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop - 1;
    } else {
      if (char === "'" || char === '"' || char === "`") quote = char;
      out += char;
    }
  }
  return out;
}

/** `)` の位置から、対になる `(` の位置を返す。見つからなければ -1 */
function openingParen(code, close) {
  let depth = 0;
  for (let i = close; i >= 0; i -= 1) {
    if (code[i] === ")") depth += 1;
    else if (code[i] === "(") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * open の `(` で始まる呼び出しの、呼ぶ側が timingTest か timingDescribe か。`timingTest.each([…])(` のように
 * 呼び出しの結果を呼ぶときは、前の呼び出しの呼ぶ側をたどる
 */
function calleeIsTiming(code, open) {
  let end = open;
  for (;;) {
    const before = code.slice(0, end).trimEnd();
    if (TIMING_CALL.test(before.slice(-200))) return true;
    if (!before.endsWith(")")) return false;
    end = openingParen(code, before.length - 1);
    if (end < 0) return false;
  }
}

/** index を囲む呼び出しのどれかが、timingTest か timingDescribe か */
function insideTimingCall(code, index) {
  let depth = 0;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (code[i] === ")") depth += 1;
    else if (code[i] === "(") {
      if (depth > 0) depth -= 1;
      else if (calleeIsTiming(code, i)) return true;
    }
  }
  return false;
}

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

/** 実の時間を上限と比べる expect のうち、timing の組で流れないものの行と中身を返す */
export function findUnsortedTimingExpects(source) {
  const code = blankCommentsAndStrings(source);
  const lines = source.split("\n");
  const elapsed = new Set();
  for (const pattern of ELAPSED) {
    for (const match of code.matchAll(pattern)) elapsed.add(match[1]);
  }
  const found = [];
  for (const match of code.matchAll(UPPER_BOUND)) {
    const open = openingParen(code, match.index);
    if (open < 0 || !/\bexpect(?:\s*\.\s*soft)?\s*$/.test(code.slice(0, open))) continue;
    const argument = code.slice(open + 1, match.index);
    const measured =
      NOW.test(argument) ||
      [...elapsed].some((name) =>
        new RegExp(`(?<![\\w$])${name.replaceAll("$", "\\$")}(?![\\w$])`).test(argument),
      );
    if (!measured || insideTimingCall(code, open)) continue;
    const line = lineOf(code, open);
    const marked = [lines[line - 1], lines[line - 2]].some((text) =>
      text?.includes(FAKE_CLOCK_MARK),
    );
    if (!marked) found.push({ line, expect: argument.trim().replace(/\s+/g, " ") });
  }
  return found;
}

export function check(root) {
  let list;
  try {
    list = readList(root);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const problems = [];
  const listed = new Set(list);
  for (const file of list) {
    if (!existsSync(join(root, file))) problems.push(`${LIST} の ${file} がない`);
  }
  for (const file of testFiles(root)) {
    const source = readFileSync(join(root, file), "utf8");
    const usesTiming = TIMING_USE.test(blankCommentsAndStrings(source));
    if (usesTiming && !listed.has(file)) {
      problems.push(
        `${file} は timingTest か timingDescribe を使うが、${LIST} にない（どの組でも流れない）`,
      );
    }
    if (!usesTiming && listed.has(file)) {
      problems.push(
        `${LIST} の ${file} は timingTest も timingDescribe も使っていない（timing の組で、ほかのテストまで流れる）`,
      );
    }
    for (const { line, expect } of findUnsortedTimingExpects(source)) {
      problems.push(
        `${file}:${line} 実の時間を上限と比べている（expect(${expect})）。timingTest か timingDescribe の中に置き、ファイルを ${LIST} に足す（test/timing.ts）。偽の時計の長さなら、行に「${FAKE_CLOCK_MARK}」と書く`,
      );
    }
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { root } = parseArgs(process.argv.slice(2));
  const problems = check(root);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log("速さを確かめるテストは、どれも並べない組で流れる");
}
