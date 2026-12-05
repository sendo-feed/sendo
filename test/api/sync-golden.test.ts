import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runFetchFeed } from "../../src/jobs/fetch-feed";
import type { Platform } from "../../src/platform";
import { clockedDatabase, createTestPlatform, fakeFetch, requestApp } from "../helpers";

/*
 * 同期の応答を丸ごと比べるテスト（docs/decisions/sync.md）。同期する表の作りを変えても、応答が 1 項目も、
 * 1 行の順も変わらないことを確かめる。
 *
 * - 状態は本番と同じ REST の入口と取得のジョブで作り、変更番号のある表のすべて（フォルダ、ワークスペース、
 *   購読、受信箱と消えた記録、設定、保存したページ、ベル、タグ、記事のタグ）にまたがらせる
 * - `/api/v1/sync` を、最初の同期から差分の同期まで、hasMore が false になるまで順に呼ぶ。差分の記事は
 *   1 ページ（SYNC_LIMITS.articles）に収まらない数にし、同じ番号の行の途中で区切られる境目も比べる
 * - 時刻は、JS の時計（vi.useFakeTimers）と DB の時計（clockedDatabase）を同じ値に止めて固定する。
 *   UUID は crypto.randomUUID を差し替えて決める。作った順と大小が一致しない値にし、同じ番号の中の並び
 *   （ID の順）が作った順や時刻の順に頼る作りに変わったら落ちるようにする。応答では出た順の名前
 *   （folder-1 など）に置き換える。置き換えるのは決めた形の ID だけで、形が変わったら落ちる。
 *   カーソルは base64url を解いた JSON にし、中の ID も同じ名前にする
 * - オブジェクトの鍵の順は JSON の意味を変えないので、鍵を並べ替えてから書く。配列の要素の順はそのまま
 *
 * 書き出しは test/api/__snapshots__/sync-golden.snap。CI ではファイルがなくても書き足さずに落ちる
 * （Vitest は CI で新しいスナップショットを書かない）。応答を意図して変えたときだけ、`pnpm vitest run
 * test/api/sync-golden.test.ts -u` で書き直し、差分をレビューで見る。
 *
 * このファイルには 1 つのテストだけを置く。変更番号は表ごとに DB 全体で振るので、ほかのテストの行が
 * 入ると番号が変わる。
 */

const START = Date.parse("2026-01-01T00:00:00.000Z");
const MINUTE = 60 * 1000;

/** 応答の配列の名前から、その要素の id の種類 */
const KIND_OF_ARRAY: Record<string, string> = {
  folders: "folder",
  feeds: "feed",
  articles: "article",
  savedPages: "savedPage",
  workspaces: "workspace",
  bells: "bell",
  tags: "tag",
  articleTags: "articleTag",
};

/** カーソルの位置の名前から、その位置の id の種類（src/api/sync.ts の encodeSyncCursor） */
const KIND_OF_POSITION: Record<string, string> = {
  f: "folder",
  s: "subscription",
  a: "article",
  c: "setting",
  p: "savedPage",
  w: "workspace",
  b: "bell",
  t: "tag",
  g: "articleTag",
};

/** 置き換え損ねた ID。UUID と、16 バイト以上の 16 進 */
const RAW_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}/;

/**
 * 名前に置き換える ID の形。差し替えた crypto.randomUUID の ID、設定の行の ID（DB の randomblob の
 * 16 バイト）、保存したページの ID（URL から作る 32 バイト）
 */
const KNOWN_ID = /^(?:00000000-0000-4000-8000-[0-9a-f]{12}|[0-9a-f]{32}|[0-9a-f]{64})$/;

/** ID を、出た順の名前に置き換える。同じ ID は、どこに出ても同じ名前にする */
function createNamer() {
  const names = new Map<string, string>();
  const counts = new Map<string, number>();
  return (kind: string, id: string) => {
    if (!KNOWN_ID.test(id)) throw new Error(`unexpected ${kind} id: ${id}`);
    const known = names.get(id);
    if (known !== undefined) return known;
    const n = (counts.get(kind) ?? 0) + 1;
    counts.set(kind, n);
    const name = `${kind}-${n}`;
    names.set(id, name);
    return name;
  };
}

