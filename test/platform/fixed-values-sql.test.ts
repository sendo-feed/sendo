import { describe, expect, it } from "vitest";
import { FIXED_VALUES } from "../../src/platform/config-values";
import { testDb } from "../db";

/**
 * 決定に書いた固定の値のうち、マイグレーションのトリガーに書いたものが、一覧の値と同じか
 * （docs/decisions/container.md の 11）。生成したマイグレーションは書き換えないので、片方だけを
 * 変えると、ここで落ちる。マイグレーションを当てたあとの DB のトリガーを読む
 */
const storage = (table: string, kinds: readonly string[]) =>
  kinds.map((kind) => `${table}_storage_${kind}`);
const ALL = ["admission", "delete", "insert", "update"] as const;
const ROWS = ["admission", "delete", "insert"] as const;

/** 1 行の見積もりと、その値を書いたトリガー（行を足す・消す・変える、上限を確かめる、予約する） */
const ROW_ESTIMATES = {
  articleRowBytes: storage("articles", ALL),
  inboxRowBytes: [
    ...storage("user_articles", ALL),
    // 記事を入れるときに、配る先の受信箱の分を上限で確かめ、予約する
    "articles_storage_admission",
    "articles_reserve_delivery",
  ],
  removalRowBytes: storage("user_article_removals", ["delete", "insert", "update"]),
  extractionRowBytes: storage("page_contents", ALL),
  contentRowBytes: storage("content_sizes", ALL),
  candidateRowBytes: storage("article_candidates", ROWS),
  feedCategoryRowBytes: storage("article_categories", ROWS),
  analysisRowBytes: storage("article_analyses", ROWS),
  articleLanguageRowBytes: storage("article_languages", ROWS),
  articleTranslationRowBytes: storage("article_translations", ROWS),
  articleTagRowBytes: storage("article_tags", ["delete", "insert"]),
  tagSimilarityRowBytes: storage("tag_similarities", ROWS),
  pageArticleCandidateRowBytes: storage("page_article_queue", ROWS),
  sitemapSeenRowBytes: storage("sitemap_seen", ROWS),
} as const satisfies Partial<Record<keyof typeof FIXED_VALUES, readonly string[]>>;

async function trigger(name: string) {
  return await testDb
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
    .bind(name)
    .first<string>("sql");
}

describe("トリガーに書いた固定の値（docs/decisions/retention.md の 2）", () => {
  it.each(Object.entries(ROW_ESTIMATES))(
    "%s は、%s のトリガーの見積もりと同じ",
    async (name, names) => {
      const value = FIXED_VALUES[name as keyof typeof ROW_ESTIMATES].value;
      for (const triggerName of names) {
        const sql = await trigger(triggerName);
        expect(sql, `${triggerName} がない`).not.toBeNull();
        expect(sql, triggerName).toMatch(new RegExp(`(?<![0-9.])${value}(?![0-9.])`));
        if (triggerName.endsWith("_insert") || triggerName.endsWith("_delete")) {
          // 行を足す・消すトリガーでは、使用量に足す・引く式の始めの数として書いてある。書き方は
          // マイグレーションごとに違う（bytes + (512 + ...)、bytes + (-(512))、`bytes` - 128 ...）
          expect(sql, triggerName).toMatch(new RegExp(`bytes\`?\\s*[+-][\\s(-]*${value}\\b`));
        }
      }
    },
  );
});
