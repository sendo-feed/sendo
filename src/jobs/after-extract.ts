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
 * 抜いた結果の行を書いたあとに積む仕事は enqueueAfterPageContent だけに書く。抜く仕事と開いたときの抜き取り（下の
 * フック）も、一覧のページの記事を入れた回（after-ingest.ts の page-article）も、ここを呼ぶ。抜いたあとの仕事を
 * 足すときは、ここだけを直す。抜く仕事と一覧のページの記事でそろうことは、test/jobs/after-ingest.test.ts の入口の
 * 一覧で確かめる（開いたときの抜き取りは、抜く仕事と同じフックを通る）。
 *
 * - 抜いた本文の行を書いたら、言語の判定（docs/decisions/jobs.md の 13）、解析（article-analysis.md の 1）、検索の
 *   索引（article-search.md の 3。行を入れた文の中で索引の待ちに入っている）を、この順に積む。積めなければそれぞれの
 *   定期実行が拾う
 * - 抜けなかったと記録したら、ページの判定を待たずに訳すかどうかを決め（jobs.md の 13）、フィードの本文で解析する
 *   （article-analysis.md の 1）。この順に積む。言語の判定と索引は、記事の行を入れたときに積んであるので積まない
 * - 行（抜いた本文、PDF）を書けなかったら、記事のフィードの予算に届いていれば構造化ログに出す（retention.md の 8）
 */

/** 抜いた結果の行（抜けた ／ 抜けなかった）を書いたあとの仕事を積む */
export async function enqueueAfterPageContent(
  platform: Pick<Platform, "db" | "jobs" | "configValues" | "translator">,
  articleId: string,
  status: "extracted" | "failed",
): Promise<void> {
  if (status === "extracted") {
    await enqueueArticleLanguages(platform, [articleId]);
    await enqueueArticleAnalyses(platform, [articleId]);
    await enqueueArticleSearch(platform);
  } else {
    await enqueueDecideTranslations(platform, [articleId]);
    await enqueueArticleAnalyses(platform, [articleId]);
  }
}

export function pageContentHooks(
  platform: Pick<Platform, "db" | "jobs" | "configValues" | "translator">,
): PageContentHooks {
  return {
    canStore: () => canStoreArticles(platform),
    hasUnfinishedInteractiveExtract: (articleId) =>
      hasUnfinishedJob(platform.db, extractPageSlot(articleId)),
    extracted: (articleId) => enqueueAfterPageContent(platform, articleId, "extracted"),
    failed: (articleId) => enqueueAfterPageContent(platform, articleId, "failed"),
    reportFeedBudget: (articleId, bytes) =>
      reportFeedBudgetIfReached(platform, { articleId }, bytes),
  };
}
