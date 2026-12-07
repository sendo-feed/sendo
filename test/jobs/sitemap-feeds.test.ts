import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insertFeed, insertPageFeed } from "../../src/db/feeds";
import { readFeedStorageUsage } from "../../src/db/storage";
import { GateTicket } from "../../src/fetcher/host-gate";
import { hostGate } from "../../src/fetcher/polite-fetch";
import { runJob } from "../../src/jobs";
import { runFetchFeed } from "../../src/jobs/fetch-feed";
import type { Job } from "../../src/jobs/job";
import { runScheduled } from "../../src/jobs/schedule";
import type { PageFeedReader, PdfTextExtractor } from "../../src/platform";
import { createSqliteJobQueue } from "../../src/platform/node/job-queue";
import {
  createPageContentExtractor,
  createPageFeedReader,
  loadNativeModule,
} from "../../src/platform/node/native";
import { createPdfTextExtractor } from "../../src/platform/node/pdf-text";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import { normalizeSourceUrl } from "../../src/translation/source-url";
import { NATIVE_MODULE, PDF_TEXT_EXECUTABLE, testDb } from "../db";
import { IR_PDF_WORD, irPdf } from "../fixtures/pdfs";
import {
  clockedDatabase,
  createSessionHeaders,
  createTestPlatform,
  createUser,
  fakeFetch,
  requestApp,
  setFeedStorageBudgetBytes,
  setStorageLimitBytes,
} from "../helpers";
import { createDevice, createPushService } from "../push-service";

/*
 * サイトマップの方式のフィード（docs/decisions/page-feed-sitemaps.md の 1、3〜6、10〜12）。購読は REST API、
 * サイトマップの取得と記事のページの仕事は仕事の表（本番と同じ SQLite の表）から動かす。サイトマップを読む処理と
 * 本文を抜く処理は本物（Rust）。DB の時計は止めて、テストが進める。
 *
 * 同じホストへの取得の順番（fetcher/host-gate.ts）は、前の取得から 1 秒空ける。サイトマップと記事のページは同じ
 * ホストにあるので、順番が見る Date.now だけを、読むたびに 2 秒進むものに差し替えて、待たずに済ませる。
 */

const native = loadNativeModule(NATIVE_MODULE);
const pageFeed = createPageFeedReader(native);
const pageContent = createPageContentExtractor(native);

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 動かす仕事。ほかの仕事（言語の判定、解析など）は、動かさずに消す */
const RUN_JOBS = new Set<Job["type"]>([
  "fetch-feed",
  "fetch-page-articles",
  "extract-page",
  "send-bell-notification",
  "bundle-bell-notifications",
]);

/** 1,000 件を超える URL のサイトマップを作り、読むテストの時間の上限 */
const SLOW = 30_000;

beforeEach(async () => {
  // 仕事の表はテストファイルの中で共有される。前のテストの仕事を動かさない
  await testDb.prepare("DELETE FROM job_queue").run();
  // 保存容量を差し替えたテストのあとも、上限を既定に戻しておく
  await testDb
    .prepare(
      "UPDATE storage_usage SET limit_bytes = 10737418240, feed_limit_bytes = 10737418240 WHERE id = 1",
    )
    .run();
  let ms = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => {
    ms += 2 * SECOND;
    return ms;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** 記事のページ */
function articleHtml(title: string) {
  const paragraphs = Array.from(
    { length: 8 },
    (_, i) =>
      `<p>これは記事の本文の段落 ${i} です。本文だと判断できるように、ある程度の長さの文章を、いくつかの段落に分けて書いておきます。</p>`,
  ).join("");
  return `<!doctype html><html><head><title>${escapeHtml(title)}</title></head><body><article><h1>見出し</h1>${paragraphs}</article></body></html>`;
}

const html = (body: string) =>
  new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });

const xml = (body: string) =>
  new Response(body, { headers: { "content-type": "application/xml" } });

type Entry = { url: string; lastmod?: number };

const urlset = (entries: readonly Entry[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries
    .map(
      (entry) =>
        `<url><loc>${entry.url}</loc>${
          entry.lastmod === undefined
            ? ""
            : `<lastmod>${new Date(entry.lastmod).toISOString()}</lastmod>`
        }</url>`,
    )
    .join("")}</urlset>`;

const sitemapIndex = (children: readonly string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${children
    .map((url) => `<sitemap><loc>${url}</loc></sitemap>`)
    .join("")}</sitemapindex>`;

/**
 * 時計、サイト（一覧のページ、robots.txt、サイトマップ、記事のページ）、仕事の表をそろえる。サイトは
 * https://<ホスト>/ に置き、一覧のページは /news（JavaScript で記事を描くページ）。中身はテストが書き換える
 */
function createWorld(
  options: { push?: boolean; pageFeed?: PageFeedReader; pdfText?: PdfTextExtractor } = {},
) {
  const clock = { ms: Math.floor(Date.now() / SECOND) * SECOND };
  let hook: { match: RegExp; run: () => Promise<void> } | undefined;
  const db = clockedDatabase(clock, async (sql) => {
    const current = hook;
    if (current?.match.test(sql)) {
      hook = undefined;
      await current.run();
    }
  });
  const now = () => new Date(clock.ms);
  const host = `${crypto.randomUUID()}.example.com`;
  const origin = `https://${host}`;
  const site = {
    title: "ブログ | Example",
    /** 一覧のページの本文に足す HTML（カードなど） */
    body: "",
    /** <head> に足す要素（フィードの <link> など） */
    head: "",
    /** robots.txt の Sitemap: の行。空なら /sitemap.xml を読む */
    sitemaps: [] as string[],
  };
  /** パスごとの応答（サイトマップのファイル、記事のページ、フィード）。受け取るのは要求のヘッダー */
  const files = new Map<string, (headers: Headers) => Response | Promise<Response>>();
  const service = createPushService();
  /** 取りにいったパス */
  const fetched: string[] = [];
  /** 取りにいったパスと、条件付きの要求（If-None-Match か If-Modified-Since を送った）だったか */
  const requests: { path: string; conditional: boolean }[] = [];
  const fake = fakeFetch(async (url, init) => {
    if (service.has(url)) return service.receive(url, init);
    if (url.hostname !== host) return new Response("not found", { status: 404 });
    fetched.push(url.pathname);
    const headers = new Headers(init?.headers);
    requests.push({
      path: url.pathname,
      conditional: headers.has("if-none-match") || headers.has("if-modified-since"),
    });
    if (url.pathname === "/robots.txt") {
      return new Response(
        `User-agent: *\nAllow: /\n${site.sitemaps.map((line) => `Sitemap: ${line}\n`).join("")}`,
      );
    }
    if (url.pathname === "/news") {
      return html(
        `<!doctype html><html><head><title>${escapeHtml(site.title)}</title>${site.head}</head><body><div id="root"></div><script>render()</script>${site.body}</body></html>`,
      );
    }
    const file = files.get(url.pathname);
    return file ? file(headers) : new Response("not found", { status: 404 });
  });
  const jobs = createSqliteJobQueue(db, { now });
  const { platform } = createTestPlatform({
    db,
    jobs,
    fetch: fake.fetch,
    now,
    pageFeed: options.pageFeed ?? pageFeed,
    pageContent,
    ...(options.pdfText && { pdfText: options.pdfText }),
    configValues: defaultConfigValues(),
    ...(options.push && {
      push: { subject: "mailto:admin@example.com", readerOrigin: "https://reader.example.com" },
    }),
  });
  const run = (job: Job) => (RUN_JOBS.has(job.type) ? runJob(platform, job) : Promise.resolve());

  return {
    clock,
    platform,
    jobs,
    service,
    site,
    files,
    fetched,
    requests,
    host,
    origin,
    listUrl: `${origin}/news`,
    now,
    advance(ms: number) {
      clock.ms += ms;
    },
    /** match に当たる文を実行する直前に、一度だけ run を動かす */
    before(match: RegExp, run: () => Promise<void>) {
      hook = { match, run };
    },
    /** path にサイトマップ（urlset）を置く */
    urlset(path: string, entries: readonly Entry[]) {
      const body = urlset(entries);
      files.set(path, () => xml(body));
    },
    /** path にサイトマップの目次を置く */
    index(path: string, children: readonly string[]) {
      const body = sitemapIndex(children);
      files.set(path, () => xml(body));
    },
    /**
     * path にサイトマップ（urlset）を、中身から決まる ETag と Last-Modified を付けて置く。送られた If-None-Match が
     * 今の ETag と同じなら 304 を返す
     */
    cachedUrlset(path: string, list: readonly Entry[]) {
      files.set(path, cached(urlset(list)));
    },
    /** path にサイトマップの目次を、cachedUrlset と同じく ETag と Last-Modified を付けて置く */
    cachedIndex(path: string, children: readonly string[]) {
      files.set(path, cached(sitemapIndex(children)));
    },
    /** 記事のページを置く */
    article(url: string, page: string | (() => Response)) {
      files.set(new URL(url).pathname, typeof page === "string" ? () => html(page) : page);
    },
    /** 時期の来た仕事を、なくなるまで動かす */
    async drain() {
      for (let round = 0; round < 100; round++) {
        if ((await jobs.runDue(run, 10)) === 0) return;
      }
      throw new Error("jobs kept coming");
    },
    /** 一覧のページを REST API で購読する */
    subscribe(token: string, sitemapPrefixes: unknown, url = `${origin}/news`) {
      return requestApp(platform, "/api/v1/feeds", {
        method: "POST",
        json: { url, sitemapPrefixes },
        token,
      });
    },
  };
}

type World = ReturnType<typeof createWorld>;

/** 中身から決まる ETag（FNV-1a） */
function etagOf(body: string) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < body.length; i++) {
    hash = Math.imul(hash ^ body.charCodeAt(i), 0x01000193) >>> 0;
  }
  return `"${hash.toString(16)}"`;
}

/** ETag と Last-Modified を付けて body を返し、If-None-Match が同じなら 304 を返す応答 */
function cached(body: string) {
  const etag = etagOf(body);
  const lastModified = "Tue, 01 Dec 2026 00:00:00 GMT";
  return (headers: Headers) =>
    headers.get("if-none-match") === etag
      ? new Response(null, { status: 304, headers: { etag } })
      : new Response(body, {
          headers: { "content-type": "application/xml", etag, "last-modified": lastModified },
        });
}

/** origin の下の、パスの先頭が prefix の URL を count 件（番号は from から） */
const urls = (origin: string, prefix: string, count: number, from = 1) =>
  Array.from({ length: count }, (_, i) => `${origin}${prefix}post-${from + i}`);

const entries = (list: readonly string[]): Entry[] => list.map((url) => ({ url }));

/** REST API で区切りを付けて購読し、フィードの ID を返す。購読が積んだ最初の取得の仕事は、動かさない */
async function subscribed(world: World, token: string, prefixes: unknown = ["/inside/"]) {
  const res = await world.subscribe(token, prefixes);
  expect(res.status).toBe(201);
  const { feed } = (await res.json()) as { feed: { id: string } };
  await dropJobs();
  // 購読の確かめ（プレビュー）が読んだファイルは数えない
  world.requests.length = 0;
  return feed.id;
}

/** 積んだ仕事を消す */
async function dropJobs() {
  await testDb.prepare("DELETE FROM job_queue").run();
}

/** 時計を進めて、フィードを取得する仕事を 1 回動かす（記事のページの仕事は動かさない） */
async function fetchOnce(world: World, feedId: string, after = HOUR) {
  world.advance(after);
  await runJob(world.platform, { type: "fetch-feed", feedId });
}

/** 時計を進めて、フィードを取得する仕事を積み、記事のページの仕事まで動かす */
async function fetchAndDrain(world: World, feedId: string, after = HOUR) {
  world.advance(after);
  await world.jobs.enqueue([{ type: "fetch-feed", feedId }]);
  await world.drain();
}

async function seenGuids(feedId: string) {
  const { results } = await testDb
    .prepare("SELECT guid FROM sitemap_seen WHERE feed_id = ? ORDER BY guid")
    .bind(feedId)
    .all<{ guid: string }>();
  return results.map((row) => row.guid);
}

async function seenCount(feedId: string) {
  return (
    (await testDb
      .prepare("SELECT count(*) AS n FROM sitemap_seen WHERE feed_id = ?")
      .bind(feedId)
      .first<number>("n")) ?? 0
  );
}

type QueueRow = {
  id: string;
  guid: string;
  url: string;
  title: string | null;
  listed_at: number | null;
  previous_success_at: number | null;
  given_up_at: number | null;
};

async function queueRows(feedId: string) {
  const { results } = await testDb
    .prepare("SELECT * FROM page_article_queue WHERE feed_id = ? ORDER BY rowid")
    .bind(feedId)
    .all<QueueRow>();
  return results;
}

type FeedRow = {
  title: string | null;
  sitemap_prefixes: string | null;
  sitemap_baseline_at: number | null;
  last_error_code: string | null;
  last_successful_fetch_at: number | null;
  next_fetch_at: number;
};

async function feedRow(feedId: string) {
  const row = await testDb
    .prepare("SELECT * FROM feeds WHERE id = ?")
    .bind(feedId)
    .first<FeedRow>();
  if (!row) throw new Error(`no feed: ${feedId}`);
  return row;
}

/** 取得の失敗の理由、保留の回数、受け入れている途中の印（docs/decisions/page-feed-sitemaps.md の 7） */
async function holdState(feedId: string) {
  const row = await testDb
    .prepare(
      "SELECT last_error_code AS code, page_hold_count AS holds, sitemap_accepting_at AS accepting FROM feeds WHERE id = ?",
    )
    .bind(feedId)
    .first<{ code: string | null; holds: number; accepting: number | null }>();
  if (!row) throw new Error(`no feed: ${feedId}`);
  return row;
}

async function articleRows(feedId: string) {
  const { results } = await testDb
    .prepare("SELECT * FROM articles WHERE feed_id = ? ORDER BY rowid")
    .bind(feedId)
    .all<{ id: string; url: string; title: string; in_current_feed: number }>();
  return results;
}

async function usedBytes() {
  return (
    (await testDb.prepare("SELECT bytes FROM storage_usage WHERE id = 1").first<number>("bytes")) ??
    0
  );
}

const guidOf = (url: string) => {
  const guid = normalizeSourceUrl(url);
  if (guid === null) throw new Error(`not an article URL: ${url}`);
  return guid;
};

const guidsOf = (list: readonly string[]) => list.map(guidOf).sort();

/** 言葉のベルを付け、通知を受ける端末を登録して、その端末の宛先を返す */
async function ringOn(world: World, token: string, userId: string, feedId: string, words: string) {
  const bell = await requestApp(world.platform, "/api/v1/bells", {
    method: "POST",
    json: { words, feedId },
    token,
  });
  expect(bell.status).toBe(201);
  const device = await createDevice();
  const endpoint = world.service.endpoint(device);
  const registered = await requestApp(world.platform, "/api/v1/push/registration", {
    method: "PUT",
    token: null,
    headers: await createSessionHeaders(userId),
    json: { endpoint, expirationTime: null, keys: device.keys },
  });
  expect(registered.status).toBe(204);
  world.advance(SECOND);
  return endpoint;
}

