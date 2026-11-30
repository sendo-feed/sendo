import { recordBacklogProgress } from "../db/backlogs";
import { configureStorage } from "../db/storage";
import { htmlToText } from "../fetcher/parse-feed";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { storageLimitBytes } from "../platform/resolve-config-values";

const encoder = new TextEncoder();

export async function indexArticleSearch(
  platform: Pick<Platform, "articleSearch" | "db" | "content" | "configValues">,
): Promise<void> {
  const { articleSearch, db } = platform;
  await configureStorage(db, storageLimitBytes(platform.configValues));
  let stored = 0;
  try {
    for (const row of await articleSearch.pending(platform.configValues.searchIndexPerJobCount)) {
      let body = row.pageHtml;
      if (body === null && row.contentKey !== null) {
        try {
          body = await platform.content.get(row.contentKey);
        } catch (error) {
          console.warn("could not read article search input", { articleId: row.articleId, error });
        }
        if (body === null) {
          await articleSearch.retry(row);
          continue;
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
      if (
        await articleSearch.store({
          articleId: row.articleId,
          revision: row.revision,
          content,
          bytes,
        })
      ) {
        stored++;
      } else {
        await articleSearch.retry(row);
      }
    }
  } finally {
    // 索引に入れた記事があれば、検索の索引が進んだと記録する（docs/decisions/system-status.md の 2）。
    // 保存は記事ごとに確定するので、途中で落ちても、それまでに入れた分を記録する
    if (stored > 0) await recordBacklogProgress(db, "article-search");
  }
}
