/**
 * フィードの予算による片付け（docs/decisions/retention.md の 8。sendo-feed/sendo#742）。取り込みを予算で断ることと集計は
 * test/db/feed-storage.test.ts
 */
import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { insertArticles } from "../../src/db/articles";
import { deliverNewArticles, setArticleState } from "../../src/db/inbox";
import { configureStorage, readFeedStorageUsage, readStorageUsage } from "../../src/db/storage";
import { runCleanUp } from "../../src/jobs/clean-up";
import { reclaimFeedStorage } from "../../src/jobs/feed-storage";
import { runFetchFeed } from "../../src/jobs/fetch-feed";
import { runJob } from "../../src/jobs/index";
import type { Job } from "../../src/jobs/job";
import { reclaimStorage } from "../../src/jobs/storage";
import { storageLimits } from "../../src/platform/resolve-config-values";
import { testDb } from "../db";
import {
  createTestPlatform,
  fakeFetch,
  setFeedStorageBudgetBytes,
  setStorageLimitBytes,
  statementHook,
  subscribeFeed,
  TEST_USER,
} from "../helpers";

type Platform = ReturnType<typeof createTestPlatform>["platform"];

/** フィードが出す記事 */
const rss = (guids: readonly string[]) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${guids
    .map(
      (guid) =>
        `<item><guid>${guid}</guid><title>${guid}</title><link>https://example.com/${guid}</link></item>`,
    )
    .join("")}</channel></rss>`;

/** フィードの URL ごとに、出す記事を差し替えられる取得 */
function world() {
  const served = new Map<string, readonly string[]>();
  const { fetch } = fakeFetch(
    (url) =>
      new Response(rss(served.get(url.href) ?? []), {
        headers: { etag: `"${(served.get(url.href) ?? []).join(",")}"` },
      }),
  );
  const { platform, enqueued } = createTestPlatform({ fetch });
  // 全体の上限は十分に大きくし、フィードの予算だけを効かせる
  setStorageLimitBytes(platform, 64 * 1024 * 1024, 5);
  return { platform, enqueued, served };
}

/**
 * 購読したフィードに、古い順の記事を入れて受信箱に配る（フィードにはもう載っていない記事）。取り込みの時刻を決めて
 * 古い順を確かめるため、記事の行は直接入れる
 */
async function seed(platform: Platform, count: number, prefix = "a") {
  const feed = await subscribeFeed(platform, {});
  const ids = Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(2, "0")}`);
  await insertArticles(
    platform.db,
    ids.map((guid, i) => ({
      id: `${feed.id}-${guid}`,
      feedId: feed.id,
      guid,
      url: `https://example.com/${guid}`,
      title: guid,
      summary: null,
      author: null,
      publishedAt: new Date(0),
      createdAt: new Date(1000 + i),
      inCurrentFeed: false,
    })),
  );
  await deliverNewArticles(platform.db, { feedId: feed.id }, platform.syncUpdates.notify);
  return { feed, ids: ids.map((guid) => `${feed.id}-${guid}`) };
}

const used = async (platform: Platform, feedId: string) =>
  (await readFeedStorageUsage(platform.db, feedId))?.bytes ?? 0;

const remaining = async (feedId: string) =>
  (
    await testDb
      .prepare("SELECT id FROM articles WHERE feed_id = ? ORDER BY created_at, id")
      .bind(feedId)
      .all<{ id: string }>()
  ).results.map(({ id }) => id);

/** 予算の 90% と 80% が、JavaScript でも SQLite でも割り切れる予算（10 の倍数で、掛けた値が整数のもの） */
function roundBudget(atLeast: number): number {
  for (let budget = Math.ceil(atLeast / 10) * 10; ; budget += 10) {
    const start = budget * 0.9;
    if (Number.isInteger(start) && Number.isInteger(budget * 0.8)) return budget;
  }
}

/**
 * 一番新しい記事のタイトルの長さで、フィードの使用量をちょうど bytes にする（記事の行の大きさの変化はトリガーが数える。
 * タイトルを変えると索引の行も変わりうるので、合うまで直す）
 */
