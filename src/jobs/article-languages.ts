import { eq } from "drizzle-orm";
import {
  ARTICLE_LANGUAGE_BYTES,
  findPendingArticleLanguages,
  getArticleLanguage,
  type LanguageCursor,
  recordArticleLanguage,
} from "../db/article-languages";
import { recordBacklogProgress } from "../db/backlogs";
import { clearFeedBudgetDeferrals, feedBudgetFits } from "../db/feed-budget";
import { getPageContent } from "../db/page-contents";
import { articles } from "../db/schema";
import { configureStorage, readStorageUsage } from "../db/storage";
import { escapeHtml } from "../lib/html";
import type { Platform } from "../platform";
import { storageLimits } from "../platform/resolve-config-values";
import { deferForFeedBudget } from "./storage";
import { enqueueDecideTranslations } from "./translations";

/**
 * 記事の言語を判定して保存する（docs/decisions/article-language.md の 5）。articleIds を渡したら、
 * その記事の未処理の入力元だけ。残りは同じ記事の続きの仕事に引き継ぐ。容量が足りなければ続けない。記事のフィードの予算
 * （docs/decisions/retention.md の 8）で保存できなかった入力元は、その記事だけを後回しにして、残りの判定を続ける
 */
export async function detectArticleLanguages(
  platform: Pick<
    Platform,
    "db" | "content" | "jobs" | "languageDetection" | "configValues" | "translator"
  >,
  after?: LanguageCursor,
  articleIds?: readonly string[],
): Promise<void> {
  const detector = platform.languageDetection;
  // 1 つの仕事で判定する数（docs/decisions/jobs.md の 4）。残りは次の仕事に引き継ぐ
  const batchSize = platform.configValues.languageDetectionPerJobCount;
  await configureStorage(platform.db, storageLimits(platform.configValues));
  const pending = await findPendingArticleLanguages(
    platform.db,
    detector.pipelineRevision,
    batchSize + 1,
    after,
    articleIds,
  );
  let capacityBlocked = false;
  /** 判定を保存した記事（訳すかどうかを決める仕事を積む） */
  const stored: string[] = [];
  try {
    for (const { articleId, source } of pending.slice(0, batchSize)) {
      const current = await getArticleLanguage(platform.db, articleId, source);
      if (current && current.pipelineRevision >= detector.pipelineRevision) continue;
      let html: string | null;
      if (source === "page") {
        const page = await getPageContent(platform.db, articleId);
        html = page?.status === "extracted" ? page.html : null;
      } else {
        const article = await platform.db
          .select({
            title: articles.title,
            summary: articles.summary,
            contentKey: articles.contentKey,
          })
          .from(articles)
          .where(eq(articles.id, articleId))
          .get();
        if (!article) continue;
        if (source === "feed") {
          try {
            html =
              article.contentKey === null ? null : await platform.content.get(article.contentKey);
          } catch (error) {
            console.warn("could not read article language input", { articleId, source, error });
            await clearFeedBudgetDeferrals(platform.db, [articleId], `language:${source}`);
            continue;
          }
        } else {
          html = `<p>${escapeHtml(article.title ?? "")} ${escapeHtml(article.summary ?? "")}</p>`;
        }
      }
      // 本文の置き場が一時的に読めない場合、空の入力として判定済みにしない。
      // 予算ではない理由で止まった入力元は、印を外して遅れに数える
      if (html === null) {
        await clearFeedBudgetDeferrals(platform.db, [articleId], `language:${source}`);
        continue;
      }
      let result: Awaited<ReturnType<typeof detector.detect>>;
      try {
        result = await detector.detect(html);
      } catch (error) {
        console.warn("could not detect article language", { articleId, source, error });
        await clearFeedBudgetDeferrals(platform.db, [articleId], `language:${source}`);
        continue;
      }
      const saved = await recordArticleLanguage(platform.db, {
        ...result,
        articleId,
        source,
        detector: detector.detector,
        pipelineRevision: detector.pipelineRevision,
        status:
          source === "metadata" && result.status === "detected" ? "provisional" : result.status,
      });
      const kind = `language:${source}` as const;
      if (saved) {
        stored.push(articleId);
        await clearFeedBudgetDeferrals(platform.db, [articleId], kind);
      } else {
        const usage = await readStorageUsage(platform.db);
        if (usage.bytes + ARTICLE_LANGUAGE_BYTES > usage.limitBytes) {
          // 全体の上限で書けない待ちは、予算の印を外して遅れに数える（docs/decisions/system-status.md の 2）
          await clearFeedBudgetDeferrals(platform.db, [articleId], kind);
          capacityBlocked = true;
          break;
        }
        if (!(await feedBudgetFits(platform.db, articleId, ARTICLE_LANGUAGE_BYTES))) {
          await deferForFeedBudget(platform, { articleId, kind });
        }
      }
    }
  } finally {
    // 判定を保存した記事があれば、言語判定が進んだと記録する（docs/decisions/system-status.md の 2）。
    // 途中で落ちても、それまでに保存した分を記録する
    if (stored.length > 0) await recordBacklogProgress(platform.db, "article-language");
    // 保存した記事について、訳すかどうかを決める仕事を積む（docs/decisions/jobs.md の 13）。途中で
    // 落ちても、それまでに保存した記事の分は積む（やり直しでは、保存した記事を拾わないため）
    await enqueueDecideTranslations(platform, stored);
  }
  // 読めない本文が先頭にたまっても、カーソルを進めてほかの記事を処理する。
  // 容量不足では連続投入せず、定期実行で先頭から拾い直す。
  const last = pending[batchSize - 1];
  if (!capacityBlocked && last && pending.length > batchSize) {
    await platform.jobs.enqueue([
      {
        type: "detect-article-languages",
        after: last,
        ...(articleIds !== undefined && { articleIds: [...articleIds] }),
      },
    ]);
  }
}

/**
 * 記事の言語の判定を、その記事について積む（取り込んだとき、ページを抜き終えたとき。
 * docs/decisions/jobs.md の 13）。platform.configValues.languageDetectionPerJobCount 件ずつの仕事に分ける。積めなくても
 * 呼んだ側の処理は失敗にしない（裏の仕事の区切りの定期実行が拾う）
 */
export async function enqueueArticleLanguages(
  platform: Pick<Platform, "jobs" | "configValues">,
  articleIds: readonly string[],
): Promise<void> {
  const jobs = [];
  for (let i = 0; i < articleIds.length; i += platform.configValues.languageDetectionPerJobCount) {
    jobs.push({
      type: "detect-article-languages" as const,
      articleIds: articleIds.slice(i, i + platform.configValues.languageDetectionPerJobCount),
    });
  }
  if (jobs.length === 0) return;
  try {
    await platform.jobs.enqueue(jobs);
  } catch (error) {
    console.warn("could not enqueue article language detection; retrying at the next schedule", {
      error,
    });
  }
}