describe("区切りを付けた購読（docs/decisions/page-feed-sitemaps.md の 1、3）", () => {
  it("プレビューがサイトマップの候補を返す URL を区切りで購読すると、201 でサイトマップの方式のフィードになり、取得の仕事を積む。含まれる区切りを足しても同じフィードで、ほかの区切りは別のフィード", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", [
      ...entries(urls(world.origin, "/inside/", 3)),
      ...entries(urls(world.origin, "/news/", 2)),
    ]);
    const a = await createUser();
    const b = await createUser();

    const first = await world.subscribe(a.token, ["/inside/"]);
    expect(first.status).toBe(201);
    const { feed } = (await first.json()) as { feed: { id: string; url: string; title: string } };
    expect(feed).toMatchObject({ url: world.listUrl, title: "ブログ | Example (/inside/)" });
    const { results: queued } = await testDb
      .prepare(
        "SELECT 1 FROM job_queue WHERE json_extract(job, '$.type') = 'fetch-feed' AND json_extract(job, '$.feedId') = ?",
      )
      .bind(feed.id)
      .all();
    expect(queued).toHaveLength(1);
    expect(await feedRow(feed.id)).toMatchObject({
      sitemap_prefixes: JSON.stringify(["/inside/"]),
      sitemap_baseline_at: null,
    });

    // 同じ区切りと、ほかの区切りに含まれる長い区切りは除いて扱う
    const same = await world.subscribe(b.token, ["/inside/a/", "/inside/", "/inside/"]);
    expect(same.status).toBe(201);
    expect(((await same.json()) as { feed: { id: string } }).feed.id).toBe(feed.id);

    const news = await world.subscribe(b.token, ["/news/"]);
    expect(news.status).toBe(201);
    const other = ((await news.json()) as { feed: { id: string; title: string } }).feed;
    expect(other.id).not.toBe(feed.id);
    expect(other.title).toBe("ブログ | Example (/news/)");

    // 並べ替えた形を鍵にするので、順を変えても同じフィード
    const both = await world.subscribe(a.token, ["/news/", "/inside/"]);
    const reversed = await world.subscribe(b.token, ["/inside/", "/news/"]);
    expect(both.status).toBe(201);
    expect(reversed.status).toBe(201);
    const bothId = ((await both.json()) as { feed: { id: string } }).feed.id;
    expect(((await reversed.json()) as { feed: { id: string } }).feed.id).toBe(bothId);
    expect(await feedRow(bothId)).toMatchObject({
      sitemap_prefixes: JSON.stringify(["/inside/", "/news/"]),
      title: "ブログ | Example (/inside/, /news/)",
    });
  });

  it("同じホストのカードがあるページと、ふつうのフィードがあるページでは、区切りを付けた購読を 422（sitemap_not_available）で断り、フィードを作らない", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 3)));
    world.site.body = `<main>${[1, 2]
      .map((i) => `<article><a href="/inside/post-${i}"><h3>記事 ${i}</h3></a></article>`)
      .join("")}</main>`;
    const user = await createUser();

    const cards = await world.subscribe(user.token, ["/inside/"]);
    expect(cards.status).toBe(422);
    expect(await cards.json()).toMatchObject({ error: { code: "sitemap_not_available" } });

    world.site.body = "";
    world.site.head = '<link rel="alternate" type="application/rss+xml" href="/feed.xml">';
    world.files.set(
      "/feed.xml",
      () =>
        new Response(
          `<?xml version="1.0"?><rss version="2.0"><channel><title>フィード</title><item><title>a</title><link>${world.origin}/a</link></item></channel></rss>`,
          { headers: { "content-type": "application/rss+xml" } },
        ),
    );
    const feed = await world.subscribe(user.token, ["/inside/"]);
    expect(feed.status).toBe(422);
    expect(await feed.json()).toMatchObject({ error: { code: "sitemap_not_available" } });

    const count = await testDb
      .prepare("SELECT count(*) AS n FROM feeds WHERE url LIKE ?")
      .bind(`${world.origin}%`)
      .first<number>("n");
    expect(count).toBe(0);
  });

  it.each([
    ["6 個", ["/a/", "/b/", "/c/", "/d/", "/e/", "/f/"]],
    ["/ で終わらない区切り", ["/inside"]],
    ["/ で始まらない区切り", ["inside/"]],
    ["201 文字の区切り", [`/${"a".repeat(199)}/`]],
    ["空の並び", []],
    // URL のパスとして読んだ形（%XX にした形）と違う区切り
    ["ASCII でない文字の区切り", ["/日本/"]],
    ["空白のある区切り", ["/a b/"]],
    ["? のある区切り", ["/a?/"]],
    ["# のある区切り", ["/a#/"]],
    ["// で始まる区切り", ["//x/"]],
    [".. を含む区切り", ["/a/../"]],
  ])("%sは 400 で断り、取りにいかない", async (_, prefixes) => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 3)));
    const user = await createUser();

    const res = await world.subscribe(user.token, prefixes);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_request" } });
    expect(world.fetched).toEqual([]);
  });

  it("5 個と、200 文字ちょうどの区切りは受ける", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 3)));
    const user = await createUser();
    const long = `/${"a".repeat(198)}/`;

    const res = await world.subscribe(user.token, ["/a/", "/b/", "/c/", "/d/", long]);

    expect(res.status).toBe(201);
    const { feed } = (await res.json()) as { feed: { id: string } };
    expect(JSON.parse((await feedRow(feed.id)).sitemap_prefixes ?? "null")).toEqual([
      "/a/",
      long,
      "/b/",
      "/c/",
      "/d/",
    ]);
  });
});

describe("基準を作る（docs/decisions/page-feed-sitemaps.md の 6）", () => {
  it("購読して最初の取得では、区切りに合う URL をすべて見た記録にし、待ちの行を入れずに基準の印を書く。区切りそのものとサイトの最初のページは記事にしない", async () => {
    const world = createWorld();
    const inside = urls(world.origin, "/inside/", 3);
    world.urlset("/sitemap.xml", [
      ...entries(inside),
      // 正規化すると同じ URL、区切りそのもの、サイトの最初のページ、ほかの区切りの URL
      { url: `${inside[0]}/?utm_source=x` },
      { url: `${world.origin}/inside/` },
      { url: `${world.origin}/` },
      ...entries(urls(world.origin, "/news/", 2)),
    ]);
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    const before = await usedBytes();

    await fetchAndDrain(world, feedId);

    expect(await seenGuids(feedId)).toEqual(guidsOf(inside));
    expect(await queueRows(feedId)).toEqual([]);
    expect(await articleRows(feedId)).toEqual([]);
    const row = await feedRow(feedId);
    expect(row.sitemap_baseline_at).toBe(world.now().getTime());
    expect(row.last_error_code).toBeNull();
    // 見た記録は、正規化した URL のバイト数に 1 行 128 バイトを足して保存容量に数える
    const bytes = guidsOf(inside).reduce(
      (sum, guid) => sum + 128 + new TextEncoder().encode(guid).length,
      0,
    );
    expect(await usedBytes()).toBe(before + bytes);
  });

  it("区切りに合う URL が 0 件なら no_articles の失敗にし、印を付けない", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/news/", 2)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await fetchOnce(world, feedId);

    expect(await feedRow(feedId)).toMatchObject({
      last_error_code: "no_articles",
      sitemap_baseline_at: null,
    });
    expect(await seenCount(feedId)).toBe(0);
  });

  it(
    "見た記録を書く途中で落ちても、印は付かず、次の取得が残りを入れて全件を書いたあとで印を付ける",
    async () => {
      const world = createWorld();
      const inside = urls(world.origin, "/inside/", 1500);
      world.urlset("/sitemap.xml", entries(inside));
      const user = await createUser();
      const feedId = await subscribed(world, user.token);
      // 1 つの文で足すのは 1,000 行まで。2 つめの文の直前で落とす
      world.before(/insert into sitemap_seen/, async () => {
        world.before(/insert into sitemap_seen/, async () => {
          throw new Error("落ちた");
        });
      });

      await expect(fetchOnce(world, feedId)).rejects.toThrow();
      expect(await seenCount(feedId)).toBe(1000);
      expect((await feedRow(feedId)).sitemap_baseline_at).toBeNull();

      await fetchOnce(world, feedId);

      expect(await seenCount(feedId)).toBe(1500);
      expect(await queueRows(feedId)).toEqual([]);
      expect((await feedRow(feedId)).sitemap_baseline_at).toBe(world.now().getTime());
    },
    SLOW,
  );

  it("保存容量が上限に届いているときは、サイトマップを読まず、何も入れない", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 3)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    setStorageLimitBytes(world.platform, await usedBytes());
    const before = world.fetched.length;

    await fetchOnce(world, feedId);

    expect(world.fetched.length).toBe(before);
    expect(await seenCount(feedId)).toBe(0);
    expect((await feedRow(feedId)).sitemap_baseline_at).toBeNull();
  });

  it("使用量が上限の下でも、見た記録を足すと上限を超えるなら入れず、印を付けない", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 3)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    // 取りにいく前の確かめ（使用量が上限に届いていない）は通るが、1 行（128 バイト＋URL）は入らない
    setStorageLimitBytes(world.platform, (await usedBytes()) + 100);
    const before = await usedBytes();

    await fetchOnce(world, feedId);

    expect(await seenCount(feedId)).toBe(0);
    expect(await usedBytes()).toBe(before);
    expect((await feedRow(feedId)).sitemap_baseline_at).toBeNull();
  });
});

/** 2026-11-01T00:00:00Z */
const BASE_LASTMOD = Date.UTC(2026, 10, 1);

/** list の URL に、文書の順に 1 分ずつ新しくなる lastmod を付ける（いちばん新しいのは最後） */
const datedEntries = (list: readonly string[], base = BASE_LASTMOD): Entry[] =>
  list.map((url, i) => ({ url, lastmod: base + i * MINUTE }));

/** 新しい順に並べた URL（datedEntries の順を逆にしたもの） */
const newestFirst = (list: readonly string[]) => [...list].reverse();

/** そのユーザーの通知の行の数 */
async function bellNotificationCount(userId: string) {
  return (
    (await testDb
      .prepare("SELECT count(*) AS n FROM bell_notifications WHERE user_id = ?")
      .bind(userId)
      .first<number>("n")) ?? 0
  );
}

describe("基準を作る回に lastmod の新しい記事を取り込む（docs/decisions/page-feed-sitemaps.md の 6、10）", () => {
  it("全 URL に lastmod がある 30 件のサイトマップを購読した最初の取得では、新しい 20 件を待ちの行に入れて記事にし、残り 10 件は見た記録だけにして基準の印を書く。ベルの言葉に当たっても通知は作らない", async () => {
    const world = createWorld({ push: true });
    const inside = urls(world.origin, "/inside/", 30);
    for (const url of inside) world.article(url, articleHtml("Rust の記事"));
    world.urlset("/sitemap.xml", datedEntries(inside));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    const endpoint = await ringOn(world, user.token, user.id, feedId, "Rust");
    let queued: QueueRow[] = [];
    world.before(/delete from page_article_queue where id/, async () => {
      queued = await queueRows(feedId);
    });

    await fetchAndDrain(world, feedId);

    const newest = newestFirst(inside).slice(0, 20);
    // 一覧のタイトルと日付は書かず、前回の成功時刻を空にしてベルで判定しない
    expect(queued.map((row) => row.url)).toEqual(newest);
    expect(queued.map((row) => [row.title, row.listed_at, row.previous_success_at])).toEqual(
      newest.map(() => [null, null, null]),
    );
    expect((await articleRows(feedId)).map((row) => row.url).sort()).toEqual([...newest].sort());
    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenGuids(feedId)).toEqual(guidsOf(inside));
    const row = await feedRow(feedId);
    expect(row.sitemap_baseline_at).toBe(row.last_successful_fetch_at);
    expect(row.sitemap_baseline_at).not.toBeNull();
    expect(world.service.delivered(endpoint)).toHaveLength(0);
    expect(await bellNotificationCount(user.id)).toBe(0);
    const inbox = await requestApp(world.platform, "/api/v1/articles?limit=50", {
      token: user.token,
    });
    expect(((await inbox.json()) as { items: unknown[] }).items).toHaveLength(20);
  });

  it("次の回（基準あり）は今と同じく、新しく載った URL だけを入れ、ベルで判定する", async () => {
    const world = createWorld({ push: true });
    const inside = urls(world.origin, "/inside/", 3);
    for (const url of inside) world.article(url, articleHtml("Rust の古い記事"));
    world.urlset("/sitemap.xml", datedEntries(inside));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    const endpoint = await ringOn(world, user.token, user.id, feedId, "Rust");
    await fetchAndDrain(world, feedId);
    expect(await articleRows(feedId)).toHaveLength(3);
    const baselineAt = (await feedRow(feedId)).last_successful_fetch_at;

    const [fresh] = urls(world.origin, "/inside/", 1, 100);
    if (fresh === undefined) throw new Error("no url");
    world.article(fresh, articleHtml("Rust の新しい記事"));
    world.urlset("/sitemap.xml", [
      ...datedEntries(inside),
      { url: fresh, lastmod: BASE_LASTMOD + DAY },
    ]);
    let queued: QueueRow[] = [];
    world.before(/delete from page_article_queue where id/, async () => {
      queued = await queueRows(feedId);
    });
    await fetchAndDrain(world, feedId);

    expect(queued).toEqual([
      expect.objectContaining({ url: fresh, previous_success_at: baselineAt }),
    ]);
    expect(await articleRows(feedId)).toHaveLength(4);
    expect(world.service.delivered(endpoint)).toHaveLength(1);
    expect(JSON.stringify(world.service.delivered(endpoint)[0]?.payload)).toContain(
      "Rust の新しい記事",
    );
  });

  it("同じ lastmod の URL が 20 件目をまたぐときは、サイトマップの順で先のものを取る", async () => {
    const world = createWorld();
    const inside = urls(world.origin, "/inside/", 22);
    // 4 件（サイトを作った時刻とみなす 5 件に届かない）が同じ時刻で、ほかの 18 件より古い。サイトマップの
    // 2・7・12・17 番目に置く
    const tiedAt = new Set([1, 6, 11, 16]);
    const list = inside.map((url, i) =>
      tiedAt.has(i)
        ? { url, lastmod: BASE_LASTMOD }
        : { url, lastmod: BASE_LASTMOD + HOUR + i * MINUTE },
    );
    world.urlset("/sitemap.xml", list);
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await fetchOnce(world, feedId);

    const fresh = newestFirst(inside.filter((_, i) => !tiedAt.has(i)));
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([
      ...fresh,
      inside[1],
      inside[6],
    ]);
    expect(await seenCount(feedId)).toBe(22);
  });

  it.each([20, 19])(
    "境界：区切りに合う URL がちょうど %i 件なら、すべてを取り込む",
    async (count) => {
      const world = createWorld();
      const inside = urls(world.origin, "/inside/", count);
      world.urlset("/sitemap.xml", datedEntries(inside));
      const user = await createUser();
      const feedId = await subscribed(world, user.token);

      await fetchOnce(world, feedId);

      expect((await queueRows(feedId)).map((row) => row.url)).toEqual(newestFirst(inside));
      expect(await seenCount(feedId)).toBe(count);
      expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();
    },
  );

  it("1 回に入れる数の上限が 20 件より小さければ、その数まで取り込む", async () => {
    const world = createWorld();
    world.platform.configValues = { ...world.platform.configValues, pageFeedNewPerFetchCount: 5 };
    const inside = urls(world.origin, "/inside/", 30);
    world.urlset("/sitemap.xml", datedEntries(inside));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await fetchOnce(world, feedId);

    expect((await queueRows(feedId)).map((row) => row.url)).toEqual(
      newestFirst(inside).slice(0, 5),
    );
    expect(await seenCount(feedId)).toBe(30);
  });

  it("1 件でも lastmod がない（年と月だけの形も含む）URL があれば、待ちの行は入れず、見た記録だけにして基準の印を書く", async () => {
    const world = createWorld();
    const inside = urls(world.origin, "/inside/", 30);
    const [last] = inside.slice(-1);
    world.urlset("/sitemap.xml", [...datedEntries(inside.slice(0, -1)), { url: last ?? "" }]);
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await fetchOnce(world, feedId);

    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenGuids(feedId)).toEqual(guidsOf(inside));
    expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();

    // 年と月だけの lastmod は、ないものとする
    const other = createWorld();
    const list = urls(other.origin, "/inside/", 3);
    other.files.set("/sitemap.xml", () =>
      xml(
        `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${list
          .map(
            (url, i) =>
              `<url><loc>${url}</loc><lastmod>${i === 0 ? "2026-11" : "2026-11-30"}</lastmod></url>`,
          )
          .join("")}</urlset>`,
      ),
    );
    const otherUser = await createUser();
    const otherFeed = await subscribed(other, otherUser.token);
    await fetchOnce(other, otherFeed);
    expect(await queueRows(otherFeed)).toEqual([]);
    expect(await seenCount(otherFeed)).toBe(3);
  });

  it("同じ URL が何度か出たら、読める lastmod のうちいちばん新しいものを使い、時差のない時刻は UTC、ミリ秒まで比べる", async () => {
    const world = createWorld();
    const [a, b, c] = urls(world.origin, "/inside/", 3);
    world.files.set("/sitemap.xml", () =>
      xml(
        `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
          <url><loc>${a}</loc><lastmod>2026-11-30T10:00:00.002Z</lastmod></url>
          <url><loc>${b}</loc><lastmod>2026-11-30T10:00:00.001Z</lastmod></url>
          <url><loc>${c}</loc><lastmod>2026-11-30T09:00:00+09:00</lastmod></url>
          <url><loc>${c}</loc><lastmod>2026-11-30T10:00:00.0039</lastmod></url>
          <url><loc>${b}</loc><lastmod>2026-11</lastmod></url>
        </urlset>`,
      ),
    );
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await fetchOnce(world, feedId);

    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([c, a, b]);
  });

  it("runway.com の 2026-12-03 のサイトマップの写しを区切り /news/ で購読すると、サイトを作った時刻のカテゴリの一覧のページ 6 件は入らず、runway-meta-praxis-1-executorch から 20 件が入る", async () => {
    const world = createWorld();
    // 2026-12-03 に https://runway.com/sitemap.xml から人が写した中身を組み立て直したもの（changefreq と priority は
    // 落とした）。出どころは sendo-feed/sendo#661 のコメント。テストのサイトのホストに置き換えて /sitemap.xml に置く
    const body = readFileSync(
      new URL("../fixtures/runway-sitemap.xml", import.meta.url),
      "utf8",
    ).replaceAll("https://runway.com", world.origin);
    world.files.set("/sitemap.xml", () => xml(body));
    const user = await createUser();
    const feedId = await subscribed(world, user.token, ["/news/"]);

    await fetchOnce(world, feedId);

    const categories = [
      "customers",
      "company-news",
      "safety",
      "research",
      "engineering",
      "developers",
    ].map((name) => `${world.origin}/news/${name}`);
    const expected = [
      "company-news/runway-meta-praxis-1-executorch",
      "company-news/runway-and-lionsgate-expand-partnership",
      "customers/inside-salomons-latest-global-brand-campaign-built-on-runway",
      "customers/behind-the-scenes-of-an-under-armour-tv-commercial-powered-by-runway",
      "customers/how-house-of-david-used-runway-to-become-amazons-latest-hit-series",
      "customers/how-bbc-studios-brought-a-live-avatar-to-broadcast-television-for-the-first-time",
      "customers/how-silverside-ai-builds-coca-colas-best-ads-for-65-percent-less",
      "customers/how-eggplant-picture-and-sound-transformed-history-channels-life-after-people-with-runway",
      "runway-announces-creative-partnership-with-bertelsmann",
      "engineering/building-a-software-factory",
      "research/real-time-video-at-batch-size-one",
      "safety/closing-the-gap",
      "company-news/praxis-1-is-now-available",
      "customers/bonjour",
      "developers/runway-dev-plugins-for-coding-agents",
      "company-news/runway-ads",
      "company-news/introducing-runway-app-studio",
      "company-news/runway-claude-marketplace",
      "company-news/runway-tech-coalition-lantern",
      "company-news/runway-claude-motion",
    ].map((path) => `${world.origin}/news/${path}`);
    const queued = (await queueRows(feedId)).map((row) => row.url);
    expect(queued).toEqual(expected);
    expect(queued.some((url) => categories.includes(url))).toBe(false);
    // 区切り /news/ に合う URL はすべて見た記録にする（/news そのものは区切りに合わない）
    expect(await seenCount(feedId)).toBe(115);
    expect(await seenGuids(feedId)).toEqual(expect.arrayContaining(guidsOf(categories)));
    expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();
  });

  it("同じ時刻の URL がちょうど 5 件ならその 5 件は入れず見た記録にだけ入れ、4 件なら 4 件とも候補に残す", async () => {
    const world = createWorld();
    const five = urls(world.origin, "/inside/", 5);
    const four = urls(world.origin, "/inside/", 4, 100);
    const others = urls(world.origin, "/inside/", 3, 200);
    world.urlset("/sitemap.xml", [
      ...five.map((url) => ({ url, lastmod: BASE_LASTMOD + DAY })),
      ...four.map((url) => ({ url, lastmod: BASE_LASTMOD + HOUR })),
      ...datedEntries(others),
    ]);
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await fetchOnce(world, feedId);

    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([
      ...four,
      ...newestFirst(others),
    ]);
    expect(await seenGuids(feedId)).toEqual(guidsOf([...five, ...four, ...others]));
    expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();
  });

  it("同じ時刻の数は、目次の子のファイルを指す <loc> を数えず、同じ URL が何度か出れば重なりを除かずに数える", async () => {
    const world = createWorld();
    const [repeated] = urls(world.origin, "/inside/", 1, 100);
    const [single] = urls(world.origin, "/inside/", 1, 200);
    const others = urls(world.origin, "/inside/", 2, 300);
    if (repeated === undefined || single === undefined) throw new Error("no url");
    const SAME = BASE_LASTMOD + DAY;
    // 目次の 3 つの子が、目次の <lastmod> と同じ時刻を持つ。子を指す <loc> は数えないので、single の時刻は 1 件
    world.files.set("/sitemap.xml", () =>
      xml(
        `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${[
          "/a.xml",
          "/b.xml",
          "/c.xml",
        ]
          .map(
            (path) =>
              `<sitemap><loc>${world.origin}${path}</loc><lastmod>${new Date(SAME + HOUR).toISOString()}</lastmod></sitemap>`,
          )
          .join("")}</sitemapindex>`,
      ),
    );
    // repeated は同じ時刻で 5 回出る（2 つのファイルにまたがる）ので、サイトを作った時刻とみなして外す
    world.urlset("/a.xml", [
      { url: repeated, lastmod: SAME },
      { url: repeated, lastmod: SAME },
      { url: repeated, lastmod: SAME },
      { url: single, lastmod: SAME + HOUR },
    ]);
    world.urlset("/b.xml", [
      { url: repeated, lastmod: SAME },
      { url: repeated, lastmod: SAME },
    ]);
    world.urlset("/c.xml", datedEntries(others));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await fetchOnce(world, feedId);

    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([
      single,
      ...newestFirst(others),
    ]);
    expect(await seenGuids(feedId)).toEqual(guidsOf([repeated, single, ...others]));
  });

  it("同じ時刻の URL の一部が区切りの外にある（中 2 件、外 3 件）ときも、区切りの中の 2 件は入れない", async () => {
    const world = createWorld();
    const inside = urls(world.origin, "/inside/", 2);
    const outside = urls(world.origin, "/about/", 3);
    const others = urls(world.origin, "/inside/", 3, 100);
    world.urlset("/sitemap.xml", [
      ...inside.map((url) => ({ url, lastmod: BASE_LASTMOD + DAY })),
      ...outside.map((url) => ({ url, lastmod: BASE_LASTMOD + DAY })),
      ...datedEntries(others),
    ]);
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await fetchOnce(world, feedId);

    expect((await queueRows(feedId)).map((row) => row.url)).toEqual(newestFirst(others));
    expect(await seenGuids(feedId)).toEqual(guidsOf([...inside, ...others]));
  });

  it("同じ時刻の URL を除いた残りが 0 件なら、待ちの行は入れず、基準の印は付ける", async () => {
    const world = createWorld();
    const inside = urls(world.origin, "/inside/", 6);
    world.urlset(
      "/sitemap.xml",
      inside.map((url) => ({ url, lastmod: BASE_LASTMOD })),
    );
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await fetchOnce(world, feedId);

    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenCount(feedId)).toBe(6);
    expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();
  });

  it("待ちの行を入れたあと、基準の印を付ける前に落ちたら、やり直した回は同じ 20 件を二重に入れず、基準の印を付ける", async () => {
    const world = createWorld();
    const inside = urls(world.origin, "/inside/", 30);
    world.urlset("/sitemap.xml", datedEntries(inside));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    // 待ちの行を入れ、記事か待ちの行があるものを見た記録に足したあと、残りを見た記録にする文の直前で落とす
    world.before(/insert into sitemap_seen/, async () => {
      world.before(/insert into sitemap_seen/, async () => {
        throw new Error("落ちた");
      });
    });

    await expect(fetchOnce(world, feedId)).rejects.toThrow();
    expect(await queueRows(feedId)).toHaveLength(20);
    expect((await feedRow(feedId)).sitemap_baseline_at).toBeNull();

    await fetchOnce(world, feedId);

    expect((await queueRows(feedId)).map((row) => row.url)).toEqual(
      newestFirst(inside).slice(0, 20),
    );
    expect(await seenCount(feedId)).toBe(30);
    expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();
  });

  it("保存容量が上限で入らない回は、待ちの行を入れず、基準の印も付けずに storage-full にする", async () => {
    const world = createWorld();
    const inside = urls(world.origin, "/inside/", 30);
    world.urlset("/sitemap.xml", datedEntries(inside));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    // 取りにいく前の確かめ（使用量が上限に届いていない）は通るが、1 行は入らない
    setStorageLimitBytes(world.platform, (await usedBytes()) + 100);
    const before = await usedBytes();

    await fetchOnce(world, feedId);

    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenCount(feedId)).toBe(0);
    expect(await usedBytes()).toBe(before);
    expect((await feedRow(feedId)).sitemap_baseline_at).toBeNull();

    world.platform.configValues = {
      ...world.platform.configValues,
      storageLimitMib: defaultConfigValues().storageLimitMib,
    };
    await fetchOnce(world, feedId);

    expect(await queueRows(feedId)).toHaveLength(20);
    expect(await seenCount(feedId)).toBe(30);
    expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();
  });

  it("フィードの予算で入らない基準の回は、待ちの行も見た記録も入れず、印を付けずに予算で断ったと返す。予算が空けば入れる", async () => {
    const world = createWorld();
    const inside = urls(world.origin, "/inside/", 30);
    world.urlset("/sitemap.xml", datedEntries(inside));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    // 全体の上限には十分な空きがあり、このフィードの予算だけが 1 行も入らない
    const used = (await readFeedStorageUsage(world.platform.db, feedId))?.bytes ?? 0;
    setFeedStorageBudgetBytes(world.platform, used + 100);

    world.advance(HOUR);
    expect(await runFetchFeed(world.platform, feedId)).toEqual({ status: "feed-storage-full" });

    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenCount(feedId)).toBe(0);
    expect((await readFeedStorageUsage(world.platform.db, feedId))?.bytes).toBe(used);
    expect((await feedRow(feedId)).sitemap_baseline_at).toBeNull();

    world.platform.configValues = {
      ...world.platform.configValues,
      feedStoragePercent: defaultConfigValues().feedStoragePercent,
    };
    await fetchOnce(world, feedId);

    expect(await queueRows(feedId)).toHaveLength(20);
    expect(await seenCount(feedId)).toBe(30);
    expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();
  });

  it("誰も購読しなくなって 30 日の片付けのあとで購読し直すと、記事がすでにある URL は見た記録にだけ足し、記事のない URL だけを入れる", async () => {
    const world = createWorld();
    const inside = urls(world.origin, "/inside/", 25);
    for (const url of inside) world.article(url, articleHtml("記事"));
    world.urlset("/sitemap.xml", datedEntries(inside));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await fetchAndDrain(world, feedId);
    const imported = newestFirst(inside).slice(0, 20);
    expect((await articleRows(feedId)).map((row) => row.url).sort()).toEqual([...imported].sort());
    await unsubscribed(world, user.token, feedId);
    world.advance(30 * DAY);
    await cleanUp(world);
    expect(await seenCount(feedId)).toBe(0);
    const kept = (await articleRows(feedId)).map((row) => row.url);
    // 見た記録の片付けは記事を消さない
    expect(kept).toHaveLength(20);

    // 購読がない間に新しい記事が 2 件載った
    const fresh = urls(world.origin, "/inside/", 2, 100);
    for (const url of fresh) world.article(url, articleHtml("新しい記事"));
    world.urlset("/sitemap.xml", [
      ...datedEntries(inside),
      ...datedEntries(fresh, BASE_LASTMOD + DAY),
    ]);
    expect(await subscribed(world, user.token)).toBe(feedId);
    let queued: string[] = [];
    world.before(/delete from page_article_queue where id/, async () => {
      queued = (await queueRows(feedId)).map((row) => row.url);
    });
    await fetchAndDrain(world, feedId);

    // 選ぶ 20 件は新しい 2 件と、前に取り込んだうちの新しい 18 件。記事が残っている URL は入れない
    const picked = [...newestFirst(fresh), ...imported.slice(0, 18)];
    expect(queued).toEqual(picked.filter((url) => !kept.includes(url)));
    expect(await seenGuids(feedId)).toEqual(guidsOf([...inside, ...fresh]));
    expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();
  });
});

