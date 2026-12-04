import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { recordArticlePdf } from "../../src/db/article-pdfs";
import { insertArticles } from "../../src/db/articles";
import { insertFeed } from "../../src/db/feeds";
import {
  PAGE_CONTENT_RETRY_MS,
  recordExtractedPageContent,
  recordFailedPageContent,
} from "../../src/db/page-contents";
import { feeds, pageArticleQueue } from "../../src/db/schema";
import { HostGate } from "../../src/fetcher/host-gate";
import { createSameHostCheck, firstFetchHost } from "../../src/jobs/fetch-host";
import { testDb } from "../db";
import { createTestPlatform } from "../helpers";

/*
 * 外の仕事が最初に取りにいくホスト（docs/decisions/jobs.md の 2）。取り出す前の確かめで使う。
 * 行と記事は、作るのに手間のかかる状態（一覧のページのフィード、待ちの行）なので、直接書いて作る
 */

const NOW = new Date("2026-12-01T00:00:00.000Z");
const { db } = createTestPlatform().platform;

beforeEach(async () => {
  await testDb.exec("DELETE FROM feeds");
});

async function feedWithArticle(url: string) {
  const { feed } = await insertFeed(db, {
    id: crypto.randomUUID(),
    url: `https://${crypto.randomUUID()}.example.com/feed.xml`,
    now: NOW,
  });
  const [article] = await insertArticles(db, [
    {
      id: crypto.randomUUID(),
      feedId: feed.id,
      guid: url,
      url,
      title: "記事",
      summary: null,
      author: null,
      thumbnailUrl: null,
      publishedAt: NOW,
      publishedTimeKnown: true,
    },
  ]);
  if (!article) throw new Error("no article");
  return { feed, articleId: article.id };
}

describe("ページから抜く仕事", () => {
  it("記事の URL のホスト。YouTube の動画は oEmbed のホスト。抜けた行（抜けなかった記録）があれば確かめない", async () => {
    const page = await feedWithArticle("https://news.example.com/posts/1");
    expect(await firstFetchHost(db, { type: "extract-page", articleId: page.articleId }, NOW)).toBe(
      "news.example.com",
    );
    const video = await feedWithArticle("https://youtu.be/dQw4w9WgXcQ");
    expect(
      await firstFetchHost(db, { type: "extract-page", articleId: video.articleId }, NOW),
    ).toBe("www.youtube.com");
    await recordFailedPageContent(db, { articleId: page.articleId, now: NOW });
    expect(
      await firstFetchHost(db, { type: "extract-page", articleId: page.articleId }, NOW),
    ).toBeNull();
    expect(await firstFetchHost(db, { type: "extract-page", articleId: "gone" }, NOW)).toBeNull();
  });
  it("開いたときに積んだ抜く仕事は、抜けなかった記録からちょうど 1 日たてば確かめ、1 日に満たなければ確かめない（取りにいく条件と同じ）", async () => {
    const page = await feedWithArticle("https://news.example.com/posts/retry");
    await recordFailedPageContent(db, { articleId: page.articleId, now: NOW });
    const interactive = {
      type: "extract-page",
      articleId: page.articleId,
      interactive: true,
    } as const;
    const plain = { type: "extract-page", articleId: page.articleId } as const;
    const dayLater = new Date(NOW.getTime() + PAGE_CONTENT_RETRY_MS);
    const justBefore = new Date(dayLater.getTime() - 1);
    expect(await firstFetchHost(db, interactive, justBefore)).toBeNull();
    expect(await firstFetchHost(db, interactive, dayLater)).toBe("news.example.com");
    // 印のない仕事は、抜けなかった記録があればやり直さない（docs/decisions/content.md の 14）
    expect(await firstFetchHost(db, plain, dayLater)).toBeNull();
    // 抜けた行があれば、開いたときの仕事でも取りにいかない
    const extracted = await feedWithArticle("https://news.example.com/posts/done");
    await recordExtractedPageContent(db, {
      articleId: extracted.articleId,
      html: "<p>本文</p>",
      now: NOW,
    });
    expect(
      await firstFetchHost(
        db,
        { type: "extract-page", articleId: extracted.articleId, interactive: true },
        dayLater,
      ),
    ).toBeNull();
  });

  it("PDF を保管した記事の抜く仕事は、保管した PDF から抜き直すので（取りにいかない）確かめない", async () => {
    const page = await feedWithArticle("https://pdf.example.com/report.pdf");
    await recordArticlePdf(db, { articleId: page.articleId, key: `pdf/${crypto.randomUUID()}` });
    expect(
      await firstFetchHost(db, { type: "extract-page", articleId: page.articleId }, NOW),
    ).toBeNull();
    await recordFailedPageContent(db, { articleId: page.articleId, now: NOW });
    const dayLater = new Date(NOW.getTime() + PAGE_CONTENT_RETRY_MS);
    expect(
      await firstFetchHost(
        db,
        { type: "extract-page", articleId: page.articleId, interactive: true },
        dayLater,
      ),
    ).toBeNull();
  });
});

