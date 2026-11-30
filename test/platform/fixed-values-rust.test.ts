import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FIXED_VALUES } from "../../src/platform/config-values";

/**
 * 決定に書いた固定の値のうち、Rust（crates/analysis）が持つものが、一覧の値と同じか
 * （docs/decisions/container.md の 11）。Rust は一覧を読めないので、片方だけを変えるとここで落ちる
 */
const RUST_CONSTANTS = [
  ["candidatesPerArticleCount", "candidates.rs", "MAX_CANDIDATES"],
  ["feedCategoriesCount", "candidates.rs", "MAX_CATEGORIES"],
  ["candidateLowestChars", "candidates.rs", "MIN_CHARS"],
  ["candidateHighestChars", "candidates.rs", "MAX_CHARS"],
  ["embeddingInputChars", "embed.rs", "INPUT_CHARS"],
  ["embeddingInputTokensCount", "embed.rs", "MAX_TOKENS"],
] as const satisfies ReadonlyArray<readonly [keyof typeof FIXED_VALUES, string, string]>;

describe("Rust が持つ固定の値（docs/decisions/article-analysis.md の 7〜10）", () => {
  it.each(RUST_CONSTANTS)("%s は、crates/analysis/src/%s の %s と同じ", (name, file, constant) => {
    const source = readFileSync(
      new URL(`../../crates/analysis/src/${file}`, import.meta.url),
      "utf8",
    );
    const match = new RegExp(`const ${constant}: usize = ([0-9_]+);`).exec(source);
    expect(match, `${file} に ${constant} がない`).not.toBeNull();
    expect(Number(match?.[1]?.replaceAll("_", ""))).toBe(FIXED_VALUES[name].value);
  });
});