describe("新しい URL を取り込む（docs/decisions/page-feed-sitemaps.md の 5、10〜12）", () => {
  it("次の取得で新しく載った URL だけを待ちの行にし、記事のページの仕事が記事のページのタイトルで記事にする。記事には「フィードに載っている」印を付けず、ベルで判定する", async () => {
    const world = createWorld({ push: true });
    const old = urls(world.origin, "/inside/", 2);
    for (const url of old) world.article(url, articleHtml("Rust の古い記事"));
    world.urlset("/sitemap.xml", entries(old));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    const endpoint = await ringOn(world, user.token, user.id, feedId, "Rust");
    await fetchAndDrain(world, feedId);
    const baselineAt = (await feedRow(feedId)).last_successful_fetch_at;
    expect(await articleRows(feedId)).toEqual([]);

    const [fresh] = urls(world.origin, "/inside/", 1, 100);
    if (fresh === undefined) throw new Error("no url");
    world.article(fresh, articleHtml("Rust の新しい記事"));
    world.urlset("/sitemap.xml", entries([fresh, ...old]));
    // 待ちの行を入れた直後に見る
    let queued: QueueRow[] = [];
    world.before(/delete from page_article_queue where id/, async () => {
      queued = await queueRows(feedId);
    });
    await fetchAndDrain(world, feedId);

    // 一覧のタイトルと日付は書かず、前回の成功時刻を書く
    expect(queued).toEqual([
      expect.objectContaining({
        url: fresh,
        guid: guidOf(fresh),
        title: null,
        listed_at: null,
        previous_success_at: baselineAt,
      }),
    ]);
    expect(await articleRows(feedId)).toEqual([
      expect.objectContaining({ url: fresh, title: "Rust の新しい記事", in_current_feed: 0 }),
    ]);
    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenGuids(feedId)).toEqual(guidsOf([fresh, ...old]));
    expect(world.service.delivered(endpoint)).toHaveLength(1);
    expect(JSON.stringify(world.service.delivered(endpoint)[0]?.payload)).toContain(
      "Rust の新しい記事",
    );
    // 受信箱に配る
    const inbox = await requestApp(world.platform, "/api/v1/articles?limit=10", {
      token: user.token,
    });
    expect(((await inbox.json()) as { items: { url: string }[] }).items).toEqual([
      expect.objectContaining({ url: fresh }),
    ]);
  });

  it("次の取得で新しく載った URL が PDF を返すと、記事のページの仕事が PDF を保管し、PDF の文書情報のタイトルと抜いた文字で記事にする（page-feeds.md の 11）", async () => {
    const world = createWorld({
      pdfText: createPdfTextExtractor({ command: PDF_TEXT_EXECUTABLE }),
    });
    const old = urls(world.origin, "/inside/", 2);
    for (const url of old) world.article(url, articleHtml("古い記事"));
    world.urlset("/sitemap.xml", entries(old));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await fetchAndDrain(world, feedId);
    expect(await articleRows(feedId)).toEqual([]);

    const fresh = `${world.origin}/inside/ir/report.pdf`;
    const bytes = irPdf();
    world.article(
      fresh,
      () =>
        new Response(bytes, {
          headers: { "content-type": "application/pdf", "content-length": String(bytes.length) },
        }),
    );
    world.urlset("/sitemap.xml", entries([fresh, ...old]));
    await fetchAndDrain(world, feedId);

    const [article] = await articleRows(feedId);
    expect(article).toMatchObject({
      url: fresh,
      title: "連結業績予想の修正に関するお知らせ",
      in_current_feed: 0,
    });
    const pdf = await requestApp(world.platform, `/api/v1/articles/${article?.id}/pdf`, {
      token: user.token,
    });
    expect(pdf.status).toBe(200);
    expect(new Uint8Array(await pdf.arrayBuffer())).toEqual(bytes);
    const content = await requestApp(
      world.platform,
      `/api/v1/articles/${article?.id}/content?source=page`,
      { token: user.token },
    );
    expect(await content.json()).toMatchObject({
      hasPdf: true,
      html: expect.stringContaining(IR_PDF_WORD),
    });
    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenGuids(feedId)).toContain(guidOf(fresh));
  });

  it("見た記録が 100 件のフィードで新しい候補が 60 件（上限 50 を超え、合う URL 160 件の半分未満）の回は保留せず、lastmod の新しい順に 50 件を入れ、残りの 10 件は見た記録に足さず、次の回で入れる", async () => {
    const world = createWorld();
    const old = urls(world.origin, "/inside/", 100);
    world.urlset("/sitemap.xml", entries(old));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await fetchOnce(world, feedId);
    expect(await seenCount(feedId)).toBe(100);

    // サイトマップの順は lastmod の古い順。lastmod のない URL は、ある URL のあとに回す
    const base = world.now().getTime() - DAY;
    const fresh = urls(world.origin, "/inside/", 60, 1000);
    const dated = fresh.slice(0, 55).map((url, i) => ({ url, lastmod: base + i * MINUTE }));
    const undated = fresh.slice(55).map((url) => ({ url }));
    world.urlset("/sitemap.xml", [...undated, ...dated, ...entries(old)]);
    await fetchOnce(world, feedId);

    const newest = [...dated].reverse().map((entry) => entry.url);
    const first = newest.slice(0, 50);
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual(first);
    expect(await seenGuids(feedId)).toEqual(guidsOf([...first, ...old]));
    expect(await holdState(feedId)).toEqual({ code: null, holds: 0, accepting: null });
    // 残した候補があるので、次の取得は下限の間隔（60 分）にする
    expect((await feedRow(feedId)).next_fetch_at).toBe(world.now().getTime() + 60 * MINUTE);

    await fetchOnce(world, feedId);

    const rest = [...newest.slice(50), ...undated.map((entry) => entry.url)];
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([...first, ...rest]);
    expect(await seenCount(feedId)).toBe(160);
  });

  it("記事か待ちの行がすでにある URL は、待ちの行を入れずに見た記録にだけ足す", async () => {
    const world = createWorld();
    const [a, b] = urls(world.origin, "/inside/", 2);
    if (a === undefined || b === undefined) throw new Error("no url");
    world.urlset("/sitemap.xml", entries([a]));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await fetchOnce(world, feedId);
    // 前の回が待ちの行を入れたあと、見た記録に足す前に落ちたのと同じ状態にする
    await testDb
      .prepare(
        "INSERT INTO page_article_queue (id, feed_id, guid, url, found_at, attempts, next_attempt_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
      )
      .bind(crypto.randomUUID(), feedId, guidOf(b), b, world.now().getTime(), world.now().getTime())
      .run();
    await testDb
      .prepare("DELETE FROM sitemap_seen WHERE feed_id = ? AND guid = ?")
      .bind(feedId, guidOf(b))
      .run();

    world.urlset("/sitemap.xml", entries([a, b]));
    await fetchOnce(world, feedId);

    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([b]);
    expect(await seenGuids(feedId)).toEqual(guidsOf([a, b]));
  });

  it("待ちの行が諦めて 30 日で消えたあとも、同じ URL を入れ直さない", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 1)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await fetchOnce(world, feedId);

    const [gone] = urls(world.origin, "/inside/", 1, 100);
    if (gone === undefined) throw new Error("no url");
    world.article(gone, () => new Response("not found", { status: 404 }));
    world.urlset("/sitemap.xml", entries([gone, ...urls(world.origin, "/inside/", 1)]));
    await fetchAndDrain(world, feedId);
    // 404 はすぐ諦める。タイトルがないので記事にせず、諦めた時刻を書いて残す
    expect(await queueRows(feedId)).toEqual([
      expect.objectContaining({ url: gone, given_up_at: expect.any(Number) }),
    ]);

    world.advance(30 * DAY + 1);
    await runJob(world.platform, { type: "clean-up" });
    expect(await queueRows(feedId)).toEqual([]);

    await fetchAndDrain(world, feedId);

    expect(await queueRows(feedId)).toEqual([]);
    expect(await articleRows(feedId)).toEqual([]);
    expect(world.fetched.filter((path) => path === new URL(gone).pathname)).toHaveLength(1);
  });

  it("保存容量が上限に届いている回は、新しい URL を入れず、見た記録にも足さない。空けば次の回に入れる", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 1)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await fetchOnce(world, feedId);
    world.urlset(
      "/sitemap.xml",
      entries([...urls(world.origin, "/inside/", 1, 100), ...urls(world.origin, "/inside/", 1)]),
    );
    setStorageLimitBytes(world.platform, await usedBytes());

    await fetchOnce(world, feedId);

    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenCount(feedId)).toBe(1);

    world.platform.configValues = {
      ...world.platform.configValues,
      storageLimitMib: defaultConfigValues().storageLimitMib,
    };
    await fetchOnce(world, feedId);

    expect(await queueRows(feedId)).toHaveLength(1);
    expect(await seenCount(feedId)).toBe(2);
  });
});

