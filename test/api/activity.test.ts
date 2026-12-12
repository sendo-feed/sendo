import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app";
import { insertArticles } from "../../src/db/articles";
import { createAccessToken } from "../../src/db/tokens";
import { runCleanUp } from "../../src/jobs/clean-up";
import type { Platform } from "../../src/platform";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import { jsonBase64UrlCursor } from "../cursor-formats";
import { testDb } from "../db";
import {
  addToInbox,
  createTestPlatform,
  createUser,
  recordingSyncUpdates,
  requestApp,
  subscribeFeed,
} from "../helpers";

type TestUser = Awaited<ReturnType<typeof createUser>>;

/** 利用者が購読するフィードに記事を入れ、受信箱に配る */
async function inboxArticles(
  platform: Platform,
  user: TestUser,
  titles: string[],
  now: Date,
  feedTitle = "Example Feed",
) {
  const feed = await subscribeFeed(platform, { userId: user.id });
  await testDb.prepare("UPDATE feeds SET title = ? WHERE id = ?").bind(feedTitle, feed.id).run();
  const rows = titles.map((title) => ({
    id: crypto.randomUUID(),
    guid: crypto.randomUUID(),
    feedId: feed.id,
    title,
    url: `https://example.com/${encodeURIComponent(title)}`,
    summary: null,
    author: null,
    publishedAt: now,
    createdAt: now,
  }));
  await insertArticles(platform.db, rows);
  await addToInbox(
    platform,
    rows.map((row) => ({
      articleId: row.id,
      userId: user.id,
      feedId: feed.id,
      publishedAt: now,
      receivedAt: now,
    })),
  );
  return { feed, articles: rows };
}

function view(
  articleId: string,
  values: { id?: string; startedAt: string; activeSeconds: number; depth: number },
) {
  return { id: values.id ?? crypto.randomUUID(), type: "article_opened", articleId, ...values };
}

async function send(platform: Platform, user: TestUser, events: unknown[]) {
  return requestApp(platform, "/api/v1/activity", {
    token: user.token,
    method: "POST",
    json: { events },
  });
}

async function recorded(platform: Platform, user: TestUser, events: unknown[]) {
  const response = await send(platform, user, events);
  expect(response.status).toBe(200);
  return ((await response.json()) as { recorded: number }).recorded;
}

async function storedRow(userId: string, id: string) {
  return testDb
    .prepare(
      "SELECT active_seconds, depth, occurred_at, feed_title FROM article_activity WHERE user_id = ? AND id = ?",
    )
    .bind(userId, id)
    .first<{
      active_seconds: number;
      depth: number;
      occurred_at: number;
      feed_title: string | null;
    }>();
}

