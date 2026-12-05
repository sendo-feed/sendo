/**
 * フィードごとの保存容量の集計と、取り込みの予算の確かめ（docs/decisions/retention.md の 8。sendo-feed/sendo#695）。
 * 予算による片付け（#742）と、あとから付く行の後回し（#743）は、ここでは確かめない
 */
import { beforeEach, describe, expect, it } from "vitest";
import { insertArticleCategories } from "../../src/db/article-categories";
import { recordArticleLanguage } from "../../src/db/article-languages";
import { reserveArticlePdf } from "../../src/db/article-pdfs";
import { insertArticles } from "../../src/db/articles";
import { reserveContents } from "../../src/db/content";
import { leaseDueFeeds } from "../../src/db/feeds";
import { deliverNewArticles, setArticleState } from "../../src/db/inbox";
import { recordExtractedPageContent } from "../../src/db/page-contents";
import { evictArticles, readFeedStorageUsage } from "../../src/db/storage";
import { runCleanUp } from "../../src/jobs/clean-up";
import { runFetchFeed } from "../../src/jobs/fetch-feed";
import { testDb } from "../db";
import {
  createTestPlatform,
  createUser,
  fakeFetch,
  setFeedStorageBudgetBytes,
  setStorageLimitBytes,
  subscribeFeed,
  TEST_USER,
} from "../helpers";

type Platform = ReturnType<typeof createTestPlatform>["platform"];

/** フィードが出す記事。body があれば、フィードの本文として置く */
type Item = { guid: string; body?: string };
const rss = (items: readonly Item[]) =>
  `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>t</title>${items
    .map(
      ({ guid, body }) =>
        `<item><guid>${guid}</guid><title>${guid}</title><link>https://example.com/${guid}</link>${
          body ? `<content:encoded><![CDATA[${body}]]></content:encoded>` : ""
        }</item>`,
    )
    .join("")}</channel></rss>`;

/** フィードの URL ごとに、出す記事を差し替えられる取得 */
function world() {
  const served = new Map<string, readonly Item[]>();
  const { fetch } = fakeFetch(
    (url) =>
      new Response(rss(served.get(url.href) ?? []), {
        headers: { etag: `"${(served.get(url.href) ?? []).length}"` },
      }),
  );
  const { platform, enqueued } = createTestPlatform({ fetch });
  // 全体の上限は十分に大きくし、フィードの予算だけを効かせる
  setStorageLimitBytes(platform, 64 * 1024 * 1024);
  return { platform, enqueued, served };
}

async function newFeed(platform: Platform, served: Map<string, readonly Item[]>, items: Item[]) {
  const feed = await subscribeFeed(platform, {});
  served.set(feed.url, items);
  return feed;
}

const used = async (platform: Platform, feedId: string) =>
  (await readFeedStorageUsage(platform.db, feedId))?.bytes;

/**
 * 今あるデータから数え直した、フィードの使用量（マイグレーションの数え直しと同じ。トリガーの集計と比べる）
 */
async function recounted(feedId: string): Promise<number> {
  return (
    (await testDb
      .prepare(
        `SELECT
          coalesce((SELECT sum(v.attached_bytes + v.content_bytes) FROM article_feed_storage v
            WHERE v.feed_id = ?1 AND NOT EXISTS (SELECT 1 FROM user_articles u
              WHERE u.article_id = v.article_id AND u.starred_at IS NOT NULL)), 0)
          + coalesce((SELECT sum(256 + coalesce(s.bytes, 0)) FROM content_sizes s
            WHERE s.feed_id = ?1 AND NOT EXISTS (SELECT 1 FROM articles a WHERE a.id = s.article_id)), 0)
          + coalesce((SELECT sum(256 + length(cast(url as blob)) + length(cast(guid as blob))
            + coalesce(length(cast(title as blob)), 0)) FROM page_article_queue WHERE feed_id = ?1), 0)
          + coalesce((SELECT sum(128 + length(cast(guid as blob))) FROM sitemap_seen WHERE feed_id = ?1), 0)
          AS bytes`,
      )
      .bind(feedId)
      .first<number>("bytes")) ?? 0
  );
}

const etagOf = async (feedId: string) =>
  testDb.prepare("SELECT etag FROM feeds WHERE id = ?").bind(feedId).first<string | null>("etag");
