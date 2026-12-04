// AGENTS.md が地図と規約のままか（膨らんでいないか）を確かめる。
//
//   node scripts/check-agents.mjs
//
// 確かめるのは次の 3 つ。
// - AGENTS.md の全体の大きさが、上限（MAX_TOTAL_BYTES）以下か
// - 「## ディレクトリ」の節の 1 項目の大きさが、上限（MAX_ITEM_BYTES）以下か。1 項目は、入れ子も含む 1 つの
//   「- 」の行と、そのあとの続きの行（空行か次の「- 」の行の手前まで）。大きさは、行の中身を改行でつないだ
//   バイト数（最後の改行は数えない）。決定が AGENTS.md に書くと決めた文の項目は、印のコメント
//   「<!-- 決定で決めた文：docs/decisions/<ファイル>.md の <番号> -->」を付けて、この上限から外す
//   （全体の上限には数える）。印の参照が引けるかは scripts/check-decision-refs.mjs が確かめる
// - 「## ディレクトリ」の節がバッククォートで挙げるパスのうち、PATH_PREFIXES のどれかから始まるものが、
//   git の追っているファイルかディレクトリとして実在するか
//
// CI は Markdown だけの PR でも、pnpm と依存を入れる前にこれを動かす（docs/decisions/container.md の 12）。
// そのため、読み込むのは Node の組み込みだけにし、外のコマンドは git だけを使う。
//
// 上限を上げるときは、PR の説明に理由を書く（AGENTS.md の「AGENTS.md に書くもの」）。
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_TOTAL_BYTES = 20_000;
const MAX_ITEM_BYTES = 400;
const PATH_PREFIXES = [
  ".claude/",
  ".github/",
  "crates/",
  "docs/",
  "migrations/",
  "models/",
  "scripts/",
  "spec/",
  "src/",
  "test/",
];
const SECTION = "## ディレクトリ";
const marker = /<!-- 決定で決めた文：docs\/decisions\/[A-Za-z0-9_-]+\.md の \d+ -->/;

function parseArgs(argv) {
  const options = { root: fileURLToPath(new URL("../", import.meta.url)) };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root") options.root = resolve(argv[++i] ?? "");
    else throw new Error(`知らない引数: ${argv[i]}`);
  }
  return options;
}

// git が追っているファイルと、その親のディレクトリ（末尾に「/」）の集まり
function trackedPaths(root) {
  const output = execFileSync("git", ["-c", "core.quotePath=false", "ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const paths = new Set();
  for (const file of output.split("\0")) {
    if (!file) continue;
    paths.add(file);
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i += 1) paths.add(`${parts.slice(0, i).join("/")}/`);
  }
  return paths;
}

// 「## ディレクトリ」の節の行を、ファイルの中の行番号（1 から）と一緒に返す
function sectionLines(lines) {
  const start = lines.findIndex((line) => line.trimEnd() === SECTION);
  if (start === -1) return null;
  const result = [];
  for (let i = start + 1; i < lines.length && !/^#{1,2} /.test(lines[i]); i += 1) {
    result.push({ number: i + 1, text: lines[i] });
  }
  return result;
}

// 節の行を項目に分ける
function items(lines) {
  const result = [];
  let current = null;
  for (const line of lines) {
    if (/^\s*- /.test(line.text)) {
      current = { number: line.number, lines: [line.text] };
      result.push(current);
    } else if (line.text.trim() === "") {
      current = null;
    } else if (current !== null) {
      current.lines.push(line.text);
    }
  }
  return result;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const file = "AGENTS.md";
  const content = readFileSync(join(options.root, file));
  const errors = [];

  if (content.length > MAX_TOTAL_BYTES) {
    errors.push(
      `${file}: 全体が ${content.length} バイトで、上限の ${MAX_TOTAL_BYTES} バイトを超える`,
    );
  }

  const lines = content.toString("utf8").split("\n");
  const section = sectionLines(lines);
  if (section === null) {
    errors.push(`${file}: 「${SECTION}」の節がない`);
  } else {
    for (const item of items(section)) {
      const text = item.lines.join("\n");
      const bytes = Buffer.byteLength(text);
      if (bytes > MAX_ITEM_BYTES && !marker.test(text)) {
        errors.push(
          `${file}:${item.number}: 項目が ${bytes} バイトで、上限の ${MAX_ITEM_BYTES} バイトを超える（${item.lines[0].trim().slice(0, 60)}）`,
        );
      }
    }

    const paths = trackedPaths(options.root);
    for (const line of section) {
      for (const [, path] of line.text.matchAll(/`([^`\s]+)`/g)) {
        if (!PATH_PREFIXES.some((prefix) => path.startsWith(prefix))) continue;
        if (!paths.has(path) && !paths.has(`${path}/`))
          errors.push(
            `${file}:${line.number}: ${path} がない（git が追うファイルかディレクトリにない）`,
          );
      }
    }
  }

  if (errors.length > 0) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  } else {
    console.log(`${file} を確認した（${content.length} バイト）`);
  }
}

main();