async function connect(platform: Platform, userId: string, now: Date) {
  const { token } = await createAccessToken(platform.db, {
    userId,
    name: "activity test",
    now,
    purpose: "mcp",
    scopes: ["read"],
  });
  const client = new Client({ name: "activity test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("https://sendo.example.com/mcp"), {
      fetch: async (input, init) =>
        createApp(platform).request(input instanceof Request ? input : String(input), init),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

describe("記事の閲覧の記録（docs/decisions/activity.md）", () => {
  it("短い閲覧は作らず、送り直しで長さを超えたら作り、値はそれぞれ大きいほうに更新する", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const { articles } = await inboxArticles(platform, user, ["記事"], now);
    const articleId = articles[0]?.id ?? "";
    const id = crypto.randomUUID();
    const startedAt = "2026-12-01T02:59:00Z";

    expect(
      await recorded(platform, user, [
        view(articleId, { id, startedAt, activeSeconds: 2, depth: 10 }),
      ]),
    ).toBe(0);
    expect(await storedRow(user.id, id)).toBeNull();

    expect(
      await recorded(platform, user, [
        view(articleId, { id, startedAt, activeSeconds: 5, depth: 40 }),
      ]),
    ).toBe(1);
    expect(await storedRow(user.id, id)).toMatchObject({ active_seconds: 5, depth: 40 });

    // 読んでいた時間は小さく、どこまで読んだかは大きい送り直し
    expect(
      await recorded(platform, user, [
        view(articleId, { id, startedAt, activeSeconds: 4, depth: 80 }),
      ]),
    ).toBe(1);
    expect(await storedRow(user.id, id)).toMatchObject({ active_seconds: 5, depth: 80 });

    // 何も大きくならない送り直しは、数に入れない
    expect(
      await recorded(platform, user, [
        view(articleId, { id, startedAt, activeSeconds: 5, depth: 80 }),
      ]),
    ).toBe(0);
  });

  it("下限ちょうどは記録し、下限を 0 にすると 0 秒の閲覧も記録する", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const startedAt = "2026-12-01T02:59:00Z";
    const user = await createUser();
    const { platform } = createTestPlatform({ now: () => now });
    const { articles } = await inboxArticles(platform, user, ["a", "b"], now);
    expect(
      await recorded(platform, user, [
        view(articles[0]?.id ?? "", { startedAt, activeSeconds: 3, depth: 0 }),
      ]),
    ).toBe(1);

    const { platform: everything } = createTestPlatform({
      now: () => now,
      configValues: defaultConfigValues({ activityMinViewSeconds: 0 }),
    });
    expect(
      await recorded(everything, user, [
        view(articles[1]?.id ?? "", { startedAt, activeSeconds: 0, depth: 0 }),
      ]),
    ).toBe(1);
  });

  it("読んでいた時間を、行の始めた時刻から受けた時刻の 5 分先までに切り詰める", async () => {
    let now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const { articles } = await inboxArticles(platform, user, ["記事"], now);
    const articleId = articles[0]?.id ?? "";
    const id = crypto.randomUUID();
    expect(
      await recorded(platform, user, [
        view(articleId, { id, startedAt: "2026-12-01T02:00:00Z", activeSeconds: 7200, depth: 50 }),
      ]),
    ).toBe(1);
    expect(await storedRow(user.id, id)).toMatchObject({ active_seconds: 3900 });

    // 始めた時刻を早めて送り直しても、行の始めた時刻で切り詰めるので伸びない
    now = new Date("2026-12-01T03:01:00Z");
    await recorded(platform, user, [
      view(articleId, { id, startedAt: "2026-12-01T00:00:00Z", activeSeconds: 7200, depth: 50 }),
    ]);
    expect(await storedRow(user.id, id)).toMatchObject({
      active_seconds: 3960,
      occurred_at: Date.parse("2026-12-01T02:00:00Z"),
    });

    // 始めた時刻を遅らせて送り直しても、行の始めた時刻で切り詰めるので小さく削らない
    const later = crypto.randomUUID();
    await recorded(platform, user, [
      view(articleId, {
        id: later,
        startedAt: "2026-12-01T02:00:00Z",
        activeSeconds: 10,
        depth: 0,
      }),
    ]);
    await recorded(platform, user, [
      view(articleId, {
        id: later,
        startedAt: "2026-12-01T03:01:00Z",
        activeSeconds: 1000,
        depth: 0,
      }),
    ]);
    expect(await storedRow(user.id, later)).toMatchObject({
      active_seconds: 1000,
      occurred_at: Date.parse("2026-12-01T02:00:00Z"),
    });
  });

  it("受けた時刻がちょうどの秒でなくても、切り詰めた読んでいた時間は整数で残り、list_activity が読める", async () => {
    const now = new Date("2026-12-01T03:00:00.123Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const { articles } = await inboxArticles(platform, user, ["記事"], now);
    const articleId = articles[0]?.id ?? "";
    const id = crypto.randomUUID();
    // 1 つのリクエストの中で、後ろの項目のほうが始めた時刻が早く、読んでいた時間が長い
    await recorded(platform, user, [
      view(articleId, { id, startedAt: "2026-12-01T03:00:00Z", activeSeconds: 10, depth: 10 }),
      view(articleId, { id, startedAt: "2026-12-01T02:55:00Z", activeSeconds: 9999, depth: 10 }),
    ]);
    // 行より早い始めた時刻で、長い読んでいた時間を送り直す
    const other = crypto.randomUUID();
    await recorded(platform, user, [
      view(articleId, {
        id: other,
        startedAt: "2026-12-01T02:59:00Z",
        activeSeconds: 10,
        depth: 10,
      }),
    ]);
    await recorded(platform, user, [
      view(articleId, {
        id: other,
        startedAt: "2026-12-01T02:00:00Z",
        activeSeconds: 9999,
        depth: 10,
      }),
    ]);
    const types = await testDb
      .prepare(
        "SELECT DISTINCT typeof(active_seconds) AS type FROM article_activity WHERE user_id = ?",
      )
      .bind(user.id)
      .all<{ type: string }>();
    expect(types.results.map(({ type }) => type)).toEqual(["integer"]);
    // 項目ごとに、その項目の始めた時刻（02:55）から受けた時刻の 5 分先までに切り詰める
    expect(await storedRow(user.id, id)).toMatchObject({ active_seconds: 600 });
    expect(await storedRow(user.id, other)).toMatchObject({ active_seconds: 360 });

    const client = await connect(platform, user.id, now);
    const result = await client.callTool({ name: "list_activity", arguments: {} });
    expect(result.isError).toBeFalsy();
  });

  it("受信箱から記事が消えたあとも、ある行への送り直しは値を大きくする", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const { articles } = await inboxArticles(platform, user, ["記事"], now);
    const articleId = articles[0]?.id ?? "";
    const id = crypto.randomUUID();
    const startedAt = "2026-12-01T02:50:00Z";
    expect(
      await recorded(platform, user, [
        view(articleId, { id, startedAt, activeSeconds: 10, depth: 10 }),
      ]),
    ).toBe(1);
    await testDb
      .prepare("DELETE FROM user_articles WHERE user_id = ? AND article_id = ?")
      .bind(user.id, articleId)
      .run();
    expect(
      await recorded(platform, user, [
        view(articleId, { id, startedAt, activeSeconds: 60, depth: 90 }),
      ]),
    ).toBe(1);
    expect(await storedRow(user.id, id)).toMatchObject({ active_seconds: 60, depth: 90 });
    // 新しい閲覧は、受信箱にないので作らない
    expect(
      await recorded(platform, user, [
        view(articleId, { startedAt, activeSeconds: 60, depth: 90 }),
      ]),
    ).toBe(0);
  });

  it("1 つのリクエストの中で、記事の違う同じイベント ID の 2 件目は捨てる", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const { articles } = await inboxArticles(platform, user, ["一つ目", "二つ目"], now);
    const id = crypto.randomUUID();
    const startedAt = "2026-12-01T02:50:00Z";
    expect(
      await recorded(platform, user, [
        view(articles[0]?.id ?? "", { id, startedAt, activeSeconds: 10, depth: 10 }),
        view(articles[1]?.id ?? "", { id, startedAt, activeSeconds: 99, depth: 99 }),
      ]),
    ).toBe(1);
    expect(await storedRow(user.id, id)).toMatchObject({ active_seconds: 10, depth: 10 });
  });

  it("始めた時刻は、90 日前ちょうどと 5 分先ちょうどまで受ける", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const { articles } = await inboxArticles(platform, user, ["a"], now);
    const articleId = articles[0]?.id ?? "";
    const ninetyDays = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000).toISOString();
    expect(
      await recorded(platform, user, [
        view(articleId, { startedAt: ninetyDays, activeSeconds: 10, depth: 0 }),
        view(articleId, { startedAt: "2026-12-01T03:05:00Z", activeSeconds: 0, depth: 0 }),
        view(articleId, { startedAt: "2026-12-01T03:05:00.001Z", activeSeconds: 0, depth: 0 }),
      ]),
    ).toBe(1);
    const { platform: everything } = createTestPlatform({
      now: () => now,
      configValues: defaultConfigValues({ activityMinViewSeconds: 0 }),
    });
    expect(
      await recorded(everything, user, [
        view(articleId, { startedAt: "2026-12-01T03:05:00Z", activeSeconds: 0, depth: 0 }),
      ]),
    ).toBe(1);
    // 下限を 0 にしても、5 分先を 1 ms 超える時刻と、90 日前より 1 ms 早い時刻は記録しない
    const tooOld = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000 - 1).toISOString();
    expect(
      await recorded(everything, user, [
        view(articleId, { startedAt: "2026-12-01T03:05:00.001Z", activeSeconds: 0, depth: 0 }),
        view(articleId, { startedAt: tooOld, activeSeconds: 10, depth: 0 }),
      ]),
    ).toBe(0);
  });

  it("同じイベント ID を並べて送っても行は 1 つで、値はそれぞれ大きいほうになる", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const { articles } = await inboxArticles(platform, user, ["記事"], now);
    const articleId = articles[0]?.id ?? "";
    const id = crypto.randomUUID();
    const startedAt = "2026-12-01T02:50:00Z";
    await Promise.all([
      send(platform, user, [view(articleId, { id, startedAt, activeSeconds: 30, depth: 20 })]),
      send(platform, user, [view(articleId, { id, startedAt, activeSeconds: 10, depth: 90 })]),
    ]);
    const { count } = (await testDb
      .prepare("SELECT count(*) AS count FROM article_activity WHERE user_id = ?")
      .bind(user.id)
      .first<{ count: number }>()) ?? { count: 0 };
    expect(count).toBe(1);
    expect(await storedRow(user.id, id)).toMatchObject({ active_seconds: 30, depth: 90 });

    // 1 つのリクエストの中の重なりも、値ごとに大きいほうでまとめる
    const other = crypto.randomUUID();
    expect(
      await recorded(platform, user, [
        view(articleId, { id: other, startedAt, activeSeconds: 10, depth: 80 }),
        view(articleId, { id: other, startedAt, activeSeconds: 20, depth: 50 }),
      ]),
    ).toBe(1);
    expect(await storedRow(user.id, other)).toMatchObject({ active_seconds: 20, depth: 80 });
  });

  it("1 人 20,000 行に達したら新しい閲覧は作らず、ある行は大きくする", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const { articles } = await inboxArticles(platform, user, ["あり", "新しい"], now);
    const existing = crypto.randomUUID();
    const startedAt = "2026-12-01T02:50:00Z";
    await recorded(platform, user, [
      view(articles[0]?.id ?? "", { id: existing, startedAt, activeSeconds: 10, depth: 10 }),
    ]);
    await testDb
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 19999)
         INSERT INTO article_activity (user_id, id, article_id, occurred_at, type, source, active_seconds, depth)
         SELECT ?, 'filler-' || i, 'gone', ?, 'article_opened', 'reader', 5, 0 FROM n`,
      )
      .bind(user.id, now.getTime() - 60_000)
      .run();

    expect(
      await recorded(platform, user, [
        view(articles[1]?.id ?? "", { startedAt, activeSeconds: 60, depth: 50 }),
        view(articles[0]?.id ?? "", { id: existing, startedAt, activeSeconds: 40, depth: 10 }),
      ]),
    ).toBe(1);
    expect(await storedRow(user.id, existing)).toMatchObject({ active_seconds: 40 });
    const { count } = (await testDb
      .prepare("SELECT count(*) AS count FROM article_activity WHERE user_id = ?")
      .bind(user.id)
      .first<{ count: number }>()) ?? { count: 0 };
    expect(count).toBe(20_000);
  });

  it("上限まで残り 1 行のときは、作れる閲覧のうちいちばん新しいものだけを作る", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const { articles } = await inboxArticles(platform, user, ["a", "b", "c"], now);
    await testDb
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 19999)
         INSERT INTO article_activity (user_id, id, article_id, occurred_at, type, source, active_seconds, depth)
         SELECT ?, 'filler-' || i, 'gone', ?, 'article_opened', 'reader', 5, 0 FROM n`,
      )
      .bind(user.id, now.getTime() - 60_000)
      .run();
    const newest = crypto.randomUUID();
    expect(
      await recorded(platform, user, [
        view(articles[0]?.id ?? "", {
          startedAt: "2026-12-01T02:59:00Z",
          activeSeconds: 1,
          depth: 0,
        }),
        view(articles[1]?.id ?? "", {
          startedAt: "2026-12-01T02:00:00Z",
          activeSeconds: 30,
          depth: 0,
        }),
        view(articles[2]?.id ?? "", {
          id: newest,
          startedAt: "2026-12-01T02:30:00Z",
          activeSeconds: 30,
          depth: 0,
        }),
      ]),
    ).toBe(1);
    expect(await storedRow(user.id, newest)).not.toBeNull();
  });

  it("合わない項目だけを捨て、51 件は断る。occurredAt の形も、合わない項目として捨てる", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const { articles } = await inboxArticles(platform, user, ["記事"], now);
    const articleId = articles[0]?.id ?? "";
    const startedAt = "2026-12-01T02:59:00Z";
    const valid = Array.from({ length: 49 }, () =>
      view(articleId, { startedAt, activeSeconds: 5, depth: 1 }),
    );
    expect(
      await recorded(platform, user, [
        ...valid,
        view(articleId, { startedAt, activeSeconds: 5, depth: 101 }),
      ]),
    ).toBe(49);

    // 知らない種類と、欄の足りない項目も、その項目だけを捨てる
    expect(
      await recorded(platform, user, [
        { id: crypto.randomUUID(), type: "page_scrolled", articleId, startedAt },
        { id: crypto.randomUUID(), type: "article_opened", articleId },
        view(articleId, { startedAt, activeSeconds: 5, depth: 1 }),
      ]),
    ).toBe(1);

    const tooMany = await send(
      platform,
      user,
      Array.from({ length: 51 }, () => view(articleId, { startedAt, activeSeconds: 5, depth: 1 })),
    );
    expect(tooMany.status).toBe(400);
    expect((await send(platform, user, [])).status).toBe(400);

    // 始めた時刻の代わりに occurredAt を持ち、読んでいた時間を持たない形（docs/decisions/activity.md の 6）は、
    // 誤りにせず、その項目だけを記録しない。種類を付けても同じ
    const occurredAt = "2026-12-01T02:59:00Z";
    expect(
      await recorded(platform, user, [{ id: crypto.randomUUID(), articleId, occurredAt }]),
    ).toBe(0);
    const viewId = crypto.randomUUID();
    const linkId = crypto.randomUUID();
    expect(
      await recorded(platform, user, [
        view(articleId, { id: viewId, startedAt, activeSeconds: 30, depth: 10 }),
        { id: crypto.randomUUID(), articleId, occurredAt },
        { id: crypto.randomUUID(), type: "article_opened", articleId, occurredAt },
        {
          id: linkId,
          type: "link_opened",
          articleId,
          openedAt: occurredAt,
          kind: "original",
          url: "https://example.com/a",
        },
      ]),
    ).toBe(2);
    expect(await storedRow(user.id, viewId)).toMatchObject({ active_seconds: 30, depth: 10 });
    expect(await storedRow(user.id, linkId)).not.toBeNull();
  });

  it("ほかの人の記事、受信箱にない記事、期間の外の時刻は記録しない", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const other = await createUser();
    const { articles } = await inboxArticles(platform, other, ["ほかの人の記事"], now);
    const { articles: own } = await inboxArticles(platform, user, ["自分の記事"], now);
    const startedAt = "2026-12-01T02:59:00Z";
    expect(
      await recorded(platform, user, [
        view(articles[0]?.id ?? "", { startedAt, activeSeconds: 30, depth: 10 }),
        view(crypto.randomUUID(), { startedAt, activeSeconds: 30, depth: 10 }),
        view(own[0]?.id ?? "", { startedAt: "2026-08-01T00:00:00Z", activeSeconds: 30, depth: 10 }),
        view(own[0]?.id ?? "", { startedAt: "2026-12-01T03:06:00Z", activeSeconds: 0, depth: 10 }),
      ]),
    ).toBe(0);
  });

  it("記録を送っても、同期の知らせを送らない", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const recording = recordingSyncUpdates();
    const { platform } = createTestPlatform({ now: () => now, syncUpdates: recording.syncUpdates });
    const user = await createUser();
    const { articles } = await inboxArticles(platform, user, ["記事"], now);
    recording.notified.length = 0;
    expect(
      await recorded(platform, user, [
        view(articles[0]?.id ?? "", {
          startedAt: "2026-12-01T02:59:00Z",
          activeSeconds: 30,
          depth: 10,
        }),
      ]),
    ).toBe(1);
    expect(recording.notified).toEqual([]);
  });

  it("MCP の list_activity は、読んでいた時間・どこまで読んだか・フィードを返し、前の決めごとの行は null で返す。記事が消えても期限まで残る", async () => {
    let now = new Date("2026-11-18T02:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const other = await createUser();
    const { feed, articles } = await inboxArticles(platform, user, ["技術記事"], now, "Tech Blog");
    await testDb
      .prepare("UPDATE subscriptions SET display_name = ? WHERE user_id = ? AND feed_id = ?")
      .bind("私の技術ブログ", user.id, feed.id)
      .run();
    const own = articles[0];
    if (!own) throw new Error("article missing");
    const viewed = [
      view(own.id, { startedAt: "2026-11-18T00:00:00Z", activeSeconds: 120, depth: 70 }),
      view(own.id, { startedAt: "2026-11-18T01:00:00Z", activeSeconds: 30, depth: 100 }),
    ];
    expect(await recorded(platform, user, viewed)).toBe(2);
    expect(await recorded(platform, user, viewed)).toBe(0);
    // 前の決めごとで記録した行（読んでいた時間とフィードを持たない）
    const legacy = crypto.randomUUID();
    await testDb
      .prepare(
        `INSERT INTO article_activity (user_id, id, article_id, occurred_at, type, source, article_title, article_url)
         VALUES (?, ?, ?, ?, 'article_opened', 'reader', ?, ?)`,
      )
      .bind(user.id, legacy, own.id, Date.parse("2026-11-18T00:30:00Z"), own.title, own.url)
      .run();
    await testDb.prepare("DELETE FROM articles WHERE id = ?").bind(own.id).run();

    const client = await connect(platform, user.id, now);
    const result = await client.callTool({
      name: "list_activity",
      arguments: {
        since: "2026-11-18T09:00:00+09:00",
        until: "2026-11-18T11:00:00+09:00",
      },
    });
    expect(result.structuredContent).toEqual({
      events: [
        {
          id: viewed[1]?.id,
          type: "article_opened",
          source: "reader",
          occurredAt: "2026-11-18T01:00:00.000Z",
          activeSeconds: 30,
          depth: 100,
          article: { id: own.id, title: own.title, url: own.url },
          feed: { id: feed.id, title: "私の技術ブログ" },
          link: null,
        },
        {
          id: legacy,
          type: "article_opened",
          source: "reader",
          occurredAt: "2026-11-18T00:30:00.000Z",
          activeSeconds: null,
          depth: null,
          article: { id: own.id, title: own.title, url: own.url },
          feed: null,
          link: null,
        },
        {
          id: viewed[0]?.id,
          type: "article_opened",
          source: "reader",
          occurredAt: "2026-11-18T00:00:00.000Z",
          activeSeconds: 120,
          depth: 70,
          article: { id: own.id, title: own.title, url: own.url },
          feed: { id: feed.id, title: "私の技術ブログ" },
          link: null,
        },
      ],
      nextCursor: null,
    });

    // 前の決めごとの行には、同じイベント ID の送り直しが来ても何もしない
    expect(
      await recorded(platform, user, [
        view(own.id, {
          id: legacy,
          startedAt: "2026-11-18T00:30:00Z",
          activeSeconds: 60,
          depth: 50,
        }),
      ]),
    ).toBe(0);

    const otherClient = await connect(platform, other.id, now);
    const otherHistory = await otherClient.callTool({ name: "list_activity", arguments: {} });
    expect(otherHistory.structuredContent).toEqual({ events: [], nextCursor: null });

    now = new Date("2027-02-17T02:00:00Z");
    const expired = await client.callTool({ name: "list_activity", arguments: {} });
    expect(expired.structuredContent).toEqual({ events: [], nextCursor: null });
    await runCleanUp(platform);
    const left = await testDb
      .prepare("SELECT count(*) AS count FROM article_activity WHERE user_id = ?")
      .bind(user.id)
      .first<{ count: number }>();
    expect(left?.count).toBe(0);
  });

  it("元の記事と本文のリンクを開いたことを、閲覧の長さによらず一度だけ記録し、list_activity で種類と URL を返す", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const { feed, articles } = await inboxArticles(platform, user, ["記事"], now, "Tech Blog");
    const articleId = articles[0]?.id ?? "";
    const link = (values: { id?: string; kind?: string; url: string; openedAt?: string }) => ({
      id: values.id ?? crypto.randomUUID(),
      type: "link_opened",
      articleId,
      openedAt: values.openedAt ?? "2026-12-01T02:59:00Z",
      kind: values.kind ?? "body",
      url: values.url,
    });
    const id = crypto.randomUUID();
    const startedAt = "2026-12-01T02:58:00Z";
    // 閲覧は短くて記録しないが、リンクは記録する。閲覧とリンクを混ぜて送れる
    expect(
      await recorded(platform, user, [
        view(articleId, { startedAt, activeSeconds: 1, depth: 0 }),
        link({ id, url: "https://example.com/a" }),
      ]),
    ).toBe(1);
    expect(await recorded(platform, user, [link({ id, url: "https://example.com/a" })])).toBe(0);

    // 2,048 文字ちょうどは記録し、2,049 文字と http ／ https でない URL は、その項目だけを捨てる
    const base = "https://example.com/";
    const exact = base + "a".repeat(2048 - base.length);
    expect(
      await recorded(platform, user, [
        link({ url: exact, kind: "original", openedAt: "2026-12-01T02:58:30Z" }),
        link({ url: `${exact}b` }),
        link({ url: "mailto:someone@example.com" }),
        link({ url: "javascript:alert(1)" }),
        link({ url: "https://example.com/c", kind: "footer" }),
      ]),
    ).toBe(1);

    const client = await connect(platform, user.id, now);
    const result = await client.callTool({
      name: "list_activity",
      arguments: { type: "link_opened" },
    });
    expect(result.structuredContent).toMatchObject({
      events: [
        {
          id,
          type: "link_opened",
          activeSeconds: null,
          depth: null,
          article: { id: articleId },
          feed: { id: feed.id, title: "Tech Blog" },
          link: { kind: "body", url: "https://example.com/a" },
        },
        {
          type: "link_opened",
          link: { kind: "original", url: exact },
        },
      ],
      nextCursor: null,
    });

    // 閲覧と同じイベント ID のリンクは、閲覧の行を変えない
    const viewed = crypto.randomUUID();
    await recorded(platform, user, [
      view(articleId, { id: viewed, startedAt, activeSeconds: 30, depth: 10 }),
    ]);
    expect(
      await recorded(platform, user, [link({ id: viewed, url: "https://example.com/d" })]),
    ).toBe(0);
    expect(await storedRow(user.id, viewed)).toMatchObject({ active_seconds: 30, depth: 10 });
  });

  it("リンクも、受信箱にない記事と期間の外の時刻は記録せず、上限に達したら記録しない", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const other = await createUser();
    const { articles } = await inboxArticles(platform, user, ["記事"], now);
    const { articles: foreign } = await inboxArticles(platform, other, ["ほかの人の記事"], now);
    const articleId = articles[0]?.id ?? "";
    const link = (target: string, openedAt: string) => ({
      id: crypto.randomUUID(),
      type: "link_opened",
      articleId: target,
      openedAt,
      kind: "original",
      url: "https://example.com/",
    });
    expect(
      await recorded(platform, user, [
        link(foreign[0]?.id ?? "", "2026-12-01T02:59:00Z"),
        link(crypto.randomUUID(), "2026-12-01T02:59:00Z"),
        link(articleId, "2026-12-01T03:05:00.001Z"),
        link(articleId, "2026-08-01T00:00:00Z"),
      ]),
    ).toBe(0);

    await testDb
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
         INSERT INTO article_activity (user_id, id, article_id, occurred_at, type, source, active_seconds, depth)
         SELECT ?, 'filler-' || i, 'gone', ?, 'article_opened', 'reader', 5, 0 FROM n`,
      )
      .bind(user.id, now.getTime() - 60_000)
      .run();
    expect(await recorded(platform, user, [link(articleId, "2026-12-01T02:59:00Z")])).toBe(0);
  });

  it("同じイベント ID の項目は、最初の項目だけを使う（リンクは最初の URL、種類が違えば最初の種類）", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const other = await createUser();
    const { articles } = await inboxArticles(platform, user, ["記事"], now);
    const { articles: foreign } = await inboxArticles(platform, other, ["ほかの人の記事"], now);
    const articleId = articles[0]?.id ?? "";
    const link = (
      id: string,
      url: string,
      target = articleId,
      openedAt = "2026-12-01T02:00:00Z",
    ) => ({
      id,
      type: "link_opened",
      articleId: target,
      openedAt,
      kind: "body",
      url,
    });
    const linkRow = (id: string) =>
      testDb
        .prepare("SELECT type, link_url FROM article_activity WHERE user_id = ? AND id = ?")
        .bind(user.id, id)
        .first<{ type: string; link_url: string | null }>();

    const first = crypto.randomUUID();
    expect(
      await recorded(platform, user, [
        link(first, "https://first.example/"),
        link(first, "https://second.example/", articleId, "2026-12-01T02:30:00Z"),
      ]),
    ).toBe(1);
    expect(await linkRow(first)).toEqual({
      type: "link_opened",
      link_url: "https://first.example/",
    });

    // 最初の項目の記事が受信箱にないなら、2 つ目が受信箱にあっても記録しない
    const missing = crypto.randomUUID();
    expect(
      await recorded(platform, user, [
        link(missing, "https://a.example/", foreign[0]?.id ?? ""),
        link(missing, "https://b.example/"),
      ]),
    ).toBe(0);

    // 最初がリンクなら、同じ ID の閲覧は捨てる
    const mixed = crypto.randomUUID();
    expect(
      await recorded(platform, user, [
        link(mixed, "https://mixed.example/"),
        view(articleId, {
          id: mixed,
          startedAt: "2026-12-01T02:50:00Z",
          activeSeconds: 300,
          depth: 90,
        }),
      ]),
    ).toBe(1);
    expect(await linkRow(mixed)).toEqual({
      type: "link_opened",
      link_url: "https://mixed.example/",
    });
  });

  it("URL は整えた形で数えて置き、日本語は % の形で 2,048 文字を超えれば捨てる", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const { articles } = await inboxArticles(platform, user, ["記事"], now);
    const articleId = articles[0]?.id ?? "";
    const link = (url: string) => ({
      id: crypto.randomUUID(),
      type: "link_opened",
      articleId,
      openedAt: "2026-12-01T02:59:00Z",
      kind: "body",
      url,
    });
    const short = link("HTTPS://Example.COM/日本");
    // 元の文字列は 2,048 文字に収まるが、% の形では 2,048 文字を超える
    const long = link(`https://example.com/${"日".repeat(700)}`);
    expect(await recorded(platform, user, [short, long])).toBe(1);
    const row = await testDb
      .prepare("SELECT link_url FROM article_activity WHERE user_id = ? AND id = ?")
      .bind(user.id, short.id)
      .first<{ link_url: string }>();
    expect(row?.link_url).toBe("https://example.com/%E6%97%A5%E6%9C%AC");
  });

  it("リンクの時刻は 5 分先ちょうどと 90 日前ちょうどまで受け、上限まで残り 2 行なら重なりを除いて 2 件入れる", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const { articles } = await inboxArticles(platform, user, ["記事"], now);
    const articleId = articles[0]?.id ?? "";
    const link = (openedAt: string, id: string = crypto.randomUUID()) => ({
      id,
      type: "link_opened",
      articleId,
      openedAt,
      kind: "original",
      url: "https://example.com/",
    });
    const ninetyDays = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000).toISOString();
    expect(await recorded(platform, user, [link("2026-12-01T03:05:00Z"), link(ninetyDays)])).toBe(
      2,
    );

    await testDb
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 19996)
         INSERT INTO article_activity (user_id, id, article_id, occurred_at, type, source, active_seconds, depth)
         SELECT ?, 'filler-' || i, 'gone', ?, 'article_opened', 'reader', 5, 0 FROM n`,
      )
      .bind(user.id, now.getTime() - 60_000)
      .run();
    const twice = crypto.randomUUID();
    expect(
      await recorded(platform, user, [
        link("2026-12-01T02:59:00Z", twice),
        link("2026-12-01T02:58:00Z", twice),
        link("2026-12-01T02:57:00Z"),
      ]),
    ).toBe(2);
  });

  it("最初の項目は確かめ（時刻・形）を通ったものから選び、ID の大文字と小文字は同じに扱う", async () => {
    const now = new Date("2026-12-01T03:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const { articles } = await inboxArticles(platform, user, ["記事"], now);
    const articleId = articles[0]?.id ?? "";
    const link = (id: string, url: string, openedAt = "2026-12-01T02:59:00Z") => ({
      id,
      type: "link_opened",
      articleId,
      openedAt,
      kind: "body",
      url,
    });
    const typeOf = async (id: string) =>
      (await testDb
        .prepare("SELECT type, link_url FROM article_activity WHERE user_id = ? AND id = ?")
        .bind(user.id, id)
        .first<{ type: string; link_url: string | null }>()) ?? null;

    // 1 つ目が時刻の外なら、2 つ目を最初の項目として記録する（閲覧とリンクのどの組み合わせでも）
    const cases = [
      ["view", "link"],
      ["link", "link"],
      ["link", "view"],
      ["view", "view"],
    ] as const;
    for (const [outside, inside] of cases) {
      const id = crypto.randomUUID();
      const item = (kind: "view" | "link", startedAt: string) =>
        kind === "view"
          ? view(articleId, { id, startedAt, activeSeconds: 30, depth: 10 })
          : link(id, "https://example.com/inside", startedAt);
      expect(
        await recorded(platform, user, [
          item(outside, "2026-08-01T00:00:00Z"),
          item(inside, "2026-12-01T02:59:00Z"),
        ]),
        `${outside} → ${inside}`,
      ).toBe(1);
      expect((await typeOf(id))?.type).toBe(inside === "view" ? "article_opened" : "link_opened");
    }

    // 1 つ目の URL が確かめを通らなければ、2 つ目を記録する
    const invalidFirst = crypto.randomUUID();
    expect(
      await recorded(platform, user, [
        link(invalidFirst, "mailto:someone@example.com"),
        link(invalidFirst, "https://example.com/valid"),
      ]),
    ).toBe(1);
    expect((await typeOf(invalidFirst))?.link_url).toBe("https://example.com/valid");

    // 大文字の ID と小文字の ID は同じ項目
    const cased = crypto.randomUUID();
    expect(
      await recorded(platform, user, [
        link(cased.toUpperCase(), "https://example.com/upper"),
        link(cased, "https://example.com/lower"),
      ]),
    ).toBe(1);
    expect((await typeOf(cased))?.link_url).toBe("https://example.com/upper");

    // 最初が短い閲覧（行を作らない）でも、同じ ID のリンクは捨てる
    const shortView = crypto.randomUUID();
    expect(
      await recorded(platform, user, [
        view(articleId, {
          id: shortView,
          startedAt: "2026-12-01T02:59:00Z",
          activeSeconds: 1,
          depth: 0,
        }),
        link(shortView, "https://example.com/after-view"),
      ]),
    ).toBe(0);
    expect(await typeOf(shortView)).toBeNull();
  });
});

describe("list_activity のカーソルの形（#765）", () => {
  it("まとめる前と同じ形のカーソルを返し、それで続きを返す。読めないカーソルは今の誤りの文", async () => {
    const now = new Date("2026-11-18T02:00:00Z");
    const { platform } = createTestPlatform({ now: () => now });
    const user = await createUser();
    const { articles } = await inboxArticles(platform, user, ["記事"], now);
    const own = articles[0];
    if (!own) throw new Error("article missing");
    const ids = [crypto.randomUUID(), crypto.randomUUID()] as const;
    expect(
      await recorded(platform, user, [
        view(own.id, {
          id: ids[0],
          startedAt: "2026-11-18T00:00:00Z",
          activeSeconds: 60,
          depth: 50,
        }),
        view(own.id, {
          id: ids[1],
          startedAt: "2026-11-18T01:00:00Z",
          activeSeconds: 60,
          depth: 50,
        }),
      ]),
    ).toBe(2);
    const client = await connect(platform, user.id, now);
    type Page = {
      structuredContent?: {
        events: { id: string; occurredAt: string }[];
        nextCursor: string | null;
      };
      content?: unknown;
      isError?: boolean;
    };
    const list = async (args: Record<string, unknown>) =>
      (await client.callTool({ name: "list_activity", arguments: args })) as Page;

    const first = await list({ limit: 1 });
    const newest = first.structuredContent?.events[0];
    expect(newest?.id).toBe(ids[1]);
    const cursor = jsonBase64UrlCursor({ at: Date.parse(newest?.occurredAt ?? ""), id: ids[1] });
    expect(first.structuredContent?.nextCursor).toBe(cursor);
    const second = await list({ limit: 1, cursor });
    expect(second.structuredContent?.events.map((event) => event.id)).toEqual([ids[0]]);
    expect(second.structuredContent?.nextCursor).toBeNull();

    for (const bad of ["", "!!!", btoa("not json"), jsonBase64UrlCursor({ at: 0 })]) {
      const res = await list({ cursor: bad });
      expect(res.isError).toBe(true);
      expect(res.content).toEqual([{ type: "text", text: "cursor is invalid" }]);
    }
  });
});