const guidsOf = async (feedId: string) =>
  (
    await testDb
      .prepare("SELECT guid FROM articles WHERE feed_id = ? ORDER BY guid")
      .bind(feedId)
      .all<{ guid: string }>()
  ).results.map(({ guid }) => guid);

/** 1 件の記事（本文なし）がフィードの使用量に占める量。同じ長さの guid の記事は同じ量になる */
async function articleBytes(platform: Platform, served: Map<string, readonly Item[]>) {
  const probe = await newFeed(platform, served, [{ guid: "p1" }]);
  await runFetchFeed(platform, probe.id);
  const bytes = await used(platform, probe.id);
  if (bytes === undefined || bytes <= 0) throw new Error("probe was not stored");
  return bytes;
}

beforeEach(async () => {
  await testDb.exec("DELETE FROM feeds");
  await testDb.exec("DELETE FROM content_notes");
  await testDb.exec("DELETE FROM content_sizes");
});

describe("予算のちょうどまで（docs/decisions/retention.md の 8）", () => {
  it("予算ちょうどまでは取り込み、超える記事は断る。ETag を進めず、予算に空きができた次の取得で残りを入れる", async () => {
    const { platform, served } = world();
    const one = await articleBytes(platform, served);
    const feed = await newFeed(platform, served, [{ guid: "a1" }, { guid: "a2" }]);

    // 2 件目を入れると 1 バイト超える予算
    setFeedStorageBudgetBytes(platform, 2 * one - 1);
    const startedAt = Date.now();
    expect(await runFetchFeed(platform, feed.id)).toEqual({ status: "feed-storage-full" });
    expect(await guidsOf(feed.id)).toHaveLength(1);
    expect(await used(platform, feed.id)).toBe(one);
    expect(await etagOf(feed.id)).toBeNull();
    // 取得の時刻と次の取得の時刻は、ふつうの間隔の決め方で記録し、最後に成功した時刻は進めない。次の取得の時刻まで、
    // 定期の取得（借りの期限の 15 分を含む）は取り直さない
    const row = await testDb
      .prepare(
        "SELECT next_fetch_at, last_fetched_at, last_successful_fetch_at FROM feeds WHERE id = ?",
      )
      .bind(feed.id)
      .first<{
        next_fetch_at: number;
        last_fetched_at: number | null;
        last_successful_fetch_at: number | null;
      }>();
    const minMs = platform.configValues.fetchIntervalMinutes * 60 * 1000;
    expect(row?.last_successful_fetch_at).toBeNull();
    expect(row?.last_fetched_at).toBeGreaterThanOrEqual(startedAt);
    expect(row?.next_fetch_at).toBeGreaterThanOrEqual(startedAt + minMs);
    const leased = await leaseDueFeeds(platform.db, {
      now: new Date((row?.next_fetch_at ?? 0) - 1),
      leaseUntil: new Date((row?.next_fetch_at ?? 0) + 60_000),
      limit: 90,
    });
    expect(leased).not.toContain(feed.id);

    // ちょうど 2 件分の予算なら、次の取得で残りが入り、ETag を進める
    setFeedStorageBudgetBytes(platform, 2 * one);
    expect(await runFetchFeed(platform, feed.id)).toEqual({ status: "fetched", inserted: 1 });
    expect(await guidsOf(feed.id)).toEqual(["a1", "a2"]);
    expect(await used(platform, feed.id)).toBe(2 * one);
    expect(await etagOf(feed.id)).toBe('"2"');
  });

  it("予算で断られても、全体の片付けは積まず、予算に届いたことをフィードごとにログに出す", async () => {
    const { platform, served, enqueued } = world();
    const one = await articleBytes(platform, served);
    const feed = await newFeed(platform, served, [{ guid: "a1" }, { guid: "a2" }]);
    setFeedStorageBudgetBytes(platform, one);
    const warnings: unknown[][] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    try {
      expect(await runFetchFeed(platform, feed.id)).toEqual({ status: "feed-storage-full" });
    } finally {
      console.warn = original;
    }
    expect(enqueued).not.toContainEqual({ type: "clean-up" });
    expect(warnings).toContainEqual([
      "feed_storage_budget_reached",
      { feedId: feed.id, budgetBytes: one, usedBytes: one },
    ]);
  });

  it("本文は、置く前の確保の時点から、記事のフィードの分として数え、予算を超える本文は置かない", async () => {
    const { platform, served } = world();
    // 要約と同じ中身の本文は置かないので、文字のほかの印を入れる
    const body = `<p>${"本".repeat(200)}</p><ul><li>項目</li></ul>`;
    const bodyBytes = 256 + new TextEncoder().encode(body).length;
    // 本文のある記事 1 件が占める量を、別のフィードで測る
    const probe = await newFeed(platform, served, [{ guid: "p1", body }]);
    await runFetchFeed(platform, probe.id);
    const whole = (await used(platform, probe.id)) ?? 0;
    expect(whole).toBeGreaterThan(bodyBytes);
    const feed = await newFeed(platform, served, [{ guid: "a1", body }]);

    // 本文の確保が 1 バイト超える予算。本文を置けない記事は入れず、何も数えない
    setFeedStorageBudgetBytes(platform, bodyBytes - 1);
    expect(await runFetchFeed(platform, feed.id)).toEqual({ status: "feed-storage-full" });
    expect(await guidsOf(feed.id)).toEqual([]);
    expect(await used(platform, feed.id)).toBe(0);

    // 本文は入るが、本文と記事の行を合わせると 1 バイト超える予算。本文の確保の時点で断り、本文だけを残さない
    setFeedStorageBudgetBytes(platform, whole - 1);
    expect(await runFetchFeed(platform, feed.id)).toEqual({ status: "feed-storage-full" });
    expect(await guidsOf(feed.id)).toEqual([]);
    expect(await used(platform, feed.id)).toBe(0);
    expect(await used(platform, feed.id)).toBe(await recounted(feed.id));

    // ちょうどの予算なら、本文ごと入る
    setFeedStorageBudgetBytes(platform, whole);
    expect(await runFetchFeed(platform, feed.id)).toEqual({ status: "fetched", inserted: 1 });
    expect(await used(platform, feed.id)).toBe(whole);
    expect(await used(platform, feed.id)).toBe(await recounted(feed.id));
  });
  it("1 回の取得で本文付きの記事が 2 件あり、2 件目が入らないときも、2 件目の本文だけを残さない", async () => {
    const { platform, served } = world();
    const body = `<p>${"本".repeat(200)}</p><ul><li>項目</li></ul>`;
    const probe = await newFeed(platform, served, [{ guid: "p1", body }]);
    await runFetchFeed(platform, probe.id);
    const whole = (await used(platform, probe.id)) ?? 0;
    const feed = await newFeed(platform, served, [
      { guid: "a1", body },
      { guid: "a2", body },
    ]);
    setFeedStorageBudgetBytes(platform, 2 * whole - 1);
    expect(await runFetchFeed(platform, feed.id)).toEqual({ status: "feed-storage-full" });
    expect(await guidsOf(feed.id)).toHaveLength(1);
    expect(await used(platform, feed.id)).toBe(whole);
    expect(await used(platform, feed.id)).toBe(await recounted(feed.id));
  });

  it("本文のない記事が先に並んでいても、本文を確保した記事の行の分の空きを使わず、本文だけを残さない", async () => {
    const { platform, served } = world();
    const one = await articleBytes(platform, served);
    const body = `<p>${"本".repeat(200)}</p><ul><li>項目</li></ul>`;
    const probe = await newFeed(platform, served, [{ guid: "p2", body }]);
    await runFetchFeed(platform, probe.id);
    const whole = (await used(platform, probe.id)) ?? 0;
    // 本文なしの a1 が先、本文付きの a2 が後。両方は入らず、どちらか 1 件だけが入る予算
    const feed = await newFeed(platform, served, [{ guid: "a1" }, { guid: "a2", body }]);
    setFeedStorageBudgetBytes(platform, whole + one - 1);
    expect(await runFetchFeed(platform, feed.id)).toEqual({ status: "feed-storage-full" });
    // 本文を確保した a2 が入り、a1 は次の取得で試す。本文だけが残ることはない
    expect(await guidsOf(feed.id)).toEqual(["a2"]);
    expect(await used(platform, feed.id)).toBe(whole);
    expect(await used(platform, feed.id)).toBe(await recounted(feed.id));
  });

  it("入らない本文付きの記事があっても、取得を繰り返して確保が積み上がらず、予算に収まるほかの記事は入る", async () => {
    const { platform, served } = world();
    const one = await articleBytes(platform, served);
    const body = `<p>${"本".repeat(300)}</p><ul><li>項目</li></ul>`;
    const feed = await newFeed(platform, served, [{ guid: "a1", body }, { guid: "a2" }]);
    // a2 だけなら入るが、a1 の本文と記事の行は入らない予算
    setFeedStorageBudgetBytes(platform, one + 500);
    for (let round = 0; round < 3; round++) {
      expect(await runFetchFeed(platform, feed.id)).toEqual({ status: "feed-storage-full" });
      expect(await guidsOf(feed.id)).toEqual(["a2"]);
      expect(await used(platform, feed.id)).toBe(one);
    }
  });
});

