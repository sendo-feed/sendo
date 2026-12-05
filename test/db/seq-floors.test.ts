import { getTableName, type SQL, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  articleTags,
  bells,
  clientSettings,
  folders,
  savedPages,
  subscriptions,
  tags,
  userArticles,
  workspaces,
} from "../../src/db/schema";
import { nextSeq, type SeqTable } from "../../src/db/seq";
import { runFetchFeed } from "../../src/jobs/fetch-feed";
import type { Platform } from "../../src/platform";
import { testDb } from "../db";
import { createTestPlatform, createUser, fakeFetch, requestApp, uniqueUrl } from "../helpers";

/*
 * 変更番号の下限（docs/decisions/sync.md の 1）。行を物理的に消したら、その行の番号で下限が上がり、
 * 番号を二度と使わない。変更番号の列（seq）を持つ表のすべてで確かめる。
 *
 * 表の一覧は、マイグレーションを当てた DB から作る。seq の列を持つ表を足したら、ここの CREATORS に
 * 本番の操作（REST）で行を作る手順を足すか、下限を自分で持たない理由を EXCEPTIONS に書く。どちらにも
 * なければ落ちる。
 */

/** seq の列を持つが、自分の下限を持たない表と、その理由 */
const EXCEPTIONS: Record<string, string> = {
  user_article_removals:
    "受信箱の消した記録。番号は受信箱（user_articles）の続きから振り、下限も受信箱の下限を使う",
  removal_horizons: "受信箱の消した記録を回収した位置。変更番号を振る表ではない",
  setting_horizons: "設定の消した印の行を回収した位置。変更番号を振る表ではない",
  saved_page_horizons: "あとで読むページの解除の記録を回収した位置。変更番号を振る表ではない",
  bell_horizons: "ベルの消した印の行を回収した位置。変更番号を振る表ではない",
  tag_horizons: "タグの消した印の行を回収した位置。変更番号を振る表ではない",
  article_tag_horizons: "記事のタグの消した印の行を回収した位置。変更番号を振る表ではない",
};

type User = Awaited<ReturnType<typeof createUser>>;

/** 作った行を指す条件。DELETE と UPDATE の WHERE に使う */
type RowRef = { where: string; args: unknown[] };

type Creator = {
  table: SeqTable;
  /** 本番の操作（REST）で、その表に行を 1 つ作る */
  create(platform: Platform, user: User): Promise<RowRef>;
};

const rss = `<rss version="2.0"><channel><title>Blog</title><link>https://example.com/</link>
<item><title>記事</title><guid isPermaLink="false">g0</guid></item></channel></rss>`;

function request(platform: Platform, user: User, path: string, method: string, json?: unknown) {
  return requestApp(platform, `/api/v1${path}`, { method, json, token: user.token });
}

async function created<T>(response: Response, status: number): Promise<T> {
  expect(response.status).toBe(status);
  return (await response.json()) as T;
}

async function subscribe(platform: Platform, user: User) {
  const { feed } = await created<{ feed: { id: string; subscriptionId: string } }>(
    await request(platform, user, "/feeds", "POST", { url: uniqueUrl() }),
    201,
  );
  return feed;
}

/** 購読して取得の仕事を流し、受信箱に入った記事の ID を返す */
async function receiveArticle(platform: Platform, user: User) {
  const feed = await subscribe(platform, user);
  await runFetchFeed(platform, feed.id);
  const { items } = await created<{ items: { id: string }[] }>(
    await request(platform, user, "/articles", "GET"),
    200,
  );
  expect(items).toHaveLength(1);
  return (items[0] as { id: string }).id;
}

async function createTag(platform: Platform, user: User) {
  const { tag } = await created<{ tag: { id: string } }>(
    await request(platform, user, "/tags", "POST", { name: "Rust" }),
    201,
  );
  return tag.id;
}

const byId = (id: string): RowRef => ({ where: "id = ?", args: [id] });

const CREATORS: Record<string, Creator> = {
  folders: {
    table: folders,
    async create(platform, user) {
      const { folder } = await created<{ folder: { id: string } }>(
        await request(platform, user, "/folders", "POST", { name: "フォルダ" }),
        201,
      );
      return byId(folder.id);
    },
  },
  workspaces: {
    table: workspaces,
    async create(platform, user) {
      const { workspace } = await created<{ workspace: { id: string } }>(
        await request(platform, user, "/workspaces", "POST", { name: "仕事" }),
        201,
      );
      return byId(workspace.id);
    },
  },
  subscriptions: {
    table: subscriptions,
    async create(platform, user) {
      return byId((await subscribe(platform, user)).subscriptionId);
    },
  },
  user_articles: {
    table: userArticles,
    async create(platform, user) {
      const articleId = await receiveArticle(platform, user);
      return { where: "user_id = ? AND article_id = ?", args: [user.id, articleId] };
    },
  },
  client_settings: {
    table: clientSettings,
    async create(platform, user) {
      const response = await request(platform, user, "/settings/desktop", "PATCH", {
        put: [{ name: "reader.theme", value: "light" }],
      });
      expect(response.status).toBe(204);
      return { where: "user_id = ?", args: [user.id] };
    },
  },
  saved_pages: {
    table: savedPages,
    async create(platform, user) {
      const { page } = await created<{ page: { id: string } }>(
        await request(platform, user, "/saved", "PUT", { url: uniqueUrl("page") }),
        200,
      );
      return byId(page.id);
    },
  },
  bells: {
    table: bells,
    async create(platform, user) {
      const { bell } = await created<{ bell: { id: string } }>(
        await request(platform, user, "/bells", "POST", { words: "Rust" }),
        201,
      );
      return byId(bell.id);
    },
  },
  tags: {
    table: tags,
    async create(platform, user) {
      return byId(await createTag(platform, user));
    },
  },
  article_tags: {
    table: articleTags,
    async create(platform, user) {
      const articleId = await receiveArticle(platform, user);
      const tagId = await createTag(platform, user);
      const { articleTag } = await created<{ articleTag: { id: string } }>(
        await request(platform, user, `/articles/${articleId}/tags/${tagId}`, "PUT", { on: true }),
        200,
      );
      return byId(articleTag.id);
    },
  },
};