async function padTo(platform: Platform, feedId: string, articleId: string, bytes: number) {
  // 予算は、本番と同じく設定から DB に書いてから比べる（記事の行を大きくする書き込みも予算で断られうる）
  await configureStorage(platform.db, storageLimits(platform.configValues));
  for (let round = 0; round < 4 && (await used(platform, feedId)) !== bytes; round++) {
    const title = await testDb
      .prepare("SELECT title FROM articles WHERE id = ?")
      .bind(articleId)
      .first<string>("title");
    const length = (title ?? "").length + bytes - (await used(platform, feedId));
    if (length < 0) throw new Error("cannot pad below the current usage");
    await testDb
      .prepare("UPDATE articles SET title = ? WHERE id = ?")
      .bind("x".repeat(length), articleId)
      .run();
  }
  expect(await used(platform, feedId)).toBe(bytes);
}

/** 取得の仕事が積んだフィードの片付けの仕事 */
const reclaimJobs = (enqueued: readonly Job[]) =>
  enqueued.filter((job) => job.type === "reclaim-feed-storage");

/** 積まれた仕事を、本番と同じ入口で動かす */
async function runEnqueued(platform: Platform, enqueued: Job[]) {
  const jobs = reclaimJobs(enqueued);
  enqueued.length = 0;
  for (const job of jobs) await runJob(platform, job);
}

/** その日の回数をすでに使い切ったことにする */
const exhaustToday = (feedId: string, batches = 10) =>
  testDb
    .prepare(
      `INSERT INTO feed_storage_reclaims (feed_id, eviction_day, eviction_batches) VALUES (?1, cast(unixepoch() / 86400 as integer), ?2)
      ON CONFLICT (feed_id) DO UPDATE SET eviction_day = excluded.eviction_day, eviction_batches = excluded.eviction_batches`,
    )
    .bind(feedId, batches)
    .run();

beforeEach(async () => {
  await testDb.exec("DELETE FROM feeds");
  await testDb.exec("DELETE FROM feed_storage_reclaims");
  await testDb.exec("DELETE FROM content_notes");
  await testDb.exec("DELETE FROM content_sizes");
  await testDb.exec(
    "UPDATE storage_usage SET limit_bytes = 67108864, feed_limit_bytes = 67108864, reclaiming = 0, eviction_batches = 0, eviction_day = -1, reclaim_token = null, reclaim_until = 0 WHERE id = 1",
  );
});

