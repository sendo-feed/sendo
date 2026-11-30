import { describe, expect, it } from "vitest";
import { FIXED_VALUES } from "../../src/platform/config-values";
import { testDb } from "../db";

/**
 * 決定に書いた固定の値のうち、マイグレーションのトリガーに書いたものが、一覧の値と同じか
 * （docs/decisions/container.md の 11）。生成したマイグレーションは書き換えないので、片方だけを
 * 変えると、ここで落ちる。マイグレーションを当てたあとの DB のトリガーを読む
 */
const ROW_ESTIMATES = {
  articleRowBytes: "articles",
  inboxRowBytes: "user_articles",
  removalRowBytes: "user_article_removals",
  extractionRowBytes: "page_contents",
  contentRowBytes: "content_sizes",
  candidateRowBytes: "article_candidates",
  feedCategoryRowBytes: "article_categories",
  analysisRowBytes: "article_analyses",
  articleLanguageRowBytes: "article_languages",
  articleTranslationRowBytes: "article_translations",
  articleTagRowBytes: "article_tags",
  tagSimilarityRowBytes: "tag_similarities",
} as const satisfies Partial<Record<keyof typeof FIXED_VALUES, string>>;

/** 行を足す・消すときに使用量を動かすトリガー */
async function storageTriggers(table: string) {
  const { results } = await testDb
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN (?, ?) ORDER BY name",
    )
    .bind(`${table}_storage_delete`, `${table}_storage_insert`)
    .all<{ name: string; sql: string }>();
  return results;
}

describe("トリガーに書いた固定の値（docs/decisions/retention.md の 2）", () => {
  it.each(Object.entries(ROW_ESTIMATES))("%s は、%s の行の見積もりと同じ", async (name, table) => {
    const value = FIXED_VALUES[name as keyof typeof ROW_ESTIMATES].value;
    const triggers = await storageTriggers(table);
    expect(triggers.map((trigger) => trigger.name)).toEqual([
      `${table}_storage_delete`,
      `${table}_storage_insert`,
    ]);
    for (const trigger of triggers) {
      // 見積もりは、使用量に足す・引く式の始めの数として書いてある。書き方はマイグレーションごとに違う
      // （bytes + (512 + ...)、bytes + (-(512))、`bytes` - 128 ...）
      expect(trigger.sql, trigger.name).toMatch(new RegExp(`bytes\`?\\s*[+-][\\s(-]*${value}\\b`));
    }
  });
});
