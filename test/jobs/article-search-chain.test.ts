import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app";
import { insertArticles } from "../../src/db/articles";
import { articles } from "../../src/db/schema";
import { createAccessToken } from "../../src/db/tokens";
import { runJob } from "../../src/jobs";
import { enqueueArticleSearch } from "../../src/jobs/article-search";
import { runFetchFeed } from "../../src/jobs/fetch-feed";
import { runScheduled } from "../../src/jobs/schedule";
import type { PageContentExtractor, Platform } from "../../src/platform";
import type { ConfigValues } from "../../src/platform/config-values";
import { createSqliteJobQueue } from "../../src/platform/node/job-queue";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import { testDb } from "../db";
import {
  createTestPlatform,
  createUser,
  fakeFetch,
  requestApp,
  subscribeFeed,
  unusedReadArticlePage,
  withStorageLimitBytes,
} from "../helpers";

/*
 * 検索の索引を連鎖で積む（docs/decisions/article-search.md の 3、jobs.md の 13）。記事は取得の仕事で入れ、
 * 索引の仕事は本物のジョブの表（枠 article-search）で動かす
 */

const PAGE_WORD = "抜いた本文だけの語";

const rss = (links: string[], tag: string) =>
  `<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Blog</title><link>https://blog.example/</link>
    ${links.map((link, i) => `<item><title>記事 ${i}</title><link>${link}</link><guid>${i}</guid><description>要約 ${i}</description><content:encoded><![CDATA[<p>フィードの本文 ${tag}本文${i}</p>]]></content:encoded></item>`).join("")}
  </channel></rss>`;

const PAGE_TEXT = `${PAGE_WORD}。抜いた本文には、記事の内容が段落ごとに書かれています。`.repeat(6);

function extractor(): PageContentExtractor {
  return {
    async extract() {
      const html = `<p>${PAGE_TEXT}</p>`;
      return { title: "記事", html, textLength: html.length };
    },
    readArticlePage: unusedReadArticlePage,
  };
}