describe("記事の行をまだ入れていない確保", () => {
  it("ページの本文と待ちの行は、本文を確保して記事の行をまだ入れていない記事の分の空きを使わない", async () => {
    const { platform, served } = world();
    const feed = await newFeed(platform, served, [{ guid: "a1" }]);
    await runFetchFeed(platform, feed.id);
    const a1 = await articleIdOf(feed.id, "a1");
    const base = (await used(platform, feed.id)) ?? 0;
    // 取得の仕事が新しい記事の本文を確保した（記事の行はまだ）。記事の行の見積もりは 2,100 バイト
    setFeedStorageBudgetBytes(platform, base + 356 + 2100 + 500);
    await runFetchFeed(platform, feed.id);
    const reserved = await reserveContents(platform.db, [
      {
        key: `feed/${crypto.randomUUID()}`,
        bytes: 100,
        articleBytes: 2100,
        feedId: feed.id,
        articleId: crypto.randomUUID(),
      },
    ]);
    expect(reserved.size).toBe(1);
    expect(await used(platform, feed.id)).toBe(base + 356);
    // 確保のあとで購読する人が増えても、記事の行の分の見積もりは変わらない
    const other = await createUser();
    await subscribeFeed(platform, { url: feed.url, userId: other.id });
    // 残りは 2,600 バイトだが、そのうち 2,100 バイトは記事の行の分。800 バイトのページの本文は入らない
    expect(
      await recordExtractedPageContent(platform.db, {
        articleId: a1,
        html: "x".repeat(800 - 256),
        now: new Date(),
      }),
    ).toBeNull();
    expect(await used(platform, feed.id)).toBe(base + 356);
    // 記事の分を残して入る大きさなら入る（ちょうど）
    expect(
      await recordExtractedPageContent(platform.db, {
        articleId: a1,
        html: "x".repeat(500 - 256),
        now: new Date(),
      }),
    ).toHaveLength(500 - 256);
    expect(await used(platform, feed.id)).toBe(base + 356 + 500);
  });
});