describe("片付けを始める使用量と目指す量（docs/decisions/retention.md の 8）", () => {
  it("予算の 90% ちょうどで、取得の仕事が片付けを積み、80% まで古い記事から消す。消しすぎない", async () => {
    const { platform, enqueued, served } = world();
    const { feed, ids } = await seed(platform, 10);
    const budget = roundBudget((await used(platform, feed.id)) / 0.9 + 100);
    setFeedStorageBudgetBytes(platform, budget);
    await padTo(platform, feed.id, ids[9] as string, budget * 0.9);

    // 取得の仕事が、取り込みのあとで圧迫を見て、フィードの片付けを積む
    served.set(feed.url, []);
    expect(await runFetchFeed(platform, feed.id)).toMatchObject({ status: "fetched" });
    expect(reclaimJobs(enqueued)).toEqual([{ type: "reclaim-feed-storage", feedId: feed.id }]);
    const before = await used(platform, feed.id);
    await runEnqueued(platform, enqueued);

    const left = await remaining(feed.id);
    const after = await used(platform, feed.id);
    expect(after).toBeLessThanOrEqual(budget * 0.8);
    // 古い順に消え、1 件少なく消していたら 80% を超えていた
    expect(left).toEqual(ids.slice(ids.length - left.length));
    expect(left.length).toBeLessThan(ids.length);
    const lastRemoved = ids[ids.length - left.length - 1] as string;
    const lastRemovedBytes = (before - after) / (ids.length - left.length);
    expect(after + lastRemovedBytes).toBeGreaterThan(budget * 0.8);
    expect(lastRemoved).toBeDefined();
    // 受信箱の行も消えている
    const inbox = await testDb
      .prepare(
        "SELECT count(*) AS n FROM user_articles WHERE article_id IN (SELECT id FROM articles WHERE feed_id = ?)",
      )
      .bind(feed.id)
      .first<number>("n");
    expect(inbox).toBe(left.length);
  });

  it("予算の 90% の 1 バイト手前では、取得の仕事は片付けを積まず、片付けても消えない", async () => {
    const { platform, enqueued, served } = world();
    const { feed, ids } = await seed(platform, 10);
    const budget = roundBudget((await used(platform, feed.id)) / 0.9 + 100);
    setFeedStorageBudgetBytes(platform, budget);
    await padTo(platform, feed.id, ids[9] as string, budget * 0.9 - 1);

    served.set(feed.url, []);
    await runFetchFeed(platform, feed.id);
    expect(reclaimJobs(enqueued)).toEqual([]);
    expect(await reclaimFeedStorage(platform, feed.id)).toEqual({ inbox: 0, articles: 0 });
    // 1 日 1 回の片付けも積まない
    await runCleanUp(platform);
    expect(reclaimJobs(enqueued)).toEqual([]);
    expect(await remaining(feed.id)).toEqual(ids);
  });

  it("消す予定の本文の分を差し引いて目指す量を求め、本文が消えるのを待つ間に消しすぎない", async () => {
    const { platform } = world();
    const { feed, ids } = await seed(platform, 10);
    const budget = roundBudget((await used(platform, feed.id)) / 0.8 + 100);
    setFeedStorageBudgetBytes(platform, budget);
    // 記事は予算の 80% まで。ほかに、記事を消したあとで置き場にまだ残っている本文（書き留めのある、どの行にも入って
    // いない確保の行）が予算の 10% あり、合わせて 90% になる
    await padTo(platform, feed.id, ids[9] as string, budget * 0.8);
    const pendingBytes = budget * 0.9 - budget * 0.8;
    await testDb
      .prepare(
        "INSERT INTO content_sizes (key, bytes, feed_id, article_id) VALUES ('feed/gone', ?1, ?2, 'gone')",
      )
      .bind(pendingBytes - 256, feed.id)
      .run();
    await testDb.exec("INSERT INTO content_notes (key, created_at) VALUES ('feed/gone', 0)");
    expect(await used(platform, feed.id)).toBe(budget * 0.9);
    // 本文を消せば 80% まで下がるので、記事は消さない
    expect(await reclaimFeedStorage(platform, feed.id)).toEqual({ inbox: 0, articles: 0 });
    expect(await remaining(feed.id)).toEqual(ids);
    // 書き留めがなく（消す予定でなく）残る分なら、記事を消して 80% を目指す
    await testDb.exec("DELETE FROM content_notes WHERE key = 'feed/gone'");
    expect((await reclaimFeedStorage(platform, feed.id)).articles).toBeGreaterThan(0);
    expect(await used(platform, feed.id)).toBeLessThanOrEqual(budget * 0.8);
  });

  it("1 日 1 回の片付けは、予算の 90% 以上のフィードにだけ片付けの仕事を積み、ほかのフィードは片付けない", async () => {
    const { platform, enqueued } = world();
    const pressed = await seed(platform, 10, "p");
    const calm = await seed(platform, 10, "c");
    const budget = roundBudget((await used(platform, pressed.feed.id)) / 0.9 + 100);
    setFeedStorageBudgetBytes(platform, budget);
    await padTo(platform, pressed.feed.id, pressed.ids[9] as string, budget * 0.9);

    await runCleanUp(platform);
    expect(reclaimJobs(enqueued)).toEqual([
      { type: "reclaim-feed-storage", feedId: pressed.feed.id },
    ]);
    await runEnqueued(platform, enqueued);
    expect(await used(platform, pressed.feed.id)).toBeLessThanOrEqual(budget * 0.8);
    expect(await remaining(calm.feed.id)).toEqual(calm.ids);
  });
});

