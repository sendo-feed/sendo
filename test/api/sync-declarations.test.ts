import { describe, expect, it } from "vitest";
import { insertArticles } from "../../src/db/articles";
import { insertFeeds } from "../../src/db/feeds";
import { readSyncCursor, syncCursor } from "../cursor-formats";
import { testDb } from "../db";
import { addToInbox, createTestPlatform, createUser, requestApp, uniqueUrl } from "../helpers";

/*
 * 同期する表の宣言の一覧から `/sync` を作るようにしても（#767）、カーソル・上限・期限切れが、宣言から作る前と
 * 同じであることを確かめる。期待する値は、宣言から作る前の src/db/sync.ts と src/api/sync.ts の値を写した
 * BEFORE で持ち、宣言の一覧を読み込まない（読み込むと、宣言を変えたときにテストも一緒に変わってしまう）。
 * カーソルは、まとめる前の符号の写し（test/cursor-formats.ts）で作り、読む。
 */

type Horizon = { table: string; midway: boolean };

/** 宣言から作る前の、表ごとのカーソルの鍵、上限、応答の鍵、回収した下限の表と比べ方 */
const BEFORE: Record<
  string,
  { key: string; limit: number; response: string; table: string; horizon: Horizon | null }
> = {
  folders: { key: "f", limit: 500, response: "folders", table: "folders", horizon: null },
  subscriptions: {
    key: "s",
    limit: 500,
    response: "feeds",
    table: "subscriptions",
    horizon: null,
  },
  articles: {
    key: "a",
    limit: 300,
    response: "articles",
    table: "user_articles",
    horizon: { table: "removal_horizons", midway: false },
  },
  settings: {
    key: "c",
    limit: 500,
    response: "settings",
    table: "client_settings",
    horizon: { table: "setting_horizons", midway: true },
  },
  savedPages: {
    key: "p",
    limit: 100,
    response: "savedPages",
    table: "saved_pages",
    horizon: { table: "saved_page_horizons", midway: false },
  },
  workspaces: { key: "w", limit: 500, response: "workspaces", table: "workspaces", horizon: null },
  bells: {
    key: "b",
    limit: 500,
    response: "bells",
    table: "bells",
    horizon: { table: "bell_horizons", midway: true },
  },
  tags: {
    key: "t",
    limit: 500,
    response: "tags",
    table: "tags",
    horizon: { table: "tag_horizons", midway: true },
  },
  articleTags: {
    key: "g",
    limit: 500,
    response: "articleTags",
    table: "article_tags",
    horizon: { table: "article_tag_horizons", midway: true },
  },
};

const ALL_INCLUDES = "includeSaved=true&includeWorkspaces=true&includeBells=true&includeTags=true";

type Position = [number, string | null, number | null, boolean];
type CursorJson = { v: 1 } & Record<string, Position>;
type SyncBody = { cursor: string; hasMore: boolean } & Record<string, unknown>;

type User = Awaited<ReturnType<typeof createUser>>;

async function sync(
  platform: ReturnType<typeof createTestPlatform>["platform"],
  user: User,
  query: string,
) {
  return requestApp(platform, `/api/v1/sync?${query}`, { token: user.token });
}

/** hasMore が false になるまで同期し、最後の応答を返す */
async function syncAll(
  platform: ReturnType<typeof createTestPlatform>["platform"],
  user: User,
  includes: string,
  cursor?: string,
) {
  let at = cursor;
  for (let i = 0; i < 20; i++) {
    const query = at === undefined ? includes : `${includes}&cursor=${encodeURIComponent(at)}`;
    const res = await sync(platform, user, query);
    expect(res.status).toBe(200);
    const body = (await res.json()) as SyncBody;
    at = body.cursor;
    if (!body.hasMore) return body;
  }
  throw new Error("sync did not finish");
}

/** その表の、今の最大の番号と下限の大きいほう（全員の分）。足す行は、これより大きい番号にする */
async function highest(table: string) {
  const row = await testDb
    .prepare(
      `SELECT max(
         coalesce((SELECT max(seq) FROM "${table}"), 0),
         coalesce((SELECT floor FROM seq_floors WHERE table_name = ?), 0)
       ) AS seq`,
    )
    .bind(table)
    .first<{ seq: number }>();
  return row?.seq ?? 0;
}