describe("ほかのフィード", () => {
  it("予算を使い切ったフィードがあっても、同じ取得の区切りで、ほかのフィードは取り込める", async () => {
    const { platform, served } = world();
    const one = await articleBytes(platform, served);
    const full = await newFeed(platform, served, [{ guid: "a1" }, { guid: "a2" }]);
    const other = await newFeed(platform, served, [{ guid: "b1" }, { guid: "b2" }]);
    setFeedStorageBudgetBytes(platform, 2 * one);
    await runFetchFeed(platform, full.id);
    expect(await used(platform, full.id)).toBe(2 * one);

    served.set(full.url, [{ guid: "a1" }, { guid: "a2" }, { guid: "a3" }]);
    expect(await runFetchFeed(platform, full.id)).toEqual({ status: "feed-storage-full" });
    expect(await runFetchFeed(platform, other.id)).toEqual({ status: "fetched", inserted: 2 });
    expect(await guidsOf(other.id)).toEqual(["b1", "b2"]);
    expect(await guidsOf(full.id)).toEqual(["a1", "a2"]);
  });
});

describe("並んで保存する", () => {
  it("同じフィードの記事を並んで入れても、確かめは同じ文の中にあり、予算を超えない", async () => {
    const { platform, served } = world();
    const one = await articleBytes(platform, served);
    const feed = await newFeed(platform, served, []);
    setFeedStorageBudgetBytes(platform, 2 * one + Math.floor(one / 2));
    await runFetchFeed(platform, feed.id);
    const row = (guid: string) => ({
      id: crypto.randomUUID(),
      feedId: feed.id,
      guid,
      url: `https://example.com/${guid}`,
      title: guid,
      summary: null,
      author: null,
      publishedAt: new Date(0),
    });
    const inserted = await Promise.all([
      insertArticles(platform.db, [row("c1"), row("c2")]),
      insertArticles(platform.db, [row("c3"), row("c4")]),
    ]);
    expect(inserted.flat()).toHaveLength(2);
    expect(await used(platform, feed.id)).toBe(2 * one);
  });

  it("同じフィードの本文を並んで確保しても、予算を超える方は確保しない", async () => {
    const { platform, served } = world();
    const feed = await newFeed(platform, served, []);
    setFeedStorageBudgetBytes(platform, 1000);
    await runFetchFeed(platform, feed.id);
    const reserve = (key: string) =>
      reserveContents(platform.db, [
        { key, bytes: 500, feedId: feed.id, articleId: crypto.randomUUID() },
      ]);
    const results = await Promise.all([reserve("feed/budget-a"), reserve("feed/budget-b")]);
    expect(results.reduce((n, result) => n + result.size, 0)).toBe(1);
    expect(await used(platform, feed.id)).toBe(756);
  });
});

