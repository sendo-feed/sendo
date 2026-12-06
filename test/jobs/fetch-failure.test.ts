import { describe, expect, it } from "vitest";
import type { Database } from "../../src/db";
import { getFeed, insertFeed } from "../../src/db/feeds";
import { runFetchFeed } from "../../src/jobs/fetch-feed";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import { createTestPlatform, fakeFetch, statementHook, uniqueUrl } from "../helpers";

/*
 * 公開フィードの取得の失敗の種類ごとに、記録される失敗と次の取得の時刻を確かめる（src/jobs/fetch-failure.ts）。
 * 一覧のページの失敗は test/jobs/page-feeds.test.ts、Discord の 429 は test/api/discord.test.ts で確かめる。
 */

const NOW = new Date("2026-11-14T00:00:00Z");
const INTERVAL_MS = 45 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

async function setup(respond: Parameters<typeof fakeFetch>[0], db?: Database) {
  const { platform } = createTestPlatform({
    ...(db && { db }),
    fetch: fakeFetch(respond).fetch,
    now: () => NOW,
    configValues: defaultConfigValues({ fetchIntervalMinutes: INTERVAL_MS / 60_000 }),
  });
  const { feed } = await insertFeed(platform.db, {
    id: crypto.randomUUID(),
    url: uniqueUrl(),
    now: NOW,
  });
  return { platform, feed };
}

describe("公開フィードの取得の失敗の記録", () => {
  it.each([
    {
      name: "取得の失敗（500）",
      respond: () => new Response(null, { status: 500 }),
      lastError: /^FetchFeedError/,
      wait: 2 * INTERVAL_MS,
    },
    {
      name: "取得の失敗（503 と Retry-After）",
      respond: () => new Response(null, { status: 503, headers: { "retry-after": "10800" } }),
      lastError: /^FetchFeedError/,
      wait: 3 * HOUR,
    },
    {
      name: "解析の失敗",
      respond: () => new Response("<html>not a feed</html>"),
      lastError: /^ParseFeedError/,
      lastErrorCode: "invalid_feed",
      wait: 2 * INTERVAL_MS,
    },
  ])("$name は、失敗を 1 回と数え、間隔を延ばして次の取得の時刻を記録する", async (scenario) => {
    const { platform, feed } = await setup(scenario.respond);

    expect(await runFetchFeed(platform, feed.id, "fetch-feed")).toMatchObject({ status: "failed" });

    const saved = await getFeed(platform.db, feed.id);
    expect(saved).toMatchObject({
      errorCount: 1,
      failureStartedAt: NOW,
      lastFetchedAt: NOW,
      nextFetchAt: new Date(NOW.getTime() + scenario.wait),
      ...(scenario.lastErrorCode && { lastErrorCode: scenario.lastErrorCode }),
    });
    expect(saved?.lastError).toMatch(scenario.lastError);
  });

  it("記事を入れている途中で保存容量の上限に届いたら、失敗を記録せず、次の取得の時刻も変えない", async () => {
    // 取得を始めたときは上限に届いておらず、記事の行を入れる文で DB が上限の例外を投げる（ほかの取り込みが先に埋めた）
    const hook = statementHook(/insert into "articles"/i, async () => {
      throw new Error("SENDO_STORAGE_LIMIT");
    });
    const { platform, feed } = await setup(
      () =>
        new Response(
          `<rss version="2.0"><channel><title>t</title><item><guid>1</guid><title>one</title></item></channel></rss>`,
        ),
      hook.db,
    );

    expect(await runFetchFeed(platform, feed.id, "fetch-feed")).toEqual({ status: "storage-full" });

    expect(hook.fired()).toBe(true);
    expect(await getFeed(platform.db, feed.id)).toMatchObject({
      errorCount: 0,
      lastError: null,
      lastErrorCode: null,
      lastFetchedAt: feed.lastFetchedAt,
      nextFetchAt: feed.nextFetchAt,
    });
  });
});
