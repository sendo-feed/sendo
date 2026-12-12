import { describe, expect, it } from "vitest";
import { insertArticles } from "../../src/db/articles";
import { readSyncCursor, syncCursor } from "../cursor-formats";
import { addToInbox, createTestPlatform, createUser, requestApp, subscribeFeed } from "../helpers";

/*
 * 同期する表は、旗によらずいつもすべて送り、位置を持たない表のあるカーソルは断る（docs/decisions/sync.md の 2、
 * #816）。表ごとの差分とページ分けは、表ごとのテストと test/api/sync-declarations.test.ts が確かめる。
 */

type SyncBody = { cursor: string; hasMore: boolean } & Record<string, unknown>;

async function setup() {
  const { platform } = createTestPlatform();
  const user = await createUser();
  const request = (path: string, method = "GET", json?: unknown) =>
    requestApp(platform, `/api/v1${path}`, { method, json, token: user.token });
  const call = async (path: string, method: string, json?: unknown) => {
    const res = await request(path, method, json);
    expect(res.status, `${method} ${path}`).toBeLessThan(300);
    return (await res.json()) as Record<string, Record<string, string>>;
  };
  const syncRaw = (query: string) => request(`/sync?${query}`);
  /** hasMore が false になるまで同期し、ページを返す */
  const syncAll = async (cursor?: string, flags = "") => {
    const pages: SyncBody[] = [];
    let at = cursor;
    for (let i = 0; i < 20; i++) {
      const query = [flags, at === undefined ? "" : `cursor=${encodeURIComponent(at)}`]
        .filter((part) => part !== "")
        .join("&");
      const res = await syncRaw(query);
      expect(res.status).toBe(200);
      const body = (await res.json()) as SyncBody;
      pages.push(body);
      at = body.cursor;
      if (!body.hasMore) return pages;
    }
    throw new Error("sync did not finish");
  };

  const feed = await subscribeFeed(platform, { userId: user.id });
  const now = new Date();
  await insertArticles(platform.db, [
    {
      id: `${user.id}-article`,
      feedId: feed.id,
      guid: "article",
      url: null,
      title: "article",
      summary: null,
      author: null,
      publishedAt: now,
      createdAt: now,
    },
  ]);
  await addToInbox(platform, [
    {
      articleId: `${user.id}-article`,
      feedId: feed.id,
      publishedAt: now,
      receivedAt: now,
      userId: user.id,
    },
  ]);
  return { platform, user, request, call, syncRaw, syncAll, feed, articleId: `${user.id}-article` };
}

/** ベル、タグ、記事のタグ、あとで読むページを 1 つずつ作る */
async function seed(ctx: Awaited<ReturnType<typeof setup>>, suffix: string) {
  const bell = (await ctx.call("/bells", "POST", { words: `word-${suffix}` })).bell;
  const tag = (await ctx.call("/tags", "POST", { name: `tag-${suffix}` })).tag;
  await ctx.call(`/articles/${ctx.articleId}/tags/${tag?.id}`, "PUT", { on: true });
  const page = (await ctx.call("/saved", "PUT", { url: `https://example.com/${suffix}` })).page;
  return { bell, tag, page };
}