/**
 * その人の行を count 個、差分で届く形で直接足す（上限を超える数の行を、本番の操作で作るのは手間がかかる）。
 * 番号は 1 つずつ別にし、ぶつかる制約を避けるため、できる表は消した印の行にする（差分では消した印の行も届く）
 */
async function insertRows(
  platform: ReturnType<typeof createTestPlatform>["platform"],
  name: string,
  user: User,
  count: number,
) {
  const table = BEFORE[name]?.table ?? "";
  const base = await highest(table);
  const prefix = crypto.randomUUID();
  const series = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})`;
  const id = `'${prefix}-' || printf('%04d', i)`;
  const seq = `${base} + i`;
  const u = `'${user.id}'`;
  if (name === "articles") {
    const now = new Date();
    const feedId = crypto.randomUUID();
    await insertFeeds(platform.db, [
      { id: feedId, url: uniqueUrl(), nextFetchAt: now, createdAt: now },
    ]);
    const ids = Array.from({ length: count }, (_, i) => `${prefix}-${String(i).padStart(4, "0")}`);
    await insertArticles(
      platform.db,
      ids.map((articleId) => ({
        id: articleId,
        feedId,
        guid: articleId,
        url: null,
        title: articleId,
        summary: null,
        author: null,
        publishedAt: now,
        createdAt: now,
      })),
    );
    await addToInbox(
      platform,
      ids.map((articleId) => ({
        articleId,
        feedId,
        publishedAt: now,
        receivedAt: now,
        userId: user.id,
      })),
    );
    return prefix;
  }
  const statements: Record<string, string> = {
    folders: `INSERT INTO folders (id, user_id, name, created_at, deleted_at, seq)
      SELECT ${id}, ${u}, 'f' || i, 0, 1, ${seq} FROM n`,
    subscriptions: `INSERT INTO subscriptions (id, user_id, feed_id, created_at, deleted_at, seq)
      SELECT ${id}, ${u}, '${prefix}', 0, 1, ${seq} FROM n`,
    settings: `INSERT INTO client_settings (id, user_id, device_type, name, value, size, seq, updated_at, deleted_at)
      SELECT ${id}, ${u}, 'mobile', 'n' || i, NULL, 0, ${seq}, 0, 1 FROM n`,
    savedPages: `INSERT INTO saved_pages (user_id, id, url, title, saved_at, deleted_at, seq)
      SELECT ${u}, ${id}, NULL, NULL, NULL, 1, ${seq} FROM n`,
    workspaces: `INSERT INTO workspaces (id, user_id, name, created_at, deleted_at, seq, is_default)
      SELECT ${id}, ${u}, 'w' || i, 0, 1, ${seq}, 0 FROM n`,
    bells: `INSERT INTO bells (id, user_id, subscription_id, created_at, deleted_at, seq, words, match_key)
      SELECT ${id}, ${u}, NULL, 0, 1, ${seq}, NULL, 'k' || i FROM n`,
    tags: `INSERT INTO tags (id, user_id, name, match_key, description, created_at, deleted_at, seq)
      SELECT ${id}, ${u}, 't' || i, 't' || i, '', 0, 1, ${seq} FROM n`,
    articleTags: `INSERT INTO article_tags (id, tag_id, user_id, article_id, kind, "on", deleted_at, seq)
      SELECT ${id}, '${prefix}', ${u}, 'article-' || i, 'manual', 1, 1, ${seq} FROM n`,
  };
  if (name === "subscriptions") {
    const now = new Date();
    await insertFeeds(platform.db, [
      { id: prefix, url: uniqueUrl(), nextFetchAt: now, createdAt: now },
    ]);
  }
  if (name === "articleTags") {
    await testDb
      .prepare(
        `INSERT INTO tags (id, user_id, name, match_key, description, created_at, deleted_at, seq)
         VALUES (?, ?, 'parent', 'parent', '', 0, 1, ?)`,
      )
      .bind(prefix, user.id, (await highest("tags")) + 1)
      .run();
  }
  await testDb.exec(`${series} ${statements[name]}`);
  return prefix;
}

/** insertRows で足したその人の行を、(seq, id) の順に読み、n 番目（1 から）の位置を返す */
async function nthPosition(name: string, user: User, prefix: string, n: number) {
  const table = BEFORE[name]?.table ?? "";
  const id = name === "articles" ? "article_id" : "id";
  const row = await testDb
    .prepare(
      `SELECT seq, ${id} AS id FROM "${table}" WHERE user_id = ? AND ${id} LIKE ? ORDER BY seq, ${id} LIMIT 1 OFFSET ?`,
    )
    .bind(user.id, `${prefix}-%`, n - 1)
    .first<{ seq: number; id: string }>();
  if (!row) throw new Error(`${name} has fewer than ${n} rows`);
  return row;
}

function positionOf(body: SyncBody, name: string): Position | undefined {
  return (readSyncCursor(body.cursor) as CursorJson)[BEFORE[name]?.key ?? ""];
}

describe("カーソルの鍵（#767）", () => {
  it("返すカーソルの鍵の並びは、宣言から作る前と同じ", async () => {
    const { platform } = createTestPlatform();
    const user = await createUser();
    const all = await syncAll(platform, user, ALL_INCLUDES);
    expect(Object.keys(readSyncCursor(all.cursor) as object)).toEqual([
      "v",
      "f",
      "s",
      "a",
      "c",
      "p",
      "w",
      "b",
      "t",
      "g",
    ]);
    const none = await syncAll(platform, user, "");
    expect(Object.keys(readSyncCursor(none.cursor) as object)).toEqual(["v", "f", "s", "a", "c"]);
  });

  it("宣言から作る前の符号で作ったカーソルを読み、続きを返す", async () => {
    const { platform } = createTestPlatform();
    const user = await createUser();
    const first = await syncAll(platform, user, ALL_INCLUDES);
    // 宣言から作る前の encodeSyncCursor と同じ作り方で、同じ位置のカーソルを作る
    const before = syncCursor(readSyncCursor(first.cursor));
    expect(before).toBe(first.cursor);

    for (const name of Object.keys(BEFORE)) await insertRows(platform, name, user, 1);
    const res = await sync(platform, user, `${ALL_INCLUDES}&cursor=${encodeURIComponent(before)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as SyncBody;
    for (const [name, { response }] of Object.entries(BEFORE)) {
      // 記事のタグを足すときに、親のタグを 1 つ足す
      expect(body[response], name).toHaveLength(name === "tags" ? 2 : 1);
    }
    expect(body.hasMore).toBe(false);
  });

  it("あとから足した表の鍵がないカーソル（宣言から作る前に読めたもの）も読み、その表だけ最初から送る", async () => {
    const { platform } = createTestPlatform();
    const user = await createUser();
    const first = (await syncAll(platform, user, "")) as SyncBody;
    const { v, f, s, a } = readSyncCursor(first.cursor) as CursorJson;
    for (const name of ["folders", "settings", "bells"]) await insertRows(platform, name, user, 1);

    const legacy = syncCursor({ v, f, s, a });
    const res = await sync(
      platform,
      user,
      `includeBells=true&cursor=${encodeURIComponent(legacy)}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as SyncBody;
    // 消した印の行は、最初から送るときには届かない。差分で送る表（フォルダ）だけに届く
    expect(body.folders).toHaveLength(1);
    expect(body.settings).toEqual([]);
    expect(body.bells).toEqual([]);
    expect(positionOf(body, "settings")?.[3]).toBe(true);
    expect(positionOf(body, "bells")?.[3]).toBe(true);
  });
});

const horizonTables = Object.entries(BEFORE).flatMap(([name, { horizon }]) =>
  horizon ? [{ name, ...horizon }] : [],
);

describe("回収した下限とカーソルの期限切れ（#767）", () => {
  /** 最初の同期を終えたカーソルの、その表の位置を at に変え、その表の下限を horizon にして同期する */
  async function syncWithHorizon(name: string, table: string, at: Position, horizon: number) {
    const { platform } = createTestPlatform();
    const user = await createUser();
    const first = await syncAll(platform, user, ALL_INCLUDES);
    const json = readSyncCursor(first.cursor) as CursorJson;
    json[BEFORE[name]?.key ?? ""] = at;
    await testDb
      .prepare(`INSERT INTO "${table}" (user_id, seq) VALUES (?, ?)`)
      .bind(user.id, horizon)
      .run();
    const res = await sync(
      platform,
      user,
      `${ALL_INCLUDES}&cursor=${encodeURIComponent(syncCursor(json))}`,
    );
    return res.status;
  }

  it.each(horizonTables)("$name：位置が下限より前なら期限切れ", async ({ name, table }) => {
    expect(await syncWithHorizon(name, table, [10, "x", null, true], 11)).toBe(400);
  });

  it.each(horizonTables)(
    "$name：送り切った位置が下限と同じなら続きを返す",
    async ({ name, table }) => {
      expect(await syncWithHorizon(name, table, [10, "x", null, true], 10)).toBe(200);
    },
  );

  it.each(horizonTables)(
    "$name：番号の途中の位置が下限と同じとき、同じ番号の行をまとめて消す表だけ期限切れ",
    async ({ name, table, midway }) => {
      expect(await syncWithHorizon(name, table, [10, "x", null, false], 10)).toBe(
        midway ? 400 : 200,
      );
    },
  );

  it.each(horizonTables)(
    "$name：最初の同期を始めたばかりの位置は期限切れにしない",
    async ({ name, table }) => {
      expect(await syncWithHorizon(name, table, [0, null, -1, false], 11)).toBe(200);
    },
  );
});

describe("表ごとの上限ちょうど（#767）", () => {
  const names = Object.keys(BEFORE);

  it.each(names)(
    "%s：上限ちょうどの差分は 1 ページで送り切り、最後の行の位置を返す",
    async (name) => {
      const { platform } = createTestPlatform();
      const user = await createUser();
      const first = await syncAll(platform, user, ALL_INCLUDES);
      const limit = BEFORE[name]?.limit ?? 0;
      const prefix = await insertRows(platform, name, user, limit);

      const res = await sync(
        platform,
        user,
        `${ALL_INCLUDES}&cursor=${encodeURIComponent(first.cursor)}`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as SyncBody;
      expect(body[BEFORE[name]?.response ?? ""]).toHaveLength(limit);
      const last = await nthPosition(name, user, prefix, limit);
      expect(positionOf(body, name)).toEqual([last.seq, last.id, null, true]);
      expect(body.hasMore).toBe(false);
    },
  );

  it.each(names)("%s：上限より 1 つ多い差分は、上限の行で区切り、続きを返す", async (name) => {
    const { platform } = createTestPlatform();
    const user = await createUser();
    const first = await syncAll(platform, user, ALL_INCLUDES);
    const limit = BEFORE[name]?.limit ?? 0;
    const prefix = await insertRows(platform, name, user, limit + 1);

    const res = await sync(
      platform,
      user,
      `${ALL_INCLUDES}&cursor=${encodeURIComponent(first.cursor)}`,
    );
    const body = (await res.json()) as SyncBody;
    expect(body[BEFORE[name]?.response ?? ""]).toHaveLength(limit);
    const edge = await nthPosition(name, user, prefix, limit);
    expect(positionOf(body, name)).toEqual([edge.seq, edge.id, null, false]);
    expect(body.hasMore).toBe(true);

    const rest = await sync(
      platform,
      user,
      `${ALL_INCLUDES}&cursor=${encodeURIComponent(body.cursor)}`,
    );
    const restBody = (await rest.json()) as SyncBody;
    expect(restBody[BEFORE[name]?.response ?? ""]).toHaveLength(1);
    const last = await nthPosition(name, user, prefix, limit + 1);
    expect(positionOf(restBody, name)).toEqual([last.seq, last.id, null, true]);
    expect(restBody.hasMore).toBe(false);
  });
});
