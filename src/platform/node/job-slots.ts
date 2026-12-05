import { type SQL, sql } from "drizzle-orm";
import { jobQueue } from "../../db/schema";
import { extractPageSlot, type Job } from "../../jobs/job";

/*
 * 仕事の枠（同時に 1 本だけ動かす仕事。docs/decisions/jobs.md の 1、5）と、枠のある仕事を利用者ごとに数える条件
 * （job-queue.ts が積む文に入れる）。
 */

/** 同時に 1 本だけ動かす仕事の枠の名前。枠のない仕事は null */
export function slotOf(job: Job): string | null {
  if (job.type === "backfill-article-analyses") return "article-analysis-backfill";
  // 検索の索引は、全体で 1 つ（docs/decisions/article-search.md の 3）
  if (job.type === "index-article-search") return "article-search";
  // 自動のタグ付けの判定し直しは、人ごとに 1 つ（docs/decisions/auto-tagging.md の「判定の仕事」）
  if (job.type === "rejudge-tags") return `tag-rejudge:${job.userId}`;
  // 判定の仕事も人ごとに 1 つ（判定し直しとは別の枠）
  if (job.type === "judge-tags") return `tag-judge:${job.userId}`;
  // 記事の一覧のページで見つけた URL を記事にする仕事は、フィードごとに 1 つ（docs/decisions/page-feeds.md の 5）
  if (job.type === "fetch-page-articles") return `page-article:${job.feedId}`;
  // フィードの予算による片付けは、フィードごとに 1 つ（docs/decisions/retention.md の 8）
  if (job.type === "reclaim-feed-storage") return `feed-storage:${job.feedId}`;
  // 読者が開いたときに積む、ページから抜く仕事は、記事ごとに 1 つ（docs/decisions/content.md の 14）
  if (job.type === "extract-page" && job.interactive) return extractPageSlot(job.articleId);
  return null;
}

/**
 * 積む文の WHERE に足す条件。limit を渡すと、仕事の中身の userId ごとに、同じ種類の枠のある仕事でまだ終わっていない
 * もの（表に残っている行。未着手、動いている、やり直しを待っている）が limit 件未満のときだけ積む（読者が開いたときに
 * 積む抜く仕事。docs/decisions/long-responses.md の 4）。数えるのと積むのを同じ文で行う。limit がないか、中身に userId
 * のない仕事は、何も足さない
 */
export function unfinishedPerUserBelow(job: Job, limit: number | undefined): SQL {
  if (limit === undefined || !("userId" in job) || job.userId === undefined) return sql``;
  return sql`and (
    select count(*) from ${jobQueue} where "slot" is not null
      and (case when json_valid("job") then json_extract("job", '$.type') end) = ${job.type}
      and (case when json_valid("job") then json_extract("job", '$.userId') end) = ${job.userId}
  ) < ${limit}`;
}
