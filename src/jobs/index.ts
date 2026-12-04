import { extractPageContentOnce } from "../fetcher/page-content";
import type { Platform } from "../platform";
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
import { runFetchFeed } from "./fetch-feed";
import { runSendHealthAlert } from "./health-alerts";
import { runImportFeeds } from "./import-feeds";
import type { Job } from "./job";
import { runPageArticles } from "./page-articles";
import { runJudgeTags, runRejudgeTags } from "./tag-judging";
import { maintainTranslations, runDecideTranslations, runTranslateArticle } from "./translations";

/** キューから受け取った仕事を1つ実行する。例外を投げたら、キューがやり直す */
export async function runJob(platform: Platform, job: Job): Promise<void> {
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
      await extractPageContentOnce(platform, platform.pageContent, job.articleId, {
        interactive: job.interactive === true,
      });
      return;
    }
    case "import-feeds": {
      await runImportFeeds(platform, { userId: job.userId, entries: job.feeds });
      return;
    }
  }
}
