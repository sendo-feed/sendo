import { recordBacklogProgress } from "../db/backlogs";
import { configureStorage } from "../db/storage";
import { htmlToText } from "../fetcher/parse-feed";
import type { Platform, SearchInput } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { storageLimitBytes } from "../platform/resolve-config-values";

/*
 * 検索の索引の仕事（docs/decisions/article-search.md の 3）。索引の待ちの表に行が入る処理（取得の仕事、ページの
 * 本文を抜いた仕事と API）が、終わったあとに積む（連鎖。docs/decisions/jobs.md の 13）。仕事はジョブの表の枠
 * article-search で同時に 1 本だけ動き、未着手の仕事があれば積まない。定期実行（裏の区切り）は、積めなかった・
 * 落ちた待ちを拾う仕事を積み、遡及を進める
 */

const encoder = new TextEncoder();

type SearchPlatform = Pick<Platform, "articleSearch" | "db" | "content" | "configValues" | "jobs">;

/**
 * 索引の仕事を積む。未着手の索引の仕事がすでにあれば積まない。積めなくても呼んだ側の処理は失敗にしない
 * （定期実行が裏の区切りで拾う）
 */
export async function enqueueArticleSearch(platform: Pick<Platform, "jobs">): Promise<void> {
  try {
    await platform.jobs.enqueue([{ type: "index-article-search" }], { unlessWaiting: true });
  } catch (error) {
    console.warn("could not enqueue article search indexing; retrying at the next schedule", {
      error,
    });
  }
}

/**
 * 裏の区切りの定期実行が呼ぶ。時期の来た新しい記事の待ちがなければ遡及を進め、積めなかった・落ちた待ちと、
 * 再試行の時刻が来た待ちを拾う仕事を積む
 */
export async function enqueueArticleSearchBackground(
  platform: Pick<Platform, "articleSearch" | "jobs" | "configValues">,
): Promise<void> {
  try {
    await platform.articleSearch.backfill(
      platform.configValues.searchIndexBackfillPerScheduleCount,
    );
  } catch (error) {
    console.warn("could not advance article search backfill; retrying at the next schedule", {
      error,
    });
  }
  await enqueueArticleSearch(platform);
}

export async function indexArticleSearch(platform: SearchPlatform): Promise<void> {
  const { articleSearch, db } = platform;
  await configureStorage(db, storageLimitBytes(platform.configValues));
  let stored = 0;
  let storageFull = false;
  try {
    for (const row of await articleSearch.pending(platform.configValues.searchIndexPerJobCount)) {
      // 1 件の失敗で、ほかの記事を止めない。例外が出たら、その記事の再試行の時刻を後へ回す
      try {
        const result = await indexOne(platform, row);
        if (result === "stored") stored++;
        else if (result === "storage-full") storageFull = true;
      } catch (error) {
        console.warn("could not index article for search", { articleId: row.articleId, error });
        try {
          await articleSearch.retry(row);
        } catch (retryError) {
          console.warn("could not defer article search input", {
            articleId: row.articleId,
            error: retryError,
          });
        }
      }
    }
  } finally {
    // 索引に入れた記事があれば、検索の索引が進んだと記録する（docs/decisions/system-status.md の 2）。
    // 保存は記事ごとに確定するので、途中で落ちても、それまでに入れた分を記録する
    if (stored > 0) await recordBacklogProgress(db, "article-search");
  }
  // 時期の来た待ちが残れば、続きの仕事を積む。容量で書けなかった記事があった回は、積まない（空回りしない。
  // 定期実行が拾う）
  if (!storageFull && (await articleSearch.hasDue())) await enqueueArticleSearch(platform);
}

/** 1 件の記事の索引を書く。書けなければ、その記事の再試行の時刻を後へ回す */
async function indexOne(
  platform: SearchPlatform,
  row: SearchInput,
): Promise<"stored" | "deferred" | "storage-full"> {
  const { articleSearch } = platform;
  let body = row.pageHtml;
  if (body === null && row.contentKey !== null) {
    try {
      body = await platform.content.get(row.contentKey);
    } catch (error) {
      console.warn("could not read article search input", { articleId: row.articleId, error });
    }
    if (body === null) {
      await articleSearch.retry(row);
      return "deferred";
    }
  }
  const content = [
    row.title,
    row.summary,
    htmlToText(body ?? undefined, FIXED_VALUES.searchTextChars.value),
  ]
    .filter(Boolean)
    .join("\n");
  // 文字列と trigram 索引、行の大きさの見積もり。
  const bytes =
    FIXED_VALUES.searchIndexRowBytes.value +
    encoder.encode(content).length * FIXED_VALUES.searchIndexBytesFactor.value;
  const result = await articleSearch.store({
    articleId: row.articleId,
    revision: row.revision,
    content,
    bytes,
  });
  if (result === "stored") return "stored";
  await articleSearch.retry(row);
  return result === "storage-full" ? "storage-full" : "deferred";
}
