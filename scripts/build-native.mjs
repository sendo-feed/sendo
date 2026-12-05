#!/usr/bin/env node
/**
 * Rust の処理（crates/node）をビルドし、Node から読み込めるネイティブのモジュール
 * （native/sendo.node）にする（docs/decisions/tech-stack.md の 5）。PDF の文字を抜く実行ファイル
 * （crates/pdf-text。抜くたびに子のプロセスとして起こす。docs/decisions/content.md の 31）も一緒にビルドし、
 * native/sendo-pdf-text に置く。Sendo は、モジュールと同じディレクトリから実行ファイルを起こす。Sendo と、
 * そのテストで使う。
 *
 *   pnpm build:native [--target <Rust のターゲット>]
 *
 * --target を付けると、そのターゲット向けにクロスコンパイルする（イメージのビルドで、arm64 向けに使う）。
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { target: { type: "string" } } });
const root = path.resolve(import.meta.dirname, "..");
const targetArgs = values.target ? ["--target", values.target] : [];

execFileSync(
  "cargo",
  ["build", "--release", "--locked", "-p", "sendo-node", "-p", "sendo-pdf-text", ...targetArgs],
  {
    cwd: root,
    stdio: "inherit",
  },
);

// cargo が作るライブラリの名前は、OS ごとに違う
const library =
  process.platform === "win32"
    ? "sendo_node.dll"
    : process.platform === "darwin"
      ? "libsendo_node.dylib"
      : "libsendo_node.so";
const built = path.join(root, "target", values.target ?? "", "release", library);
const output = path.join(root, "native", "sendo.node");
mkdirSync(path.dirname(output), { recursive: true });
copyFileSync(built, output);
console.log(`built ${path.relative(root, output)}`);

const executable = process.platform === "win32" ? "sendo-pdf-text.exe" : "sendo-pdf-text";
const builtExecutable = path.join(root, "target", values.target ?? "", "release", executable);
const outputExecutable = path.join(root, "native", "sendo-pdf-text");
copyFileSync(builtExecutable, outputExecutable);
console.log(`built ${path.relative(root, outputExecutable)}`);
