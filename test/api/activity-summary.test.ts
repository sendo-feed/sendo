import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app";
import { insertArticles } from "../../src/db/articles";
import { createAccessToken } from "../../src/db/tokens";
import type { Platform } from "../../src/platform";
import { testDb } from "../db";
import { addToInbox, createTestPlatform, createUser, requestApp, subscribeFeed } from "../helpers";

type TestUser = Awaited<ReturnType<typeof createUser>>;

const NOW = new Date("2026-12-01T03:00:00Z");
/** 日本時間の 2026-12-01 */
const TODAY = { since: "2026-12-01T00:00:00+09:00", until: "2026-12-02T00:00:00+09:00" };

async function api(
  platform: Platform,
  user: TestUser,
  path: string,
  method = "GET",
  json?: unknown,
) {
  return requestApp(platform, `/api/v1${path}`, {
    token: user.token,
    method,
    ...(json === undefined ? {} : { json }),
  });
}

/** 2 つのフィードを Work と Personal に分けて購読し、記事を配って、閲覧とリンクを記録する */
async function seeded() {
  const { platform } = createTestPlatform({ now: () => NOW });
  const user = await createUser();
  const feeds: Awaited<ReturnType<typeof subscribeFeed>>[] = [];
  const articles: { id: string; title: string; url: string }[] = [];
  for (const title of ["Tech Blog", "Diary"]) {
    const feed = await subscribeFeed(platform, { userId: user.id });
    await testDb.prepare("UPDATE feeds SET title = ? WHERE id = ?").bind(title, feed.id).run();
    feeds.push(feed);
  }
  const names = [
    ["記事 1", 0],
    ["記事 2", 1],
    ["記事 3", 0],
    ["前の日の記事", 0],
  ] as const;
  for (const [title, feedIndex] of names) {
    const feed = feeds[feedIndex];
    if (!feed) throw new Error("feed missing");
    const row = {
      id: crypto.randomUUID(),
      guid: crypto.randomUUID(),
      feedId: feed.id,
      title,
      url: `https://example.com/${articles.length + 1}`,
      summary: null,
      author: null,
      publishedAt: NOW,
      createdAt: NOW,
    };
    await insertArticles(platform.db, [row]);
    await addToInbox(platform, [
      { articleId: row.id, userId: user.id, feedId: feed.id, publishedAt: NOW, receivedAt: NOW },
    ]);
    articles.push({ id: row.id, title, url: row.url });
  }
  const [a1, a2, a3, a4] = articles;
  if (!a1 || !a2 || !a3 || !a4) throw new Error("articles missing");
  const view = (articleId: string, startedAt: string, activeSeconds: number, depth: number) => ({
    id: crypto.randomUUID(),
    type: "article_opened",
    articleId,
    startedAt,
    activeSeconds,
    depth,
  });
  const recorded = await api(platform, user, "/activity", "POST", {
    events: [
      view(a1.id, "2026-12-01T01:00:00Z", 100, 80),
      view(a2.id, "2026-12-01T02:00:00Z", 50, 30),
      view(a1.id, "2026-12-01T02:50:00Z", 30, 40),
      view(a4.id, "2026-11-30T10:00:00Z", 500, 100),
      {
        id: crypto.randomUUID(),
        type: "link_opened",
        articleId: a3.id,
        openedAt: "2026-12-01T02:30:00Z",
        kind: "original",
        url: "https://example.com/3",
      },
    ],
  });
  expect(await recorded.json()).toEqual({ recorded: 5 });
  // 前の決めごとで記録した閲覧は、期間に入っても数えない
  await testDb
    .prepare(
      `INSERT INTO article_activity (user_id, id, article_id, occurred_at, type, source, article_title, article_url)
       VALUES (?, ?, ?, ?, 'article_opened', 'reader', ?, ?)`,
    )
    .bind(user.id, crypto.randomUUID(), a2.id, Date.parse("2026-12-01T02:10:00Z"), a2.title, a2.url)
    .run();

  // Work に記事 1・3 のフィード、Personal に記事 2 のフィードを置く
  const workspaces: Record<string, string> = {};
  for (const name of ["Work", "Personal"]) {
    const created = await api(platform, user, "/workspaces", "POST", { name });
    workspaces[name] = ((await created.json()) as { workspace: { id: string } }).workspace.id;
  }
  const listed = (await (await api(platform, user, "/feeds")).json()) as {
    items: { id: string; subscriptionId: string }[];
  };
  for (const [index, name] of [
    [0, "Work"],
    [1, "Personal"],
  ] as const) {
    const feed = listed.items.find((item) => item.id === feeds[index]?.id);
    const moved = await api(platform, user, `/feeds/${feed?.id}`, "PATCH", {
      subscriptionId: feed?.subscriptionId,
      workspaceId: workspaces[name],
    });
    expect(moved.status).toBe(200);
  }
  await api(platform, user, `/articles/${a1.id}`, "PATCH", { starred: true });
  return { platform, user, feeds, articles: { a1, a2, a3, a4 }, workspaces };
}

