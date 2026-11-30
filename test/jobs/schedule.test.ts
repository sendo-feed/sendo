import { describe, expect, it } from "vitest";
import { getFeed, insertFeed, MAX_LEASE } from "../../src/db/feeds";
import { unsubscribe } from "../../src/db/subscriptions";
import { enqueueDueFeeds, runScheduled } from "../../src/jobs/schedule";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import { testDb } from "../db";
import { createTestPlatform, subscribeFeed, TEST_USER, uniqueUrl } from "../helpers";

const NOW = new Date("2026-11-14T00:00:00Z");

describe("enqueueDueFeeds", () => {
  it("時期の来たフィードだけを積み、続けて呼んでも二重に積まない", async () => {
    await testDb.exec("DELETE FROM feeds");
    const { platform, enqueued } = createTestPlatform({ now: () => NOW });
    const due = await subscribeFeed(platform, { feedId: "due", now: NOW });
    await subscribeFeed(platform, { feedId: "later", now: new Date(NOW.getTime() + 60_000) });

    expect(await enqueueDueFeeds(platform)).toBe(1);
    expect(enqueued).toEqual([{ type: "fetch-feed", feedId: due.id }]);

    // 借りている間は、次の定期実行でも積まない
    expect(await enqueueDueFeeds(platform)).toBe(0);
    expect((await getFeed(platform.db, "due"))?.nextFetchAt.getTime()).toBeGreaterThan(
      NOW.getTime(),
    );
  });

  it("定期実行が重なっても、同じフィードを二重に借りない", async () => {
    await testDb.exec("DELETE FROM feeds");
    const { platform, enqueued } = createTestPlatform({ now: () => NOW });
    const feed = await subscribeFeed(platform, { now: NOW });

    const results = await Promise.all([enqueueDueFeeds(platform), enqueueDueFeeds(platform)]);
    expect(results.sort()).toEqual([0, 1]);
    expect(enqueued).toEqual([{ type: "fetch-feed", feedId: feed.id }]);
  });

  it("一度に借りられる数を超えても、すべて積む", async () => {
    await testDb.exec("DELETE FROM feeds");
    const { platform, enqueued } = createTestPlatform({ now: () => NOW });
    const count = MAX_LEASE + 5;
    for (let i = 0; i < count; i++) {
      await subscribeFeed(platform, { feedId: `f${i}`, now: NOW });
    }

    expect(await enqueueDueFeeds(platform)).toBe(count);
    const ids = enqueued.flatMap((job) => (job.type === "fetch-feed" ? [job.feedId] : []));
    expect(new Set(ids).size).toBe(count);
  });

  it("借りる回数（FEED_LEASE_ROUNDS_PER_SCHEDULE_COUNT）を 1 にすると、1 回の借りの分だけ積み、残りは次の定期実行で積む", async () => {
    await testDb.exec("DELETE FROM feeds");
    const { platform, enqueued } = createTestPlatform({
      now: () => NOW,
      configValues: defaultConfigValues({ feedLeaseRoundsPerScheduleCount: 1 }),
    });
    const count = MAX_LEASE + 5;
    for (let i = 0; i < count; i++) {
      await subscribeFeed(platform, { feedId: `f${i}`, now: NOW });
    }

    expect(await enqueueDueFeeds(platform)).toBe(MAX_LEASE);
    expect(await enqueueDueFeeds(platform)).toBe(5);
    const ids = enqueued.flatMap((job) => (job.type === "fetch-feed" ? [job.feedId] : []));
    expect(new Set(ids).size).toBe(count);
  });

  it("購読している人がいないフィードは積まない", async () => {
    await testDb.exec("DELETE FROM feeds");
    const { platform, enqueued } = createTestPlatform({ now: () => NOW });
    await insertFeed(platform.db, { id: "orphan", url: uniqueUrl(), now: NOW });
    const ended = await subscribeFeed(platform, { feedId: "ended", now: NOW });
    await unsubscribe(platform.db, { userId: TEST_USER.id, feedId: ended.id, now: NOW });

    expect(await enqueueDueFeeds(platform)).toBe(0);
    expect(enqueued).toEqual([]);
  });
});

describe("runScheduled（docs/decisions/jobs.md の 12）", () => {
  const at = (time: string) => new Date(`2026-11-14T${time}:00Z`);

  it("5 分の区切りでは、時期の来たフィードと、訳文の手入れを積む", async () => {
    await testDb.exec("DELETE FROM feeds");
    const { platform, enqueued } = createTestPlatform({ now: () => NOW });
    const feed = await subscribeFeed(platform, { now: NOW });

    await runScheduled(platform, at("12:05"));
    expect(enqueued).toEqual([
      { type: "fetch-feed", feedId: feed.id },
      { type: "maintain-translations" },
    ]);
  });

  it("10 分の区切りでは、言語の判定、記事の解析の遡及、検索の索引も積む", async () => {
    await testDb.exec("DELETE FROM feeds");
    await testDb.exec("DELETE FROM article_analysis_backfill");
    const { platform, enqueued } = createTestPlatform({ now: () => NOW });
    const feed = await subscribeFeed(platform, { now: NOW });

    await runScheduled(platform, at("12:10"));
    expect(enqueued).toEqual([
      { type: "fetch-feed", feedId: feed.id },
      { type: "maintain-translations" },
      { type: "detect-article-languages" },
      { type: "backfill-article-analyses" },
      { type: "index-article-search" },
    ]);
  });

  it("裏の仕事の区切り（BACKGROUND_INTERVAL_MINUTES）を 15 分にすると、裏の仕事は 15 分の区切りでだけ積み、標本は 10 分ごとに取る", async () => {
    await testDb.exec("DELETE FROM feeds");
    await testDb.exec("DELETE FROM article_analysis_backfill");
    const { platform, enqueued } = createTestPlatform({
      now: () => NOW,
      configValues: defaultConfigValues({ backgroundIntervalMinutes: 15 }),
    });
    const taken: string[] = [];
    const sampler = { take: (time: Date) => void taken.push(time.toISOString().slice(11, 16)) };
    // 言語の判定、検索の索引、解析の遡及（拾い直しと同じ関門の後ろで積む）
    const background = new Set([
      "detect-article-languages",
      "index-article-search",
      "backfill-article-analyses",
    ]);
    const slots: Record<string, boolean> = {};
    for (const time of ["12:00", "12:05", "12:10", "12:15", "12:20", "12:30", "12:45"]) {
      enqueued.length = 0;
      await runScheduled(platform, at(time), { sampler });
      slots[time] = enqueued.some((job) => background.has(job.type));
      // 遡及の仕事は枠で 1 本だけなので、毎回の区切りで積み直せるよう消しておく
      await testDb.exec("DELETE FROM job_queue");
    }

    expect(slots).toEqual({
      "12:00": true,
      "12:05": false,
      "12:10": false,
      "12:15": true,
      "12:20": false,
      "12:30": true,
      "12:45": true,
    });
    expect(taken).toEqual(["12:00", "12:10", "12:20", "12:30"]);
  });
});