describe("片付けの途中と、数え終わる前", () => {
  it("90% で始めた片付けは、80% を超えている間、1 日 1 回の片付けから続き、80% ちょうどで終える", async () => {
    const { platform, enqueued } = world();
    platform.configValues = { ...platform.configValues, storageEvictionPerJobCount: 1 };
    const { feed, ids } = await seed(platform, 10);
    const budget = roundBudget(((await used(platform, feed.id)) / 10) * 40);
    setFeedStorageBudgetBytes(platform, budget);
    await padTo(platform, feed.id, ids[9] as string, budget * 0.9);
    // 1 件だけ消して、90% を下回る（80% は超えている）
    expect((await reclaimFeedStorage(platform, feed.id)).articles).toBe(1);
    const between = await used(platform, feed.id);
    expect(between).toBeLessThan(budget * 0.9);
    expect(between).toBeGreaterThan(budget * 0.8);
    // 1 日 1 回の片付けが続きを積み、続きを消す
    await runCleanUp(platform);
    expect(reclaimJobs(enqueued)).toEqual([{ type: "reclaim-feed-storage", feedId: feed.id }]);
    await runEnqueued(platform, enqueued);
    expect(await remaining(feed.id)).toEqual(ids.slice(2));
    // 80% ちょうどまで下がったら、途中の印を落とし、それ以上は消さない
    await padTo(platform, feed.id, ids[9] as string, budget * 0.8);
    expect(await reclaimFeedStorage(platform, feed.id)).toEqual({ inbox: 0, articles: 0 });
    const row = await testDb
      .prepare("SELECT reclaiming FROM feed_storage_reclaims WHERE feed_id = ?")
      .bind(feed.id)
      .first<number>("reclaiming");
    expect(row).toBe(0);
    await runCleanUp(platform);
    expect(reclaimJobs(enqueued)).toEqual([]);
    expect(await remaining(feed.id)).toEqual(ids.slice(2));
  });

  it("既存の本文を数え終わるまでは、フィードの予算による片付けもしない", async () => {
    const { platform } = world();
    const { feed, ids } = await seed(platform, 10);
    const budget = roundBudget((await used(platform, feed.id)) / 0.9 + 100);
    setFeedStorageBudgetBytes(platform, budget);
    await padTo(platform, feed.id, ids[9] as string, budget * 0.9);
    // まだ測っていない既存の本文（どのフィードにも数えない）
    await testDb.exec("INSERT INTO content_sizes (key, bytes) VALUES ('feed/unmeasured', NULL)");
    expect(await reclaimFeedStorage(platform, feed.id)).toEqual({ inbox: 0, articles: 0 });
    expect(await remaining(feed.id)).toEqual(ids);
    await testDb.exec("DELETE FROM content_sizes WHERE key = 'feed/unmeasured'");
    expect((await reclaimFeedStorage(platform, feed.id)).articles).toBeGreaterThan(0);
  });
});

