import { hasUnfinishedJob } from "../db/jobs";
import type { PageContentHooks } from "../fetcher/page-content";
import type { Platform } from "../platform";
import { enqueueArticleAnalyses } from "./article-analyses";
import { enqueueArticleLanguages } from "./article-languages";
import { enqueueArticleSearch } from "./article-search";
import { extractPageSlot } from "./job";
import { canStoreArticles, reportFeedBudgetIfReached } from "./storage";
import { enqueueDecideTranslations } from "./translations";

/*
 * 記事のページを抜いたあとに積む仕事と、抜く前に jobs の側で確かめること（fetcher/page-content.ts の PageContentHooks）。
 * fetcher は jobs を読み込まない（biome.json の noRestrictedImports）ので、抜く処理を呼ぶ側（抜く仕事、読者が開いた
 * ときの REST API）が、ここで作ったものを渡す。
 *
 * - 抜いた本文の行を書いたら、言語の判定（docs/decisions/jobs.md の 13）、解析（article-analysis.md の 1）、検索の
 *   索引（article-search.md の 3。行を入れた文の中で索引の待ちに入っている）を積む。積めなければそれぞれの定期実行が拾う
 * - 抜けなかったと記録したら、ページの判定を待たずに訳すかどうかを決め（jobs.md の 13）、フィードの本文で解析する
 *   （article-analysis.md の 1）
 * - 行（抜いた本文、PDF）を書けなかったら、記事のフィードの予算に届いていれば構造化ログに出す（retention.md の 8）
 */
export function pageContentHooks(
  platform: Pick<Platform, "db" | "jobs" | "configValues" | "translator">,
): PageContentHooks {
  return {
    canStore: () => canStoreArticles(platform),
    hasUnfinishedInteractiveExtract: (articleId) =>
      hasUnfinishedJob(platform.db, extractPageSlot(articleId)),
    extracted: async (articleId) => {
      await enqueueArticleLanguages(platform, [articleId]);
      await enqueueArticleAnalyses(platform, [articleId]);
      await enqueueArticleSearch(platform);
    },
    failed: async (articleId) => {
      await enqueueDecideTranslations(platform, [articleId]);
      await enqueueArticleAnalyses(platform, [articleId]);
    },
    reportFeedBudget: (articleId, bytes) =>
      reportFeedBudgetIfReached(platform, { articleId }, bytes),
  };
}