/** マイグレーションを当てた DB で、seq の列を持つ表 */
const seqTableNames = (
  await testDb
    .prepare(
      `SELECT m.name AS name FROM sqlite_master m, pragma_table_info(m.name) p
       WHERE m.type = 'table' AND substr(m.name, 1, 7) <> 'sqlite_' AND p.name = 'seq'
       ORDER BY m.name`,
    )
    .all<{ name: string }>()
).results.map(({ name }) => name);

const checkedTables = seqTableNames.filter((name) => !(name in EXCEPTIONS));

/** その表の今の最大と下限の大きいほう */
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

function creatorOf(name: string) {
  const creator = CREATORS[name];
  if (!creator) {
    throw new Error(
      `${name} は seq の列を持つが、テストの CREATORS にも EXCEPTIONS にもない。行を作る手順を足すか、下限を持たない理由を書く`,
    );
  }
  return creator;
}

/** 本番の操作（REST）で、新しいユーザーの行を 1 つ作る */
async function createRow(name: string) {
  const creator = creatorOf(name);
  const { fetch } = fakeFetch(() => new Response(rss));
  const { platform } = createTestPlatform({ fetch });
  return { creator, platform, row: await creator.create(platform, await createUser()) };
}

/** 行の番号を、表の最大と下限より 1 つ上げる（番号を飛ばした最大の行にする）。返すのはその番号 */
async function raiseToHighest(name: string, row: RowRef) {
  const seq = (await highest(name)) + 1;
  const updated = await testDb
    .prepare(`UPDATE "${name}" SET seq = ? WHERE ${row.where}`)
    .bind(seq, ...row.args)
    .run();
  expect(updated.changes).toBe(1);
  return seq;
}

async function deleteRow(name: string, row: RowRef) {
  const deleted = await testDb
    .prepare(`DELETE FROM "${name}" WHERE ${row.where}`)
    .bind(...row.args)
    .run();
  expect(deleted.changes).toBe(1);
}

async function count(name: string) {
  const row = await testDb.prepare(`SELECT count(*) AS n FROM "${name}"`).first<{ n: number }>();
  return row?.n ?? 0;
}

async function nextSeqOf(platform: Platform, table: SeqTable) {
  const row = await platform.db.get<{ seq: number }>(sql`select ${nextSeq(table) as SQL} as seq`);
  return row.seq;
}

describe("変更番号の表の一覧", () => {
  it("seq の列を持つ表は、すべて CREATORS か EXCEPTIONS にあり、どちらにも余りがない", () => {
    const listed = [...Object.keys(CREATORS), ...Object.keys(EXCEPTIONS)].sort();
    expect(listed).toEqual([...seqTableNames].sort());
  });

  it("CREATORS の名前は、nextSeq に渡す表の名前と同じ", () => {
    for (const [name, { table }] of Object.entries(CREATORS))
      expect(getTableName(table)).toBe(name);
  });
});

describe("行を物理的に消したあとの下限", () => {
  it.each(checkedTables)(
    "%s：ほかの行が残る中で表の最大の行を消しても、次の番号は消した番号より大きい",
    async (name) => {
      // 残る行は、消す行より小さい番号を持つ
      await createRow(name);
      const { creator, platform, row } = await createRow(name);
      const seq = await raiseToHighest(name, row);

      await deleteRow(name, row);

      expect(await count(name)).toBeGreaterThan(0);
      expect(await nextSeqOf(platform, creator.table)).toBeGreaterThan(seq);
    },
  );

  // このテストは、ほかの行を外部キーを外して消すので、親を失った行が同じファイルのあとのテストに残る。
  // ここより後にテストを足さず、CREATORS は既存の行に頼らず新しいユーザーで行を作る
  it.each(checkedTables)(
    "%s：表に 1 行だけのときに消しても、次の番号は消した番号より大きい",
    async (name) => {
      const { creator, platform, row } = await createRow(name);
      // ほかの行を先に消し、表を 1 行にする。ほかのテストの行が参照されていても消せるように、外部キーを外す
      await testDb.exec("PRAGMA foreign_keys = OFF");
      try {
        await testDb
          .prepare(`DELETE FROM "${name}" WHERE NOT (${row.where})`)
          .bind(...row.args)
          .run();
      } finally {
        await testDb.exec("PRAGMA foreign_keys = ON");
      }
      expect(await count(name)).toBe(1);
      // ほかの行を消して上がった下限より上に、消す行の番号を上げる。消す前の次の番号は、消す行の番号＋1
      const seq = await raiseToHighest(name, row);
      expect(await nextSeqOf(platform, creator.table)).toBe(seq + 1);

      await deleteRow(name, row);

      expect(await nextSeqOf(platform, creator.table)).toBeGreaterThan(seq);
    },
  );
});