type Namer = ReturnType<typeof createNamer>;

/** 値の中の ID を名前に置き換え、オブジェクトの鍵を並べ替える。arrayKind は、要素の id の種類 */
function normalize(value: unknown, name: Namer, arrayKind?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => normalize(item, name, arrayKind));
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(
    entries.map(([key, child]) => {
      if (typeof child === "string" && key === "id" && arrayKind !== undefined) {
        return [key, name(arrayKind, child)];
      }
      if (typeof child === "string" && key.endsWith("Id")) {
        return [key, name(key.slice(0, -2), child)];
      }
      return [key, normalize(child, name, KIND_OF_ARRAY[key])];
    }),
  );
}

/** カーソルを解いて、位置の中の ID を名前に置き換える */
function decodeCursor(cursor: string, name: Namer): unknown {
  const json = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
  const decoded = JSON.parse(json) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(decoded)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, value]) => {
        const kind = KIND_OF_POSITION[key];
        if (kind === undefined || !Array.isArray(value)) return [key, value];
        const [seq, id, ...rest] = value as [unknown, unknown, ...unknown[]];
        return [key, [seq, typeof id === "string" ? name(kind, id) : id, ...rest]];
      }),
  );
}

/** 1 回の応答を、行ごとの差分が読める文字列にする。配列は 1 要素を 1 行にする */
function render(title: string, status: number, body: Record<string, unknown>, name: Namer) {
  const lines = [`## ${title}`, `status: ${status}`];
  const { cursor, ...rest } = body;
  const normalized = normalize(rest, name) as Record<string, unknown>;
  for (const [key, value] of Object.entries(normalized)) {
    if (!Array.isArray(value)) {
      lines.push(`${key}: ${JSON.stringify(value)}`);
      continue;
    }
    lines.push(`${key}: (${value.length})`);
    for (const item of value) lines.push(`  ${JSON.stringify(item)}`);
  }
  if (typeof cursor === "string") {
    lines.push(`cursor: ${JSON.stringify(decodeCursor(cursor, name))}`);
  }
  return lines.join("\n");
}

const FEED_A = "https://a.example.com/feed.xml";
const FEED_B = "https://b.example.com/feed.xml";

function rss(title: string, items: readonly { guid: string; title: string; date: number }[]) {
  const body = items
    .map(
      (item) =>
        `<item><title>${item.title}</title><link>https://example.com/${item.guid}</link>` +
        `<guid isPermaLink="false">${item.guid}</guid>` +
        `<pubDate>${new Date(item.date).toUTCString()}</pubDate></item>`,
    )
    .join("");
  return `<rss version="2.0"><channel><title>${title}</title><link>https://example.com/</link>${body}</channel></rss>`;
}

const clock = { ms: START };

