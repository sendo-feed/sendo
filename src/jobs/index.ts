/**
 * キューと定期実行で動く処理。仕事は SQLite の表（job_queue）に積み、同じプロセスで動かす
 * （src/platform/node/job-queue.ts、docs/decisions/jobs.md）。仕事は 1 つずつ積み、1 つずつ受け取る形で書く。
 * 1 つの仕事が扱う量には上限を置き、残りは次の仕事か定期実行に回す（docs/decisions/jobs.md の 4）。
 * 定期実行の中身は schedule.ts の runScheduled。
 *
 * 外へ取りにいく仕事は、仕事のもとのフィードを取得のもととして、fetch に印を付けて動かす（docs/decisions/fetch.md の
 * 3。fetcher/fetch-time-budget.ts）。仕事の中の取得は、どのホストへのものも、そのもとの時間の予算に数える。開いたときに
 * 積んだ抜く仕事（印の付いた extract-page）は、読者が開いたときの取得として、数えない
 */
import { eq } from "drizzle-orm";
import { articles } from "../db/schema";
import {
  type FetchTimeBudget,
  fetchTimeBudget,
  withFetchSource,
} from "../fetcher/fetch-time-budget";
import { extractPageContentOnce } from "../fetcher/page-content";
import type { Platform } from "../platform";
import { pageContentHooks } from "./after-extract";
import { analyzeArticles, runAnalysisBackfill } from "./article-analyses";
import { detectArticleLanguages } from "./article-languages";
import { indexArticleSearch } from "./article-search";
import { runBundleBellNotification, runSendBellNotification } from "./bell-notifications";
import {
  runCleanUp,
  sweepBellNotifications,
  sweepJobRuns,
  sweepPdfFetchAttempts,
} from "./clean-up";
import { reclaimFeedStorage } from "./feed-storage";
import { runFetchFeed } from "./fetch-feed";
import { runSendHealthAlert } from "./health-alerts";
import { runImportFeeds } from "./import-feeds";
import type { Job } from "./job";
import { runPageArticles } from "./page-articles";
import { runJudgeTags, runRejudgeTags } from "./tag-judging";
import { maintainTranslations, runDecideTranslations, runTranslateArticle } from "./translations";

/**
 * キューから受け取った仕事を1つ実行する。例外を投げたら、キューがやり直す。options.fetchTimeBudget は、外への取得の
 * 時間の予算（省くとプロセスの中で 1 つのもの。テストで差し替える）
 */
export async function runJob(
  platform: Platform,
  job: Job,
  options: { fetchTimeBudget?: FetchTimeBudget } = {},
): Promise<void> {
  const source = await fetchSourceOfJob(platform, job);
  const scoped =
    source === null
      ? platform
      : withFetchSource(platform, source, options.fetchTimeBudget ?? fetchTimeBudget);
  await runJobWith(scoped, job);
}

/**
 * 仕事の取得のもと（docs/decisions/fetch.md の 3）。外へ取りにいく仕事は、そのもとのフィード（記事を扱う仕事は、記事の
 * フィード。Discord は購読ごとのフィード）。外へ取りにいかない仕事と、開いたときに積んだ抜く仕事は null
 */
async function fetchSourceOfJob(platform: Pick<Platform, "db">, job: Job): Promise<string | null> {
  switch (job.type) {
    case "fetch-feed":
    case "fetch-discord":
    case "fetch-page-articles":
      return job.feedId;
    case "extract-page": {
      if (job.interactive === true) return null;
      const article = await platform.db
        .select({ feedId: articles.feedId })
        .from(articles)
        .where(eq(articles.id, job.articleId))
        .get();
      return article?.feedId ?? null;
    }
    default:
      return null;
  }
}

async function runJobWith(platform: Platform, job: Job): Promise<void> {
  switch (job.type) {
    case "index-article-search": {
      await indexArticleSearch(platform);
      return;
    }
    case "detect-article-languages": {
      await detectArticleLanguages(platform, job.after, job.articleIds);
      return;
    }
    case "analyze-articles": {
      await analyzeArticles(platform, job.articleIds, { background: job.background === true });
      return;
    }
    case "backfill-article-analyses": {
      await runAnalysisBackfill(platform);
      return;
    }
    case "rejudge-tags": {
      await runRejudgeTags(platform, job.userId);
      return;
    }
    case "judge-tags": {
      await runJudgeTags(platform, job.userId);
      return;
    }
    case "fetch-feed":
    case "fetch-discord": {
      const outcome = await runFetchFeed(platform, job.feedId, job.type);
      if (outcome.status === "failed") {
        console.warn("feed fetch failed", { feedId: job.feedId, error: outcome.error });
      }
      return;
    }
    case "clean-up": {
      console.info("cleaned up", await runCleanUp(platform));
      return;
    }
    case "reclaim-feed-storage": {
      const reclaimed = await reclaimFeedStorage(platform, job.feedId);
      if (reclaimed.inbox + reclaimed.articles > 0) {
        console.info("reclaimed feed storage", { feedId: job.feedId, ...reclaimed });
      }
      return;
    }
    case "clean-up-bell-notifications": {
      console.info("cleaned up", { bellNotifications: await sweepBellNotifications(platform) });
      return;
    }
    case "clean-up-job-runs": {
      console.info("cleaned up", { jobRuns: await sweepJobRuns(platform) });
      return;
    }
    case "clean-up-pdf-fetch-attempts": {
      console.info("cleaned up", { pdfFetchAttempts: await sweepPdfFetchAttempts(platform) });
      return;
    }
    case "maintain-translations": {
      const result = await maintainTranslations(platform);
      if (Object.values(result).some((count) => count > 0)) {
        console.info("maintained translations", result);
      }
      return;
    }
    case "decide-translations": {
      await runDecideTranslations(platform, job.articleIds);
      return;
    }
    case "translate-article": {
      await runTranslateArticle(platform, job.articleId, new Date(job.startedAt), {
        retranslation: job.retranslation === true,
      });
      return;
    }
    case "bundle-bell-notifications": {
      await runBundleBellNotification(platform, job);
      return;
    }
    case "send-bell-notification": {
      await runSendBellNotification(platform, job);
      return;
    }
    case "send-health-alert": {
      await runSendHealthAlert(platform, job);
      return;
    }
    case "fetch-page-articles": {
      await runPageArticles(platform, job.feedId);
      return;
    }
    case "extract-page": {
      await extractPageContentOnce(
        platform,
        platform.pageContent,
        pageContentHooks(platform),
        job.articleId,
        { interactive: job.interactive === true },
      );
      return;
    }
    case "import-feeds": {
      await runImportFeeds(platform, { userId: job.userId, entries: job.feeds });
      return;
    }
  }
}
