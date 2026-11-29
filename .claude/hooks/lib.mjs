// Claude Code の hooks が共通で使うもの。hook は標準入力に JSON を受け取る
// （https://docs.claude.com/en/docs/claude-code/hooks ）
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

export function readInput() {
  return JSON.parse(readFileSync(0, "utf8"));
}

function isSendoRoot(directory) {
  try {
    return JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).name === "sendo";
  } catch {
    // 編集の途中で package.json が壊れていても、hook を止めない（壊れた package.json 自身の
    // Biome のエラーも返したいため）。sendo の直下にあるファイルで見分ける
    return existsSync(join(directory, "AGENTS.md")) && existsSync(join(directory, "biome.json"));
  }
}

// 編集したファイルを含む sendo のリポジトリの直下を探す。Claude Code が作る worktree
// （.claude/worktrees/ の下）で編集したときも、その worktree の直下を返す。
// 隣の sendo-reader のような、ほかのリポジトリのファイルでは undefined。
// いちばん近い package.json で探すのを止めるので、直下より下に package.json を置くと、その下は対象外になる
export function findRoot(filePath) {
  let directory = dirname(filePath);
  for (;;) {
    if (existsSync(join(directory, "package.json"))) {
      return isSendoRoot(directory) ? directory : undefined;
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

// 編集したファイルを、リポジトリの直下からの「/」区切りのパスにする。リポジトリの外なら undefined
export function locate(input) {
  const filePath = input.tool_input?.file_path;
  if (typeof filePath !== "string") return undefined;
  const root = findRoot(filePath);
  if (root === undefined) return undefined;
  const path = relative(root, filePath).split(sep).join("/");
  if (path.startsWith("../")) return undefined;
  return { root, filePath, path };
}
