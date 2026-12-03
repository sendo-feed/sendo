import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FIXED_VALUES } from "../../src/platform/config-values";

/**
 * 決定に書いた固定の値のうち、Rust（crates/）が持つものが、一覧の値と同じか
 * （docs/decisions/container.md の 11）。Rust は一覧を読めないので、片方だけを変えるとここで落ちる
 */
type FixedName = keyof typeof FIXED_VALUES;

/** 一覧の名前、crates/ からのファイル、定数の名前。定数は整数か小数の掛け算（`200 * 1024 * 1024`）で書く */
const RUST_CONSTANTS = [
  // 記事の解析（docs/decisions/article-analysis.md の 7〜10）
  ["candidatesPerArticleCount", "analysis/src/candidates.rs", "MAX_CANDIDATES"],
  ["feedCategoriesCount", "analysis/src/candidates.rs", "MAX_CATEGORIES"],
  ["candidateLowestChars", "analysis/src/candidates.rs", "MIN_CHARS"],
  ["candidateHighestChars", "analysis/src/candidates.rs", "MAX_CHARS"],
  ["candidateBodyChars", "analysis/src/candidates.rs", "BODY_CHARS"],
  ["candidatePhraseWordsCount", "analysis/src/candidates.rs", "MAX_PHRASE_WORDS"],
  ["embeddingInputChars", "analysis/src/embed.rs", "INPUT_CHARS"],
  ["embeddingInputTokensCount", "analysis/src/embed.rs", "MAX_TOKENS"],
  // 記事の言語判定（docs/decisions/article-language.md の 2、3）
  ["languageSampleChars", "language/src/lib.rs", "SAMPLE_CHARS"],
  ["languageLowestChars", "language/src/lib.rs", "MIN_LETTERS"],
  ["languageKanaLowestChars", "language/src/lib.rs", "MIN_KANA"],
  ["languageLowestScore", "language/src/lib.rs", "MIN_SCORE"],
  ["languageLowestScoreGap", "language/src/lib.rs", "MIN_MARGIN"],
  // 記事の本文（docs/decisions/content.md の 19〜21）
  ["srcsetHighestWidthPixels", "extract/src/normalize.rs", "MAX_SRCSET_WIDTH"],
  ["srcsetHighestDensity", "extract/src/normalize.rs", "MAX_SRCSET_DENSITY"],
  ["teaserGrowthFactor", "extract/src/blocks.rs", "TEASER_GROWTH_FACTOR"],
  ["pageImageLinksCount", "extract/src/media.rs", "MAX_IMAGE_LINKS"],
  ["pageLinkHtmlCandidatesCount", "extract/src/media.rs", "MAX_HTML_CANDIDATES"],
  ["pageImageLowestWidthPixels", "extract/src/media.rs", "MIN_WIDTH"],
  ["pageImageLowestHeightPixels", "extract/src/media.rs", "MIN_HEIGHT"],
  ["imageDecodeSidePixels", "extract/src/media.rs", "MAX_IMAGE_SIDE"],
  ["imageDecodePixelsCount", "extract/src/media.rs", "MAX_IMAGE_PIXELS"],
  ["imageDecodeBytes", "extract/src/media.rs", "MAX_DECODE_BYTES"],
  ["leadParagraphLowestChars", "extract/src/media.rs", "LEAD_PARAGRAPH_CHARS"],
  ["leadImagesCount", "extract/src/media.rs", "MAX_LEAD_IMAGES"],
  ["leadComparedImagesCount", "extract/src/media.rs", "MAX_LATER_IMAGES"],
  // 記事の一覧のページから記事を見つける（docs/decisions/page-feed-discovery.md の 3）
  ["pageFeedCardsCount", "page-feed/src/lib.rs", "MAX_CARDS"],
  ["pageFeedHeadingCardsCount", "page-feed/src/lib.rs", "MIN_HEADING_CARDS"],
  ["pageFeedLinkTextChars", "page-feed/src/lib.rs", "MIN_LINK_TEXT_CHARS"],
  ["pageFeedCategoryCardsCount", "page-feed/src/lib.rs", "CATEGORY_CARDS"],
  // サイトマップから記事を見つける（docs/decisions/page-feed-sitemaps.md の 4）
  ["sitemapLocsPerFileCount", "page-feed/src/sitemap.rs", "MAX_LOCS"],
] as const satisfies ReadonlyArray<readonly [FixedName, string, string]>;

function rustConstant(file: string, constant: string): number {
  const source = readFileSync(new URL(`../../crates/${file}`, import.meta.url), "utf8");
  const match = new RegExp(`const ${constant}: [a-z0-9]+ = ([0-9_.* ]+);`).exec(source);
  if (!match?.[1]) throw new Error(`${file} に ${constant} がない`);
  return match[1]
    .split("*")
    .map((factor) => Number(factor.trim().replaceAll("_", "")))
    .reduce((product, factor) => product * factor, 1);
}

describe("Rust が持つ固定の値", () => {
  it.each(RUST_CONSTANTS)("%s は、crates/%s の %s と同じ", (name, file, constant) => {
    expect(rustConstant(file, constant)).toBe(FIXED_VALUES[name].value);
  });

  it("拡大版として採る面積の倍率（pageImageAreaFactor）は、crates/extract/src/media.rs の分数と同じ", () => {
    const numerator = rustConstant("extract/src/media.rs", "AREA_FACTOR_NUMERATOR");
    const denominator = rustConstant("extract/src/media.rs", "AREA_FACTOR_DENOMINATOR");
    expect(numerator / denominator).toBe(FIXED_VALUES.pageImageAreaFactor.value);
  });

  it("帯を除いた大きさの下限（letterboxLowestRatio）は、crates/extract/src/media.rs の割る数の逆数と同じ", () => {
    const divisor = rustConstant("extract/src/media.rs", "LETTERBOX_DIVISOR");
    expect(1 / divisor).toBe(FIXED_VALUES.letterboxLowestRatio.value);
  });
});