describe("フィードの取得", () => {
  it("記事の一覧のページとサイトマップの方式は一覧のページのホスト。ふつうのフィードと Discord は確かめない", async () => {
    const { feed } = await insertFeed(db, {
      id: crypto.randomUUID(),
      url: "https://plain.example.com/feed.xml",
      now: NOW,
    });
    expect(await firstFetchHost(db, { type: "fetch-feed", feedId: feed.id }, NOW)).toBeNull();
    expect(await firstFetchHost(db, { type: "fetch-discord", feedId: feed.id }, NOW)).toBeNull();

    for (const sitemapPrefixes of [null, ["/blog/"]]) {
      const id = crypto.randomUUID();
      await insertFeed(db, { id, url: `https://list.example.com/${id}`, now: NOW });
      await db.update(feeds).set({ pageKey: id, sitemapPrefixes }).where(eq(feeds.id, id)).run();
      expect(await firstFetchHost(db, { type: "fetch-feed", feedId: id }, NOW)).toBe(
        "list.example.com",
      );
    }
  });
});

describe("記事の一覧のページから作るフィードの記事のページの仕事", () => {
  async function queueRow(feedId: string, url: string, nextAttemptAt: Date) {
    await db
      .insert(pageArticleQueue)
      .values({ id: crypto.randomUUID(), feedId, guid: url, url, foundAt: NOW, nextAttemptAt })
      .run();
  }

  it("次に取る待ちの行のホスト。時期の来ていない行と、記事がすでにある行は確かめない", async () => {
    const { feed } = await insertFeed(db, {
      id: crypto.randomUUID(),
      url: "https://list.example.com/",
      now: NOW,
    });
    const job = { type: "fetch-page-articles" as const, feedId: feed.id };
    expect(await firstFetchHost(db, job, NOW)).toBeNull();

    await queueRow(feed.id, "https://later.example.com/1", new Date(NOW.getTime() + 1));
    expect(await firstFetchHost(db, job, NOW)).toBeNull();

    await queueRow(feed.id, "https://youtu.be/dQw4w9WgXcQ", NOW);
    expect(await firstFetchHost(db, job, NOW)).toBe("www.youtube.com");

    const { feed: other } = await insertFeed(db, {
      id: crypto.randomUUID(),
      url: "https://list2.example.com/",
      now: NOW,
    });
    await queueRow(other.id, "https://done.example.com/1", NOW);
    await insertArticles(db, [
      {
        id: crypto.randomUUID(),
        feedId: other.id,
        guid: "https://done.example.com/1",
        url: "https://done.example.com/1",
        title: "記事",
        summary: null,
        author: null,
        thumbnailUrl: null,
        publishedAt: NOW,
        publishedTimeKnown: true,
      },
    ]);
    expect(
      await firstFetchHost(db, { type: "fetch-page-articles", feedId: other.id }, NOW),
    ).toBeNull();
  });
});

describe("取り出す前の確かめ", () => {
  it("空いていれば予約して取り出させ、予約の間は同じホストの次の仕事を積み直させる", async () => {
    const page = await feedWithArticle("https://gate.example.com/posts/1");
    const job = { type: "extract-page" as const, articleId: page.articleId };
    const check = createSameHostCheck(db, new HostGate({ intervalMs: 1000 }));
    const first = await check(job, NOW);
    if (!("release" in first)) throw new Error("expected to claim");
    expect(await check(job, NOW)).toEqual({ requeueMs: 1000 });
    first.release();
    expect("release" in (await check(job, NOW))).toBe(true);
  });
});