/** 記事に、あとから付く行と、ページの本文を付ける（本番の書き込みと同じ関数で書く） */
async function attach(platform: Platform, articleId: string) {
  await recordExtractedPageContent(platform.db, {
    articleId,
    html: `<p>${"x".repeat(300)}</p>`,
    now: new Date(),
  });
  await recordArticleLanguage(platform.db, {
    articleId,
    source: "page",
    language: "ja",
    status: "detected",
    score: 1,
    margin: 1,
    inputHash: "h",
    detector: "test",
    pipelineRevision: 1,
  });
  await insertArticleCategories(platform.db, [{ articleId, categories: ["カテゴリ", "tech"] }]);
}

const articleIdOf = async (feedId: string, guid: string) => {
  const id = await testDb
    .prepare("SELECT id FROM articles WHERE feed_id = ? AND guid = ?")
    .bind(feedId, guid)
    .first<string>("id");
  if (!id) throw new Error(`no article ${guid}`);
  return id;
};

describe("消すと予算が戻る", () => {
  it("記事と付く行を消すと、そのフィードの使用量は増えた分だけ戻る。本文は片付けで消したときに戻る", async () => {
    const { platform, served } = world();
    const feed = await newFeed(platform, served, [
      { guid: "a1", body: `<p>${"本".repeat(100)}</p><ul><li>項目</li></ul>` },
      { guid: "a2" },
    ]);
    await runFetchFeed(platform, feed.id);
    const before = await used(platform, feed.id);
    const a1 = await articleIdOf(feed.id, "a1");
    await attach(platform, a1);
    expect(await used(platform, feed.id)).toBe(await recounted(feed.id));

    // フィードから外れた記事を、片付けと同じ道で消す（受信箱を先に、記事を後に）
    await deliverNewArticles(platform.db, { feedId: feed.id }, platform.syncUpdates.notify);
    served.set(feed.url, [{ guid: "a2" }]);
    await runFetchFeed(platform, feed.id);
    expect(await evictArticles(platform.db, [a1])).toMatchObject({ articles: 1 });
    const a2Only = await used(platform, feed.id);
    // 記事の行と付く行は消したときに戻り、本文の確保の行は本文を消すまで残る
    expect(a2Only).toBe(await recounted(feed.id));
    expect(a2Only).toBeLessThan(before ?? 0);
    platform.now = () => new Date(Date.now() + 2 * 60 * 60 * 1000);
    await runCleanUp(platform);
    const a2 = await articleIdOf(feed.id, "a2");
    served.set(feed.url, []);
    await runFetchFeed(platform, feed.id);
    expect(await evictArticles(platform.db, [a2])).toMatchObject({ articles: 1 });
    expect(await used(platform, feed.id)).toBe(0);
  });
});