describe("守る記事（docs/decisions/retention.md の 3、8）", () => {
  it("スター付きの記事とフィードに載っている記事は消えず、それだけで予算が埋まれば新しい記事を保存せず、ログに出す", async () => {
    const { platform, enqueued, served } = world();
    const { feed, ids } = await seed(platform, 3);
    // いちばん古い記事にスターを付ける（フィードの予算には数えない）
    await setArticleState(platform.db, {
      userId: TEST_USER.id,
      articleId: ids[0] as string,
      starred: true,
      now: new Date(),
    });
    // フィードに今載っている記事を取り込む
    served.set(feed.url, ["n1", "n2", "n3", "n4"]);
    await runFetchFeed(platform, feed.id);
    // 載っていない古い記事（スターなし）を消したあとの使用量で、予算がほぼ埋まるようにする
    const listedBytes =
      (await used(platform, feed.id)) -
      ((await testDb
        .prepare(
          "SELECT sum(attached_bytes + content_bytes) AS b FROM article_feed_storage WHERE article_id IN (?1, ?2)",
        )
        .bind(ids[1], ids[2])
        .first<number>("b")) ?? 0);
    setFeedStorageBudgetBytes(platform, listedBytes + 10);
    enqueued.length = 0;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // 新しい記事は予算に入らず断られ、フィードの片付けを積む
      served.set(feed.url, ["n1", "n2", "n3", "n4", "n5"]);
      expect(await runFetchFeed(platform, feed.id)).toEqual({ status: "feed-storage-full" });
      expect(reclaimJobs(enqueued)).toEqual([{ type: "reclaim-feed-storage", feedId: feed.id }]);
      await runEnqueued(platform, enqueued);
      // 載っていない古い記事だけが消える。スター付きの記事と載っている記事は残る
      const left = await remaining(feed.id);
      expect(left).toContain(ids[0]);
      expect(left).not.toContain(ids[1]);
      expect(left).not.toContain(ids[2]);
      expect(left).toHaveLength(1 + 4);
      // 守った記事だけで予算が埋まっている。片付けても消えず、構造化ログに出し、新しい記事は保存されない
      warn.mockClear();
      expect(await reclaimFeedStorage(platform, feed.id)).toEqual({ inbox: 0, articles: 0 });
      expect(warn).toHaveBeenCalledWith(
        "feed_storage_budget_reached",
        expect.objectContaining({ feedId: feed.id }),
      );
      expect(await runFetchFeed(platform, feed.id)).toEqual({ status: "feed-storage-full" });
      expect(await remaining(feed.id)).toHaveLength(5);
    } finally {
      warn.mockRestore();
    }
  });

  it("誰も購読していないフィードでは、載っている記事も片付ける", async () => {
    const { platform } = world();
    const { feed, ids } = await seed(platform, 10);
    await testDb
      .prepare("UPDATE articles SET in_current_feed = 1 WHERE feed_id = ?")
      .bind(feed.id)
      .run();
    await testDb
      .prepare("UPDATE subscriptions SET deleted_at = 1 WHERE feed_id = ?")
      .bind(feed.id)
      .run();
    const budget = roundBudget((await used(platform, feed.id)) / 0.9 + 100);
    setFeedStorageBudgetBytes(platform, budget);
    await padTo(platform, feed.id, ids[9] as string, budget * 0.9);
    expect((await reclaimFeedStorage(platform, feed.id)).articles).toBeGreaterThan(0);
    expect(await used(platform, feed.id)).toBeLessThanOrEqual(budget * 0.8);
  });
});