/** JS の時計と DB の時計を、同じだけ進める */
function advance(ms = MINUTE) {
  clock.ms += ms;
  vi.setSystemTime(clock.ms);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clock.ms = START;
  vi.setSystemTime(clock.ms);
  let uuids = 0;
  vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
    uuids++;
    // 奇数を掛けて 2^32 で割った余りは、重ならず、作った順とも大小がそろわない
    const scrambled = Number((BigInt(uuids) * 2654435761n) % 4294967296n);
    return `00000000-0000-4000-8000-${scrambled.toString(16).padStart(12, "0")}`;
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("最初の同期から差分の同期まで、応答がスナップショットと同じ", async () => {
  const feedItems = {
    [FEED_A]: [
      { guid: "a-1", title: "A の記事 1", date: START - 3 * MINUTE },
      { guid: "a-2", title: "A の記事 2", date: START - 2 * MINUTE },
      { guid: "a-3", title: "A の記事 3", date: START - 1 * MINUTE },
    ],
    [FEED_B]: [
      { guid: "b-1", title: "B の記事 1", date: START - 2 * MINUTE },
      { guid: "b-2", title: "B の記事 2", date: START - 1 * MINUTE },
    ],
  };
  const { fetch } = fakeFetch((url) => {
    const items = feedItems[url.href as keyof typeof feedItems];
    if (items === undefined) return new Response("not found", { status: 404 });
    const title = url.href === FEED_A ? "Feed A" : "Feed B";
    return new Response(rss(title, items), {
      headers: { "content-type": "application/rss+xml" },
    });
  });
  const { platform } = createTestPlatform({ fetch, db: clockedDatabase(clock) });

  const call = async (method: string, path: string, json?: unknown) => {
    advance();
    const res = await requestApp(platform, `/api/v1${path}`, { method, json });
    if (res.status >= 300) {
      throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    }
    return res.status === 204 ? undefined : ((await res.json()) as Record<string, unknown>);
  };
  const idOf = (body: Record<string, unknown> | undefined, key: string) => {
    const id = (body?.[key] as { id?: unknown } | undefined)?.id;
    if (typeof id !== "string") throw new Error(`no ${key} in the response`);
    return id;
  };

  const fetchFeed = async (platform: Platform, feedId: string) => {
    advance();
    await runFetchFeed(platform, feedId, "fetch-feed");
  };

  // ----- 最初の同期の前の状態 -----
  const tech = idOf(await call("POST", "/folders", { name: "Tech" }), "folder");
  const news = idOf(await call("POST", "/folders", { name: "News" }), "folder");
  const gone = idOf(await call("POST", "/folders", { name: "Gone" }), "folder");
  await call("DELETE", `/folders/${gone}`);
  const work = idOf(await call("POST", "/workspaces", { name: "仕事" }), "workspace");
  const feedA = idOf(await call("POST", "/feeds", { url: FEED_A, folderId: tech }), "feed");
  const feedB = idOf(
    await call("POST", "/feeds", { url: FEED_B, folderId: news, workspaceId: work }),
    "feed",
  );
  await fetchFeed(platform, feedA);
  await fetchFeed(platform, feedB);

  const inbox = (await call("GET", "/articles?limit=100")) as { items: { id: string }[] };
  const articleIds = new Map<string, string>();
  for (const item of inbox.items as { id: string; title: string }[]) {
    articleIds.set(item.title, item.id);
  }
  const article = (title: string) => {
    const id = articleIds.get(title);
    if (id === undefined) throw new Error(`no article: ${title}`);
    return id;
  };
  await call("PATCH", `/articles/${article("A の記事 1")}`, { read: true });
  await call("PATCH", `/articles/${article("A の記事 2")}`, { starred: true });
  await call("PATCH", `/articles/${article("B の記事 1")}`, { starred: true });

  // 設定は 1 回に 1 項目ずつ変える。同じ文で変えた行は同じ番号になり、その中は ID の順に並ぶが、設定の
  // 行の ID は DB の乱数（randomblob）で決まり、差し替えた crypto.randomUUID では固定できないため
  await call("PATCH", "/settings/desktop", { put: [{ name: "reader.theme", value: "light" }] });
  await call("PATCH", "/settings/desktop", { put: [{ name: "reader.fontSize", value: 16 }] });
  await call("PATCH", "/settings/mobile", { put: [{ name: "reader.theme", value: "dark" }] });

  const savedFirst = idOf(
    await call("PUT", "/saved", { url: "https://example.com/saved-1", title: "保存 1" }),
    "page",
  );

  const wordsBell = idOf(await call("POST", "/bells", { words: "Rust" }), "bell");
  await call("POST", "/bells", { feedId: feedB });

  const rust = idOf(await call("POST", "/tags", { name: "Rust" }), "tag");
  const go = idOf(await call("POST", "/tags", { name: "Go", description: "Go の記事" }), "tag");
  await call("PUT", `/articles/${article("A の記事 1")}/tags/${rust}`, { on: true });
  await call("PUT", `/articles/${article("A の記事 3")}/tags/${go}`, { on: true });

  // ----- 同期 -----
  const name = createNamer();
  const sections: string[] = [];
  let cursor: string | undefined;
  const sync = async (label: string) => {
    for (let page = 1; page <= 10; page++) {
      advance();
      const query = new URLSearchParams({
        includeSaved: "true",
        includeWorkspaces: "true",
        includeBells: "true",
        includeTags: "true",
        ...(cursor !== undefined && { cursor }),
      });
      const res = await requestApp(platform, `/api/v1/sync?${query}`);
      const body = (await res.json()) as Record<string, unknown>;
      sections.push(render(`${label} ${page}`, res.status, body, name));
      expect(res.status).toBe(200);
      cursor = body.cursor as string;
      if (body.hasMore === false) return page;
    }
    throw new Error(`${label}: sync did not finish`);
  };

  // 既読の記事が、最初の同期で送る範囲（直近 INITIAL_SYNC_DAYS 日）から外れるまで時計を進める。A の記事 1
  // （既読）とその記事のタグは送らず、未読とスターの記事は送る（docs/decisions/sync.md の 4、tags.md の 7）
  advance(31 * 24 * 60 * MINUTE);
  await sync("最初の同期");

  // ----- 差分の同期の前の変更 -----
  await call("PATCH", `/folders/${tech}`, { name: "Tech 2" });
  await call("DELETE", `/folders/${news}`);
  await call("PATCH", `/workspaces/${work}`, { name: "仕事 2" });
  await call("PATCH", `/feeds/${feedA}`, { displayName: "A の表示名" });

  // 1 ページ（SYNC_LIMITS.articles）に収まらない差分。新着を 2 回の取得で配り（1 回に読むのは
  // MAX_ITEMS 件まで）、フィードの記事をまとめて既読にする。まとめて既読は 1 つの文で番号を振るので、
  // 同じ変更番号の行（未読だった 302 行）がページの境目で分かれる
  const newItems = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      guid: `a-new-${String(from + i).padStart(3, "0")}`,
      title: `A の新着 ${from + i}`,
      date: START + from + i,
    }));
  feedItems[FEED_A] = newItems(1, 150);
  await fetchFeed(platform, feedA);
  feedItems[FEED_A] = newItems(151, 150);
  await fetchFeed(platform, feedA);
  // 本番の画面と同じく、一覧の asOf を境界にする
  const { asOf } = (await call("GET", "/articles")) as { asOf: string };
  await call("POST", "/articles/mark-read", { feedId: feedA, until: asOf });

  await call("PATCH", `/articles/${article("A の記事 1")}`, { read: false });
  await call("PATCH", `/articles/${article("A の記事 2")}`, { starred: false, read: true });
  // 購読をやめると、スターのない記事は受信箱から消え（消えた記録）、購読のベルにも消した印が付く
  await call("DELETE", `/feeds/${feedB}`);

  await call("PATCH", "/settings/desktop", { remove: ["reader.fontSize"] });
  await call("PATCH", "/settings/desktop", { put: [{ name: "reader.theme", value: "sepia" }] });
  await call("DELETE", `/saved/${savedFirst}`);
  await call("PUT", "/saved", { url: "https://example.com/saved-2", title: "保存 2" });
  await call("DELETE", `/bells/${wordsBell}`);
  await call("PATCH", `/tags/${rust}`, { name: "Rust 2" });
  await call("DELETE", `/tags/${go}`);
  await call("PUT", `/articles/${article("A の記事 1")}/tags/${rust}`, { on: false });

  const deltaPages = await sync("差分の同期");
  // 差分の記事が 1 ページに収まらず、境目をまたいでいる
  expect(deltaPages).toBeGreaterThan(1);

  // 変わったものがないときの差分
  await sync("変更のない差分の同期");

  const text = `${sections.join("\n\n")}\n`;
  // 置き換え損ねた ID が残っていない
  expect(text).not.toMatch(RAW_ID);
  await expect(text).toMatchFileSnapshot("./__snapshots__/sync-golden.snap");
});