describe("上限（docs/decisions/page-feed-sitemaps.md の 4、5）", () => {
  it(
    "見た記録が 5,000 件を超える回は sitemap_too_large にし、何も変えない。ちょうど 5,000 件になる回は入れる",
    async () => {
      const world = createWorld();
      const old = urls(world.origin, "/inside/", 4990);
      world.urlset("/sitemap.xml", entries(old));
      const user = await createUser();
      const feedId = await subscribed(world, user.token);
      await fetchOnce(world, feedId);
      expect(await seenCount(feedId)).toBe(4990);

      // 区切りに合う URL は 4,981 件だが、見た記録は 4,990 件＋新しい 11 件で 5,001 件になる
      const kept = old.slice(20);
      world.urlset(
        "/sitemap.xml",
        entries([...urls(world.origin, "/inside/", 11, 10_000), ...kept]),
      );
      await fetchOnce(world, feedId);

      expect(await feedRow(feedId)).toMatchObject({ last_error_code: "sitemap_too_large" });
      expect(await queueRows(feedId)).toEqual([]);
      expect(await seenCount(feedId)).toBe(4990);

      world.urlset(
        "/sitemap.xml",
        entries([...urls(world.origin, "/inside/", 10, 10_000), ...kept]),
      );
      await fetchOnce(world, feedId);

      expect(await feedRow(feedId)).toMatchObject({ last_error_code: null });
      expect(await queueRows(feedId)).toHaveLength(10);
      expect(await seenCount(feedId)).toBe(5000);
    },
    SLOW,
  );

  it(
    "区切りに合う URL が 5,001 件なら sitemap_too_large にして何も書かず、5,000 件ちょうどなら基準を作る",
    async () => {
      const world = createWorld();
      world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 3)));
      const user = await createUser();
      const feedId = await subscribed(world, user.token);
      // 区切りに合わない URL は数えない
      world.urlset("/sitemap.xml", [
        ...entries(urls(world.origin, "/inside/", 5001)),
        ...entries(urls(world.origin, "/news/", 10)),
      ]);

      await fetchOnce(world, feedId);

      expect(await feedRow(feedId)).toMatchObject({
        last_error_code: "sitemap_too_large",
        sitemap_baseline_at: null,
      });
      expect(await seenCount(feedId)).toBe(0);

      world.urlset("/sitemap.xml", [
        ...entries(urls(world.origin, "/inside/", 5000)),
        ...entries(urls(world.origin, "/news/", 10)),
      ]);
      await fetchOnce(world, feedId);

      expect(await feedRow(feedId)).toMatchObject({ last_error_code: null });
      expect(await seenCount(feedId)).toBe(5000);
    },
    SLOW,
  );

  it(
    "最初に読む目次 1 つと子 20 個のサイトは、プレビューで通り、取得で最後まで読める",
    async () => {
      const world = createWorld();
      const children = Array.from({ length: 20 }, (_, i) => `${world.origin}/sitemap-${i + 1}.xml`);
      world.index("/sitemap.xml", children);
      for (let i = 1; i <= 20; i++) {
        world.urlset(`/sitemap-${i}.xml`, entries(urls(world.origin, "/inside/", 2, i * 10)));
      }
      const user = await createUser();
      const feedId = await subscribed(world, user.token);

      await fetchOnce(world, feedId);

      expect(await feedRow(feedId)).toMatchObject({ last_error_code: null });
      expect(await seenCount(feedId)).toBe(40);
      for (const child of children) {
        expect(world.fetched).toContain(new URL(child).pathname);
      }
    },
    SLOW,
  );

  it(
    "最初に読む目次でないファイル 2 個と目次の子 19 個（合わせて 21 個）は、取得で sitemap_too_large にする（20 個なら読める）",
    async () => {
      const world = createWorld();
      world.site.sitemaps = [
        `${world.origin}/posts-a.xml`,
        `${world.origin}/posts-b.xml`,
        `${world.origin}/index.xml`,
      ];
      world.urlset("/posts-a.xml", entries(urls(world.origin, "/inside/", 2, 1)));
      world.urlset("/posts-b.xml", entries(urls(world.origin, "/inside/", 2, 3)));
      const children = (count: number) =>
        Array.from({ length: count }, (_, i) => `${world.origin}/child-${i + 1}.xml`);
      for (let i = 1; i <= 19; i++) {
        world.urlset(`/child-${i}.xml`, entries(urls(world.origin, "/inside/", 1, 100 + i)));
      }
      // プレビューは最初の 3 個（posts-a、posts-b、目次）を読んで、2＋18 個と数えて通す
      world.index("/index.xml", children(18));
      const user = await createUser();
      const feedId = await subscribed(world, user.token);

      await fetchOnce(world, feedId);
      expect(await feedRow(feedId)).toMatchObject({ last_error_code: null });
      expect(await seenCount(feedId)).toBe(4 + 18);

      world.index("/index.xml", children(19));
      await fetchOnce(world, feedId);

      expect(await feedRow(feedId)).toMatchObject({ last_error_code: "sitemap_too_large" });
      expect(await seenCount(feedId)).toBe(4 + 18);
      expect(await queueRows(feedId)).toEqual([]);
    },
    SLOW,
  );

  it(
    "目次の子がまた目次なら、取得で sitemap_too_large にし、その中は読まない",
    async () => {
      const world = createWorld();
      world.index("/sitemap.xml", [
        `${world.origin}/sitemap-1.xml`,
        `${world.origin}/sitemap-2.xml`,
      ]);
      world.urlset("/sitemap-1.xml", entries(urls(world.origin, "/inside/", 2)));
      world.urlset("/sitemap-2.xml", entries(urls(world.origin, "/inside/", 2, 10)));
      const user = await createUser();
      const feedId = await subscribed(world, user.token);
      world.index("/sitemap-2.xml", [`${world.origin}/sitemap-deep.xml`]);
      world.urlset("/sitemap-deep.xml", entries(urls(world.origin, "/inside/", 2, 20)));

      await fetchOnce(world, feedId);

      expect(await feedRow(feedId)).toMatchObject({
        last_error_code: "sitemap_too_large",
        sitemap_baseline_at: null,
      });
      expect(await seenCount(feedId)).toBe(0);
      expect(world.fetched).not.toContain("/sitemap-deep.xml");
    },
    SLOW,
  );

  it("目次の子の 1 つが読めない（404）回は sitemap_unreadable にし、何も書かない", async () => {
    const world = createWorld();
    world.index("/sitemap.xml", [`${world.origin}/sitemap-1.xml`, `${world.origin}/sitemap-2.xml`]);
    world.urlset("/sitemap-1.xml", entries(urls(world.origin, "/inside/", 2)));
    world.urlset("/sitemap-2.xml", entries(urls(world.origin, "/inside/", 2, 10)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    world.files.delete("/sitemap-2.xml");

    await fetchOnce(world, feedId);

    expect(await feedRow(feedId)).toMatchObject({
      last_error_code: "sitemap_unreadable",
      sitemap_baseline_at: null,
    });
    expect(await seenCount(feedId)).toBe(0);
  });

  it("サイトマップが 503 を返す回は、今の理由のコード（http_status）の失敗にし、何も書かない", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 2)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    world.files.set("/sitemap.xml", () => new Response("busy", { status: 503 }));

    await fetchOnce(world, feedId);

    expect(await feedRow(feedId)).toMatchObject({
      last_error_code: "http_status",
      sitemap_baseline_at: null,
    });
    expect(await seenCount(feedId)).toBe(0);
  });
});

