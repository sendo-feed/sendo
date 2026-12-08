// 速さを確かめるテスト（実の時間を測って上限と比べるテスト）が、ほかのテストと並べない組で流れるかを
// 確かめる。組の分け方は test/timing.ts。
//
//   node scripts/check-timing-tests.mjs [--root <ディレクトリ>]
//
// 実の時間を測って上限と比べる expect は、次の形で見つける（test/ の *.test.ts。コメント、文字列、正規表現の
// リテラルの中は見ない）。
// - 経過：時刻（Date.now()、performance.now()、それだけを入れた名前）から時刻を引いた値。経過を含む値を
//   入れた名前（`x = …`、`x += …`、`x: …`、`x.push(…)`。値は行の終わりまで）も経過とする
// - expect(経過).toBeLessThan(…)（OrEqual も）、expect(…).toBeGreaterThan(経過)（OrEqual も）、
//   expect(経過 < …).toBe(true)（toBeTruthy、> も）
// 見つけ方は字面だけによる。経過を関数の引数で渡したり、行をまたぐ式で作ったりすると見落とす。
//
// 次のとき落とす。
// - 見つけた expect が、timingTest か timingDescribe の呼び出しの中（引数の関数の中）にない
// - timingTest か timingDescribe を使うファイルが、一覧（test/timing-tests.json）にない（timing の組で流れず、
//   default の組では飛ばすので、どこでも流れない）
// - 一覧のファイルがない（名前を変えた、消した、test/ の *.test.ts でない）か、timingTest と timingDescribe を使っていない（timing の組で、
//   ほかのテストまで流れる）
// - 一覧の形が違う（文字列の配列でない、重なりがある）
//
// Date.now() は偽の時計（vi.useFakeTimers、runWithFakeClock）の中では実の時間ではない。偽の時計の上の長さなど、
// 実の時間でない値を上限と比べる expect は、その行か 1 つ前の行に `check-timing-tests: 実の時間でない` を
// 書いて外す。
//
// CI は、pnpm と依存を入れる前にこれを動かす（docs/decisions/container.md の 12 の、検査の道具の
// 書き方にそろえる）。そのため、読み込むのは Node の組み込みだけにする。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LIST = "test/timing-tests.json";
const NOT_REAL_TIME_MARK = "check-timing-tests: 実の時間でない";
/** expect(…).matcher( の matcher。上限・下限・真偽の比べ方 */
const MATCHER =
  /\)\s*\.\s*(toBeLessThan|toBeLessThanOrEqual|toBeGreaterThan|toBeGreaterThanOrEqual|toBe|toBeTruthy)\s*\(/g;
/** 今の時刻だけを入れた名前（`t = Date.now();`） */
const NOW_NAME =
  /\b([A-Za-z_$][\w$]*)\s*(?::\s*number\s*)?=\s*(?:Date|performance)\.now\(\)\s*(?=[;,)\n])/g;
/** 名前に値を入れる形（`x = …`、`x += …`、`x: …`）と、配列に積む形（`x.push(…`）。値は行の終わりまで */
const ASSIGNMENTS = [
  /\b([A-Za-z_$][\w$]*)\s*(?:[-+*/]?=(?![=>])|:)([^;\n]*)/g,
  /\b([A-Za-z_$][\w$]*)\s*\.\s*push\s*\(([^\n]*)/g,
];
/** 正規表現のリテラルが始まりうる、直前の記号と語 */
const BEFORE_REGEX =
  /(?:[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|case|in|of|void|delete|throw|new|yield|await))$/;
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
 * コメントと、文字列（'、"、`）と正規表現のリテラルの中身を、同じ長さの空白に置き換える（改行と区切りの記号は
 * 残す）。括弧を数えるときに、中の括弧や引用符を数えないため。テンプレートの ${…} の中はコードとして読む
 * （入れ子のテンプレートも）
 */
export function blankCommentsAndStrings(text) {
  let out = "";
  // 読んでいる場所の入れ子。"code" の要素は ${ で開いた中の { の深さを持つ。いちばん外はコード
  const stack = [{ kind: "code", depth: 0 }];
  const blank = (from, to) => text.slice(from, to).replace(/[^\n]/g, " ");
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const top = stack[stack.length - 1];
    if (top.kind === "template") {
      if (char === "\\") {
        out += blank(i, i + 2);
        i += 1;
      } else if (char === "`") {
        out += char;
        stack.pop();
      } else if (char === "$" && text[i + 1] === "{") {
        out += "${";
        i += 1;
        stack.push({ kind: "code", depth: 0 });
      } else {
        out += char === "\n" ? "\n" : " ";
      }
    } else if (char === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? text.length : end;
      out += blank(i, stop);
      i = stop - 1;
    } else if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += blank(i, stop);
      i = stop - 1;
    } else if (char === "'" || char === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== char && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      out += `${char}${blank(i + 1, Math.min(j, text.length))}${text[j] === char ? char : ""}`;
      i = text[j] === char ? j : j - 1;
    } else if (char === "`") {
      out += char;
      stack.push({ kind: "template" });
    } else if (char === "{") {
      out += char;
      top.depth += 1;
    } else if (char === "}") {
      out += char;
      if (top.depth > 0) top.depth -= 1;
      else if (stack.length > 1) stack.pop();
    } else if (char === "/" && startsRegex(out)) {
      // 正規表現のリテラル。中身を空白にする（フラグはそのまま残る）
      let j = i + 1;
      let inClass = false;
      for (; j < text.length && text[j] !== "\n"; j += 1) {
        if (text[j] === "\\") j += 1;
        else if (text[j] === "[") inClass = true;
        else if (text[j] === "]") inClass = false;
        else if (text[j] === "/" && !inClass) break;
      }
      if (text[j] === "/") {
        out += `/${blank(i + 1, j)}/`;
        i = j;
      } else {
        out += char;
      }
    } else {
      out += char;
    }
  }
  return out;
}