async function summary(platform: Platform, user: TestUser, params: Record<string, string>) {
  return api(platform, user, `/activity/summary?${new URLSearchParams(params)}`);
}

/** 期間の外や同じ時刻の行など、POST /activity では作りにくい閲覧の行を直接入れる */
async function insertView(
  user: TestUser,
  row: {
    id?: string;
    articleId: string;
    occurredAt: string;
    activeSeconds: number;
    feedId?: string | null;
    feedTitle?: string | null;
    articleTitle?: string;
  },
) {
  await testDb
    .prepare(
      `INSERT INTO article_activity (user_id, id, article_id, article_title, article_url, feed_id,
         feed_title, active_seconds, depth, occurred_at, type, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 50, ?, 'article_opened', 'reader')`,
    )
    .bind(
      user.id,
      row.id ?? crypto.randomUUID(),
      row.articleId,
      row.articleTitle ?? null,
      null,
      row.feedId ?? null,
      row.feedTitle ?? null,
      row.activeSeconds,
      Date.parse(row.occurredAt),
    )
    .run();
}

describe("読書の記録の期間の集計（docs/decisions/activity.md の 8）", () => {
  it("記事ごとに、読んでいた時間の長い順に返し、リンクだけの記事も入れる。前の日と前の決めごとの行は数えない", async () => {
    const { platform, user, feeds, articles } = await seeded();
    const response = await summary(platform, user, { ...TODAY, groupBy: "article" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      totals: { views: 3, activeSeconds: 180, articles: 3, linkOpens: 1 },
      workspaces: null,
      articles: [
        {
          article: articles.a1,
          feed: { id: feeds[0]?.id, title: "Tech Blog" },
          views: 2,
          activeSeconds: 130,
          maxDepth: 80,
          linkOpens: 0,
          firstAt: "2026-12-01T01:00:00.000Z",
          lastAt: "2026-12-01T02:50:00.000Z",
          starred: true,
        },
        {
          article: articles.a2,
          feed: { id: feeds[1]?.id, title: "Diary" },
          views: 1,
          activeSeconds: 50,
          maxDepth: 30,
          linkOpens: 0,
          firstAt: "2026-12-01T02:00:00.000Z",
          lastAt: "2026-12-01T02:00:00.000Z",
          starred: false,
        },
        {
          article: articles.a3,
          feed: { id: feeds[0]?.id, title: "Tech Blog" },
          views: 0,
          activeSeconds: 0,
          maxDepth: null,
          linkOpens: 1,
          firstAt: "2026-12-01T02:30:00.000Z",
          lastAt: "2026-12-01T02:30:00.000Z",
          starred: false,
        },
      ],
      feeds: null,
      slots: null,
      truncated: false,
    });

    const limited = await summary(platform, user, { ...TODAY, groupBy: "article", limit: "2" });
    expect(await limited.json()).toMatchObject({
      articles: [{ article: { id: articles.a1.id } }, { article: { id: articles.a2.id } }],
      truncated: true,
    });
  });

  it("フィードごとと、曜日 × 時（タイムゾーンで分ける）で集計する", async () => {
    const { platform, user, feeds } = await seeded();
    const byFeed = await summary(platform, user, { ...TODAY, groupBy: "feed" });
    expect(await byFeed.json()).toMatchObject({
      feeds: [
        {
          feed: { id: feeds[0]?.id, title: "Tech Blog" },
          views: 2,
          articles: 2,
          activeSeconds: 130,
          linkOpens: 1,
        },
        {
          feed: { id: feeds[1]?.id, title: "Diary" },
          views: 1,
          articles: 1,
          activeSeconds: 50,
          linkOpens: 0,
        },
      ],
      truncated: false,
    });

    const slots = await summary(platform, user, {
      ...TODAY,
      groupBy: "weekday_hour",
      timeZone: "Asia/Tokyo",
    });
    // 2026-12-01 は火曜日。日本時間の 10 時に 1 回、11 時に 2 回
    expect(await slots.json()).toMatchObject({
      slots: [
        { weekday: 2, hour: 10, views: 1, activeSeconds: 100 },
        { weekday: 2, hour: 11, views: 2, activeSeconds: 80 },
      ],
    });
  });

  it("ワークスペースで絞ると、今そのワークスペースに属する購読の記録だけを数え、当たったワークスペースを返す", async () => {
    const { platform, user, articles, workspaces } = await seeded();
    const work = workspaces.Work ?? "";
    const response = await summary(platform, user, {
      ...TODAY,
      groupBy: "article",
      workspaceIds: `${work},${work}`,
    });
    expect(await response.json()).toMatchObject({
      totals: { views: 2, activeSeconds: 130, articles: 2, linkOpens: 1 },
      workspaces: [{ id: work, name: "Work" }],
      articles: [{ article: { id: articles.a1.id } }, { article: { id: articles.a3.id } }],
    });

    // ほかの人のワークスペースの ID は、何にも当たらない
    const other = await createUser();
    const created = await api(platform, other, "/workspaces", "POST", { name: "Secret" });
    const secret = ((await created.json()) as { workspace: { id: string } }).workspace.id;
    const foreign = await summary(platform, user, {
      ...TODAY,
      groupBy: "article",
      workspaceIds: secret,
    });
    expect(await foreign.json()).toMatchObject({
      totals: { views: 0, activeSeconds: 0, articles: 0, linkOpens: 0 },
      workspaces: [],
      articles: [],
    });

    // 100 個は受け、101 個と 65 文字の ID は断る
    const ids = (count: number) => Array.from({ length: count }, (_, i) => `ws-${i}`);
    expect(
      (
        await summary(platform, user, {
          ...TODAY,
          groupBy: "feed",
          workspaceIds: ids(100).join(","),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await summary(platform, user, {
          ...TODAY,
          groupBy: "feed",
          workspaceIds: ids(101).join(","),
        })
      ).status,
    ).toBe(400);
    expect(
      (await summary(platform, user, { ...TODAY, groupBy: "feed", workspaceIds: "a".repeat(64) }))
        .status,
    ).toBe(200);
    expect(
      (await summary(platform, user, { ...TODAY, groupBy: "feed", workspaceIds: "a".repeat(65) }))
        .status,
    ).toBe(400);
  });

  it("ワークスペースから外した購読、消したワークスペース、やめた購読の記録は、絞ると数えず、絞らなければ数える", async () => {
    const { platform, user, feeds, workspaces } = await seeded();
    const work = workspaces.Work ?? "";
    const personal = workspaces.Personal ?? "";
    const totalsOf = async (params: Record<string, string>) =>
      (await (await summary(platform, user, { ...TODAY, groupBy: "feed", ...params })).json()) as {
        totals: { views: number; linkOpens: number };
        workspaces: { id: string; name: string }[] | null;
      };
    const subscriptionOf = async (feedId: string | undefined) => {
      const listed = (await (await api(platform, user, "/feeds")).json()) as {
        items: { id: string; subscriptionId: string }[];
      };
      return listed.items.find((item) => item.id === feedId)?.subscriptionId;
    };

    // Diary を Personal から外す
    const unassigned = await api(platform, user, `/feeds/${feeds[1]?.id}`, "PATCH", {
      subscriptionId: await subscriptionOf(feeds[1]?.id),
      workspaceId: null,
    });
    expect(unassigned.status).toBe(200);
    expect(await totalsOf({ workspaceIds: personal })).toMatchObject({
      totals: { views: 0, linkOpens: 0 },
      workspaces: [{ id: personal, name: "Personal" }],
    });
    expect(await totalsOf({ workspaceIds: `${work},${personal}` })).toMatchObject({
      totals: { views: 2, linkOpens: 1 },
    });
    expect(await totalsOf({})).toMatchObject({
      totals: { views: 3, linkOpens: 1 },
      workspaces: null,
    });

    // 空になった Personal を消すと、その ID は何にも当たらない
    expect((await api(platform, user, `/workspaces/${personal}`, "DELETE")).status).toBe(204);
    expect(await totalsOf({ workspaceIds: personal })).toMatchObject({
      totals: { views: 0, linkOpens: 0 },
      workspaces: [],
    });

    // Tech Blog の購読をやめると、Work で絞っても数えない
    expect((await api(platform, user, `/feeds/${feeds[0]?.id}`, "DELETE")).status).toBe(204);
    expect(await totalsOf({ workspaceIds: work })).toMatchObject({
      totals: { views: 0, linkOpens: 0 },
      workspaces: [{ id: work, name: "Work" }],
    });
    expect(await totalsOf({})).toMatchObject({ totals: { views: 3, linkOpens: 1 } });
  });

  it("90 日より前の記録は、期間に入れても数えない", async () => {
    const { platform, user, articles } = await seeded();
    const day = 24 * 60 * 60 * 1000;
    await insertView(user, {
      articleId: articles.a3.id,
      occurredAt: new Date(NOW.getTime() - 90 * day - 1).toISOString(),
      activeSeconds: 7,
    });
    await insertView(user, {
      articleId: articles.a3.id,
      occurredAt: new Date(NOW.getTime() - 90 * day).toISOString(),
      activeSeconds: 11,
    });
    const response = await summary(platform, user, {
      since: "2026-01-01T00:00:00Z",
      until: "2026-11-01T00:00:00Z",
      groupBy: "article",
    });
    expect(await response.json()).toMatchObject({
      totals: { views: 1, activeSeconds: 11, articles: 1, linkOpens: 0 },
    });
  });

  it("曜日 × 時は、夏時間が終わって同じ時刻が 2 回来る日も、その地域の時計で分ける", async () => {
    const { platform, user, articles } = await seeded();
    // 2026-11-01（日）の America/New_York は、1 時台が夏時間と標準時間で 2 回来る
    await insertView(user, {
      articleId: articles.a3.id,
      occurredAt: "2026-11-01T05:30:00Z",
      activeSeconds: 10,
    });
    await insertView(user, {
      articleId: articles.a3.id,
      occurredAt: "2026-11-01T06:30:00Z",
      activeSeconds: 20,
    });
    const response = await summary(platform, user, {
      since: "2026-11-01T00:00:00Z",
      until: "2026-11-02T00:00:00Z",
      groupBy: "weekday_hour",
      timeZone: "America/New_York",
    });
    expect(await response.json()).toMatchObject({
      slots: [{ weekday: 7, hour: 1, views: 2, activeSeconds: 30 }],
    });
  });

  it("名前はいちばん新しい行（同じ時刻なら ID の大きい行）から取り、読んでいた時間が同じなら最後の時刻、記事の ID の順に並べる", async () => {
    const { platform, user, feeds, articles } = await seeded();
    const at = "2026-10-01T00:00:00Z";
    const range = { since: "2026-10-01T00:00:00Z", until: "2026-10-02T00:00:00Z" };
    const feedId = feeds[0]?.id ?? "";
    await insertView(user, {
      id: "b",
      articleId: articles.a1.id,
      occurredAt: at,
      activeSeconds: 10,
      feedId,
      feedTitle: "新しい名前",
      articleTitle: "新しいタイトル",
    });
    await insertView(user, {
      id: "a",
      articleId: articles.a1.id,
      occurredAt: at,
      activeSeconds: 10,
      feedId,
      feedTitle: "古い名前",
      articleTitle: "古いタイトル",
    });
    // 読んでいた時間は a1 と同じ 20 秒。最後の時刻が新しい a3 が先、同じ a2 と a4 は ID の順
    await insertView(user, {
      articleId: articles.a3.id,
      occurredAt: "2026-10-01T00:00:01Z",
      activeSeconds: 20,
    });
    for (const article of [articles.a2, articles.a4]) {
      await insertView(user, { articleId: article.id, occurredAt: at, activeSeconds: 20 });
    }
    const byArticle = (await (
      await summary(platform, user, { ...range, groupBy: "article" })
    ).json()) as { articles: { article: { id: string; title: string | null } }[] };
    const tied = [articles.a1.id, articles.a2.id, articles.a4.id].sort();
    expect(byArticle.articles.map((item) => item.article.id)).toEqual([articles.a3.id, ...tied]);
    expect(
      byArticle.articles.find((item) => item.article.id === articles.a1.id)?.article.title,
    ).toBe("新しいタイトル");

    const byFeed = await summary(platform, user, { ...range, groupBy: "feed" });
    expect(await byFeed.json()).toMatchObject({
      feeds: [{ feed: { id: feedId, title: "新しい名前" }, views: 2, activeSeconds: 20 }],
    });
  });

  it("入力の誤りを断る", async () => {
    const { platform, user } = await seeded();
    const statusOf = async (path: string) => (await api(platform, user, path)).status;
    const query = (params: Record<string, string>) =>
      `/activity/summary?${new URLSearchParams(params)}`;
    expect(
      await statusOf(query({ since: TODAY.until, until: TODAY.since, groupBy: "article" })),
    ).toBe(400);
    expect(
      await statusOf(query({ since: TODAY.since, until: TODAY.since, groupBy: "article" })),
    ).toBe(400);
    expect(
      await statusOf(
        query({ ...TODAY, groupBy: "weekday_hour", timeZone: "Asia/Tokyo", limit: "5" }),
      ),
    ).toBe(400);
    expect(await statusOf(query({ ...TODAY, groupBy: "weekday_hour" }))).toBe(400);
    expect(
      await statusOf(query({ ...TODAY, groupBy: "weekday_hour", timeZone: "Mars/Olympus" })),
    ).toBe(400);
    expect(await statusOf(query({ ...TODAY, groupBy: "article", limit: "0" }))).toBe(400);
    expect(await statusOf(query({ ...TODAY, groupBy: "article", limit: "101" }))).toBe(400);
    expect(await statusOf(query({ ...TODAY, groupBy: "article", limit: "100" }))).toBe(200);
    for (const limit of ["1e1", " 5", "0x10", "5.0", "-1"]) {
      expect(await statusOf(query({ ...TODAY, groupBy: "article", limit }))).toBe(400);
    }
    expect(await statusOf(query({ ...TODAY, groupBy: "weekday_hour", timeZone: "+09:00" }))).toBe(
      400,
    );
    expect(await statusOf(query({ ...TODAY, groupBy: "article", workspaceIds: "" }))).toBe(400);
    expect(await statusOf(query({ ...TODAY, groupBy: "article", workspaceIds: "a,,b" }))).toBe(400);
    expect(await statusOf(query({ ...TODAY, groupBy: "article", workspaceIds: "a," }))).toBe(400);
    expect(
      await statusOf(`${query({ ...TODAY, groupBy: "article" })}&workspaceIds=a&workspaceIds=b`),
    ).toBe(400);
  });

  it("MCP の summarize_activity は REST と同じ形を返し、入力の誤りは誤りとして返す", async () => {
    const { platform, user, workspaces } = await seeded();
    const { token } = await createAccessToken(platform.db, {
      userId: user.id,
      name: "summary test",
      now: NOW,
      purpose: "mcp",
      scopes: ["read"],
    });
    const client = new Client({ name: "summary test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("https://sendo.example.com/mcp"), {
        fetch: async (input, init) =>
          createApp(platform).request(input instanceof Request ? input : String(input), init),
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const rest = await (
      await summary(platform, user, {
        ...TODAY,
        groupBy: "article",
        workspaceIds: workspaces.Work ?? "",
      })
    ).json();
    const mcp = await client.callTool({
      name: "summarize_activity",
      arguments: { ...TODAY, groupBy: "article", workspaceIds: [workspaces.Work] },
    });
    expect(mcp.structuredContent).toEqual(rest);

    const invalid = await client.callTool({
      name: "summarize_activity",
      arguments: { ...TODAY, groupBy: "weekday_hour" },
    });
    expect(invalid.isError).toBe(true);
    for (const workspaceIds of [
      [""],
      Array.from({ length: 101 }, (_, i) => `ws-${i}`),
      ["a".repeat(65)],
      [],
    ]) {
      const rejected = await client.callTool({
        name: "summarize_activity",
        arguments: { ...TODAY, groupBy: "article", workspaceIds },
      });
      expect(rejected.isError).toBe(true);
    }
  });
});