describe("スター付きの記事", () => {
  it("スターを付けた記事は、付く行と本文ごとフィードの使用量から出て、外すと戻る", async () => {
    const { platform, served } = world();
    const feed = await newFeed(platform, served, [
      { guid: "a1", body: `<p>${"本".repeat(100)}</p><ul><li>項目</li></ul>` },
      { guid: "a2" },
    ]);
    await runFetchFeed(platform, feed.id);
    await deliverNewArticles(platform.db, { feedId: feed.id }, platform.syncUpdates.notify);
    const a1 = await articleIdOf(feed.id, "a1");
    await attach(platform, a1);
    const all = await used(platform, feed.id);
    const a1Bytes = await testDb
      .prepare(
        "SELECT attached_bytes + content_bytes AS bytes FROM article_feed_storage WHERE article_id = ?",
      )
      .bind(a1)
      .first<number>("bytes");

    await setArticleState(platform.db, {
      userId: TEST_USER.id,
      articleId: a1,
      starred: true,
      now: new Date(),
    });
    expect(await used(platform, feed.id)).toBe((all ?? 0) - (a1Bytes ?? 0));
    expect(await used(platform, feed.id)).toBe(await recounted(feed.id));

    // 予算に空きがなくても、スター付きの記事に付く書き込みは断らず、数えない
    setFeedStorageBudgetBytes(platform, (await used(platform, feed.id)) ?? 0);
    const pdfKey = `pdf/${crypto.randomUUID()}`;
    expect(
      await reserveArticlePdf(platform.db, {
        key: pdfKey,
        bytes: 5000,
        articleId: a1,
        maxTotalBytes: 1024 * 1024,
      }),
    ).toBe(true);
    expect(await used(platform, feed.id)).toBe((all ?? 0) - (a1Bytes ?? 0));

    // 外すと、あとから付いた分も含めて戻る（戻して予算を超えても断らない）
    await setArticleState(platform.db, {
      userId: TEST_USER.id,
      articleId: a1,
      starred: false,
      now: new Date(),
    });
    expect(await used(platform, feed.id)).toBe((all ?? 0) + 256 + 5000);
    expect(await used(platform, feed.id)).toBe(await recounted(feed.id));
  });

  it("スター付きの記事が消えても（Discord の購読をやめたときなど）、残った本文を片付けると使用量は数え直しと合う", async () => {
    const { platform, served } = world();
    const feed = await newFeed(platform, served, [
      { guid: "a1", body: `<p>${"本".repeat(100)}</p><ul><li>項目</li></ul>` },
    ]);
    await runFetchFeed(platform, feed.id);
    await deliverNewArticles(platform.db, { feedId: feed.id }, platform.syncUpdates.notify);
    const a1 = await articleIdOf(feed.id, "a1");
    await setArticleState(platform.db, {
      userId: TEST_USER.id,
      articleId: a1,
      starred: true,
      now: new Date(),
    });
    expect(await used(platform, feed.id)).toBe(0);
    // 本番では、Discord の購読をやめたときのトリガー（discord_feed_detach）が同じ文で消す
    await testDb.prepare("DELETE FROM articles WHERE feed_id = ?").bind(feed.id).run();
    expect(await used(platform, feed.id)).toBe(await recounted(feed.id));
    platform.now = () => new Date(Date.now() + 2 * 60 * 60 * 1000);
    await runCleanUp(platform);
    expect(await used(platform, feed.id)).toBe(0);
  });

  it("スターのない記事の PDF は、フィードの予算と PDF の合計の上限の両方を、確保する文の中で確かめる", async () => {
    const { platform, served } = world();
    const feed = await newFeed(platform, served, [{ guid: "a1" }]);
    await runFetchFeed(platform, feed.id);
    const a1 = await articleIdOf(feed.id, "a1");
    const base = (await used(platform, feed.id)) ?? 0;
    setFeedStorageBudgetBytes(platform, base + 256 + 1000);
    await runFetchFeed(platform, feed.id);
    const reserve = (bytes: number, maxTotalBytes = 1024 * 1024) =>
      reserveArticlePdf(platform.db, {
        key: `pdf/${crypto.randomUUID()}`,
        bytes,
        articleId: a1,
        maxTotalBytes,
      });
    // 予算を 1 バイト超える
    expect(await reserve(1001)).toBe(false);
    // 予算には入るが、PDF の合計の上限を超える
    expect(await reserve(1000, 999)).toBe(false);
    // 予算ちょうど
    expect(await reserve(1000)).toBe(true);
    expect(await used(platform, feed.id)).toBe(base + 256 + 1000);
  });
});