describe("1 日の回数（docs/decisions/retention.md の 8）", () => {
  it("1 つのフィードが 10 回を使い切ると 11 回目は翌日まで起きず、ほかのフィードと全体の片付けは進む", async () => {
    const { platform } = world();
    platform.configValues = { ...platform.configValues, storageEvictionPerJobCount: 1 };
    const heavy = await seed(platform, 20, "h");
    const other = await seed(platform, 20, "o");
    // 1 件ずつ 11 回消しても 80% に届かないよう、予算を記事 200 件分にし、いちばん新しい記事で 90% まで埋める
    const budget = roundBudget(((await used(platform, heavy.feed.id)) / 20) * 200);
    setFeedStorageBudgetBytes(platform, budget);
    await padTo(platform, heavy.feed.id, heavy.ids[19] as string, budget * 0.9);
    await padTo(platform, other.feed.id, other.ids[19] as string, budget * 0.9);

    for (let round = 0; round < 10; round++) {
      expect((await reclaimFeedStorage(platform, heavy.feed.id)).articles).toBe(1);
    }
    // 11 回目は起きない
    expect(await reclaimFeedStorage(platform, heavy.feed.id)).toEqual({ inbox: 0, articles: 0 });
    expect(await remaining(heavy.feed.id)).toEqual(heavy.ids.slice(10));
    // ほかのフィードは、自分の回数で進む
    expect((await reclaimFeedStorage(platform, other.feed.id)).articles).toBe(1);
    // 全体の片付けも、全体の回数で進む
    const usage = await readStorageUsage(platform.db);
    setStorageLimitBytes(platform, Math.ceil(usage.bytes / 0.95), 100);
    setFeedStorageBudgetBytes(platform, budget);
    expect((await reclaimStorage(platform)).articles).toBe(1);

    // 翌日（UTC）になれば、また進む
    await testDb
      .prepare("UPDATE feed_storage_reclaims SET eviction_day = eviction_day - 1 WHERE feed_id = ?")
      .bind(heavy.feed.id)
      .run();
    expect((await reclaimFeedStorage(platform, heavy.feed.id)).articles).toBe(1);
  });

  it("並んで片付けても、回数の確保が同じ UPDATE にあり、上限を超えない", async () => {
    const { platform } = world();
    platform.configValues = { ...platform.configValues, storageEvictionPerJobCount: 1 };
    const { feed, ids } = await seed(platform, 20);
    const budget = roundBudget((await used(platform, feed.id)) / 0.9 + 100);
    setFeedStorageBudgetBytes(platform, budget);
    await padTo(platform, feed.id, ids[19] as string, budget * 0.9);
    await exhaustToday(feed.id, 9);

    // 先の片付けが、所有権を取ったあと、回数を確保する文の直前で止まる。その間に所有権の期限が切れ、別の片付けが
    // 最後の 1 回を使う
    let release = () => {};
    let notify = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const { db } = statementHook(
      /update "?feed_storage_reclaims"? set\s+eviction_batches/i,
      async () => {
        notify();
        await held;
      },
    );
    const first = reclaimFeedStorage({ ...platform, db }, feed.id);
    await entered;
    try {
      // 所有権を持つ間は、別の片付けは何もしない
      expect(await reclaimFeedStorage(platform, feed.id)).toEqual({ inbox: 0, articles: 0 });
      await platform.db.run(sql`update feed_storage_reclaims set reclaim_until = 0`);
      expect((await reclaimFeedStorage(platform, feed.id)).articles).toBe(1);
    } finally {
      release();
    }
    // 所有権を失った先の片付けは、回数を確保できず、消さない
    expect(await first).toEqual({ inbox: 0, articles: 0 });
    expect(await remaining(feed.id)).toEqual(ids.slice(1));
    const row = await testDb
      .prepare("SELECT eviction_batches AS n FROM feed_storage_reclaims WHERE feed_id = ?")
      .bind(feed.id)
      .first<number>("n");
    expect(row).toBe(10);
  });

  it("受信箱を消したあとで落ちても、やり直すと続きから消す", async () => {
    const { platform } = world();
    const { feed, ids } = await seed(platform, 10);
    const budget = roundBudget((await used(platform, feed.id)) / 0.9 + 100);
    setFeedStorageBudgetBytes(platform, budget);
    await padTo(platform, feed.id, ids[9] as string, budget * 0.9);

    // 記事を消す文の直前で落ちる
    const { db } = statementHook(/^delete from articles/i, async () => {
      throw new Error("crashed");
    });
    await expect(reclaimFeedStorage({ ...platform, db }, feed.id)).rejects.toThrow(
      /delete from articles/,
    );
    // 受信箱だけが消え、記事は残り、所有権は返している
    expect(await remaining(feed.id)).toEqual(ids);
    const inbox = await testDb
      .prepare(
        "SELECT count(*) AS n FROM user_articles WHERE article_id IN (SELECT id FROM articles WHERE feed_id = ?)",
      )
      .bind(feed.id)
      .first<number>("n");
    expect(inbox).toBeLessThan(ids.length);

    expect((await reclaimFeedStorage(platform, feed.id)).articles).toBeGreaterThan(0);
    expect(await used(platform, feed.id)).toBeLessThanOrEqual(budget * 0.8);
  });
});
