import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getPageContent } from "../../src/db/page-contents";
import { articles } from "../../src/db/schema";
import { readFeedStorageUsage } from "../../src/db/storage";
import { runJob } from "../../src/jobs";
import { runFetchFeed } from "../../src/jobs/fetch-feed";
import type { PageContentExtractor } from "../../src/platform";
import { testDb } from "../db";
import {
  createTestPlatform,
  createUser,
  fakeFetch,
  requestApp,
  setFeedStorageBudgetBytes,
  subscribeFeed,
  unusedReadArticlePage,
} from "../helpers";

/*
 * ページを抜いたあとの行（抜いた本文、PDF）が記事のフィードの予算で書けなかったときの知らせ（docs/decisions/retention.md
 * の 8）。抜く仕事（extract-page）と、読者が開いたときの抜き取り（GET /articles/{id}/content）の両方から確かめる。
 * 知らせは jobs の側（src/jobs/after-extract.ts）が fetcher に渡す
 */

const ARTICLE_TEXT = "抜いた本文には、記事の内容が段落ごとに書かれています。".repeat(6);

afterEach(async () => {
  vi.restoreAllMocks();
  await testDb
    .prepare(
      "UPDATE storage_usage SET limit_bytes = 10737418240, feed_limit_bytes = 10737418240 WHERE id = 1",
    )
    .run();
});

async function setUp(options: { pdf?: boolean } = {}) {
  const user = await createUser();
  const link = `https://${crypto.randomUUID()}.example.com/posts/1`;
  const fetched = fakeFetch((url) => {
    if (url.pathname === "/robots.txt") return new Response("", { status: 404 });
    if (url.href === link) {
      return options.pdf
        ? new Response(new TextEncoder().encode(`%PDF-1.7\n${"0".repeat(1024)}`), {
            headers: { "content-type": "application/pdf" },
          })
        : new Response("<html><body><p>本文</p></body></html>", {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
    }
    return new Response(
      `<rss version="2.0"><channel><title>Blog</title><link>https://blog.example/</link><item><title>記事</title><link>${link}</link><guid>1</guid><description>要約</description></item></channel></rss>`,
    );
  });
  const extractor: PageContentExtractor = {
    async extract() {
      return { title: "記事", html: `<p>${ARTICLE_TEXT}</p>`, textLength: ARTICLE_TEXT.length };
    },
    readArticlePage: unusedReadArticlePage,
  };
  const { platform, enqueued } = createTestPlatform({
    fetch: fetched.fetch,
    pageContent: extractor,
  });
  const feed = await subscribeFeed(platform, { userId: user.id });
  await runFetchFeed(platform, feed.id);
  const article = await platform.db
    .select()
    .from(articles)
    .where(eq(articles.feedId, feed.id))
    .get();
  if (!article) throw new Error("no article");
  // 記事の行が入ったところで予算をほぼ埋め、あとから付く行を書けなくする
  const usage = await readFeedStorageUsage(platform.db, feed.id);
  if (!usage) throw new Error("no feed usage");
  setFeedStorageBudgetBytes(platform, usage.bytes + 10);
  enqueued.length = 0;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const budgetReached = () =>
    warn.mock.calls.filter(
      ([event, detail]) =>
        event === "feed_storage_budget_reached" &&
        (detail as { feedId?: string }).feedId === feed.id,
    ).length;
  return { platform, enqueued, user, article, budgetReached };
}

describe("ページを抜いたあとの行が、フィードの予算で書けなかったとき", () => {
  it("抜く仕事で抜いた本文の行が書けなければ、予算に届いたと知らせ、抜いたあとの仕事は積まない", async () => {
    const { platform, enqueued, article, budgetReached } = await setUp();
    await runJob(platform, { type: "extract-page", articleId: article.id });
    expect(await getPageContent(platform.db, article.id)).toBeUndefined();
    expect(budgetReached()).toBe(1);
    expect(enqueued.map((job) => job.type)).not.toContain("detect-article-languages");
    expect(enqueued.map((job) => job.type)).not.toContain("index-article-search");
  });

  it("読者が開いたときに抜いた本文の行が書けなければ、予算に届いたと知らせ、まだ抜いていないときと同じに返す", async () => {
    const { platform, enqueued, user, article, budgetReached } = await setUp();
    const response = await requestApp(
      platform,
      `/api/v1/articles/${article.id}/content?source=page`,
      { token: user.token },
    );
    expect(response.status).toBe(404);
    expect(await getPageContent(platform.db, article.id)).toBeUndefined();
    expect(budgetReached()).toBe(1);
    expect(enqueued.map((job) => job.type)).not.toContain("index-article-search");
  });

  it("抜く仕事が取った PDF を予算で置けなければ、予算に届いたと知らせ、抜けなかったときの仕事を積む", async () => {
    const { platform, enqueued, article, budgetReached } = await setUp({ pdf: true });
    await runJob(platform, { type: "extract-page", articleId: article.id });
    expect(budgetReached()).toBe(1);
    // 抜けなかったものとして扱い、フィードの本文で解析する仕事を積む（抜けなかった記録の行も、予算で断られうる）
    expect(enqueued.map((job) => job.type)).toContain("analyze-articles");
  });
});