/** 実際の時間で少し待つ（仕事が順番を待っている間に、ほかのことが起きないのを見る） */
const settle = (ms = 100) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** feedId の見た記録に、別の取得が足したのと同じ行を count 件入れる（割り込みで使う） */
async function addOtherSeen(feedId: string, count: number) {
  await testDb
    .prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO sitemap_seen (feed_id, guid) SELECT ?, 'https://other.example/' || i FROM n`,
    )
    .bind(count, feedId)
    .run();
}

describe("同じホストへの順番（docs/decisions/content.md の 17）", () => {
  it("置いた robots.txt の結果が切れていても、同じホストの順番をほかの取得が持っている間は、robots.txt を取りにいかない", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 2)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    // 置いた結果は 24 時間で切れる
    world.advance(25 * HOUR);
    const robotsFetches = () => world.fetched.filter((path) => path === "/robots.txt").length;
    const before = robotsFetches();
    let release!: () => void;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = hostGate.run(world.host, new GateTicket("background"), () => holding);

    const running = runJob(world.platform, { type: "fetch-feed", feedId });
    await settle();
    expect(robotsFetches()).toBe(before);

    release();
    await held;
    await running;
    expect(robotsFetches()).toBe(before + 1);
    expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();
  });
});

describe("書く文の中の確かめと、ほかの操作と重なる（docs/decisions/page-feed-sitemaps.md の 5、6）", () => {
  it("基準を作る回に、確かめたあとで別の取得が見た記録を足して上限に届いたら、書く文が断り、sitemap_too_large で何も足さない", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 10)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    // 事前の確かめ（0＋10 件）は通る。書く文の直前に 4,995 件にする
    world.before(/insert into sitemap_seen/, () => addOtherSeen(feedId, 4995));

    await fetchOnce(world, feedId);

    expect(await feedRow(feedId)).toMatchObject({
      last_error_code: "sitemap_too_large",
      sitemap_baseline_at: null,
    });
    expect(await seenCount(feedId)).toBe(4995);
  });

  it("新しい URL を入れる回に、確かめたあとで見た記録が上限に届いたら、待ちの行の文が断り、sitemap_too_large で何も入れない", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 1)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await fetchOnce(world, feedId);
    world.urlset(
      "/sitemap.xml",
      entries([...urls(world.origin, "/inside/", 3, 100), ...urls(world.origin, "/inside/", 1)]),
    );
    // 事前の確かめ（1＋3 件）は通る。待ちの行を入れる文の直前に 4,999 件にする
    world.before(/insert into page_article_queue/, () => addOtherSeen(feedId, 4998));

    await fetchOnce(world, feedId);

    expect(await feedRow(feedId)).toMatchObject({ last_error_code: "sitemap_too_large" });
    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenCount(feedId)).toBe(4999);
  });

  it("同じフィードの取得の仕事が重なり、見た記録を読んでから待ちの行を入れるまでに別の取得が入れても、待ちの行も見た記録も重ならない", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 1)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await fetchOnce(world, feedId);
    const fresh = urls(world.origin, "/inside/", 3, 100);
    world.urlset("/sitemap.xml", entries([...fresh, ...urls(world.origin, "/inside/", 1)]));
    world.before(/insert into page_article_queue/, async () => {
      await runJob(world.platform, { type: "fetch-feed", feedId });
    });

    await fetchOnce(world, feedId);

    expect((await queueRows(feedId)).map((row) => row.url).sort()).toEqual([...fresh].sort());
    expect(await seenGuids(feedId)).toEqual(
      guidsOf([...fresh, ...urls(world.origin, "/inside/", 1)]),
    );
    expect((await feedRow(feedId)).last_error_code).toBeNull();
  });

  it("後から始めた取得が先に記録を書いても、全件を書けた基準を作る回は印を付ける", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 2)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    const ok = world.files.get("/sitemap.xml");
    // 取得の記録を書く直前に、後から始めた取得が失敗を記録する
    world.before(/update "feeds" set/, async () => {
      world.files.set("/sitemap.xml", () => new Response("busy", { status: 503 }));
      world.advance(MINUTE);
      await runJob(world.platform, { type: "fetch-feed", feedId });
      if (ok) world.files.set("/sitemap.xml", ok);
    });

    world.advance(HOUR);
    const startedAt = world.now().getTime();
    await runJob(world.platform, { type: "fetch-feed", feedId });

    expect(await feedRow(feedId)).toMatchObject({
      sitemap_baseline_at: startedAt,
      last_error_code: "http_status",
    });
    expect(await seenCount(feedId)).toBe(2);
  });

  it("区切りを付けた購読が同時に 2 つ来ても、一意索引で 1 つのフィードにまとまる", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 2)));
    const a = await createUser();
    const b = await createUser();
    let second: Response | undefined;
    // 1 つめがフィードの行を入れる直前に、2 つめが最後まで進む
    world.before(/insert into "feeds"/, async () => {
      second = await world.subscribe(b.token, ["/inside/"]);
    });

    const first = await world.subscribe(a.token, ["/inside/"]);

    expect(first.status).toBe(201);
    if (second === undefined) throw new Error("the second subscription did not run");
    expect(second.status).toBe(201);
    const firstId = ((await first.json()) as { feed: { id: string } }).feed.id;
    const secondId = ((await second.json()) as { feed: { id: string } }).feed.id;
    expect(firstId).toBe(secondId);
    const count = await testDb
      .prepare("SELECT count(*) AS n FROM feeds WHERE url = ?")
      .bind(world.listUrl)
      .first<number>("n");
    expect(count).toBe(1);
  });
});

describe("時間の上限（docs/decisions/page-feed-sitemaps.md の 4）", () => {
  it("取りにいった時間の合計が 2 分に届いたら、次のファイルを取りにいかずに timeout にする（ちょうど 2 分で読み終えた回は使う）", async () => {
    const world = createWorld();
    const children = (count: number) =>
      Array.from({ length: count }, (_, i) => `${world.origin}/child-${i + 1}.xml`);
    world.index("/sitemap.xml", children(4));
    for (let i = 1; i <= 4; i++) {
      world.urlset(`/child-${i}.xml`, entries(urls(world.origin, "/inside/", 1, i)));
    }
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    // 子のファイルは、取るのにそれぞれ 40 秒かかる（platform.now で数える）
    for (let i = 1; i <= 4; i++) {
      const body = world.files.get(`/child-${i}.xml`);
      world.files.set(`/child-${i}.xml`, (headers) => {
        world.advance(40 * SECOND);
        if (!body) throw new Error("no file");
        return body(headers);
      });
    }

    await fetchOnce(world, feedId);

    expect(await feedRow(feedId)).toMatchObject({
      last_error_code: "timeout",
      sitemap_baseline_at: null,
    });
    expect(world.fetched).not.toContain("/child-4.xml");
    expect(await seenCount(feedId)).toBe(0);

    world.index("/sitemap.xml", children(3));
    await fetchOnce(world, feedId);

    expect(await feedRow(feedId)).toMatchObject({ last_error_code: null });
    expect(await seenCount(feedId)).toBe(3);
  });

  it("順番待ちを含めた 10 分の打ち切りが来るまでは順番を待ち、来たら取りにいかずに timeout にする", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 2)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    const sitemapFetches = () => world.fetched.filter((path) => path === "/sitemap.xml").length;
    const before = sitemapFetches();
    // 10 分の打ち切りを、テストが中断できる合図に差し替える
    const cutoff = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 10 * MINUTE ? cutoff.signal : timeout(ms),
    );
    let release!: () => void;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = hostGate.run(world.host, new GateTicket("background"), () => holding);

    const running = runJob(world.platform, { type: "fetch-feed", feedId });
    await settle();
    // 打ち切りの前は、失敗にせずに待っている
    expect((await feedRow(feedId)).last_error_code).toBeNull();

    cutoff.abort(new DOMException("cut off", "TimeoutError"));
    await running;
    release();
    await held;

    expect(sitemapFetches()).toBe(before);
    expect(await feedRow(feedId)).toMatchObject({
      last_error_code: "timeout",
      sitemap_baseline_at: null,
    });
    expect(await seenCount(feedId)).toBe(0);
  });
});

describe("保存容量の門と名前（docs/decisions/page-feed-sitemaps.md の 1、5）", () => {
  it("同じ組の待ちの行がある URL の見た記録は、保存容量の門で断らず、1 行の分だけ上限を少し超えても入れる", async () => {
    const world = createWorld();
    const [a, b] = urls(world.origin, "/inside/", 2);
    if (a === undefined || b === undefined) throw new Error("no url");
    world.urlset("/sitemap.xml", entries([a]));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await fetchOnce(world, feedId);
    // 前の回が待ちの行を入れたが、見た記録が入らなかったのと同じ状態にする
    await testDb
      .prepare(
        "INSERT INTO page_article_queue (id, feed_id, guid, url, found_at, attempts, next_attempt_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
      )
      .bind(crypto.randomUUID(), feedId, guidOf(b), b, world.now().getTime(), world.now().getTime())
      .run();
    await testDb
      .prepare("DELETE FROM sitemap_seen WHERE feed_id = ? AND guid = ?")
      .bind(feedId, guidOf(b))
      .run();
    world.urlset("/sitemap.xml", entries([a, b]));
    // 取りにいく前の確かめは通るが、見た記録の 1 行（128 バイト＋URL）は上限を超える
    const before = await usedBytes();
    setStorageLimitBytes(world.platform, before + 10);

    await fetchOnce(world, feedId);

    expect(await seenGuids(feedId)).toEqual(guidsOf([a, b]));
    expect(await usedBytes()).toBe(before + 128 + new TextEncoder().encode(guidOf(b)).length);
  });

  it("ふつうの取得で、使用量の上限が今の使用量＋待ちの行 1 行分なら、待ちの行と見た記録が両方入る（トリガーの順に頼らない）", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 1)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await fetchOnce(world, feedId);
    const [fresh] = urls(world.origin, "/inside/", 1, 100);
    if (fresh === undefined) throw new Error("no url");
    world.urlset("/sitemap.xml", entries([fresh, ...urls(world.origin, "/inside/", 1)]));
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    const queueBytes = 256 + bytes(fresh) + bytes(guidOf(fresh));
    const seenBytes = 128 + bytes(guidOf(fresh));
    const before = await usedBytes();
    setStorageLimitBytes(world.platform, before + queueBytes);

    await fetchOnce(world, feedId);

    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([fresh]);
    expect(await seenGuids(feedId)).toContain(guidOf(fresh));
    // 見た記録の 1 行分だけ上限を超える
    expect(await usedBytes()).toBe(before + queueBytes + seenBytes);
  });

  it("名前は、区切りを添えたあとの全体で 500 文字までに切る", async () => {
    const world = createWorld();
    world.site.title = "あ".repeat(600);
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 2)));
    const user = await createUser();

    const res = await world.subscribe(user.token, ["/inside/"]);

    expect(res.status).toBe(201);
    const { feed } = (await res.json()) as { feed: { title: string } };
    // タイトルの側を短く切り、区切りは消さない
    expect([...feed.title]).toHaveLength(500);
    expect(feed.title).toBe(`${"あ".repeat(488)}… (/inside/)`);
  });
});

describe("サイトマップを読む段の順番（メモリ）", () => {
  it("取得の仕事どうしでは、Rust で読む段と数える段を同時に 1 本にし、断らずに順番を待つ", async () => {
    let active = 0;
    let most = 0;
    const counting: PageFeedReader = {
      ...pageFeed,
      async readSitemap(input) {
        active += 1;
        most = Math.max(most, active);
        try {
          await settle(50);
          return await pageFeed.readSitemap(input);
        } finally {
          active -= 1;
        }
      },
    };
    const worlds = [createWorld({ pageFeed: counting }), createWorld({ pageFeed: counting })];
    const user = await createUser();
    const feedIds: string[] = [];
    for (const world of worlds) {
      world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 2)));
      feedIds.push(await subscribed(world, user.token));
    }
    most = 0;

    await Promise.all(worlds.map((world, i) => fetchOnce(world, feedIds[i] ?? "")));

    expect(most).toBe(1);
    for (const feedId of feedIds) {
      expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();
    }
  });

  it("取得の仕事がサイトマップを読んでいる間も、プレビューは待たずにサイトマップを読む", async () => {
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    let reading = false;
    const blocking: PageFeedReader = {
      ...pageFeed,
      async readSitemap(input) {
        reading = true;
        await blocked;
        return pageFeed.readSitemap(input);
      },
    };
    const busy = createWorld();
    busy.urlset("/sitemap.xml", entries(urls(busy.origin, "/inside/", 2)));
    const user = await createUser();
    const feedId = await subscribed(busy, user.token);
    busy.platform.pageFeed = blocking;
    const running = fetchOnce(busy, feedId);
    await vi.waitFor(() => expect(reading).toBe(true));

    const other = createWorld();
    other.urlset("/sitemap.xml", entries(urls(other.origin, "/news/", 2)));
    const res = await requestApp(
      other.platform,
      `/api/v1/feeds/preview?url=${encodeURIComponent(other.listUrl)}`,
      { token: user.token },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      page: { sitemap: { groups: [{ prefix: "/news/", count: 2 }] } },
    });
    unblock();
    await running;
  });
});

/**
 * サイトマップを読む Rust の段を、テストが離すまで止める読み取り。止まっている間、取得の仕事は読む段の順番を持つ
 */
function blockingReader() {
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const state = { reading: false };
  const reader: PageFeedReader = {
    ...pageFeed,
    async readSitemap(input) {
      state.reading = true;
      await blocked;
      return pageFeed.readSitemap(input);
    },
  };
  return { reader, state, unblock };
}

describe("読む段の順番待ちと 2 分（docs/decisions/page-feed-sitemaps.md の 4）", () => {
  it.each([
    ["ちょうど 2 分なら、読み終えた結果を使う", 2 * MINUTE, null],
    ["2 分を 1 秒超えたら、timeout にして何も変えない", 2 * MINUTE + SECOND, "timeout"],
  ])("最後のファイルの読む段の順番を待つ間に時間がたった：%s", async (_, wait, code) => {
    const user = await createUser();
    const busy = createWorld();
    busy.urlset("/sitemap.xml", entries(urls(busy.origin, "/inside/", 2)));
    const busyFeedId = await subscribed(busy, user.token);
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 2)));
    const feedId = await subscribed(world, user.token);
    // ほかの取得の仕事が、読む段の順番を持ったまま止まる
    const blocking = blockingReader();
    busy.platform.pageFeed = blocking.reader;
    const holding = fetchOnce(busy, busyFeedId);
    await vi.waitFor(() => expect(blocking.state.reading).toBe(true));
    world.advance(HOUR);
    const fetchesBefore = world.fetched.filter((path) => path === "/sitemap.xml").length;

    const running = runJob(world.platform, { type: "fetch-feed", feedId });
    // サイトマップを取り終え、読む段の順番を待っている間に時間がたつ
    await vi.waitFor(() =>
      expect(world.fetched.filter((path) => path === "/sitemap.xml").length).toBe(
        fetchesBefore + 1,
      ),
    );
    await settle();
    world.advance(wait);
    blocking.unblock();
    await running;
    await holding;

    expect(await feedRow(feedId)).toMatchObject({ last_error_code: code });
    expect(await seenCount(feedId)).toBe(code === null ? 2 : 0);
    expect((await feedRow(feedId)).sitemap_baseline_at === null).toBe(code !== null);
  });

  it("読む段の順番を待つ間に残りの時間がなくなったら、待つのをやめて timeout にし、Rust で読まずに何も変えない", async () => {
    const user = await createUser();
    const busy = createWorld();
    busy.urlset("/sitemap.xml", entries(urls(busy.origin, "/inside/", 2)));
    const busyFeedId = await subscribed(busy, user.token);
    let reads = 0;
    const world = createWorld({
      pageFeed: {
        ...pageFeed,
        readSitemap(input) {
          reads += 1;
          return pageFeed.readSitemap(input);
        },
      },
    });
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 2)));
    const feedId = await subscribed(world, user.token);
    const blocking = blockingReader();
    busy.platform.pageFeed = blocking.reader;
    const holding = fetchOnce(busy, busyFeedId);
    await vi.waitFor(() => expect(blocking.state.reading).toBe(true));
    // 順番待ちに当てる残りの時間（取りにいった時間が 0 なので 2 分）を、テストが中断できる合図に差し替える
    const left = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => (ms === 2 * MINUTE ? left.signal : timeout(ms)));
    world.advance(HOUR);
    const readsBefore = reads;
    const fetchesBefore = world.fetched.filter((path) => path === "/sitemap.xml").length;

    const running = runJob(world.platform, { type: "fetch-feed", feedId });
    await vi.waitFor(() =>
      expect(world.fetched.filter((path) => path === "/sitemap.xml").length).toBe(
        fetchesBefore + 1,
      ),
    );
    await settle();
    left.abort(new DOMException("time limit", "TimeoutError"));
    await running;
    blocking.unblock();
    await holding;

    expect(reads).toBe(readsBefore);
    expect(await feedRow(feedId)).toMatchObject({
      last_error_code: "timeout",
      sitemap_baseline_at: null,
    });
    expect(await seenCount(feedId)).toBe(0);
    // 待つのをやめた仕事は、順番の列に残らない（ほかの取得の仕事はふつうに進む）
    expect((await feedRow(busyFeedId)).sitemap_baseline_at).not.toBeNull();
    spy.mockRestore();
    await fetchOnce(world, feedId);
    expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();
  });
});

describe("最初に読むファイルが目次の子にもなる形（docs/decisions/page-feed-sitemaps.md の 2、4）", () => {
  it("robots.txt が目次 A と目次 B を挙げ、A が B を子に挙げると、取得で sitemap_too_large にし、B の先は読まない", async () => {
    const world = createWorld();
    world.site.sitemaps = [`${world.origin}/index-a.xml`, `${world.origin}/index-b.xml`];
    world.index("/index-a.xml", [`${world.origin}/child-1.xml`]);
    world.index("/index-b.xml", [`${world.origin}/child-2.xml`]);
    world.urlset("/child-1.xml", entries(urls(world.origin, "/inside/", 2)));
    world.urlset("/child-2.xml", entries(urls(world.origin, "/inside/", 2, 10)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    // 購読したあとで、A が B を子に挙げる
    world.index("/index-a.xml", [`${world.origin}/child-1.xml`, `${world.origin}/index-b.xml`]);
    const child2Before = world.fetched.filter((path) => path === "/child-2.xml").length;

    await fetchOnce(world, feedId);

    expect(await feedRow(feedId)).toMatchObject({
      last_error_code: "sitemap_too_large",
      sitemap_baseline_at: null,
    });
    expect(await seenCount(feedId)).toBe(0);
    expect(world.fetched.filter((path) => path === "/child-2.xml")).toHaveLength(child2Before);
  });

  it("目次 A が、最初に読む urlset B を子に挙げると、B を子として 20 個に数え、重ねて読まない（21 個なら sitemap_too_large）", async () => {
    const world = createWorld();
    world.site.sitemaps = [`${world.origin}/index-a.xml`, `${world.origin}/posts-b.xml`];
    const children = (count: number) =>
      Array.from({ length: count }, (_, i) => `${world.origin}/child-${i + 1}.xml`);
    for (let i = 1; i <= 20; i++) {
      world.urlset(`/child-${i}.xml`, entries(urls(world.origin, "/inside/", 1, i)));
    }
    world.urlset("/posts-b.xml", entries(urls(world.origin, "/inside/", 1, 100)));
    // 子 19 個と B で 20 個
    world.index("/index-a.xml", [...children(19), `${world.origin}/posts-b.xml`]);
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    const bBefore = world.fetched.filter((path) => path === "/posts-b.xml").length;

    await fetchOnce(world, feedId);

    expect(await feedRow(feedId)).toMatchObject({ last_error_code: null });
    expect(await seenCount(feedId)).toBe(20);
    expect(world.fetched.filter((path) => path === "/posts-b.xml")).toHaveLength(bBefore + 1);

    // 子 20 個と B で 21 個
    world.index("/index-a.xml", [...children(20), `${world.origin}/posts-b.xml`]);
    await fetchOnce(world, feedId);

    expect(await feedRow(feedId)).toMatchObject({ last_error_code: "sitemap_too_large" });
  });
});

/** REST API で購読をやめる */
async function unsubscribed(world: World, token: string, feedId: string) {
  const res = await requestApp(world.platform, `/api/v1/feeds/${feedId}`, {
    method: "DELETE",
    token,
  });
  expect(res.status).toBe(204);
}

/** 1 日 1 回の片付けの仕事を動かす（定期実行が積むのと同じ仕事） */
async function cleanUp(world: World) {
  await runJob(world.platform, { type: "clean-up" });
}

/** 購読して基準を作り、購読をやめたフィード */
async function abandonedFeed(world: World, count = 3) {
  world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", count)));
  const user = await createUser();
  const feedId = await subscribed(world, user.token);
  await fetchOnce(world, feedId);
  expect(await seenCount(feedId)).toBe(count);
  await unsubscribed(world, user.token, feedId);
  return { user, feedId };
}

describe("誰も購読していないフィードの片付け（docs/decisions/page-feed-sitemaps.md の 9）", () => {
  it("購読をやめて 29 日では消さず、30 日たつと基準の印と見た記録を消し、フィードの行は残す。消した分だけ使用量が減る", async () => {
    const world = createWorld();
    const { feedId } = await abandonedFeed(world);
    const seenBytes = (await seenGuids(feedId)).reduce(
      (sum, guid) => sum + 128 + new TextEncoder().encode(guid).length,
      0,
    );

    world.advance(29 * DAY);
    await cleanUp(world);
    expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();
    expect(await seenCount(feedId)).toBe(3);

    world.advance(DAY);
    let beforeDelete = 0;
    world.before(/delete from sitemap_seen/, async () => {
      beforeDelete = await usedBytes();
    });
    await cleanUp(world);

    expect((await feedRow(feedId)).sitemap_baseline_at).toBeNull();
    expect(await seenCount(feedId)).toBe(0);
    expect(await usedBytes()).toBe(beforeDelete - seenBytes);
  });

  it("片付けのあとで購読し直すと、最初の取得が基準を作り直し、間に載った記事も取り込まない", async () => {
    const world = createWorld();
    const { user, feedId } = await abandonedFeed(world);
    world.advance(30 * DAY);
    await cleanUp(world);
    expect(await seenCount(feedId)).toBe(0);
    // 購読がない間に新しい記事が載った
    const all = [...urls(world.origin, "/inside/", 2, 100), ...urls(world.origin, "/inside/", 3)];
    world.urlset("/sitemap.xml", entries(all));

    expect(await subscribed(world, user.token)).toBe(feedId);
    await fetchAndDrain(world, feedId);

    expect(await queueRows(feedId)).toEqual([]);
    expect(await articleRows(feedId)).toEqual([]);
    expect(await seenGuids(feedId)).toEqual(guidsOf(all));
    expect((await feedRow(feedId)).sitemap_baseline_at).toBe(world.now().getTime());
  });

  it("基準の印を消したあと、見た記録を消す前に購読し直されたら、見た記録を消さない。次の取得が基準を作り直す", async () => {
    const world = createWorld();
    const { user, feedId } = await abandonedFeed(world);
    world.advance(30 * DAY);
    world.before(/delete from sitemap_seen/, async () => {
      expect(await subscribed(world, user.token)).toBe(feedId);
    });

    await cleanUp(world);

    expect((await feedRow(feedId)).sitemap_baseline_at).toBeNull();
    expect(await seenCount(feedId)).toBe(3);

    await fetchOnce(world, feedId);
    expect((await feedRow(feedId)).sitemap_baseline_at).toBe(world.now().getTime());
    expect(await queueRows(feedId)).toEqual([]);
  });

  it("基準の印を消したあとで落ちても、次の片付けが見た記録を消す", async () => {
    const world = createWorld();
    const { feedId } = await abandonedFeed(world);
    world.advance(30 * DAY);
    world.before(/delete from sitemap_seen/, async () => {
      throw new Error("落ちた");
    });

    await expect(cleanUp(world)).rejects.toThrow();
    expect((await feedRow(feedId)).sitemap_baseline_at).toBeNull();
    expect(await seenCount(feedId)).toBe(3);

    await cleanUp(world);
    expect(await seenCount(feedId)).toBe(0);
  });

  it(
    "見た記録が多くても、1 回の片付けで消すのは文の行の数×文の数まで。残りは次の回に消す",
    async () => {
      const world = createWorld();
      world.platform.configValues = {
        ...world.platform.configValues,
        cleanUpRowsPerStatementCount: 100,
      };
      // 1 回に消せるのは 100 行×20 文＝2,000 行
      const { feedId } = await abandonedFeed(world, 2500);
      world.advance(30 * DAY);

      await cleanUp(world);
      expect(await seenCount(feedId)).toBe(500);

      await cleanUp(world);
      expect(await seenCount(feedId)).toBe(0);
    },
    SLOW,
  );

  it("ほかの人が購読を続けているフィードは、購読をやめた人がいても 30 日たっても消さない", async () => {
    const world = createWorld();
    const { feedId } = await abandonedFeed(world);
    const other = await createUser();
    expect(await subscribed(world, other.token)).toBe(feedId);
    world.advance(31 * DAY);

    await cleanUp(world);

    expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();
    expect(await seenCount(feedId)).toBe(3);
  });
});

/** 区切りに合う URL を old 件見た記録にしたフィード（基準を作った回のあと） */
async function baselineFeed(world: World, old: readonly string[]) {
  world.urlset("/sitemap.xml", entries(old));
  const user = await createUser();
  const feedId = await subscribed(world, user.token);
  await fetchOnce(world, feedId);
  expect(await seenCount(feedId)).toBe(old.length);
  expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();
  return { user, feedId };
}

/** 2 回続けて保留したフィード（次の回が、まだ大きく増えていれば受け入れる） */
async function heldTwice(world: World, feedId: string) {
  for (const holds of [1, 2]) {
    await fetchOnce(world, feedId);
    expect(await holdState(feedId)).toEqual({
      code: "page_layout_changed",
      holds,
      accepting: null,
    });
  }
}

describe("新しい URL が大きく増えた回（docs/decisions/page-feed-sitemaps.md の 7）", () => {
  it("見た記録が 100 件で新しい URL が 200 件（合う URL 300 件の半分以上）なら、待ちの行も見た記録も変えずに page_layout_changed にして保留の回数を 1 にし、2 回目で 2、3 回目で 200 件をすべて見た記録にして待ちの行を入れず、回数を 0 に戻す。読めなかった回は回数を変えない", async () => {
    const world = createWorld();
    const old = urls(world.origin, "/inside/", 100);
    const { feedId } = await baselineFeed(world, old);
    const fresh = urls(world.origin, "/inside/", 200, 1000);
    world.urlset("/sitemap.xml", entries([...fresh, ...old]));
    const usedBefore = await usedBytes();

    await fetchOnce(world, feedId);
    expect(await holdState(feedId)).toEqual({
      code: "page_layout_changed",
      holds: 1,
      accepting: null,
    });
    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenGuids(feedId)).toEqual(guidsOf(old));
    expect(await usedBytes()).toBe(usedBefore);

    // 読めなかった回は、保留の回数を変えない（決定の 4）
    const ok = world.files.get("/sitemap.xml");
    world.files.set("/sitemap.xml", () => new Response("not found", { status: 404 }));
    await fetchOnce(world, feedId);
    expect(await holdState(feedId)).toEqual({
      code: "sitemap_unreadable",
      holds: 1,
      accepting: null,
    });
    if (ok) world.files.set("/sitemap.xml", ok);

    await fetchOnce(world, feedId);
    expect(await holdState(feedId)).toEqual({
      code: "page_layout_changed",
      holds: 2,
      accepting: null,
    });
    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenCount(feedId)).toBe(100);

    // 3 回目：受け入れる。記事のページの仕事まで動かしても、記事は作らない
    await fetchAndDrain(world, feedId);
    expect(await holdState(feedId)).toEqual({ code: null, holds: 0, accepting: null });
    expect(await queueRows(feedId)).toEqual([]);
    expect(await articleRows(feedId)).toEqual([]);
    expect(await seenGuids(feedId)).toEqual(guidsOf([...fresh, ...old]));
    expect((await feedRow(feedId)).last_successful_fetch_at).toBe(world.now().getTime());

    // 受け入れたあとは、ふつうに新しい URL を入れる
    const [next] = urls(world.origin, "/inside/", 1, 5000);
    if (next === undefined) throw new Error("no url");
    world.urlset("/sitemap.xml", entries([next, ...fresh, ...old]));
    await fetchOnce(world, feedId);
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([next]);
  });

  it("新しい URL が 40 件で合う URL の半分以上（記事の少ないサイト）なら、保留せずにふつうに入れる", async () => {
    const world = createWorld();
    const old = urls(world.origin, "/inside/", 20);
    const { feedId } = await baselineFeed(world, old);
    const fresh = urls(world.origin, "/inside/", 40, 1000);
    world.urlset("/sitemap.xml", entries([...fresh, ...old]));

    await fetchOnce(world, feedId);

    expect(await holdState(feedId)).toEqual({ code: null, holds: 0, accepting: null });
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual(fresh);
    expect(await seenCount(feedId)).toBe(60);
  });

  it("境界：新しい URL がちょうど 50 件なら、合う URL の半分以上でも保留しない", async () => {
    const world = createWorld();
    const old = urls(world.origin, "/inside/", 10);
    const { feedId } = await baselineFeed(world, old);
    const fresh = urls(world.origin, "/inside/", 50, 1000);
    world.urlset("/sitemap.xml", entries([...fresh, ...old]));

    await fetchOnce(world, feedId);

    expect(await holdState(feedId)).toEqual({ code: null, holds: 0, accepting: null });
    expect(await queueRows(feedId)).toHaveLength(50);
  });

  it("境界：新しい URL が 50 件を超え、合う URL のちょうど半分なら保留し、半分に 1 件足りなければ保留しない", async () => {
    const half = createWorld();
    const halfOld = urls(half.origin, "/inside/", 51);
    const { feedId: halfFeed } = await baselineFeed(half, halfOld);
    half.urlset("/sitemap.xml", entries([...urls(half.origin, "/inside/", 51, 1000), ...halfOld]));
    await fetchOnce(half, halfFeed);
    expect(await holdState(halfFeed)).toEqual({
      code: "page_layout_changed",
      holds: 1,
      accepting: null,
    });
    expect(await queueRows(halfFeed)).toEqual([]);
    expect(await seenCount(halfFeed)).toBe(51);

    const under = createWorld();
    const underOld = urls(under.origin, "/inside/", 52);
    const { feedId: underFeed } = await baselineFeed(under, underOld);
    under.urlset(
      "/sitemap.xml",
      entries([...urls(under.origin, "/inside/", 51, 1000), ...underOld]),
    );
    await fetchOnce(under, underFeed);
    expect(await holdState(underFeed)).toEqual({ code: null, holds: 0, accepting: null });
    expect(await queueRows(underFeed)).toHaveLength(50);
  });

  it("保留のあとにふつうの回が来れば、回数を 0 に戻す。そのあとでまた大きく増えたら、1 回目の保留から数え直す", async () => {
    const world = createWorld();
    const old = urls(world.origin, "/inside/", 100);
    const { feedId } = await baselineFeed(world, old);
    const fresh = urls(world.origin, "/inside/", 200, 1000);
    world.urlset("/sitemap.xml", entries([...fresh, ...old]));
    await heldTwice(world, feedId);

    // 誤ったサイトマップが直り、新しい URL が 1 件だけになった
    const [one] = urls(world.origin, "/inside/", 1, 5000);
    if (one === undefined) throw new Error("no url");
    world.urlset("/sitemap.xml", entries([one, ...old]));
    await fetchOnce(world, feedId);
    expect(await holdState(feedId)).toEqual({ code: null, holds: 0, accepting: null });
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([one]);

    world.urlset("/sitemap.xml", entries([...fresh, one, ...old]));
    await fetchOnce(world, feedId);
    expect(await holdState(feedId)).toEqual({
      code: "page_layout_changed",
      holds: 1,
      accepting: null,
    });
    expect(await seenCount(feedId)).toBe(101);
  });

  it(
    "受け入れる回が見た記録を書く途中で落ちても、印が残り、次の回が受け入れを続けて古い URL を待ちの行に入れない",
    async () => {
      const world = createWorld();
      const old = urls(world.origin, "/inside/", 100);
      const { feedId } = await baselineFeed(world, old);
      const fresh = urls(world.origin, "/inside/", 1200, 1000);
      world.urlset("/sitemap.xml", entries([...fresh, ...old]));
      await heldTwice(world, feedId);

      // 1 つの文で足すのは 1,000 行まで。2 つめの文の直前で落とす
      world.before(/insert into sitemap_seen/, async () => {
        world.before(/insert into sitemap_seen/, async () => {
          throw new Error("落ちた");
        });
      });
      world.advance(HOUR);
      const startedAt = world.now().getTime();
      await expect(runJob(world.platform, { type: "fetch-feed", feedId })).rejects.toThrow();
      expect(await seenCount(feedId)).toBe(1100);
      expect(await holdState(feedId)).toEqual({
        code: "page_layout_changed",
        holds: 2,
        accepting: startedAt,
      });

      // 残りは 200 件で、合う URL 1,300 件の半分未満。印がなければふつうの回として 50 件を待ちの行に入れてしまう
      await fetchAndDrain(world, feedId);

      expect(await queueRows(feedId)).toEqual([]);
      expect(await articleRows(feedId)).toEqual([]);
      expect(await seenCount(feedId)).toBe(1300);
      expect(await holdState(feedId)).toEqual({ code: null, holds: 0, accepting: null });
    },
    SLOW,
  );

  it("受け入れる回が見た記録をすべて書いたあと、取得の記録を書く前に落ち、その間に新しい URL が出ても、次の回は受け入れを続けて待ちの行を入れず、その次の回からふつうに入れる", async () => {
    const world = createWorld();
    const old = urls(world.origin, "/inside/", 100);
    const { feedId } = await baselineFeed(world, old);
    const fresh = urls(world.origin, "/inside/", 200, 1000);
    world.urlset("/sitemap.xml", entries([...fresh, ...old]));
    await heldTwice(world, feedId);
    // 取得の記録（成功）を書く文の直前で落とす
    world.before(/update "feeds" set "last_fetched_at"/, async () => {
      throw new Error("落ちた");
    });

    world.advance(HOUR);
    const startedAt = world.now().getTime();
    await expect(runJob(world.platform, { type: "fetch-feed", feedId })).rejects.toThrow();
    expect(await seenGuids(feedId)).toEqual(guidsOf([...fresh, ...old]));
    expect(await holdState(feedId)).toEqual({
      code: "page_layout_changed",
      holds: 2,
      accepting: startedAt,
    });

    // その間に、本当に新しい URL が 3 件（1 回の上限の 50 以下）出た
    const between = urls(world.origin, "/inside/", 3, 5000);
    world.urlset("/sitemap.xml", entries([...between, ...fresh, ...old]));
    await fetchAndDrain(world, feedId);

    expect(await queueRows(feedId)).toEqual([]);
    expect(await articleRows(feedId)).toEqual([]);
    expect(await seenGuids(feedId)).toEqual(guidsOf([...between, ...fresh, ...old]));
    expect(await holdState(feedId)).toEqual({ code: null, holds: 0, accepting: null });

    // その次の回は、ふつうの回として新しい URL を待ちの行に入れる
    const [next] = urls(world.origin, "/inside/", 1, 6000);
    if (next === undefined) throw new Error("no url");
    world.urlset("/sitemap.xml", entries([next, ...between, ...fresh, ...old]));
    await fetchOnce(world, feedId);

    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([next]);
    expect(await holdState(feedId)).toEqual({ code: null, holds: 0, accepting: null });
  });

  it("受け入れる回が保存容量で見た記録を書ききれなければ、印を残して storage-full にし、空いた次の回が受け入れを続ける", async () => {
    const world = createWorld();
    const old = urls(world.origin, "/inside/", 100);
    const { feedId } = await baselineFeed(world, old);
    const fresh = urls(world.origin, "/inside/", 200, 1000);
    world.urlset("/sitemap.xml", entries([...fresh, ...old]));
    await heldTwice(world, feedId);
    // 取りにいく前の確かめは通るが、見た記録は 100 行ほどしか入らない
    const rowBytes = 128 + new TextEncoder().encode(guidOf(fresh[0] ?? "")).length;
    setStorageLimitBytes(world.platform, (await usedBytes()) + rowBytes * 100);

    world.advance(HOUR);
    const startedAt = world.now().getTime();
    await runJob(world.platform, { type: "fetch-feed", feedId });

    const written = await seenCount(feedId);
    expect(written).toBeGreaterThan(100);
    expect(written).toBeLessThan(300);
    expect(await queueRows(feedId)).toEqual([]);
    expect(await holdState(feedId)).toEqual({
      code: "page_layout_changed",
      holds: 2,
      accepting: startedAt,
    });

    world.platform.configValues = {
      ...world.platform.configValues,
      storageLimitMib: defaultConfigValues().storageLimitMib,
    };
    await fetchAndDrain(world, feedId);

    expect(await queueRows(feedId)).toEqual([]);
    expect(await articleRows(feedId)).toEqual([]);
    expect(await seenGuids(feedId)).toEqual(guidsOf([...fresh, ...old]));
    expect(await holdState(feedId)).toEqual({ code: null, holds: 0, accepting: null });
  });

  it("前の回の待ちの行を、受け入れる回の途中で記事のページの仕事が記事にしても、記事は 1 つで、受け入れた URL は待ちの行にしない", async () => {
    const world = createWorld();
    const old = urls(world.origin, "/inside/", 100);
    const { feedId } = await baselineFeed(world, old);
    // ふつうの回で 1 件を待ちの行に入れ、記事のページの仕事はまだ動かさない
    const [queued] = urls(world.origin, "/inside/", 1, 5000);
    if (queued === undefined) throw new Error("no url");
    world.article(queued, articleHtml("前の回の記事"));
    world.urlset("/sitemap.xml", entries([queued, ...old]));
    await fetchOnce(world, feedId);
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([queued]);

    const fresh = urls(world.origin, "/inside/", 200, 1000);
    world.urlset("/sitemap.xml", entries([...fresh, queued, ...old]));
    await heldTwice(world, feedId);
    // 保留した回は、前の回の待ちの行を変えない
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([queued]);
    world.before(/insert into sitemap_seen/, async () => {
      await world.drain();
    });

    await fetchAndDrain(world, feedId);

    expect(await articleRows(feedId)).toEqual([
      expect.objectContaining({ url: queued, title: "前の回の記事" }),
    ]);
    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenGuids(feedId)).toEqual(guidsOf([...fresh, queued, ...old]));
    expect(await holdState(feedId)).toEqual({ code: null, holds: 0, accepting: null });
  });
});

describe("保留の回数と受け入れている途中の印の片付け（docs/decisions/page-feed-sitemaps.md の 9）", () => {
  it("誰も購読しなくなって 30 日たつと、基準の印と同じ文で、保留の回数と受け入れている途中の印も消す。購読し直すと基準を作り直す", async () => {
    const world = createWorld();
    const old = urls(world.origin, "/inside/", 100);
    const { user, feedId } = await baselineFeed(world, old);
    const fresh = urls(world.origin, "/inside/", 200, 1000);
    world.urlset("/sitemap.xml", entries([...fresh, ...old]));
    await heldTwice(world, feedId);
    // 受け入れる回が保存容量で書ききれず、印が残った
    setStorageLimitBytes(world.platform, (await usedBytes()) + 10_000);
    await fetchOnce(world, feedId);
    expect((await holdState(feedId)).accepting).not.toBeNull();
    world.platform.configValues = {
      ...world.platform.configValues,
      storageLimitMib: defaultConfigValues().storageLimitMib,
    };
    await unsubscribed(world, user.token, feedId);

    world.advance(29 * DAY);
    await cleanUp(world);
    expect((await holdState(feedId)).holds).toBe(2);

    world.advance(DAY);
    let cleared: Awaited<ReturnType<typeof holdState>> | undefined;
    let baselineAt: number | null | undefined;
    // 基準の印を消した文のあと、見た記録を消す前に見る
    world.before(/delete from sitemap_seen/, async () => {
      cleared = await holdState(feedId);
      baselineAt = (await feedRow(feedId)).sitemap_baseline_at;
    });
    await cleanUp(world);

    expect(cleared).toEqual({ code: "page_layout_changed", holds: 0, accepting: null });
    expect(baselineAt).toBeNull();
    expect(await seenCount(feedId)).toBe(0);

    expect(await subscribed(world, user.token)).toBe(feedId);
    await fetchAndDrain(world, feedId);
    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenCount(feedId)).toBe(300);
    expect(await holdState(feedId)).toEqual({ code: null, holds: 0, accepting: null });
    expect((await feedRow(feedId)).sitemap_baseline_at).toBe(world.now().getTime());
  });

  it("保留したあとで購読がなくなれば、30 日の片付けが保留の回数を消す", async () => {
    const world = createWorld();
    const old = urls(world.origin, "/inside/", 100);
    const { user, feedId } = await baselineFeed(world, old);
    world.urlset("/sitemap.xml", entries([...urls(world.origin, "/inside/", 200, 1000), ...old]));
    await fetchOnce(world, feedId);
    expect((await holdState(feedId)).holds).toBe(1);
    await unsubscribed(world, user.token, feedId);
    world.advance(30 * DAY);

    await cleanUp(world);

    expect((await holdState(feedId)).holds).toBe(0);
    expect((await feedRow(feedId)).sitemap_baseline_at).toBeNull();
    expect(await seenCount(feedId)).toBe(0);
  });

  it("受け入れる回が印を書く直前に片付けが基準の印を消したら、その回は印を付けずに失敗し、やり直した回が基準を作り直す", async () => {
    const world = createWorld();
    const old = urls(world.origin, "/inside/", 100);
    const { user, feedId } = await baselineFeed(world, old);
    const fresh = urls(world.origin, "/inside/", 200, 1000);
    world.urlset("/sitemap.xml", entries([...fresh, ...old]));
    await heldTwice(world, feedId);
    await unsubscribed(world, user.token, feedId);
    world.advance(30 * DAY);
    world.before(/update "feeds" set "sitemap_accepting_at"/, async () => {
      await cleanUp(world);
    });

    await expect(fetchOnce(world, feedId)).rejects.toThrow();

    expect(await holdState(feedId)).toEqual({
      code: "page_layout_changed",
      holds: 0,
      accepting: null,
    });
    expect(await seenCount(feedId)).toBe(0);

    await fetchOnce(world, feedId);
    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenCount(feedId)).toBe(300);
    expect((await feedRow(feedId)).sitemap_baseline_at).toBe(world.now().getTime());
  });
});

/** そのフィードの取得の仕事の行（枠と、取り出した回数） */
async function fetchJobRows(feedId: string) {
  const { results } = await testDb
    .prepare(
      "SELECT slot, attempts FROM job_queue WHERE json_extract(job, '$.type') = 'fetch-feed' AND json_extract(job, '$.feedId') = ? ORDER BY attempts DESC",
    )
    .bind(feedId)
    .all<{ slot: string | null; attempts: number }>();
  return results;
}

describe("取得の仕事はフィードごとに同時に 1 本（docs/decisions/page-feed-sitemaps.md の 4）", () => {
  it("購読と、ほかの人の購読と、定期実行が同じフィードの取得を積んでも、未着手の仕事は 1 つだけ", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 3)));
    const a = await createUser();
    const b = await createUser();

    const first = await world.subscribe(a.token, ["/inside/"]);
    expect(first.status).toBe(201);
    const feedId = ((await first.json()) as { feed: { id: string } }).feed.id;
    expect(await fetchJobRows(feedId)).toEqual([{ slot: `sitemap-fetch:${feedId}`, attempts: 0 }]);
    // フィードは取得の時期が来ているので、ほかの人の購読も定期実行も、取得を積もうとする
    expect((await world.subscribe(b.token, ["/inside/"])).status).toBe(201);
    await runScheduled(world.platform, world.now());

    expect(await fetchJobRows(feedId)).toEqual([{ slot: `sitemap-fetch:${feedId}`, attempts: 0 }]);
    // このフィードの取得だけを動かす（定期実行は、ほかのテストのフィードの取得も積む）
    const own = (job: Job) =>
      job.type === "fetch-feed" && job.feedId === feedId
        ? runJob(world.platform, job)
        : Promise.resolve();
    while ((await world.jobs.runDue(own, 100)) > 0) {}
    expect(await fetchJobRows(feedId)).toEqual([]);
    expect(await seenCount(feedId)).toBe(3);
  });

  it("取得の仕事が動いている間に積んだ仕事は 1 つだけ待ち、動いている仕事が終わるまで取り出さない", async () => {
    const world = createWorld();
    const old = urls(world.origin, "/inside/", 3);
    const { feedId } = await baselineFeed(world, old);
    world.urlset("/sitemap.xml", entries([...urls(world.origin, "/inside/", 2, 100), ...old]));

    let entered: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running = 0;
    let most = 0;
    let runs = 0;
    // 取得の仕事だけを動かす（取得が積む記事のページの仕事は動かさない）
    const run = async (job: Job) => {
      if (job.type !== "fetch-feed") return;
      runs++;
      running++;
      most = Math.max(most, running);
      entered();
      await gate;
      try {
        await runJob(world.platform, job);
      } finally {
        running--;
      }
    };

    world.advance(HOUR);
    await world.jobs.enqueue([{ type: "fetch-feed", feedId }]);
    const firstRun = world.jobs.runDue(run, 10);
    await started;
    await world.jobs.enqueue([{ type: "fetch-feed", feedId }]);
    await world.jobs.enqueue([{ type: "fetch-feed", feedId }]);
    expect(await fetchJobRows(feedId)).toEqual([
      { slot: `sitemap-fetch:${feedId}`, attempts: 1 },
      { slot: `sitemap-fetch:${feedId}`, attempts: 0 },
    ]);
    // 着手済みの仕事があるので、未着手の仕事は取り出さない
    expect(await world.jobs.runDue(run, 10)).toBe(0);

    release();
    expect(await firstRun).toBe(1);
    expect(await fetchJobRows(feedId)).toEqual([{ slot: `sitemap-fetch:${feedId}`, attempts: 0 }]);
    await world.jobs.runDue(run, 10);
    expect(runs).toBe(2);
    expect(most).toBe(1);
    expect(await fetchJobRows(feedId)).toEqual([]);
    expect(await queueRows(feedId)).toHaveLength(2);
  });

  it("ふつうのフィードとカードの方式のフィードの取得の仕事は、枠を持たず、今までどおり重ねて積む", async () => {
    const world = createWorld();
    const now = world.now();
    const { feed: plain } = await insertFeed(world.platform.db, {
      id: crypto.randomUUID(),
      url: `${world.origin}/feed.xml`,
      now,
    });
    const { feed: cards } = await insertPageFeed(world.platform.db, {
      id: crypto.randomUUID(),
      url: `${world.origin}/blog`,
      pageKey: `${world.host}/blog`,
      title: null,
      now,
    });

    for (const feedId of [plain.id, cards.id]) {
      await world.jobs.enqueue([{ type: "fetch-feed", feedId }]);
      await world.jobs.enqueue([{ type: "fetch-feed", feedId }]);
      expect(await fetchJobRows(feedId)).toEqual([
        { slot: null, attempts: 0 },
        { slot: null, attempts: 0 },
      ]);
    }
  });
});

type Validator = { url: string; etag: string | null; lastModified: string | null };

/** 条件付き GET の記録（docs/decisions/page-feed-sitemaps.md の 8） */
type Cleared = { baseline: number | null; validators: string | null; urlCount: number | null };

/** 片付けが 1 つの文で消す、基準の印、条件付き GET の記録、今のサイトマップの件数（決定の 9） */
async function clearedState(feedId: string) {
  return testDb
    .prepare(
      "SELECT sitemap_baseline_at AS baseline, sitemap_validators AS validators, sitemap_url_count AS urlCount FROM feeds WHERE id = ?",
    )
    .bind(feedId)
    .first<Cleared>();
}

/** 今のサイトマップの件数（決定の 15）の列 */
async function urlCountOf(feedId: string) {
  const row = await testDb
    .prepare("SELECT sitemap_url_count AS n FROM feeds WHERE id = ?")
    .bind(feedId)
    .first<{ n: number | null }>();
  return row?.n ?? null;
}

async function validatorsOf(feedId: string) {
  const row = await testDb
    .prepare("SELECT sitemap_validators AS v FROM feeds WHERE id = ?")
    .bind(feedId)
    .first<{ v: string | null }>();
  return row?.v == null ? null : (JSON.parse(row.v) as Validator[]);
}

/** 取りにいったサイトマップのファイル（.xml）と、条件付きだったか。返したあとで空にする */
function takeRequests(world: World) {
  const taken = world.requests.filter((request) => request.path.endsWith(".xml"));
  world.requests.length = 0;
  return taken;
}

const conditional = (...paths: string[]) => paths.map((path) => ({ path, conditional: true }));
const unconditional = (...paths: string[]) => paths.map((path) => ({ path, conditional: false }));

/** Rust でサイトマップを読んだ回数を数える読み手 */
function countingReader() {
  const counter = { reads: 0 };
  const reader: PageFeedReader = {
    ...pageFeed,
    readSitemap(input) {
      counter.reads += 1;
      return pageFeed.readSitemap(input);
    },
  };
  return { counter, reader };
}

/**
 * robots.txt が挙げる 3 つのファイル（/a.xml、/b.xml、/c.xml。ETag と Last-Modified を付ける）に、区切りに合う
 * URL を置き、購読して基準を作ったフィード
 */
async function threeFileFeed(world: World, counts = { a: 3, b: 3, c: 3 }) {
  const lists = {
    a: urls(world.origin, "/inside/", counts.a, 1),
    b: urls(world.origin, "/inside/", counts.b, 10_001),
    c: urls(world.origin, "/inside/", counts.c, 20_001),
  };
  world.site.sitemaps = ["a", "b", "c"].map((name) => `${world.origin}/${name}.xml`);
  world.cachedUrlset("/a.xml", entries(lists.a));
  world.cachedUrlset("/b.xml", entries(lists.b));
  world.cachedUrlset("/c.xml", entries(lists.c));
  const user = await createUser();
  const feedId = await subscribed(world, user.token);
  await fetchOnce(world, feedId);
  expect((await feedRow(feedId)).sitemap_baseline_at).not.toBeNull();
  expect(takeRequests(world)).toEqual(unconditional("/a.xml", "/b.xml", "/c.xml"));
  return { user, feedId, lists };
}

describe("条件付き GET（docs/decisions/page-feed-sitemaps.md の 8）", () => {
  it("基準を作った回に、読んだファイルの URL と ETag・Last-Modified を記録する。次の回に 3 つのファイルがすべて 304 なら、中身を読まず、待ちの行も見た記録も変えずに成功にする", async () => {
    const { counter, reader } = countingReader();
    const world = createWorld({ pageFeed: reader });
    const { feedId, lists } = await threeFileFeed(world);
    const all = [...lists.a, ...lists.b, ...lists.c];
    const recorded = await validatorsOf(feedId);
    expect(recorded).toEqual(
      ["a", "b", "c"].map((name) => ({
        url: `${world.origin}/${name}.xml`,
        etag: expect.stringMatching(/^".+"$/),
        lastModified: "Tue, 01 Dec 2026 00:00:00 GMT",
      })),
    );
    const reads = counter.reads;

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual(conditional("/a.xml", "/b.xml", "/c.xml"));
    expect(counter.reads).toBe(reads);
    expect(await seenGuids(feedId)).toEqual(guidsOf(all));
    expect(await queueRows(feedId)).toEqual([]);
    expect(await feedRow(feedId)).toMatchObject({
      last_error_code: null,
      last_successful_fetch_at: world.now().getTime(),
    });
    expect(await validatorsOf(feedId)).toEqual(recorded);
  });

  it("3 つのうち 1 つだけ中身が返ると、そこで止め、3 つすべてを条件なしで読み直してから新しい URL を入れ、記録を書き換える。次の回はまた 304 で済む", async () => {
    const world = createWorld();
    const { feedId, lists } = await threeFileFeed(world);
    const before = await validatorsOf(feedId);
    const [fresh] = urls(world.origin, "/inside/", 1, 50_000);
    if (fresh === undefined) throw new Error("no url");
    world.cachedUrlset("/b.xml", entries([fresh, ...lists.b]));

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual([
      ...conditional("/a.xml", "/b.xml"),
      ...unconditional("/a.xml", "/b.xml", "/c.xml"),
    ]);
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([fresh]);
    const after = await validatorsOf(feedId);
    expect(after?.map((file) => file.url)).toEqual(before?.map((file) => file.url));
    expect(after?.[0]).toEqual(before?.[0]);
    expect(after?.[1]?.etag).not.toBe(before?.[1]?.etag);
    expect(after?.[2]).toEqual(before?.[2]);

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual(conditional("/a.xml", "/b.xml", "/c.xml"));
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([fresh]);
  });

  it("読み直すときの条件なしの要求に 304 が返ったら、読めなかったもの（sitemap_unreadable）にし、何も変えない。記録も前のまま", async () => {
    const world = createWorld();
    const { feedId, lists } = await threeFileFeed(world);
    const before = await validatorsOf(feedId);
    const seen = await seenGuids(feedId);
    const [fresh] = urls(world.origin, "/inside/", 1, 50_000);
    if (fresh === undefined) throw new Error("no url");
    world.cachedUrlset("/b.xml", entries([fresh, ...lists.b]));
    // 条件を送らなくても 304 を返す
    world.files.set("/c.xml", () => new Response(null, { status: 304 }));

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual([
      ...conditional("/a.xml", "/b.xml"),
      ...unconditional("/a.xml", "/b.xml", "/c.xml"),
    ]);
    expect((await feedRow(feedId)).last_error_code).toBe("sitemap_unreadable");
    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenGuids(feedId)).toEqual(seen);
    expect(await validatorsOf(feedId)).toEqual(before);
  });

  it("覚えたファイルが取れない（503）回は、読み直して、そこでも取れなければ今の理由のコードの失敗にし、記録を変えない", async () => {
    const world = createWorld();
    const { feedId } = await threeFileFeed(world);
    const before = await validatorsOf(feedId);
    world.files.set("/a.xml", () => new Response("busy", { status: 503 }));

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual([...conditional("/a.xml"), ...unconditional("/a.xml")]);
    expect((await feedRow(feedId)).last_error_code).toBe("http_status");
    expect(await validatorsOf(feedId)).toEqual(before);
  });

  it("1 回の上限で次の回に回した URL がある回は記録を書かず、次の回は中身を読んで残りを入れ、そこで記録を書く", async () => {
    const world = createWorld();
    const { feedId, lists } = await threeFileFeed(world, { a: 100, b: 0, c: 0 });
    const before = await validatorsOf(feedId);
    // 新しい候補が 60 件（上限 50 を超え、合う URL 160 件の半分未満）
    const fresh = urls(world.origin, "/inside/", 60, 50_000);
    world.cachedUrlset("/b.xml", entries(fresh));

    await fetchOnce(world, feedId);

    expect(await queueRows(feedId)).toHaveLength(50);
    expect(await validatorsOf(feedId)).toEqual(before);
    takeRequests(world);

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual([
      ...conditional("/a.xml", "/b.xml"),
      ...unconditional("/a.xml", "/b.xml", "/c.xml"),
    ]);
    expect(await queueRows(feedId)).toHaveLength(60);
    expect(await seenCount(feedId)).toBe(lists.a.length + 60);
    expect(await validatorsOf(feedId)).not.toEqual(before);

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual(conditional("/a.xml", "/b.xml", "/c.xml"));
  });

  it("page_layout_changed で保留した回は記録を書かず、次の回は中身を読む。全部 304 の回は保留の回数を変えない。受け入れた回に記録を書く", async () => {
    const world = createWorld();
    const { feedId } = await threeFileFeed(world, { a: 100, b: 0, c: 0 });
    const before = await validatorsOf(feedId);
    const emptyB = world.files.get("/b.xml");
    // 新しい URL が 200 件（合う URL 300 件の半分以上）
    const fresh = urls(world.origin, "/inside/", 200, 50_000);
    world.cachedUrlset("/b.xml", entries(fresh));
    const surgedB = world.files.get("/b.xml");

    await fetchOnce(world, feedId);

    expect(await holdState(feedId)).toEqual({
      code: "page_layout_changed",
      holds: 1,
      accepting: null,
    });
    expect(await validatorsOf(feedId)).toEqual(before);
    takeRequests(world);

    // サイトマップが前回最後まで読めたときに戻った。すべて 304 で、保留の回数を変えない
    if (emptyB) world.files.set("/b.xml", emptyB);
    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual(conditional("/a.xml", "/b.xml", "/c.xml"));
    expect(await holdState(feedId)).toEqual({ code: null, holds: 1, accepting: null });
    expect(await queueRows(feedId)).toEqual([]);

    // また大きく増えた。中身を読み、2 回目の保留にする
    if (surgedB) world.files.set("/b.xml", surgedB);
    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual([
      ...conditional("/a.xml", "/b.xml"),
      ...unconditional("/a.xml", "/b.xml", "/c.xml"),
    ]);
    expect(await holdState(feedId)).toEqual({
      code: "page_layout_changed",
      holds: 2,
      accepting: null,
    });
    expect(await validatorsOf(feedId)).toEqual(before);

    // 3 回目は受け入れ、記録を書く。その次は 304 で済む
    await fetchOnce(world, feedId);

    expect(await holdState(feedId)).toEqual({ code: null, holds: 0, accepting: null });
    expect(await queueRows(feedId)).toEqual([]);
    expect(await validatorsOf(feedId)).not.toEqual(before);
    takeRequests(world);

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual(conditional("/a.xml", "/b.xml", "/c.xml"));
    expect(await holdState(feedId)).toEqual({ code: null, holds: 0, accepting: null });
  });

  it("基準の印がないフィードは、条件付きで要求しない（購読して最初の取得と、基準を作る途中で落ちたあとの取得）", async () => {
    const world = createWorld();
    world.site.sitemaps = [`${world.origin}/a.xml`];
    world.cachedUrlset("/a.xml", entries(urls(world.origin, "/inside/", 3)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    // 基準を作る回の、取得の記録を書く直前で落とす
    world.before(/update "feeds" set "last_fetched_at"/, async () => {
      throw new Error("落ちた");
    });

    await expect(fetchOnce(world, feedId)).rejects.toThrow();
    expect(takeRequests(world)).toEqual(unconditional("/a.xml"));
    expect(await feedRow(feedId)).toMatchObject({ sitemap_baseline_at: null });
    expect(await validatorsOf(feedId)).toBeNull();

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual(unconditional("/a.xml"));
    expect((await feedRow(feedId)).sitemap_baseline_at).toBe(world.now().getTime());
    expect(await validatorsOf(feedId)).toHaveLength(1);
  });

  it("ETag も Last-Modified もないファイルがあれば記録を消し、次の回は条件なしで読む", async () => {
    const world = createWorld();
    const { feedId, lists } = await threeFileFeed(world);
    // /c.xml が検証子を返さなくなった（中身も変わった）
    const [fresh] = urls(world.origin, "/inside/", 1, 50_000);
    if (fresh === undefined) throw new Error("no url");
    world.urlset("/c.xml", entries([fresh, ...lists.c]));

    await fetchOnce(world, feedId);

    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([fresh]);
    expect(await validatorsOf(feedId)).toBeNull();
    takeRequests(world);

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual(unconditional("/a.xml", "/b.xml", "/c.xml"));
  });

  it("待ちの行を入れたあと、記録を書く前に落ちたら、次の取得はファイルを読み直し、待ちの行を重ねずに記録を書く", async () => {
    const world = createWorld();
    const { feedId, lists } = await threeFileFeed(world);
    const before = await validatorsOf(feedId);
    const [fresh] = urls(world.origin, "/inside/", 1, 50_000);
    if (fresh === undefined) throw new Error("no url");
    world.cachedUrlset("/b.xml", entries([fresh, ...lists.b]));
    world.before(/update "feeds" set "last_fetched_at"/, async () => {
      throw new Error("落ちた");
    });

    await expect(fetchOnce(world, feedId)).rejects.toThrow();
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([fresh]);
    expect(await validatorsOf(feedId)).toEqual(before);
    takeRequests(world);

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual([
      ...conditional("/a.xml", "/b.xml"),
      ...unconditional("/a.xml", "/b.xml", "/c.xml"),
    ]);
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([fresh]);
    expect(await feedRow(feedId)).toMatchObject({ last_error_code: null });
    expect(await validatorsOf(feedId)).not.toEqual(before);

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual(conditional("/a.xml", "/b.xml", "/c.xml"));
  });

  it("目次のあるサイトでは、目次と子を記録し、すべて 304 なら中身を読まない。子が変わったら目次から読み直す", async () => {
    const world = createWorld();
    const first = urls(world.origin, "/inside/", 2, 1);
    const second = urls(world.origin, "/inside/", 2, 100);
    world.cachedIndex("/sitemap.xml", [`${world.origin}/s1.xml`, `${world.origin}/s2.xml`]);
    world.cachedUrlset("/s1.xml", entries(first));
    world.cachedUrlset("/s2.xml", entries(second));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await fetchOnce(world, feedId);
    expect(takeRequests(world)).toEqual(unconditional("/sitemap.xml", "/s1.xml", "/s2.xml"));
    expect((await validatorsOf(feedId))?.map((file) => new URL(file.url).pathname)).toEqual([
      "/sitemap.xml",
      "/s1.xml",
      "/s2.xml",
    ]);

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual(conditional("/sitemap.xml", "/s1.xml", "/s2.xml"));
    expect(await queueRows(feedId)).toEqual([]);

    const [fresh] = urls(world.origin, "/inside/", 1, 50_000);
    if (fresh === undefined) throw new Error("no url");
    world.cachedUrlset("/s2.xml", entries([fresh, ...second]));
    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual([
      ...conditional("/sitemap.xml", "/s1.xml", "/s2.xml"),
      ...unconditional("/sitemap.xml", "/s1.xml", "/s2.xml"),
    ]);
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([fresh]);
  });

  it("2 分の上限は、条件付きで要求した時間と読み直した時間の合計で数える", async () => {
    const world = createWorld();
    const { feedId, lists } = await threeFileFeed(world);
    const before = await validatorsOf(feedId);
    const [fresh] = urls(world.origin, "/inside/", 1, 50_000);
    if (fresh === undefined) throw new Error("no url");
    world.cachedUrlset("/b.xml", entries([fresh, ...lists.b]));
    // どのファイルも、取るのに 30 秒かかる。条件付きの 2 つ（60 秒）と、読み直しの 3 つ（90 秒）で 2 分を超える
    for (const path of ["/a.xml", "/b.xml", "/c.xml"]) {
      const file = world.files.get(path);
      world.files.set(path, (headers) => {
        world.advance(30 * SECOND);
        if (!file) throw new Error("no file");
        return file(headers);
      });
    }

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual([
      ...conditional("/a.xml", "/b.xml"),
      ...unconditional("/a.xml", "/b.xml"),
    ]);
    expect((await feedRow(feedId)).last_error_code).toBe("timeout");
    expect(await queueRows(feedId)).toEqual([]);
    expect(await validatorsOf(feedId)).toEqual(before);
  });

  it("保存容量で新しい URL を待ちの行に入れられなかった回は記録を書かず、空いた次の回は中身を読み直して入れる", async () => {
    const world = createWorld();
    const { feedId, lists } = await threeFileFeed(world);
    const before = await validatorsOf(feedId);
    const [fresh] = urls(world.origin, "/inside/", 1, 50_000);
    if (fresh === undefined) throw new Error("no url");
    world.cachedUrlset("/b.xml", entries([fresh, ...lists.b]));
    // 取りにいく前の確かめ（使用量が上限に届いていない）は通るが、待ちの行 1 行は入らない
    setStorageLimitBytes(world.platform, (await usedBytes()) + 100);

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual([
      ...conditional("/a.xml", "/b.xml"),
      ...unconditional("/a.xml", "/b.xml", "/c.xml"),
    ]);
    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenGuids(feedId)).toEqual(guidsOf([...lists.a, ...lists.b, ...lists.c]));
    expect(await validatorsOf(feedId)).toEqual(before);

    world.platform.configValues = {
      ...world.platform.configValues,
      storageLimitMib: defaultConfigValues().storageLimitMib,
    };
    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual([
      ...conditional("/a.xml", "/b.xml"),
      ...unconditional("/a.xml", "/b.xml", "/c.xml"),
    ]);
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([fresh]);
    expect(await validatorsOf(feedId)).not.toEqual(before);
  });

  it("フィードの予算で新しい URL を待ちの行に入れられなかった回は記録を書かず、予算が空いた次の回に入れる", async () => {
    const world = createWorld();
    const { feedId, lists } = await threeFileFeed(world);
    const before = await validatorsOf(feedId);
    const [fresh] = urls(world.origin, "/inside/", 1, 50_000);
    if (fresh === undefined) throw new Error("no url");
    world.cachedUrlset("/b.xml", entries([fresh, ...lists.b]));
    const used = (await readFeedStorageUsage(world.platform.db, feedId))?.bytes ?? 0;
    setFeedStorageBudgetBytes(world.platform, used + 100);

    await fetchOnce(world, feedId);

    expect(await queueRows(feedId)).toEqual([]);
    expect(await validatorsOf(feedId)).toEqual(before);

    world.platform.configValues = {
      ...world.platform.configValues,
      feedStoragePercent: defaultConfigValues().feedStoragePercent,
    };
    takeRequests(world);
    await fetchOnce(world, feedId);

    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([fresh]);
    expect(await validatorsOf(feedId)).not.toEqual(before);
  });

  it("取得の記録を書く直前に、片付けが基準の印と記録を消したら、その取得は記録を書かない", async () => {
    const world = createWorld();
    const { user, feedId, lists } = await threeFileFeed(world);
    const [fresh] = urls(world.origin, "/inside/", 1, 50_000);
    if (fresh === undefined) throw new Error("no url");
    world.cachedUrlset("/b.xml", entries([fresh, ...lists.b]));
    await unsubscribed(world, user.token, feedId);
    world.advance(30 * DAY);
    let cleared: Cleared | null = null;
    world.before(/update "feeds" set "last_fetched_at"/, async () => {
      await cleanUp(world);
      cleared = await clearedState(feedId);
    });

    await fetchOnce(world, feedId, 0);

    expect(cleared).toEqual({ baseline: null, validators: null, urlCount: null });
    expect(await urlCountOf(feedId)).toBeNull();
    expect(await feedRow(feedId)).toMatchObject({
      sitemap_baseline_at: null,
      last_error_code: null,
      last_successful_fetch_at: world.now().getTime(),
    });
    expect(await validatorsOf(feedId)).toBeNull();
  });

  it("空の ETag と Last-Modified は値のないものとして扱い、両方とも空のファイルがあれば記録を消して、次の回は条件なしで読む", async () => {
    const world = createWorld();
    const lists = {
      a: urls(world.origin, "/inside/", 2, 1),
      c: urls(world.origin, "/inside/", 2, 100),
    };
    world.site.sitemaps = [`${world.origin}/a.xml`, `${world.origin}/c.xml`];
    const lastModified = "Tue, 01 Dec 2026 00:00:00 GMT";
    const serve = (body: string, headers: Record<string, string>) => () =>
      new Response(body, { headers: { "content-type": "application/xml", ...headers } });
    // ETag だけが空なら、Last-Modified で記録する
    world.files.set(
      "/a.xml",
      serve(urlset(entries(lists.a)), { etag: "", "last-modified": lastModified }),
    );
    world.cachedUrlset("/c.xml", entries(lists.c));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await fetchOnce(world, feedId);

    expect(await validatorsOf(feedId)).toEqual([
      { url: `${world.origin}/a.xml`, etag: null, lastModified },
      expect.objectContaining({ url: `${world.origin}/c.xml` }),
    ]);

    // 両方とも空になった（中身も変わった）。中身を読んで新しい URL を入れ、記録を消す
    const [fresh] = urls(world.origin, "/inside/", 1, 50_000);
    if (fresh === undefined) throw new Error("no url");
    world.files.set(
      "/a.xml",
      serve(urlset(entries([fresh, ...lists.a])), { etag: "", "last-modified": "" }),
    );
    takeRequests(world);
    await fetchOnce(world, feedId);

    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([fresh]);
    expect(await validatorsOf(feedId)).toBeNull();
    takeRequests(world);

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual(unconditional("/a.xml", "/c.xml"));
  });

  it("誰も購読しなくなって 30 日たつと、基準の印と同じ文で条件付き GET の記録も消す。購読し直すと、条件なしで読んで基準を作り直す", async () => {
    const world = createWorld();
    const { user, feedId } = await threeFileFeed(world);
    await unsubscribed(world, user.token, feedId);
    world.advance(30 * DAY);
    let cleared: Cleared | null = null;
    world.before(/delete from sitemap_seen/, async () => {
      cleared = await clearedState(feedId);
    });

    await cleanUp(world);

    expect(cleared).toEqual({ baseline: null, validators: null, urlCount: null });
    expect(await validatorsOf(feedId)).toBeNull();
    expect(await seenCount(feedId)).toBe(0);

    expect(await subscribed(world, user.token)).toBe(feedId);
    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual(unconditional("/a.xml", "/b.xml", "/c.xml"));
    expect(await queueRows(feedId)).toEqual([]);
    expect(await seenCount(feedId)).toBe(9);
    expect(await validatorsOf(feedId)).toHaveLength(3);
  });
});

type ListedFeed = {
  id: string;
  createdAt: string;
  sitemap: { baselineAt: string | null; urlCount: number | null; prefixes: string[] } | null;
};

/** REST API の購読の一覧（GET /feeds）で、そのフィードの 1 件を読む */
async function listed(world: World, token: string, feedId: string) {
  const res = await requestApp(world.platform, "/api/v1/feeds", { token });
  expect(res.status).toBe(200);
  const { items } = (await res.json()) as { items: ListedFeed[] };
  const item = items.find((candidate) => candidate.id === feedId);
  if (!item) throw new Error(`not listed: ${feedId}`);
  return item;
}

const iso = (ms: number) => new Date(ms).toISOString();

describe("購読の一覧で基準を返す（docs/decisions/page-feed-sitemaps.md の 15）", () => {
  it("購読した直後は基準の時刻と件数が null。最初の取得で基準ができたら、基準の印の時刻、区切りに合う URL の件数（重なり・ほかの区切りを除く）、区切りを返す", async () => {
    const world = createWorld();
    const inside = urls(world.origin, "/inside/", 3);
    world.urlset("/sitemap.xml", [
      ...entries(inside),
      { url: `${inside[0]}/?utm_source=x` },
      { url: `${world.origin}/inside/` },
      ...entries(urls(world.origin, "/news/", 2)),
    ]);
    const user = await createUser();
    // ほかの区切りに含まれる長い区切りは除いて返す
    const feedId = await subscribed(world, user.token, ["/inside/a/", "/inside/"]);

    expect((await listed(world, user.token, feedId)).sitemap).toEqual({
      baselineAt: null,
      urlCount: null,
      prefixes: ["/inside/"],
    });

    await fetchOnce(world, feedId);

    const baselineAt = (await feedRow(feedId)).sitemap_baseline_at;
    expect(baselineAt).toBe(world.now().getTime());
    expect((await listed(world, user.token, feedId)).sitemap).toEqual({
      baselineAt: iso(world.now().getTime()),
      urlCount: 3,
      prefixes: ["/inside/"],
    });
  });

  it("最初の取得が no_articles で失敗したら、基準の時刻も件数も null のまま", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", entries(urls(world.origin, "/news/", 2)));
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await fetchOnce(world, feedId);

    expect((await feedRow(feedId)).last_error_code).toBe("no_articles");
    expect((await listed(world, user.token, feedId)).sitemap).toEqual({
      baselineAt: null,
      urlCount: null,
      prefixes: ["/inside/"],
    });
  });

  it("ほかの人が先に購読して基準ができていたフィードをあとから購読すると、基準の時刻は本人の購読の時刻。購読し直すと、し直した時刻。先の人には基準の印の時刻", async () => {
    const world = createWorld();
    const { user: first, feedId } = await baselineFeed(world, urls(world.origin, "/inside/", 3));
    const baselineAt = world.now().getTime();

    world.advance(DAY);
    const second = await createUser();
    expect(await subscribed(world, second.token)).toBe(feedId);
    const joined = await listed(world, second.token, feedId);
    expect(joined.sitemap).toEqual({
      baselineAt: joined.createdAt,
      urlCount: 3,
      prefixes: ["/inside/"],
    });
    expect(Date.parse(joined.createdAt)).toBeGreaterThan(baselineAt);

    world.advance(DAY);
    await unsubscribed(world, second.token, feedId);
    world.advance(HOUR);
    expect(await subscribed(world, second.token)).toBe(feedId);
    const rejoined = await listed(world, second.token, feedId);
    expect(Date.parse(rejoined.createdAt)).toBeGreaterThan(Date.parse(joined.createdAt));
    expect(rejoined.sitemap?.baselineAt).toBe(rejoined.createdAt);

    expect((await listed(world, first.token, feedId)).sitemap?.baselineAt).toBe(iso(baselineAt));
  });

  it("ほかの人が、基準の印と同じ時刻に購読すると、基準の時刻はその時刻（購読の時刻と基準の印の時刻が等しい）", async () => {
    const world = createWorld();
    const { feedId } = await baselineFeed(world, urls(world.origin, "/inside/", 3));
    const baselineAt = world.now().getTime();
    expect((await feedRow(feedId)).sitemap_baseline_at).toBe(baselineAt);

    const second = await createUser();
    expect(await subscribed(world, second.token)).toBe(feedId);
    const joined = await listed(world, second.token, feedId);
    expect(Date.parse(joined.createdAt)).toBe(baselineAt);
    expect(joined.sitemap).toEqual({
      baselineAt: iso(baselineAt),
      urlCount: 3,
      prefixes: ["/inside/"],
    });
  });

  it("誰も購読しなくなって 30 日の片付けで記録を消したあと、購読し直すと、次の取得までは基準の時刻も件数も null。取得のあとは作り直した基準を返す", async () => {
    const world = createWorld();
    const { user, feedId } = await abandonedFeed(world);
    expect(await urlCountOf(feedId)).toBe(3);
    world.advance(30 * DAY);
    await cleanUp(world);
    expect(await urlCountOf(feedId)).toBeNull();

    expect(await subscribed(world, user.token)).toBe(feedId);
    expect((await listed(world, user.token, feedId)).sitemap).toEqual({
      baselineAt: null,
      urlCount: null,
      prefixes: ["/inside/"],
    });

    world.urlset("/sitemap.xml", entries(urls(world.origin, "/inside/", 5)));
    await fetchOnce(world, feedId);
    expect((await listed(world, user.token, feedId)).sitemap).toEqual({
      baselineAt: iso(world.now().getTime()),
      urlCount: 5,
      prefixes: ["/inside/"],
    });
  });

  it("カードの方式のフィードと、ふつうのフィードは sitemap が null", async () => {
    const cardWorld = createWorld();
    cardWorld.site.body = `<main>${[1, 2]
      .map((i) => `<article><a href="/inside/post-${i}"><h3>記事 ${i}</h3></a></article>`)
      .join("")}</main>`;
    const user = await createUser();
    const cards = await cardWorld.subscribe(user.token, undefined);
    expect(cards.status).toBe(201);
    const { feed: cardFeed } = (await cards.json()) as { feed: { id: string } };

    const feedWorld = createWorld();
    feedWorld.site.head = '<link rel="alternate" type="application/rss+xml" href="/feed.xml">';
    feedWorld.files.set(
      "/feed.xml",
      () =>
        new Response(
          `<?xml version="1.0"?><rss version="2.0"><channel><title>フィード</title><item><title>a</title><link>${feedWorld.origin}/a</link></item></channel></rss>`,
          { headers: { "content-type": "application/rss+xml" } },
        ),
    );
    const plain = await feedWorld.subscribe(user.token, undefined);
    expect(plain.status).toBe(201);
    const { feed: plainFeed } = (await plain.json()) as { feed: { id: string } };

    expect((await listed(cardWorld, user.token, cardFeed.id)).sitemap).toBeNull();
    expect((await listed(feedWorld, user.token, plainFeed.id)).sitemap).toBeNull();
  });

  it("サイトマップの URL が 100 件から 10 件に減ると、見た記録は 100 件のまま、次の取得のあとの件数は 10", async () => {
    const world = createWorld();
    const old = urls(world.origin, "/inside/", 100);
    const { user, feedId } = await baselineFeed(world, old);
    expect((await listed(world, user.token, feedId)).sitemap?.urlCount).toBe(100);

    world.urlset("/sitemap.xml", entries(old.slice(0, 10)));
    await fetchOnce(world, feedId);

    expect(await seenCount(feedId)).toBe(100);
    expect((await listed(world, user.token, feedId)).sitemap?.urlCount).toBe(10);
  });

  it("すべて 304 の回は、件数を書かない", async () => {
    const world = createWorld();
    const { user, feedId } = await threeFileFeed(world);
    expect(await urlCountOf(feedId)).toBe(9);
    // 304 の回が件数を書き直さないことを見分けるため、件数だけを変えておく
    await testDb.prepare("UPDATE feeds SET sitemap_url_count = 4 WHERE id = ?").bind(feedId).run();

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual(conditional("/a.xml", "/b.xml", "/c.xml"));
    expect((await listed(world, user.token, feedId)).sitemap?.urlCount).toBe(4);
  });

  it("件数のない基準（件数を持つ前に基準を作ったフィード）は、次の取得で条件付きで要求せずに最後まで読み、件数を書く。その次は 304 で済む", async () => {
    const world = createWorld();
    const { user, feedId } = await threeFileFeed(world);
    await testDb
      .prepare("UPDATE feeds SET sitemap_url_count = NULL WHERE id = ?")
      .bind(feedId)
      .run();
    expect((await listed(world, user.token, feedId)).sitemap?.urlCount).toBeNull();

    await fetchOnce(world, feedId);

    expect(takeRequests(world)).toEqual(unconditional("/a.xml", "/b.xml", "/c.xml"));
    expect(await queueRows(feedId)).toEqual([]);
    expect((await listed(world, user.token, feedId)).sitemap?.urlCount).toBe(9);

    await fetchOnce(world, feedId);
    expect(takeRequests(world)).toEqual(conditional("/a.xml", "/b.xml", "/c.xml"));
  });

  it("大きく増えて保留した回と、1 回の上限で残りを次の回に回した回は件数を変えず、受け入れた回に書く", async () => {
    const world = createWorld();
    const old = urls(world.origin, "/inside/", 100);
    const { user, feedId } = await baselineFeed(world, old);
    const count = async () => (await listed(world, user.token, feedId)).sitemap?.urlCount;

    // 新しい URL が 200 件（合う URL 300 件の半分以上）：2 回保留し、3 回目で受け入れる
    const surged = urls(world.origin, "/inside/", 200, 1000);
    world.urlset("/sitemap.xml", entries([...surged, ...old]));
    await heldTwice(world, feedId);
    expect(await count()).toBe(100);
    await fetchOnce(world, feedId);
    expect(await holdState(feedId)).toEqual({ code: null, holds: 0, accepting: null });
    expect(await count()).toBe(300);

    // 新しい URL が 60 件（上限 50 を超え、合う URL 360 件の半分未満）：50 件を入れ、件数は変えない
    const fresh = urls(world.origin, "/inside/", 60, 5000);
    world.urlset("/sitemap.xml", entries([...fresh, ...surged, ...old]));
    await fetchOnce(world, feedId);
    expect(await queueRows(feedId)).toHaveLength(50);
    expect(await count()).toBe(300);

    // 残りの 10 件を入れた回に書く
    await fetchOnce(world, feedId);
    expect(await queueRows(feedId)).toHaveLength(60);
    expect(await count()).toBe(360);
  });

  it("同じ一覧のページで区切りの違うフィードは、それぞれの区切りに合う件数を返す", async () => {
    const world = createWorld();
    world.urlset("/sitemap.xml", [
      ...entries(urls(world.origin, "/inside/", 3)),
      ...entries(urls(world.origin, "/news/", 5)),
    ]);
    const user = await createUser();
    const inside = await subscribed(world, user.token, ["/inside/"]);
    const news = await subscribed(world, user.token, ["/news/"]);
    expect(inside).not.toBe(news);

    await fetchOnce(world, inside);
    await fetchOnce(world, news);

    expect((await listed(world, user.token, inside)).sitemap).toMatchObject({
      urlCount: 3,
      prefixes: ["/inside/"],
    });
    expect((await listed(world, user.token, news)).sitemap).toMatchObject({
      urlCount: 5,
      prefixes: ["/news/"],
    });
  });
});
