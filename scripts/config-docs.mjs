/**
 * 設定できる数の値の一覧（src/platform/config-values.ts）から、`.env.example` の数の値の節と、
 * セルフホストの手引き（docs/self-hosting.md）の数の値の表を作る（docs/decisions/container.md の 11、12）。
 *
 *   node scripts/config-docs.mjs          書き直す
 *   node scripts/config-docs.mjs --check  食い違いがあれば、ファイルの名前を出して 1 で終わる（CI）
 *
 * Markdown だけの PR でも動かすので、依存を読み込まず、Node だけで動かす。一覧のファイルは、Node の
 * 型の取り除き（type stripping）でそのまま読む。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CONFIG_VALUES } from "../src/platform/config-values.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

// 一覧のファイルは、ほかのモジュールを読み込まない（型だけの読み込みも含む。container.md の 12）。
// 値の読み込みは、依存のない CI で上の import が落ちて分かる。型だけの読み込みは消えて動いてしまうので、
// ここで確かめる
const LIST_FILE = "src/platform/config-values.ts";
if (/^\s*(import\b|export\b[^;]*\bfrom\b)/m.test(readFileSync(root + LIST_FILE, "utf8"))) {
  console.error(`${LIST_FILE} は、ほかのモジュールを読み込まない（import type も使わない）`);
  process.exit(1);
}

/** 単位の書き方 */
const UNITS = {
  minutes: { label: "分", table: "分" },
  days: { label: "日", table: "日" },
  mib: { label: "MiB", table: "MiB" },
  chars: { label: "文字", table: "文字" },
};

const definitions = Object.values(CONFIG_VALUES);

/** 範囲（と刻み）の書き方 */
function range(definition) {
  const step = definition.step === undefined ? "" : `の ${definition.step} の倍数`;
  return `${definition.min}〜${definition.max}${step}`;
}

const ENV_START =
  "# --- 数の値（ここから）。src/platform/config-values.ts から `node scripts/config-docs.mjs` で作る。手で直さない ---";
const ENV_END = "# --- 数の値（ここまで） ---";

function envSection() {
  const lines = [
    ENV_START,
    "# どれも整数で書く。空なら既定で動く。形が正しくないか範囲の外なら、エラーをログに出して起動を止める",
    "# （docs/decisions/container.md の 11）",
  ];
  for (const definition of definitions) {
    const unit = UNITS[definition.unit].label;
    lines.push(
      "#",
      `# ${definition.summary}（${unit}）。${range(definition)} の整数で、既定は ${definition.default}`,
      `# 既定の理由：${definition.reason}`,
      `# 変えるとき：${definition.whenToChange}`,
      `${definition.env}=`,
    );
  }
  lines.push(ENV_END);
  return lines.join("\n");
}

const DOC_START =
  "<!-- 数の値の表（ここから）。src/platform/config-values.ts から `node scripts/config-docs.mjs` で作る。手で直さない -->";
const DOC_END = "<!-- 数の値の表（ここまで） -->";

/** 表のセルの中で、表を壊す文字を逃がす */
function cell(text) {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function docSection() {
  const lines = [
    DOC_START,
    "| 名前 | 既定 | 範囲 | 中身 | 既定の理由と変えるとき |",
    "|---|---|---|---|---|",
  ];
  for (const definition of definitions) {
    const unit = UNITS[definition.unit].table;
    const decision = `[決定](decisions/${definition.decision.file})の ${definition.decision.item}`;
    lines.push(
      `| \`${definition.env}\` | ${definition.default} | ${range(definition)}（${unit}） | ${cell(definition.summary)}。${decision} | ${cell(definition.reason)}。${cell(definition.whenToChange)} |`,
    );
  }
  lines.push(DOC_END);
  return lines.join("\n");
}

/** 印のあいだを作り直す。印がなければ誤り */
function replaceBetween(text, start, end, section, file) {
  const from = text.indexOf(start);
  const to = text.indexOf(end);
  if (from < 0 || to < 0 || to < from) {
    throw new Error(`${file}: 数の値の印（${start} と ${end}）が見つからない`);
  }
  return text.slice(0, from) + section + text.slice(to + end.length);
}

const targets = [
  { file: ".env.example", start: ENV_START, end: ENV_END, section: envSection() },
  { file: "docs/self-hosting.md", start: DOC_START, end: DOC_END, section: docSection() },
];

const check = process.argv.includes("--check");
const stale = [];
for (const target of targets) {
  const path = root + target.file;
  const current = readFileSync(path, "utf8");
  const next = replaceBetween(current, target.start, target.end, target.section, target.file);
  if (next === current) continue;
  if (check) stale.push(target.file);
  else writeFileSync(path, next);
}
if (stale.length > 0) {
  console.error(
    `設定できる値の一覧と合っていない: ${stale.join(", ")}。node scripts/config-docs.mjs を実行してコミットする`,
  );
  process.exitCode = 1;
} else if (check) {
  console.log(`設定できる値の一覧と、${targets.map((t) => t.file).join(" と ")} が合っている`);
}