/** 本物のジョブの表を持つ Platform。取得のフィードは、呼ぶたびに別のホストの記事を返す */
async function setUp(values: Partial<ConfigValues> = {}) {
  const user = await createUser();
  const feeds = new Map<string, string[]>();
  const fetched = fakeFetch((url) => {
    if (url.pathname === "/robots.txt") return new Response(null, { status: 404 });
    const links = feeds.get(url.href);
    if (links) return new Response(rss(links, url.hostname.split(".")[0] ?? ""));
    return new Response(`<html><body><article>${PAGE_TEXT}</article></body></html>`, {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  });
  const { platform: base } = createTestPlatform({
    fetch: fetched.fetch,
    pageContent: extractor(),
    configValues: defaultConfigValues(values),
  });
  const queue = createSqliteJobQueue(base.db);
  const platform: Platform = { ...base, jobs: queue };

  /** count 件の記事を持つフィードを購読して取得する。記事の本文の語は `<tag>本文<i>` */
  async function feed(count: number, tag = `t${crypto.randomUUID().slice(0, 8)}`) {
    const url = `https://${tag}.feeds.example/feed.xml`;
    feeds.set(
      url,
      Array.from({ length: count }, (_, i) => `https://${crypto.randomUUID()}.example.com/p/${i}`),
    );
    const subscribed = await subscribeFeed(platform, { userId: user.id, url });
    await runFetchFeed(platform, subscribed.id);
    const ids = (
      await platform.db
        .select({ id: articles.id })
        .from(articles)
        .where(eq(articles.feedId, subscribed.id))
        .orderBy(articles.guid)
        .all()
    ).map((row) => row.id);
    return { tag, ids };
  }

  /** ジョブの表の索引の仕事（枠と着手したか） */
  const indexJobs = async () =>
    (
      await testDb
        .prepare(
          "SELECT slot, attempts FROM job_queue WHERE json_extract(job, '$.type') = 'index-article-search' ORDER BY attempts",
        )
        .all<{ slot: string | null; attempts: number }>()
    ).results;

  /** 時期の来た仕事を 1 回取り出して、索引の仕事だけを動かす（ほかの仕事は動かさずに消す）。動かした索引の仕事の数 */
  async function runIndexOnce(p: Platform = platform): Promise<number> {
    let ran = 0;
    await queue.runDue(async (job) => {
      if (job.type !== "index-article-search") return;
      ran++;
      await runJob(p, job);
    }, 100);
    return ran;
  }

  /** 索引の仕事を、続きも含めて流しきる */
  async function drain(p: Platform = platform) {
    for (let round = 0; round < 100; round++) if ((await runIndexOnce(p)) === 0) return;
    throw new Error("index jobs did not settle");
  }

  async function search(keyword: string) {
    const { token } = await createAccessToken(platform.db, {
      userId: user.id,
      name: "search test",
      now: new Date(),
      purpose: "mcp",
      scopes: ["read"],
    });
    const client = new Client({ name: "search test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("https://sendo.example.com/mcp"), {
        fetch: async (input, init) =>
          createApp(platform).request(input instanceof Request ? input : String(input), init),
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const result = await client.callTool({ name: "search_articles", arguments: { keyword } });
    await client.close();
    return (result.structuredContent as { articles: { id: string; snippet: string }[] }).articles;
  }

  return { user, platform, queue, feed, indexJobs, runIndexOnce, drain, search };
}

const indexed = async () =>
  (
    await testDb
      .prepare("SELECT count(*) AS n FROM article_search_documents")
      .first<{ n: number }>()
  )?.n;

const revisionOf = async (articleId: string) =>
  (
    await testDb
      .prepare("SELECT revision FROM article_search_documents WHERE article_id = ?")
      .bind(articleId)
      .first<{ revision: string }>()
  )?.revision;

const pendingRow = (articleId: string) =>
  testDb
    .prepare("SELECT retry_at, queued_at FROM article_search_pending WHERE article_id = ?")
    .bind(articleId)
    .first<{ retry_at: number; queued_at: number }>();

/** count 件の、本文のない記事を入れる（行を入れた文の中で、新しい記事の待ちに入る） */
async function insertPlainArticles(platform: Platform, count: number) {
  const feed = await subscribeFeed(platform, {});
  const published = new Date("2026-09-01T00:00:00Z");
  const rows = Array.from({ length: count }, (_, i) => ({
    id: crypto.randomUUID(),
    guid: String(i).padStart(5, "0"),
    feedId: feed.id,
    title: `記事 ${i}`,
    url: null,
    summary: null,
    author: null,
    publishedAt: published,
    createdAt: published,
  }));
  await insertArticles(platform.db, rows);
  return rows.map((row) => row.id);
}

beforeEach(async () => {
  await testDb.exec("DELETE FROM feeds");
  await testDb.exec("DELETE FROM job_queue");
  await testDb.exec("DELETE FROM article_search_pending");
  // 遡及は終えた状態から始める（遡及を確かめるテストで戻す）
  await testDb.exec("UPDATE article_search_state SET backfill_done = 1 WHERE id = 1");
  await testDb.exec(
    "UPDATE storage_usage SET limit_bytes = 268435456, feed_limit_bytes = 268435456 WHERE id = 1",
  );
});

describe("待ちを積んだ処理が、索引の仕事を積む", () => {
  it("取得の仕事で取り込むと、定期実行を動かさずに索引の仕事が積まれ、動かすと MCP の search_articles で見つかる", async () => {
    const t = await setUp();
    const { tag, ids } = await t.feed(2);
    expect(await t.indexJobs()).toEqual([{ slot: "article-search", attempts: 0 }]);

    await t.drain();
    expect((await t.search(`${tag}本文1`)).map((a) => a.id)).toEqual([ids[1]]);
    expect(await t.indexJobs()).toEqual([]);
  });

  it("ページの本文を抜く仕事で抜くと、索引の仕事が積まれ、索引の版が page: に書き直される", async () => {
    const t = await setUp();
    const { ids } = await t.feed(1);
    await t.drain();
    const [id] = ids;
    if (!id) throw new Error("no article");
    expect(await revisionOf(id)).toMatch(/^feed:/);
    expect(await t.search(PAGE_WORD)).toEqual([]);

    await runJob(t.platform, { type: "extract-page", articleId: id });
    expect(await t.indexJobs()).toEqual([{ slot: "article-search", attempts: 0 }]);
    await t.drain();
    expect(await revisionOf(id)).toMatch(/^page:/);
    expect((await t.search(PAGE_WORD)).map((a) => a.id)).toEqual([id]);
  });

  it("読者が開いたときにリクエストの中で抜いても、索引の仕事が積まれ、版が page: に書き直される", async () => {
    const t = await setUp();
    const { ids } = await t.feed(1);
    await t.drain();
    const [id] = ids;
    if (!id) throw new Error("no article");

    const res = await requestApp(t.platform, `/api/v1/articles/${id}/content?source=page`, {
      token: t.user.token,
    });
    expect(res.status).toBe(200);
    expect(await t.indexJobs()).toEqual([{ slot: "article-search", attempts: 0 }]);
    await t.drain();
    expect(await revisionOf(id)).toMatch(/^page:/);
  });

  it("新しい記事がなければ、取得の仕事は索引の仕事を積まない", async () => {
    const t = await setUp();
    await t.feed(0);
    expect(await t.indexJobs()).toEqual([]);
  });

  it("索引の仕事を積めなくても、取り込みは失敗にせず、定期実行が積んだ仕事で索引に入る", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await setUp();
    const enqueue = t.queue.enqueue.bind(t.queue);
    t.platform.jobs = {
      ...t.queue,
      enqueue: async (jobs, options) => {
        if (jobs.some((job) => job.type === "index-article-search")) throw new Error("busy");
        return enqueue(jobs, options);
      },
    };
    await t.feed(1);
    expect(warn).toHaveBeenCalled();
    expect(await t.indexJobs()).toEqual([]);

    t.platform.jobs = t.queue;
    await runScheduled(t.platform, new Date("2026-12-01T12:10:00Z"));
    await t.drain();
    expect(await indexed()).toBeGreaterThanOrEqual(1);
    expect(
      await testDb.prepare("SELECT count(*) AS n FROM article_search_pending").first(),
    ).toEqual({ n: 0 });
  });
});

describe("同時に 1 本", () => {
  it("未着手の索引の仕事があれば積み増さず、動いている間に積んだ待ちも取りこぼさずに索引に入る", async () => {
    const t = await setUp();
    const first = await t.feed(1);
    const second = await t.feed(1);
    // 2 回の取得で、未着手の仕事は 1 つだけ
    expect(await t.indexJobs()).toEqual([{ slot: "article-search", attempts: 0 }]);

    // 仕事が本文を読んでいる間に、別のフィードの取得が記事を入れて、索引の仕事を積む
    let third: { tag: string; ids: string[] } | undefined;
    const content = t.platform.content;
    const get = content.get.bind(content);
    const during: Platform = {
      ...t.platform,
      content: {
        ...content,
        get: async (key) => {
          if (!third) {
            third = await t.feed(1);
            // 着手済みの仕事があっても、未着手の仕事を 1 つ積む
            expect(await t.indexJobs()).toEqual([
              { slot: "article-search", attempts: 0 },
              { slot: "article-search", attempts: 1 },
            ]);
          }
          return get(key);
        },
      },
    };
    expect(await t.runIndexOnce(during)).toBe(1);
    await t.drain();
    expect(third).toBeDefined();
    for (const { tag, ids } of [first, second, third ?? first]) {
      expect((await t.search(`${tag}本文0`)).map((a) => a.id)).toEqual(ids);
    }
    expect(await t.indexJobs()).toEqual([]);
  });

  it("着手済みの索引の仕事があれば、未着手の仕事を取り出さない", async () => {
    const t = await setUp();
    await t.feed(1);
    let ran = 0;
    await t.queue.runDue(async (job) => {
      if (job.type !== "index-article-search") return;
      ran++;
      // 動いている間に積むと、未着手の仕事が 1 つできるが、取り出さない
      await enqueueArticleSearch(t.platform);
      await enqueueArticleSearch(t.platform);
      expect(await t.indexJobs()).toEqual([
        { slot: "article-search", attempts: 0 },
        { slot: "article-search", attempts: 1 },
      ]);
      expect(await t.queue.runDue(async () => {})).toBe(0);
    }, 100);
    expect(ran).toBe(1);
    expect(await t.indexJobs()).toEqual([{ slot: "article-search", attempts: 0 }]);
  });
});

describe("1 つの仕事の上限と続き（SEARCH_INDEX_PER_JOB_COUNT）", () => {
  for (const [count, continues] of [
    [50, false],
    [51, true],
  ] as const) {
    it(`待ちが ${count} 件なら、1 つの仕事で 50 件を索引し、続きの仕事を${continues ? "積む" : "積まない"}`, async () => {
      const t = await setUp();
      await insertPlainArticles(t.platform, count);
      await enqueueArticleSearch(t.platform);
      expect(await t.runIndexOnce()).toBe(1);
      expect(await indexed()).toBe(50);
      expect(await t.indexJobs()).toEqual(
        continues ? [{ slot: "article-search", attempts: 0 }] : [],
      );
      await t.drain();
      expect(await indexed()).toBe(count);
    });
  }

  it("環境変数で 1 件にすると、1 つの仕事で 1 件ずつ進み、続きの仕事で流しきる", async () => {
    const t = await setUp({ searchIndexPerJobCount: 1 });
    await insertPlainArticles(t.platform, 3);
    await enqueueArticleSearch(t.platform);
    for (let round = 1; round <= 3; round++) {
      expect(await t.runIndexOnce()).toBe(1);
      expect(await indexed(), `${round}`).toBe(round);
    }
    expect(await t.indexJobs()).toEqual([]);
  });

  it("1 日の件数の上限はなく、1,500 件を超えて書いたあとでも、新しい記事が索引に入る", async () => {
    const t = await setUp({ searchIndexPerJobCount: 500 });
    await insertPlainArticles(t.platform, 1501);
    await enqueueArticleSearch(t.platform);
    await t.drain();
    expect(await indexed()).toBe(1501);

    const { tag, ids } = await t.feed(1);
    await t.drain();
    expect((await t.search(`${tag}本文0`)).map((a) => a.id)).toEqual(ids);
  });
});

describe("拾う順", () => {
  it("新しい記事の待ちを積んだ時刻の古い順に、遡及の待ちより先に拾う", async () => {
    const t = await setUp({ searchIndexPerJobCount: 1 });
    const ids = await insertPlainArticles(t.platform, 4);
    const [backfill, newest, oldest, middle] = ids;
    // 積んだ時刻：oldest < middle < newest。backfill は遡及の待ち（積んだ時刻なし）
    for (const [id, queuedAt] of [
      [backfill, 0],
      [newest, "unixepoch() - 10"],
      [oldest, "unixepoch() - 300"],
      [middle, "unixepoch() - 200"],
    ] as const) {
      await testDb.exec(
        `UPDATE article_search_pending SET queued_at = ${queuedAt} WHERE article_id = '${id}'`,
      );
    }
    const order: string[] = [];
    await enqueueArticleSearch(t.platform);
    for (let round = 0; round < 4; round++) {
      await t.runIndexOnce();
      const [row] = (
        await testDb
          .prepare("SELECT article_id FROM article_search_documents ORDER BY id DESC LIMIT 1")
          .all<{ article_id: string }>()
      ).results;
      if (row) order.push(row.article_id);
    }
    expect(order).toEqual([oldest, middle, newest, backfill]);
  });

  it("遡及の待ちは、記事の ID の順に拾う", async () => {
    const t = await setUp({ searchIndexPerJobCount: 1 });
    const ids = await insertPlainArticles(t.platform, 3);
    await testDb.exec("UPDATE article_search_pending SET queued_at = 0");
    await enqueueArticleSearch(t.platform);
    const order: string[] = [];
    for (let round = 0; round < 3; round++) {
      await t.runIndexOnce();
      const row = await testDb
        .prepare("SELECT article_id FROM article_search_documents ORDER BY id DESC LIMIT 1")
        .first<{ article_id: string }>();
      if (row) order.push(row.article_id);
    }
    expect(order).toEqual([...ids].sort());
  });
});

describe("遡及（SEARCH_INDEX_BACKFILL_PER_SCHEDULE_COUNT）", () => {
  const BACKGROUND = new Date("2026-12-01T12:10:00Z");

  /** 索引も待ちもない記事を count 件作り、遡及を先頭に戻す */
  async function unindexed(platform: Platform, count: number) {
    const ids = await insertPlainArticles(platform, count);
    await testDb.exec("DELETE FROM article_search_pending");
    await testDb.exec(
      "UPDATE article_search_state SET backfill_after = NULL, backfill_done = 0 WHERE id = 1",
    );
    return ids;
  }
  const state = () =>
    testDb
      .prepare("SELECT backfill_after AS after, backfill_done AS done FROM article_search_state")
      .first<{ after: string | null; done: number }>();
  const pendingCount = async () =>
    (
      await testDb
        .prepare("SELECT count(*) AS n FROM article_search_pending WHERE queued_at = 0")
        .first<{ n: number }>()
    )?.n;

  for (const [count, roundsToDone] of [
    [2, 1],
    [3, 2],
    [4, 2],
  ] as const) {
    it(`上限 3 件で、索引のない記事が ${count} 件なら、裏の区切りごとに 3 件まで待ちに入れ、${roundsToDone} 回で遡及を終える`, async () => {
      const t = await setUp({ searchIndexBackfillPerScheduleCount: 3 });
      const ids = await unindexed(t.platform, count);
      await runScheduled(t.platform, BACKGROUND);
      expect(await pendingCount()).toBe(Math.min(count, 3));
      expect(await t.indexJobs()).toEqual([{ slot: "article-search", attempts: 0 }]);
      expect((await state())?.done).toBe(roundsToDone === 1 ? 1 : 0);
      await t.drain();
      expect(await indexed()).toBe(Math.min(count, 3));

      await runScheduled(t.platform, BACKGROUND);
      expect((await state())?.done).toBe(1);
      await t.drain();
      expect(await indexed()).toBe(count);
      expect((await state())?.after).toBe([...ids].sort().at(-1));
    });
  }

  it("裏の区切りでないときは、遡及を進めない", async () => {
    const t = await setUp();
    await unindexed(t.platform, 2);
    await runScheduled(t.platform, new Date("2026-12-01T12:05:00Z"));
    expect(await pendingCount()).toBe(0);
    expect(await state()).toEqual({ after: null, done: 0 });
  });

  it("時期の来た新しい記事の待ちがあれば遡及を進めず、再試行の時刻を後へ回した待ちだけなら進める", async () => {
    const t = await setUp({ searchIndexBackfillPerScheduleCount: 3 });
    await unindexed(t.platform, 2);
    const [fresh] = await insertPlainArticles(t.platform, 1);
    if (!fresh) throw new Error("no article");

    await runScheduled(t.platform, BACKGROUND);
    expect(await pendingCount()).toBe(0);
    expect(await state()).toEqual({ after: null, done: 0 });

    await testDb.exec(
      `UPDATE article_search_pending SET retry_at = unixepoch() + 3600 WHERE article_id = '${fresh}'`,
    );
    await runScheduled(t.platform, BACKGROUND);
    expect(await pendingCount()).toBe(2);
    expect((await state())?.done).toBe(1);
  });
});

describe("失敗と容量", () => {
  it("1 件の本文の読み出しに失敗しても、その記事の再試行の時刻を後へ回して、ほかの記事を索引する", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await setUp();
    const { ids } = await t.feed(3);
    const [, broken] = ids;
    if (!broken) throw new Error("no article");
    const key = (
      await testDb
        .prepare("SELECT content_key AS key FROM articles WHERE id = ?")
        .bind(broken)
        .first<{ key: string }>()
    )?.key;
    const content = t.platform.content;
    const get = content.get.bind(content);
    const failing: Platform = {
      ...t.platform,
      content: {
        ...content,
        get: async (k) => {
          if (k === key) throw new Error("disk error");
          return get(k);
        },
      },
    };
    await t.drain(failing);
    expect(await indexed()).toBe(2);
    expect((await pendingRow(broken))?.retry_at).toBeGreaterThan(Date.now() / 1000 + 3000);
    expect(await t.indexJobs()).toEqual([]);
  });

  it("1 件の処理で例外が出ても、その記事の再試行の時刻を後へ回して、ほかの記事を索引する", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await setUp();
    const ids = await insertPlainArticles(t.platform, 3);
    const [, broken] = ids;
    if (!broken) throw new Error("no article");
    const failing: Platform = {
      ...t.platform,
      articleSearch: {
        ...t.platform.articleSearch,
        store: async (input) => {
          if (input.articleId === broken) throw new Error("SQLITE_BUSY");
          return t.platform.articleSearch.store(input);
        },
      },
    };
    await enqueueArticleSearch(t.platform);
    await t.drain(failing);
    expect(await indexed()).toBe(2);
    expect((await pendingRow(broken))?.retry_at).toBeGreaterThan(Date.now() / 1000 + 3000);
  });

  it("索引の仕事が途中で落ちても、定期実行が積んだ仕事で残りの記事が索引に入る", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await setUp({ searchIndexPerJobCount: 2 });
    await insertPlainArticles(t.platform, 3);
    await enqueueArticleSearch(t.platform);
    // 2 件を書いたあと、続きを積む前に落ちる
    const crashing: Platform = {
      ...t.platform,
      articleSearch: {
        ...t.platform.articleSearch,
        hasDue: async () => {
          throw new Error("process crashed");
        },
      },
    };
    expect(await t.runIndexOnce(crashing)).toBe(1);
    expect(await indexed()).toBe(2);
    // 落ちた仕事はやり直しを待っている（着手済み）。定期実行が、残りを拾う未着手の仕事を積む
    await runScheduled(t.platform, new Date("2026-12-01T12:10:00Z"));
    expect((await t.indexJobs()).map((job) => job.attempts)).toEqual([0, 1]);
    await testDb.exec(
      "DELETE FROM job_queue WHERE json_extract(job, '$.type') = 'index-article-search' AND attempts > 0",
    );
    await t.drain();
    expect(await indexed()).toBe(3);
  });

  for (const [over, stored] of [
    [0, true],
    [1, false],
  ] as const) {
    it(`書いたあとの使用量が上限の 80% ${over === 0 ? "ちょうどなら書き" : "を 1 バイト超えるなら書かない"}`, async () => {
      const t = await setUp({ searchIndexPerJobCount: 1 });
      const [id] = await insertPlainArticles(t.platform, 1);
      if (!id) throw new Error("no article");
      // 記事「記事 0」の索引の見積もりは 512 + 8 バイト × 8 = 576 バイト。上限 5,000 バイトの 80% は 4,000
      const before = await testDb
        .prepare("SELECT bytes FROM storage_usage WHERE id = 1")
        .first<{ bytes: number }>();
      await testDb.exec(`UPDATE storage_usage SET bytes = ${4000 - 576 + over} WHERE id = 1`);
      try {
        const limited = withStorageLimitBytes(t.platform, 5000);
        await enqueueArticleSearch(limited);
        await t.runIndexOnce(limited);
        expect(await indexed()).toBe(stored ? 1 : 0);
        expect(await pendingRow(id)).toEqual(stored ? null : expect.anything());
      } finally {
        await testDb.exec(
          `UPDATE storage_usage SET bytes = ${before?.bytes ?? 0}, limit_bytes = 268435456 WHERE id = 1`,
        );
      }
    });
  }

  it("容量が上限の 80% を超えるときは、索引を書かずに待ちに残し、続きの仕事を積まない", async () => {
    const t = await setUp({ searchIndexPerJobCount: 1 });
    const ids = await insertPlainArticles(t.platform, 2);
    const usage = await testDb
      .prepare("SELECT bytes FROM storage_usage WHERE id = 1")
      .first<{ bytes: number }>();
    // 今の使用量のちょうど上限で、索引を 1 行も書けない
    const full = withStorageLimitBytes(t.platform, usage?.bytes ?? 0);
    await enqueueArticleSearch(full);
    expect(await t.runIndexOnce(full)).toBe(1);
    expect(await indexed()).toBe(0);
    for (const id of ids) expect(await pendingRow(id)).toBeDefined();
    // 時期の来た待ち（2 件目）が残っていても、続きの仕事は積まない
    const retryAts = await Promise.all(ids.map(async (id) => (await pendingRow(id))?.retry_at));
    expect(retryAts.filter((at) => at === 0)).toHaveLength(1);
    expect(await t.indexJobs()).toEqual([]);
  });
});
