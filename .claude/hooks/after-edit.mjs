// PostToolUse（Edit / Write）：編集したファイルをその場で整形し、lint のエラーを返す。
// 編集したファイルによっては、ほかに直すところを伝える
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { locate, readInput } from "./lib.mjs";

const location = locate(readInput());
if (location === undefined) process.exit(0);
const { root, filePath, path } = location;

const errors = [];
const notes = [];

// Biome：整形と、安全な直しだけを当てる（使っていない import を消すような unsafe な直しは当てない）。
// エラーだけを返す。編集の途中で出る警告（使っていない変数など）は返さない。
// src/ での node:* と process の禁止も Biome の規則なので、緩衝層の破れもここで分かる
const biomeExtensions = new Set([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json", ".jsonc"]);
if (biomeExtensions.has(extname(path))) {
  const biome = [root, process.env.CLAUDE_PROJECT_DIR]
    .filter(Boolean)
    .map((directory) => join(directory, "node_modules/.bin/biome"))
    .find((candidate) => existsSync(candidate));
  if (biome) {
    const result = spawnSync(
      biome,
      [
        "check",
        "--write",
        "--no-errors-on-unmatched",
        "--files-ignore-unknown=true",
        "--diagnostic-level=error",
        "--colors=off",
        path,
      ],
      { cwd: root, encoding: "utf8" },
    );
    if (result.status !== 0) {
      errors.push(`Biome のエラー（${path}）:\n${result.stdout}${result.stderr}`.trimEnd());
    }
  }
}

// rustfmt：cargo fmt と同じ版（rust-toolchain.toml）と edition で整形する
if (extname(path) === ".rs") {
  const edition = /^edition\s*=\s*"(\d+)"/m.exec(readFileSync(join(root, "Cargo.toml"), "utf8"));
  const result = spawnSync("rustfmt", ["--edition", edition?.[1] ?? "2024", filePath], {
    cwd: root,
    encoding: "utf8",
  });
  if (result.error === undefined && result.status !== 0) {
    errors.push(`rustfmt のエラー（${path}）:\n${result.stdout}${result.stderr}`.trimEnd());
  }
}

// 外から呼ばれるパスは、sendo-reader のコンテナが一覧のパスだけを中継する（AGENTS.md の「守る規約」）
if (path === "src/app.ts") {
  notes.push(
    "src/app.ts を変えた。外から呼ばれるパスを足したり変えたりしたなら、sendo-reader の apps/web/sendo-paths.ts も直す（別のリポジトリなので、この PR の CI では検査されない）",
  );
}

if (errors.length > 0) {
  process.stderr.write([...errors, ...notes].join("\n\n"));
  process.exit(2);
}
if (notes.length > 0) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: notes.join("\n") },
    }),
  );
}