describe("いつもすべての表を送る（#816）", () => {
  it("旗を付けずに最初から同期すると、すべての表と購読の所属が届く", async () => {
    const ctx = await setup();
    const { bell, tag, page } = await seed(ctx, "a");
    const [body] = await ctx.syncAll();
    if (!body) throw new Error("no page");

    expect(body.workspaces).toEqual([expect.objectContaining({ isDefault: true, deleted: false })]);
    expect(body.defaultWorkspaceOnSubscribe).toBe(true);
    expect(body.feeds).toEqual([
      expect.objectContaining({
        id: ctx.feed.id,
        workspaceId: expect.any(String),
        subscriptionId: expect.any(String),
      }),
    ]);
    expect(body.savedPages).toEqual([expect.objectContaining({ id: page?.id, deleted: false })]);
    expect(body.bells).toEqual([expect.objectContaining({ id: bell?.id, deleted: false })]);
    expect(body.tags).toEqual([expect.objectContaining({ id: tag?.id, deleted: false })]);
    expect(body.articleTags).toEqual([
      expect.objectContaining({ tagId: tag?.id, articleId: ctx.articleId, deleted: false }),
    ]);
  });

  it.each([
    "includeSaved=true&includeWorkspaces=true&includeBells=true&includeTags=true",
    "includeSaved=false&includeWorkspaces=false&includeBells=false&includeTags=false",
    "includeTags=yes",
  ])("旗（%s）を付けても誤りにならず、付けないときと同じ応答になる", async (flags) => {
    const ctx = await setup();
    await seed(ctx, "a");
    const without = await ctx.syncAll();
    const withFlags = await ctx.syncAll(undefined, flags);
    expect(withFlags).toEqual(without);

    // 差分でも同じ
    await seed(ctx, "b");
    const cursor = without.at(-1)?.cursor;
    expect(await ctx.syncAll(cursor, flags)).toEqual(await ctx.syncAll(cursor));
  });

  it("前の同期のカーソルから、別のリクエストで付けたベル、作ったタグ、保存したページが差分で届く", async () => {
    const ctx = await setup();
    await seed(ctx, "a");
    const before = (await ctx.syncAll()).at(-1);
    const { bell, tag, page } = await seed(ctx, "b");
    const [delta] = await ctx.syncAll(before?.cursor);

    expect(delta?.bells).toEqual([expect.objectContaining({ id: bell?.id, deleted: false })]);
    expect(delta?.tags).toEqual([expect.objectContaining({ id: tag?.id, deleted: false })]);
    expect(delta?.articleTags).toEqual([expect.objectContaining({ tagId: tag?.id })]);
    expect(delta?.savedPages).toEqual([expect.objectContaining({ id: page?.id, deleted: false })]);
  });

  it("最初の同期の途中で別のリクエストがベルを外すと、外した印が続きの同期で届く", async () => {
    const ctx = await setup();
    const { bell } = await seed(ctx, "a");
    // 受信箱の上限（300 件）を超える記事を入れ、最初の同期を 2 ページに分ける
    const now = new Date();
    const ids = Array.from({ length: 300 }, (_, i) => `${ctx.user.id}-more-${i}`);
    await insertArticles(
      ctx.platform.db,
      ids.map((id) => ({
        id,
        feedId: ctx.feed.id,
        guid: id,
        url: null,
        title: id,
        summary: null,
        author: null,
        publishedAt: now,
        createdAt: now,
      })),
    );
    await addToInbox(
      ctx.platform,
      ids.map((articleId) => ({
        articleId,
        feedId: ctx.feed.id,
        publishedAt: now,
        receivedAt: now,
        userId: ctx.user.id,
      })),
    );

    const res = await ctx.syncRaw("");
    const first = (await res.json()) as SyncBody;
    expect(first.hasMore).toBe(true);
    expect(first.bells).toEqual([expect.objectContaining({ id: bell?.id, deleted: false })]);

    expect((await ctx.request(`/bells/${bell?.id}`, "DELETE")).status).toBe(204);
    const rest = await ctx.syncAll(first.cursor);
    expect(rest.flatMap((page) => page.bells as unknown[])).toEqual([
      { id: bell?.id, deleted: true },
    ]);
  });
});

describe("位置を持たない表のあるカーソル（#816）", () => {
  it.each([
    ["ベル", "b"],
    ["タグ", "t"],
    ["ワークスペース", "w"],
    ["保存", "p"],
    ["設定", "c"],
  ])(
    "%s の位置がないカーソルは invalid_cursor。カーソルなしで取り直すとすべての位置が付く",
    async (_label, key) => {
      const ctx = await setup();
      const [first] = await ctx.syncAll();
      const full = readSyncCursor(first?.cursor ?? "") as Record<string, unknown>;
      const { [key]: _dropped, ...rest } = full;

      const res = await ctx.syncRaw(`cursor=${encodeURIComponent(syncCursor(rest))}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "invalid_cursor" } });

      const [again] = await ctx.syncAll();
      expect(Object.keys(readSyncCursor(again?.cursor ?? "") as object)).toEqual(Object.keys(full));
    },
  );

  it("受信箱の位置だけを持つカーソルでまとめて既読にでき、断られない", async () => {
    const ctx = await setup();
    const [first] = await ctx.syncAll();
    const { v, a } = readSyncCursor(first?.cursor ?? "") as Record<string, unknown>;

    const res = await ctx.request("/articles/mark-read", "POST", {
      all: true,
      cursor: syncCursor({ v, a }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ updated: 1 });
    const [delta] = await ctx.syncAll(first?.cursor);
    expect(delta?.articles).toEqual([
      expect.objectContaining({ id: ctx.articleId, readAt: expect.any(String) }),
    ]);
  });
});