/** ここまでのコード（コメントと文字列は空白にしたもの）のあとの / が、正規表現のリテラルの始まりか */
function startsRegex(code) {
  const before = code.trimEnd();
  if (before === "") return true;
  // a++ / 2、a-- / 2 は割り算
  if (/(?:\+\+|--)$/.test(before)) return false;
  // m.get(k)! / 2（TypeScript の null でない印）は割り算
  if (/[\w$)\]]!$/.test(before)) return false;
  return BEFORE_REGEX.test(before.slice(-20));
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

/** `(` の位置から、対になる `)` の位置を返す。見つからなければ -1 */
function closingParen(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === "(") depth += 1;
    else if (code[i] === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const wordPattern = (names) =>
  names.size === 0
    ? null
    : new RegExp(
        `(?<![\\w$])(?<!(?<!\\.)\\.)(?:${[...names].map((name) => name.replaceAll("$", "\\$")).join("|")})(?![\\w$])`,
      );

/**
 * 経過を測る式と、経過を入れた名前を返す。経過は、時刻（Date.now()、performance.now()、それだけを入れた名前）から
 * 時刻を引いた値（`Date.now() - started`）。時刻から決まった長さを引いた値（`Date.now() - 60_000`）は、過去の
 * 時刻で経過ではない。経過を含む値を入れた名前も経過とする（決まるまで繰り返す）
 */
export function elapsedOf(code) {
  const nowNames = new Set([...code.matchAll(NOW_NAME)].map((match) => match[1]));
  const nowWords = wordPattern(nowNames);
  const time = `(?:\\b(?:Date|performance)\\.now\\(\\)${nowWords ? `|${nowWords.source}` : ""})`;
  const subtraction = new RegExp(`${time}\\s*-(?![-=])\\s*${time}`);
  const assignments = ASSIGNMENTS.flatMap((pattern) =>
    [...code.matchAll(pattern)].map((match) => ({ name: match[1], value: match[2] })),
  );
  const elapsed = new Set();
  for (;;) {
    const words = wordPattern(elapsed);
    const before = elapsed.size;
    for (const { name, value } of assignments) {
      if (subtraction.test(value) || words?.test(value)) elapsed.add(name);
    }
    if (elapsed.size === before) {
      const names = wordPattern(elapsed);
      return (text) => subtraction.test(text) || (names?.test(text) ?? false);
    }
  }
}

/** 経過 < 上限、上限 > 経過 の形か（下限の 経過 > 下限 は外す） */
function boundsAbove(text, measured) {
  const compared = /^([^<>]*?)(<=?|(?<!=)>=?)([^<>]*)$/.exec(text);
  if (!compared) return false;
  const [, left, operator, right] = compared;
  return operator.startsWith("<") ? measured(left) : measured(right);
}

/** 実の時間を上限と比べる expect のうち、timing の組で流れないものの行と中身を返す */
export function findUnsortedTimingExpects(source) {
  const code = blankCommentsAndStrings(source);
  const lines = source.split("\n");
  const measured = elapsedOf(code);
  const found = [];
  for (const match of code.matchAll(MATCHER)) {
    const open = openingParen(code, match.index);
    if (open < 0 || !/\bexpect(?:\s*\.\s*soft)?\s*$/.test(code.slice(0, open))) continue;
    const actual = code.slice(open + 1, match.index);
    const matcherOpen = match.index + match[0].length - 1;
    const expected = code.slice(
      matcherOpen + 1,
      Math.max(matcherOpen + 1, closingParen(code, matcherOpen)),
    );
    const upperBound =
      // expect(経過).toBeLessThan(上限)
      (/^toBeLessThan/.test(match[1]) && measured(actual)) ||
      // expect(上限).toBeGreaterThan(経過)
      (/^toBeGreaterThan/.test(match[1]) && measured(expected) && !measured(actual)) ||
      // expect(経過 < 上限).toBe(true)
      ((match[1] === "toBeTruthy" || (match[1] === "toBe" && /^\s*true\s*$/.test(expected))) &&
        boundsAbove(actual, measured));
    if (!upperBound || insideTimingCall(code, open)) continue;
    const line = lineOf(code, open);
    const marked = [lines[line - 1], lines[line - 2]].some((text) =>
      text?.includes(NOT_REAL_TIME_MARK),
    );
    if (!marked) found.push({ line, expect: actual.trim().replace(/\s+/g, " ") });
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
  const files = testFiles(root);
  for (const file of list) {
    if (!files.includes(file))
      problems.push(`${LIST} の ${file} がない（test/ の *.test.ts のファイルを書く）`);
  }
  for (const file of files) {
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
        `${file}:${line} 実の時間を上限と比べている（expect(${expect})）。timingTest か timingDescribe の中に置き、ファイルを ${LIST} に足す（test/timing.ts）。実の時間でない（偽の時計の長さなど）なら、行に「${NOT_REAL_TIME_MARK}」と書く`,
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
