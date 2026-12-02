import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insertPageArticleCandidates } from "../../src/db/page-article-queue";
import { readStorageUsage } from "../../src/db/storage";
import { runJob } from "../../src/jobs";
import type { Job } from "../../src/jobs/job";
import { runScheduled } from "../../src/jobs/schedule";
import type { ConfigValues } from "../../src/platform/config-values";
import { createSqliteJobQueue } from "../../src/platform/node/job-queue";
import {
  createPageContentExtractor,
  createPageFeedReader,
  loadNativeModule,
} from "../../src/platform/node/native";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import { normalizeSourceUrl } from "../../src/translation/source-url";
import { NATIVE_MODULE, testDb } from "../db";
import { TEST_USER } from "../fixtures/user";
import {
  clockedDatabase,
  createSessionHeaders,
  createTestPlatform,
  createUser,
  fakeFetch,
  requestApp,
  setStorageLimitBytes,
  subscribeFeed,
} from "../helpers";
import { createDevice, createPushService } from "../push-service";

/*
 * 記事の一覧のページから作るフィード（docs/decisions/page-feeds.md の 1〜8、page-feed-discovery.md の 1、2、5、
 * 7、10〜12）。購読は REST API、一覧のページの取得と記事のページの仕事は仕事の表（本番と同じ SQLite の表）から
 * 動かす。カードを見つける処理と本文を抜く処理は本物（Rust）。DB の時計は止めて、テストが進める。
 *
 * 同じホストへの取得の順番（fetcher/host-gate.ts）は、前の取得から 1 秒空ける。Date だけを差し替えて止め、
 * 仕事を動かす前に進めて、待たずに済ませる。記事のページは、記事ごとに別のホストに置く。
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

type Card = { url: string; title: string; date?: string };

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

function listHtml(cards: readonly Card[], title: string, head = "") {
  const items = cards
    .map(
      (card) =>
        `<article class="post"><a href="${escapeHtml(card.url)}"><h3>${escapeHtml(card.title)}</h3></a>${
          card.date ? `<time datetime="${card.date}">${card.date}</time>` : ""
        }</article>`,
    )
    .join("");
  return `<!doctype html><html><head><title>${escapeHtml(title)}</title>${head}</head><body><main>${items}</main></body></html>`;
}

/** 記事のページ。body を false にすると、本文の見つからないページ */
function articleHtml(page: {
  title?: string;
  ogTitle?: string;
  description?: string;
  published?: string;
  body?: boolean;
}) {
  const paragraphs = Array.from(
    { length: 8 },
    (_, i) =>
      `<p>これは記事の本文の段落 ${i} です。本文だと判断できるように、ある程度の長さの文章を、いくつかの段落に分けて書いておきます。</p>`,
  ).join("");
  return [
    "<!doctype html><html><head>",
    page.title ? `<title>${escapeHtml(page.title)}</title>` : "",
    page.ogTitle ? `<meta property="og:title" content="${escapeHtml(page.ogTitle)}">` : "",
    page.description ? `<meta name="description" content="${escapeHtml(page.description)}">` : "",
    page.published
      ? `<script type="application/ld+json">${JSON.stringify({
          "@context": "https://schema.org",
          "@type": "BlogPosting",
          datePublished: page.published,
        })}</script>`
      : "",
    "</head><body>",
    page.body === false
      ? "<div>準備中</div>"
      : `<nav>メニュー</nav><article><h1>見出し</h1>${paragraphs}</article>`,
    "</body></html>",
  ].join("");
}

const html = (body: string) =>
  new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });

const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><title>サイトのフィード</title>
  <link>https://blog.example/</link><item><title>a</title><link>https://blog.example/a</link></item>
</channel></rss>`;

/** 待ちの行 1 行が保存容量に数える大きさ（トリガーと同じ見積もり。docs/decisions/retention.md の 2） */
function rowBytes(row: { url: string; guid: string; title: string | null }) {
  const bytes = (text: string | null) => new TextEncoder().encode(text ?? "").length;
  return 256 + bytes(row.url) + bytes(row.guid) + bytes(row.title);
}

async function usedBytes() {
  return (
    (await testDb.prepare("SELECT bytes FROM storage_usage WHERE id = 1").first<number>("bytes")) ??
    0
  );
}

beforeEach(async () => {
  // 仕事の表と待ちの行はテストファイルの中で共有される。前のテストの仕事を動かさない
  await testDb.prepare("DELETE FROM job_queue").run();
  await testDb.prepare("DELETE FROM page_article_queue").run();
  // 保存容量を差し替えたテストのあとも、上限を既定に戻しておく
  await testDb.prepare("UPDATE storage_usage SET limit_bytes = 10737418240 WHERE id = 1").run();
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** 同じホストへの取得の間隔（1 秒）を過ぎたことにする */
function passHostInterval() {
  vi.setSystemTime(Date.now() + 2 * SECOND);
}

/**
 * 時計、一覧のページと記事のページの配信元、仕事の表をそろえる。一覧のページは https://<ホスト>/blog に置き、
 * 中身（カード、名前、ETag）はテストが書き換える
 */
function createWorld(
  options: { configValues?: Partial<ConfigValues>; push?: boolean; admin?: boolean } = {},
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
  const list = {
    cards: [] as Card[],
    title: "ブログ | Example",
    etag: null as string | null,
    /** <head> に足す要素（フィードの <link> など） */
    head: "",
  };
  const pages = new Map<string, () => Response | Promise<Response>>();
  const service = createPushService();
  /** 取りにいった URL と、送った If-None-Match */
  const fetched: { url: string; ifNoneMatch: string | null }[] = [];
  const fake = fakeFetch(async (url, init) => {
    if (service.has(url)) return service.receive(url, init);
    const ifNoneMatch = new Headers(init?.headers).get("if-none-match");
    fetched.push({ url: url.href, ifNoneMatch });
    if (url.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /");
    if (url.hostname === host && /^\/blog\/?$/.test(url.pathname)) {
      const headers = new Headers({ "content-type": "text/html; charset=utf-8" });
      if (list.etag !== null) {
        headers.set("etag", list.etag);
        if (ifNoneMatch === list.etag) return new Response(null, { status: 304, headers });
      }
      return new Response(listHtml(list.cards, list.title, list.head), { headers });
    }
    const page = pages.get(url.href);
    return page ? page() : new Response("not found", { status: 404 });
  });
  const jobs = createSqliteJobQueue(db, { now });
  const base = createTestPlatform().platform;
  const { platform } = createTestPlatform({
    db,
    jobs,
    fetch: fake.fetch,
    now,
    pageFeed,
    pageContent,
    configValues: { ...defaultConfigValues(), ...options.configValues },
    ...(options.push && {
      push: { subject: "mailto:admin@example.com", readerOrigin: "https://reader.example.com" },
    }),
    ...(options.admin && { auth: { ...base.auth, adminEmails: new Set([TEST_USER.email]) } }),
  });
  /** 動かした仕事の種類 */
  const ran: Job["type"][] = [];
  const run = (job: Job) => {
    ran.push(job.type);
    return RUN_JOBS.has(job.type) ? runJob(platform, job) : Promise.resolve();
  };

  /** 時期の来た仕事を、なくなるまで動かす */
  const drain = async () => {
    passHostInterval();
    for (let round = 0; round < 100; round++) {
      if ((await jobs.runDue(run, 10)) === 0) return;
    }
    throw new Error("jobs kept coming");
  };

  let articleCount = 0;
  return {
    clock,
    platform,
    jobs,
    service,
    list,
    pages,
    fetched,
    ran,
    run,
    drain,
    listUrl: `https://${host}/blog`,
    host,
    now,
    advance(ms: number) {
      clock.ms += ms;
    },
    /** match に当たる文を実行する直前に、一度だけ run を動かす */
    before(match: RegExp, run: () => Promise<void>) {
      hook = { match, run };
    },
    /** 記事のページを別のホストに置き、その URL を返す */
    article(page: Parameters<typeof articleHtml>[0] | (() => Response | Promise<Response>) = {}) {
      articleCount += 1;
      const url = `https://${crypto.randomUUID()}.example.com/posts/${articleCount}`;
      pages.set(url, typeof page === "function" ? page : () => html(articleHtml(page)));
      return url;
    },
    /** 記事のページを取りにいった回数 */
    fetchCount(url: string) {
      return fetched.filter((call) => call.url === url).length;
    },
    /** 一覧のページの URL を REST API で購読する */
    async subscribe(token: string, url = `https://${host}/blog`) {
      return requestApp(platform, "/api/v1/feeds", { method: "POST", json: { url }, token });
    },
    /** 定期実行（裏の区切り）を、今の時刻の直前の区切りで動かす */
    async schedule() {
      const slot = platform.configValues.backgroundIntervalMinutes * MINUTE;
      await runScheduled(platform, new Date(Math.floor(clock.ms / slot) * slot));
    },
  };
}

type World = ReturnType<typeof createWorld>;

/** REST API で購読し、フィードの ID を返す。購読が積んだ最初の取得の仕事は、動かさない */
async function subscribed(world: World, token: string) {
  const res = await world.subscribe(token);
  expect(res.status).toBe(201);
  const { feed } = (await res.json()) as { feed: { id: string } };
  return feed.id;
}

/** 購読が積んだ取得の仕事を消す（待ちの行を直接入れるテストが、一覧の取得と混ぜないため） */
async function dropJobs() {
  await testDb.prepare("DELETE FROM job_queue").run();
}

/** 待ちの行を直接入れる（一覧のページを読む取得と同じ文で入れる） */
async function addCandidates(
  world: World,
  feedId: string,
  rows: readonly { url: string; title?: string | null; listedAt?: Date | null }[],
  foundAt = world.now(),
) {
  await insertPageArticleCandidates(world.platform.db, {
    feedId,
    articles: rows.map((row) => ({
      guid: normalizeSourceUrl(row.url) ?? row.url,
      url: row.url,
      title: row.title ?? null,
      listedAt: row.listedAt ?? null,
    })),
    foundAt,
    previousSuccessAt: null,
    limit: 1000,
  });
}

/** フィードを取得する仕事を積んで動かす（定期実行が積むのと同じ仕事） */
async function fetchList(world: World, feedId: string) {
  await world.jobs.enqueue([{ type: "fetch-feed", feedId }]);
  await world.drain();
}

/** フィードの記事のページの仕事を積んで動かす */
async function runPageArticles(world: World, feedId: string) {
  await world.jobs.enqueue([{ type: "fetch-page-articles", feedId }], { unlessWaiting: true });
  await world.drain();
}

type QueueRow = {
  id: string;
  guid: string;
  url: string;
  title: string | null;
  attempts: number;
  next_attempt_at: number;
  given_up_at: number | null;
  previous_success_at: number | null;
};

async function queueRows(feedId: string) {
  const { results } = await testDb
    .prepare("SELECT * FROM page_article_queue WHERE feed_id = ? ORDER BY rowid")
    .bind(feedId)
    .all<QueueRow>();
  return results;
}

type ArticleRow = {
  id: string;
  guid: string;
  url: string;
  title: string;
  summary: string | null;
  published_at: number;
  published_time_known: number;
};

async function articleRows(feedId: string) {
  const { results } = await testDb
    .prepare("SELECT * FROM articles WHERE feed_id = ? ORDER BY published_at DESC")
    .bind(feedId)
    .all<ArticleRow>();
  return results;
}

async function articleByUrl(feedId: string, url: string) {
  return (await articleRows(feedId)).find((row) => row.url === url);
}

async function pageContentStatus(articleId: string) {
  return testDb
    .prepare("SELECT status FROM page_contents WHERE article_id = ?")
    .bind(articleId)
    .first<string>("status");
}

async function queuedJobs(type: Job["type"], feedId: string) {
  const { results } = await testDb
    .prepare(
      "SELECT attempts FROM job_queue WHERE json_extract(job, '$.type') = ? AND json_extract(job, '$.feedId') = ?",
    )
    .bind(type, feedId)
    .all<{ attempts: number }>();
  return results;
}

async function inbox(world: World, token: string) {
  const res = await requestApp(world.platform, "/api/v1/articles?limit=100", { token });
  expect(res.status).toBe(200);
  return ((await res.json()) as { items: { id: string; title: string; url: string }[] }).items;
}

const iso = (ms: number) => new Date(ms).toISOString();

describe("購読（docs/decisions/page-feed-discovery.md の 1、12）", () => {
  it("フィードのないサイトの一覧のページを購読すると、201 で一覧のページのフィードになり、取得の仕事を積む。末尾の / や計測用のパラメータを変えた URL でも同じフィードを共有する", async () => {
    const world = createWorld();
    world.list.cards = [
      { url: world.article(), title: "一つめの記事" },
      { url: world.article(), title: "二つめの記事" },
    ];
    const a = await createUser();
    const b = await createUser();

    const first = await world.subscribe(a.token);
    expect(first.status).toBe(201);
    const { feed } = (await first.json()) as { feed: { id: string; url: string; title: string } };
    expect(feed).toMatchObject({ url: world.listUrl, title: "ブログ | Example" });
    expect(await queuedJobs("fetch-feed", feed.id)).toHaveLength(1);

    passHostInterval();
    const second = await world.subscribe(
      b.token,
      `https://${world.host.toUpperCase()}/blog/?utm_source=newsletter`,
    );
    expect(second.status).toBe(201);
    expect(((await second.json()) as { feed: { id: string } }).feed.id).toBe(feed.id);
    const feeds = await testDb
      .prepare("SELECT count(*) AS n FROM feeds WHERE page_key = ?")
      .bind(world.listUrl)
      .first<number>("n");
    expect(feeds).toBe(1);
  });

  it("一覧のページのフィードがあるサイトが、あとで <link rel=alternate> のフィードを出すと、次に購読する人はふつうのフィードに入る", async () => {
    const world = createWorld();
    world.list.cards = [{ url: world.article(), title: "記事" }];
    const a = await createUser();
    const b = await createUser();
    const pageFeedId = await subscribed(world, a.token);

    world.list.head = '<link rel="alternate" type="application/rss+xml" href="/feed.xml">';
    world.pages.set(`https://${world.host}/feed.xml`, () => new Response(RSS));
    passHostInterval();
    const res = await world.subscribe(b.token);

    expect(res.status).toBe(201);
    const { feed } = (await res.json()) as { feed: { id: string; url: string; title: string } };
    expect(feed.id).not.toBe(pageFeedId);
    expect(feed).toMatchObject({
      url: `https://${world.host}/feed.xml`,
      title: "サイトのフィード",
    });
    const pageKey = await testDb
      .prepare("SELECT page_key FROM feeds WHERE id = ?")
      .bind(feed.id)
      .first("page_key");
    expect(pageKey).toBeNull();
  });

  it("カードが 0 件のページは購読せず 422（no_articles）", async () => {
    const world = createWorld();
    const user = await createUser();

    const res = await world.subscribe(user.token);

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "no_articles" } });
    const feeds = await testDb
      .prepare("SELECT count(*) AS n FROM feeds WHERE url = ?")
      .bind(world.listUrl)
      .first<number>("n");
    expect(feeds).toBe(0);
  });

  it("OPML の書き出しに、一覧のページのフィードは出ない", async () => {
    const world = createWorld();
    world.list.cards = [{ url: world.article(), title: "記事" }];
    const user = await createUser();
    await subscribed(world, user.token);
    const normal = await subscribeFeed(world.platform, { userId: user.id });

    const res = await requestApp(world.platform, "/api/v1/opml", { token: user.token });

    expect(res.status).toBe(200);
    const xml = await res.text();
    expect(xml).toContain(normal.url);
    expect(xml).not.toContain(world.host);
  });
});

describe("一覧のページの取得（docs/decisions/page-feed-discovery.md の 5、10）", () => {
  it("記事も待ちの行もない URL を上から 50 件まで待ちの行にし、記事のページの仕事を 1 つ積む。60 件見えた回は条件付き GET の記録を進めず、次の取得で残りの 10 件を入れて記録を進める", async () => {
    const world = createWorld();
    const cards = Array.from({ length: 60 }, (_, i) => ({
      url: world.article(),
      title: `記事 ${i}`,
    }));
    world.list.cards = cards;
    world.list.etag = '"v1"';
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();

    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });

    expect((await queueRows(feedId)).map((row) => row.url)).toEqual(
      cards.slice(0, 50).map((card) => card.url),
    );
    expect(await queuedJobs("fetch-page-articles", feedId)).toHaveLength(1);
    const etag = () =>
      testDb.prepare("SELECT etag FROM feeds WHERE id = ?").bind(feedId).first<string>("etag");
    expect(await etag()).toBeNull();

    world.advance(HOUR);
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });

    expect((await queueRows(feedId)).map((row) => row.url)).toEqual(cards.map((card) => card.url));
    // 未着手の仕事があるので、積み増さない
    expect(await queuedJobs("fetch-page-articles", feedId)).toHaveLength(1);
    expect(await etag()).toBe('"v1"');

    world.advance(HOUR);
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    const lists = world.fetched.filter((call) => call.url === world.listUrl);
    expect(lists.at(-1)?.ifNoneMatch).toBe('"v1"');
    expect(await queueRows(feedId)).toHaveLength(60);
  });

  it("カードが 0 件になった回は no_articles の失敗にし、待ちの行と ETag を変えない", async () => {
    const world = createWorld();
    world.list.cards = [{ url: world.article(), title: "記事" }];
    world.list.etag = '"v1"';
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    const rows = await queueRows(feedId);

    world.list.cards = [];
    world.list.etag = '"v2"';
    world.advance(HOUR);
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });

    expect(await queueRows(feedId)).toEqual(rows);
    const feed = await testDb
      .prepare("SELECT etag, last_error_code AS code FROM feeds WHERE id = ?")
      .bind(feedId)
      .first<{ etag: string; code: string }>();
    expect(feed).toEqual({ etag: '"v1"', code: "no_articles" });
    const res = await requestApp(world.platform, "/api/v1/feeds", { token: user.token });
    const { items } = (await res.json()) as {
      items: { id: string; status: string; lastErrorCode: string }[];
    };
    expect(items.find((f) => f.id === feedId)).toMatchObject({
      status: "failing",
      lastErrorCode: "no_articles",
    });
  });

  it("一覧のページが robots.txt で許されていなければ、robots_disallowed の失敗にする", async () => {
    const world = createWorld();
    world.list.cards = [{ url: world.article(), title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    const allowed = world.platform.fetch;
    world.platform.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === world.host && url.pathname === "/robots.txt") {
        return new Response("User-agent: *\nDisallow: /");
      }
      return allowed(input, init);
    };
    // robots.txt の結果はプロセスのメモリに 24 時間置くので、別の時刻として読み直させる
    world.advance(2 * DAY);
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });

    const code = await testDb
      .prepare("SELECT last_error_code AS code FROM feeds WHERE id = ?")
      .bind(feedId)
      .first<string>("code");
    expect(code).toBe("robots_disallowed");
    expect(await queueRows(feedId)).toEqual([]);
  });

  it("1 つのフィードの待ちの行が 1,000 行あると、新しい行を入れない（999 行なら 1 行だけ入れる）", async () => {
    const world = createWorld();
    world.list.cards = [
      { url: world.article(), title: "新しい記事 1" },
      { url: world.article(), title: "新しい記事 2" },
    ];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await addCandidates(
      world,
      feedId,
      Array.from({ length: 999 }, (_, i) => ({ url: `https://old.example.com/posts/${i}` })),
    );

    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    expect(await queueRows(feedId)).toHaveLength(1000);
    expect((await queueRows(feedId)).at(-1)?.url).toBe(world.list.cards[0]?.url);

    world.advance(HOUR);
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    expect(await queueRows(feedId)).toHaveLength(1000);
  });

  it("2,048 文字の URL は入れ、2,049 文字の URL は入れない", async () => {
    const world = createWorld();
    const origin = `https://${crypto.randomUUID()}.example.com/`;
    const long = (length: number) => origin + "a".repeat(length - origin.length);
    const fits = long(2048);
    const tooLong = long(2049);
    world.pages.set(fits, () => html(articleHtml({})));
    world.list.cards = [
      { url: tooLong, title: "長すぎる URL の記事" },
      { url: fits, title: "ちょうどの URL の記事" },
    ];
    world.list.etag = '"v1"';
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();

    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });

    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([fits]);
    // 長すぎて入れない URL は、入れられなかった新しい URL に数えない
    expect(
      await testDb.prepare("SELECT etag FROM feeds WHERE id = ?").bind(feedId).first("etag"),
    ).toBe('"v1"');
  });

  it("正規化して同じになる URL のうち、先に出た長すぎる URL に引きずられず、あとの入れられる URL を入れる", async () => {
    const world = createWorld();
    const short = world.article({});
    const longer = `${short}?utm_source=${"a".repeat(2100)}`;
    world.list.cards = [
      { url: longer, title: "長い URL の記事" },
      { url: short, title: "短い URL の記事" },
    ];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();

    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });

    expect(await queueRows(feedId)).toMatchObject([{ url: short, title: "短い URL の記事" }]);
  });

  it("検証子を送っていない回の 304 は、変わっていないとはみなさず取得の失敗にする", async () => {
    const world = createWorld();
    world.list.cards = [{ url: world.article(), title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    const original = world.platform.fetch;
    world.platform.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.href === world.listUrl) return new Response(null, { status: 304 });
      return original(input, init);
    };

    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });

    const feed = await testDb
      .prepare(
        "SELECT last_error_code AS code, last_successful_fetch_at AS success FROM feeds WHERE id = ?",
      )
      .bind(feedId)
      .first<{ code: string; success: number | null }>();
    expect(feed).toEqual({ code: "http_status", success: null });
  });

  it("使用量が上限の下でも、行を足すと上限を超えるなら行を入れない", async () => {
    const world = createWorld();
    world.list.cards = [{ url: world.article(), title: "記事" }];
    world.list.etag = '"v1"';
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    // 一度ふつうに取得して、ETag と待ちの行を記録する（記事のページの仕事は動かさない）
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    await dropJobs();
    const rows = await queueRows(feedId);
    expect(rows).toHaveLength(1);
    const etag = () =>
      testDb.prepare("SELECT etag FROM feeds WHERE id = ?").bind(feedId).first("etag");
    expect(await etag()).toBe('"v1"');

    world.list.cards = [{ url: world.article(), title: "新しい記事" }, ...world.list.cards];
    world.list.etag = '"v2"';
    // 取りにいく前の確かめ（使用量が上限に届いていない）は通るが、1 行（256 バイト＋URL と見出し）は入らない
    setStorageLimitBytes(world.platform, (await usedBytes()) + 100);
    const before = await usedBytes();
    const listFetches = () => world.fetched.filter((call) => call.url === world.listUrl).length;
    const fetchesBefore = listFetches();

    world.advance(HOUR);
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });

    expect(listFetches()).toBe(fetchesBefore + 1);
    expect(await queueRows(feedId)).toEqual(rows);
    expect(await usedBytes()).toBe(before);
    // 入れられなかった URL があるので、条件付き GET の記録を進めない
    expect(await etag()).toBe('"v1"');
  });

  it("待ちの行を入れると使用量が増え、記事にして消す・片付けで消す・フィードと一緒に消えると、増えた分だけ戻る", async () => {
    const world = createWorld();
    const done = world.article({});
    const missing = world.article(() => new Response("gone", { status: 404 }));
    const kept = world.article({});
    world.list.cards = [
      { url: done, title: "記事にする記事" },
      { url: kept, title: "フィードと消える記事" },
    ];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await addCandidates(world, feedId, [{ url: missing }]);
    const missingRow = (await queueRows(feedId))[0];
    if (!missingRow) throw new Error("no row");

    // 取得の仕事が行を入れる
    let beforeInsert = 0;
    world.before(/insert into page_article_queue/, async () => {
      beforeInsert = await usedBytes();
    });
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    const inserted = (await queueRows(feedId)).filter((row) => row.id !== missingRow.id);
    expect(inserted.map((row) => row.url)).toEqual([done, kept]);
    expect(await usedBytes()).toBe(
      beforeInsert + inserted.reduce((sum, row) => sum + rowBytes(row), 0),
    );

    // 記事のページの仕事が、記事にした行を消す（消したあとは使用量に数える書き込みをしない）
    const doneRow = inserted[0];
    if (!doneRow) throw new Error("no row");
    let beforeDelete = 0;
    world.before(/delete from page_article_queue where id/, async () => {
      beforeDelete = await usedBytes();
    });
    await testDb
      .prepare("UPDATE page_article_queue SET next_attempt_at = ? WHERE feed_id = ? AND id != ?")
      .bind(world.now().getTime() + DAY, feedId, doneRow.id)
      .run();
    await runPageArticles(world, feedId);
    expect(await articleByUrl(feedId, done)).toBeDefined();
    expect(await usedBytes()).toBe(beforeDelete - rowBytes(doneRow));

    // 諦めた行を、30 日たってから片付けが消す（片付けの最後の文）
    await testDb
      .prepare("UPDATE page_article_queue SET next_attempt_at = ? WHERE id = ?")
      .bind(world.now().getTime(), missingRow.id)
      .run();
    await runPageArticles(world, feedId);
    expect(
      (await queueRows(feedId)).find((row) => row.id === missingRow.id)?.given_up_at,
    ).not.toBeNull();
    world.advance(30 * DAY + 1);
    let beforeCleanUp = 0;
    world.before(/delete from page_article_queue\s+where rowid/, async () => {
      beforeCleanUp = await usedBytes();
    });
    await runJob(world.platform, { type: "clean-up" });
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual([kept]);
    expect(await usedBytes()).toBe(beforeCleanUp - rowBytes(missingRow));

    // フィードが消えると、連鎖で消える（本番にフィードの行を消す道はまだないので、直接消す）
    const keptRow = (await queueRows(feedId))[0];
    if (!keptRow) throw new Error("no row");
    await testDb.prepare("DELETE FROM user_articles WHERE feed_id = ?").bind(feedId).run();
    await testDb.prepare("DELETE FROM articles WHERE feed_id = ?").bind(feedId).run();
    await testDb.prepare("DELETE FROM subscriptions WHERE feed_id = ?").bind(feedId).run();
    await testDb.prepare("DELETE FROM bells WHERE subscription_id IS NULL").run();
    const beforeFeed = await usedBytes();
    await testDb.prepare("DELETE FROM feeds WHERE id = ?").bind(feedId).run();
    expect(await queueRows(feedId)).toEqual([]);
    expect(await usedBytes()).toBe(beforeFeed - rowBytes(keptRow));
  });

  it("保存容量が上限に届いているときは、一覧のページを読まず、行を入れない", async () => {
    const world = createWorld();
    world.list.cards = [{ url: world.article(), title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    setStorageLimitBytes(world.platform, (await readStorageUsage(world.platform.db)).bytes);
    const before = world.fetched.length;

    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });

    expect(await queueRows(feedId)).toEqual([]);
    expect(world.fetched.length).toBe(before);
  });
});

describe("記事のページの仕事（docs/decisions/page-feeds.md の 2〜7）", () => {
  it("行を記事にして購読している人の受信箱に配り、行を消す。抜いた結果の行を書き、extract-page を積まない", async () => {
    const world = createWorld();
    const long = "とても長い要約".repeat(100);
    const foundAt = world.now().getTime();
    const pageDated = world.article({
      ogTitle: "記事のページの og:title | Example",
      description: long,
      published: iso(foundAt - DAY),
    });
    const listDated = world.article({ title: "<title> | Example" });
    const futurePage = world.article({ published: iso(foundAt + DAY) });
    const futureList = world.article({});
    const noBody = world.article({ body: false, description: "短い要約" });
    world.list.cards = [
      { url: pageDated, title: "一覧の見出し 1", date: "2026-11-01" },
      { url: listDated, title: "一覧の見出し 2", date: iso(foundAt - 2 * DAY).slice(0, 10) },
      { url: futurePage, title: "一覧の見出し 3" },
      { url: futureList, title: "一覧の見出し 4", date: iso(foundAt + 2 * DAY).slice(0, 10) },
      { url: noBody, title: "一覧の見出し 5" },
    ];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await world.drain();

    const articles = await articleRows(feedId);
    expect(articles).toHaveLength(5);
    // タイトルは一覧の見出しを先に使う。要約は <meta name="description"> を 500 文字で切る
    expect(await articleByUrl(feedId, pageDated)).toMatchObject({
      guid: normalizeSourceUrl(pageDated),
      title: "一覧の見出し 1",
      summary: `${long.slice(0, 499)}…`,
      published_at: foundAt - DAY,
      published_time_known: 1,
    });
    // 記事のページに日時がなければ一覧の日付（その日の 0 時）。印は付けない
    const listDay = Date.parse(`${iso(foundAt - 2 * DAY).slice(0, 10)}T00:00:00Z`);
    expect(await articleByUrl(feedId, listDated)).toMatchObject({
      published_at: listDay,
      published_time_known: 0,
      summary: null,
    });
    // 見つけた時刻より 1 日以上あとの日時は使わず、見つけた時刻にする
    expect(await articleByUrl(feedId, futurePage)).toMatchObject({
      published_at: foundAt,
      published_time_known: 0,
    });
    expect(await articleByUrl(feedId, futureList)).toMatchObject({
      published_at: foundAt,
      published_time_known: 0,
    });
    // 本文が抜けないページも記事にし、抜けなかったと記録する
    const failed = await articleByUrl(feedId, noBody);
    expect(failed).toMatchObject({ title: "一覧の見出し 5", summary: "短い要約" });
    expect(await pageContentStatus(failed?.id ?? "")).toBe("failed");
    for (const url of [pageDated, listDated, futurePage, futureList]) {
      expect(await pageContentStatus((await articleByUrl(feedId, url))?.id ?? ""), url).toBe(
        "extracted",
      );
    }
    expect(world.ran).not.toContain("extract-page");
    // ふつうの記事と同じく、言語の判定と解析と検索の索引を積む
    expect(world.ran).toContain("detect-article-languages");
    expect(world.ran).toContain("analyze-articles");
    expect(world.ran).toContain("index-article-search");
    expect(await queueRows(feedId)).toEqual([]);
    expect((await inbox(world, user.token)).map((item) => item.url).sort()).toEqual(
      [pageDated, listDated, futurePage, futureList, noBody].sort(),
    );
    // 記事のページは 1 回だけ取る（抜く仕事で取り直さない）
    expect(world.fetchCount(pageDated)).toBe(1);
  });

  it("一覧の見出しがなければ og:title、なければ <title> を使い、どれもなければ記事にせず諦める", async () => {
    const world = createWorld();
    world.list.cards = [{ url: world.article(), title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    const longTitle = "長いタイトル".repeat(100);
    const og = world.article({ ogTitle: longTitle, title: "<title> の名前" });
    const title = world.article({ title: "<title> の名前" });
    const none = world.article({});
    await addCandidates(world, feedId, [{ url: og }, { url: title }, { url: none }]);

    await runPageArticles(world, feedId);

    expect((await articleByUrl(feedId, og))?.title).toBe(`${longTitle.slice(0, 499)}…`);
    expect((await articleByUrl(feedId, title))?.title).toBe("<title> の名前");
    expect(await articleByUrl(feedId, none)).toBeUndefined();
    const [row] = await queueRows(feedId);
    expect(row).toMatchObject({ url: none, given_up_at: world.now().getTime() });
  });

  it("503 が返る記事のページは、10 分・1 時間・6 時間・24 時間あとに試し、5 回目で諦めて見出しと一覧の日付で記事にする", async () => {
    const world = createWorld();
    const url = world.article(() => new Response("busy", { status: 503 }));
    world.list.cards = [{ url, title: "一覧の見出し", date: "2026-11-20" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await world.drain();
    const t0 = world.now().getTime();
    expect(world.fetchCount(url)).toBe(1);
    expect(await queueRows(feedId)).toMatchObject([
      { attempts: 1, next_attempt_at: t0 + 10 * MINUTE, given_up_at: null },
    ]);

    // 次に試す時刻の前は取りにいかない
    world.advance(10 * MINUTE - SECOND);
    await runPageArticles(world, feedId);
    expect(world.fetchCount(url)).toBe(1);

    const waits = [10 * MINUTE, HOUR, 6 * HOUR, DAY];
    let at = t0;
    for (const [index, wait] of waits.entries()) {
      at += wait;
      world.clock.ms = at;
      await world.schedule();
      await world.drain();
      expect(world.fetchCount(url)).toBe(index + 2);
      if (index < 3) {
        expect(await queueRows(feedId)).toMatchObject([
          { attempts: index + 2, next_attempt_at: at + (waits[index + 1] ?? 0) },
        ]);
      }
    }

    expect(await queueRows(feedId)).toEqual([]);
    const article = await articleByUrl(feedId, url);
    expect(article).toMatchObject({
      title: "一覧の見出し",
      published_at: Date.parse("2026-11-20T00:00:00Z"),
      published_time_known: 0,
    });
    expect(await pageContentStatus(article?.id ?? "")).toBe("failed");
    expect((await inbox(world, user.token)).map((item) => item.url)).toEqual([url]);
  });

  it("404 はすぐ諦める。見出しのない行は諦めた時刻を書いて残し、30 日たつと片付けで消える。それまでは同じ URL を入れない", async () => {
    const world = createWorld();
    const headed = world.article(() => new Response("gone", { status: 404 }));
    const bare = world.article(() => new Response("gone", { status: 404 }));
    world.list.cards = [{ url: headed, title: "見出しのある記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await addCandidates(world, feedId, [{ url: bare }]);
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    await world.drain();

    expect(world.fetchCount(headed)).toBe(1);
    const article = await articleByUrl(feedId, headed);
    expect(article).toMatchObject({ title: "見出しのある記事", published_time_known: 0 });
    expect(await pageContentStatus(article?.id ?? "")).toBe("failed");
    const givenUpAt = world.now().getTime();
    expect(await queueRows(feedId)).toMatchObject([
      { url: bare, attempts: 1, given_up_at: givenUpAt },
    ]);

    // 一覧に同じ URL が出ても、諦めた行があるうちは入れない
    world.list.cards = [
      { url: headed, title: "見出しのある記事" },
      { url: bare, title: "見出しが付いた記事" },
    ];
    world.advance(HOUR);
    await fetchList(world, feedId);
    expect(await queueRows(feedId)).toMatchObject([{ url: bare, given_up_at: givenUpAt }]);
    expect(world.fetchCount(bare)).toBe(1);

    world.clock.ms = givenUpAt + 30 * DAY;
    await runJob(world.platform, { type: "clean-up" });
    expect(await queueRows(feedId)).toHaveLength(1);
    world.clock.ms = givenUpAt + 30 * DAY + 1;
    await runJob(world.platform, { type: "clean-up" });
    expect(await queueRows(feedId)).toEqual([]);

    // 消えたあとにまだ一覧にあれば、もう一度試す
    await dropJobs();
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    expect(await queueRows(feedId)).toMatchObject([
      { url: bare, title: "見出しが付いた記事", attempts: 0, given_up_at: null },
    ]);
  });

  it.each([
    [10, 0],
    [11, 1],
  ])(
    "進めてよい行が %i 件のフィードでは、1 つの仕事が 10 件を進め、続きの仕事を %i つ積む",
    async (count, continued) => {
      const world = createWorld();
      world.list.cards = [{ url: world.article(), title: "記事" }];
      const user = await createUser();
      const feedId = await subscribed(world, user.token);
      await dropJobs();
      const urls = Array.from({ length: count }, (_, i) => world.article({ title: `記事 ${i}` }));
      await addCandidates(
        world,
        feedId,
        urls.map((url) => ({ url })),
      );

      passHostInterval();
      await runJob(world.platform, { type: "fetch-page-articles", feedId });

      expect(await articleRows(feedId)).toHaveLength(10);
      expect(await queueRows(feedId)).toHaveLength(count - 10);
      expect(await queuedJobs("fetch-page-articles", feedId)).toHaveLength(continued);
    },
  );

  it("購読している人がいなくなったフィードの行は、仕事が取りにいかずに消す", async () => {
    const world = createWorld();
    const url = world.article({});
    world.list.cards = [{ url, title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    expect(await queueRows(feedId)).toHaveLength(1);

    const res = await requestApp(world.platform, `/api/v1/feeds/${feedId}`, {
      method: "DELETE",
      token: user.token,
    });
    expect(res.status).toBe(204);
    await world.drain();

    expect(await queueRows(feedId)).toEqual([]);
    expect(world.fetchCount(url)).toBe(0);
    expect(await articleRows(feedId)).toEqual([]);
  });
});

describe("途中で失敗する", () => {
  it("記事を入れたあとで落ちた行は、次に試す時刻によらず続きから進め、受信箱に重ねて配らない。抜いた結果の行がなければ extract-page を積む", async () => {
    const world = createWorld();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const url = world.article({});
    world.list.cards = [{ url, title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    world.before(/insert into page_contents/, async () => {
      throw new Error("crashed after inserting the article");
    });

    await world.drain();
    const article = await articleByUrl(feedId, url);
    expect(article).toBeDefined();
    expect(await pageContentStatus(article?.id ?? "")).toBeNull();
    const t0 = world.now().getTime();
    expect(await queueRows(feedId)).toMatchObject([
      { attempts: 1, next_attempt_at: t0 + 10 * MINUTE },
    ]);

    // ジョブの表のやり直し（1 分あと）。次に試す時刻（10 分あと）を待たずに続きから進める
    world.advance(2 * MINUTE);
    await world.drain();

    expect(world.ran.filter((type) => type === "extract-page")).toHaveLength(1);
    expect(await pageContentStatus(article?.id ?? "")).toBe("extracted");
    expect(await queueRows(feedId)).toEqual([]);
    expect((await inbox(world, user.token)).map((item) => item.id)).toEqual([article?.id]);
  });

  it("受信箱に配ったあと、行を消す前に落ちても、続きで重ねて配らず、抜き直さない", async () => {
    const world = createWorld();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const url = world.article({});
    world.list.cards = [{ url, title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    world.before(/delete from page_article_queue where id/, async () => {
      throw new Error("crashed before deleting the row");
    });

    await world.drain();
    expect(await queueRows(feedId)).toHaveLength(1);
    world.advance(2 * MINUTE);
    await world.drain();

    const article = await articleByUrl(feedId, url);
    expect(await queueRows(feedId)).toEqual([]);
    expect(world.ran).not.toContain("extract-page");
    expect(world.fetchCount(url)).toBe(1);
    const delivered = await testDb
      .prepare("SELECT count(*) AS n FROM user_articles WHERE article_id = ?")
      .bind(article?.id ?? "")
      .first<number>("n");
    expect(delivered).toBe(1);
  });

  it("回数を増やしたあとで落ちた回は一時的な失敗の 1 回に数え、5 回目の途中で落ちた行は取りにいかずに諦める", async () => {
    const world = createWorld();
    vi.spyOn(console, "error").mockImplementation(() => {});
    let status = 503;
    const url = world.article(() =>
      status === 200 ? html(articleHtml({})) : new Response("busy", { status }),
    );
    world.list.cards = [{ url, title: "一覧の見出し" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    status = 200;
    world.before(/insert into "articles"/, async () => {
      throw new Error("crashed while fetching");
    });
    await world.drain();
    const t0 = world.now().getTime();
    expect(await articleRows(feedId)).toEqual([]);
    expect(await queueRows(feedId)).toMatchObject([
      { attempts: 1, next_attempt_at: t0 + 10 * MINUTE },
    ]);
    // ジョブの表のやり直しは、次に試す時刻の前なので取りにいかない
    world.advance(2 * MINUTE);
    await world.drain();
    expect(world.fetchCount(url)).toBe(1);

    // 2〜4 回目は 503。5 回目の途中で落ちる
    status = 503;
    let at = t0;
    for (const wait of [10 * MINUTE, HOUR, 6 * HOUR]) {
      at += wait;
      world.clock.ms = at;
      await runPageArticles(world, feedId);
    }
    expect(world.fetchCount(url)).toBe(4);
    status = 200;
    at += DAY;
    world.clock.ms = at;
    world.before(/insert into "articles"/, async () => {
      throw new Error("crashed while fetching");
    });
    await runPageArticles(world, feedId);
    expect(world.fetchCount(url)).toBe(5);
    expect(await queueRows(feedId)).toMatchObject([{ attempts: 5, next_attempt_at: at + DAY }]);

    world.clock.ms = at + DAY;
    await world.schedule();
    await world.drain();

    expect(world.fetchCount(url)).toBe(5);
    const article = await articleByUrl(feedId, url);
    expect(article).toMatchObject({ title: "一覧の見出し", published_at: t0 });
    expect(await pageContentStatus(article?.id ?? "")).toBe("failed");
    expect(await queueRows(feedId)).toEqual([]);
  });
});

describe("保存容量（docs/decisions/page-feeds.md の 1、5）", () => {
  it("上限に届いているときは記事のページを取りにいかず、回数を数えない", async () => {
    const world = createWorld();
    const url = world.article({});
    world.list.cards = [{ url, title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    setStorageLimitBytes(world.platform, (await readStorageUsage(world.platform.db)).bytes);

    await world.drain();

    expect(world.fetchCount(url)).toBe(0);
    expect(await queueRows(feedId)).toMatchObject([{ attempts: 0 }]);
  });

  it("記事の行が保存容量で断られたら、回数と次に試す時刻を戻し、残りの行を進めず続きの仕事も積まない", async () => {
    const world = createWorld();
    const first = world.article({});
    const second = world.article({});
    world.list.cards = [
      { url: first, title: "一つめ" },
      { url: second, title: "二つめ" },
    ];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    const before = await queueRows(feedId);
    // 取りにいく前の確かめは通るが、記事の行（2KiB の見積もりを含む）は入らない上限
    setStorageLimitBytes(world.platform, (await readStorageUsage(world.platform.db)).bytes + 1024);

    await world.drain();

    expect(world.fetchCount(first)).toBe(1);
    expect(world.fetchCount(second)).toBe(0);
    expect(await articleRows(feedId)).toEqual([]);
    expect(await queueRows(feedId)).toEqual(before);
    expect(world.ran.filter((type) => type === "fetch-page-articles")).toHaveLength(1);
    expect(await queuedJobs("fetch-page-articles", feedId)).toEqual([]);
  });
});

describe("ほかの操作と重なる", () => {
  it("同じフィードの記事のページの仕事は、同時に 1 本だけ動く", async () => {
    const world = createWorld();
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = world.article(async () => {
      await released;
      return html(articleHtml({}));
    });
    const next = world.article({ title: "次の記事" });
    world.list.cards = [{ url: slow, title: "遅い記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });

    const running = world.jobs.runDue(world.run, 10);
    await vi.waitFor(() => expect(world.fetchCount(slow)).toBe(1));
    // 動いている間に、一覧の取得が別の行を入れて仕事を積む
    await addCandidates(world, feedId, [{ url: next }]);
    await world.jobs.enqueue([{ type: "fetch-page-articles", feedId }], { unlessWaiting: true });
    expect(await queuedJobs("fetch-page-articles", feedId)).toHaveLength(2);
    expect(await world.jobs.runDue(world.run, 10)).toBe(0);
    expect(world.fetchCount(next)).toBe(0);

    release();
    await running;
    await world.drain();
    expect(world.fetchCount(next)).toBe(1);
    expect(await articleRows(feedId)).toHaveLength(2);
  });

  it("回数を増やす前に別の仕事が同じ行を進めていたら、何もせずに終える", async () => {
    const world = createWorld();
    const url = world.article({});
    world.list.cards = [{ url, title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    world.before(/set attempts = attempts \+ 1/, async () => {
      await testDb
        .prepare("UPDATE page_article_queue SET attempts = attempts + 1 WHERE feed_id = ?")
        .bind(feedId)
        .run();
    });

    await world.drain();

    expect(world.fetchCount(url)).toBe(0);
    expect(await articleRows(feedId)).toEqual([]);
    expect(await queueRows(feedId)).toMatchObject([{ attempts: 1 }]);
  });
});

describe("裏の区切りの拾い直しと積み残し（docs/decisions/page-feeds.md の 5、8）", () => {
  it("進めてよい行のあるフィードを、次に試す時刻の古い順に PAGE_ARTICLE_REPICK_PER_SCHEDULE_COUNT まで拾って仕事を積む", async () => {
    await testDb.prepare("DELETE FROM page_article_queue").run();
    const world = createWorld({ configValues: { pageArticleRepickPerScheduleCount: 2 } });
    const user = await createUser();
    const feeds: string[] = [];
    for (let i = 0; i < 4; i++) {
      world.list.cards = [{ url: world.article(), title: "記事" }];
      world.list.title = `ブログ ${i}`;
      const res = await requestApp(world.platform, "/api/v1/feeds", {
        method: "POST",
        json: { url: `${world.listUrl}?category=${i}` },
        token: user.token,
      });
      expect(res.status).toBe(201);
      feeds.push(((await res.json()) as { feed: { id: string } }).feed.id);
      passHostInterval();
    }
    await dropJobs();
    const now = world.now().getTime();
    // 3 つ目が最も古く、1 つ目、2 つ目の順。4 つ目は次に試す時刻がまだ来ていない
    await addCandidates(
      world,
      feeds[0] ?? "",
      [{ url: "https://a.example.com/1" }],
      new Date(now - 2 * MINUTE),
    );
    await addCandidates(
      world,
      feeds[1] ?? "",
      [{ url: "https://a.example.com/2" }],
      new Date(now - MINUTE),
    );
    await addCandidates(
      world,
      feeds[2] ?? "",
      [{ url: "https://a.example.com/3" }],
      new Date(now - 3 * MINUTE),
    );
    await addCandidates(
      world,
      feeds[3] ?? "",
      [{ url: "https://a.example.com/4" }],
      new Date(now + MINUTE),
    );
    const { platform, enqueued } = createTestPlatform({
      db: world.platform.db,
      now: world.now,
      configValues: world.platform.configValues,
    });

    const slot = platform.configValues.backgroundIntervalMinutes * MINUTE;
    await runScheduled(platform, new Date(Math.floor(now / slot) * slot));

    expect(enqueued.filter((job) => job.type === "fetch-page-articles")).toEqual([
      { type: "fetch-page-articles", feedId: feeds[2] },
      { type: "fetch-page-articles", feedId: feeds[0] },
    ]);
  });

  it("System の今の状態で、page-article が待っている数・いちばん古い次に試す時刻・最後に進んだ時刻を返す", async () => {
    await testDb.prepare("DELETE FROM page_article_queue").run();
    await testDb.prepare("DELETE FROM backlog_progress").run();
    const world = createWorld({ admin: true });
    const url = world.article({});
    world.list.cards = [{ url, title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    const now = world.now().getTime();
    await addCandidates(
      world,
      feedId,
      [{ url: "https://b1.example.com/1" }],
      new Date(now - 5 * MINUTE),
    );
    await addCandidates(
      world,
      feedId,
      [{ url: "https://b2.example.com/2" }],
      new Date(now - 3 * MINUTE),
    );
    await addCandidates(
      world,
      feedId,
      [{ url: "https://b3.example.com/3" }],
      new Date(now + MINUTE),
    );
    const status = async () => {
      const res = await requestApp(
        createTestPlatform({
          db: world.platform.db,
          now: world.now,
          auth: world.platform.auth,
        }).platform,
        "/api/v1/admin/status",
      );
      expect(res.status).toBe(200);
      const { backlogs } = (await res.json()) as {
        backlogs: {
          name: string;
          pending: number;
          oldestPendingAt: string | null;
          lastProgressAt: string | null;
          state: string;
        }[];
      };
      return backlogs.find((row) => row.name === "page-article");
    };

    expect(await status()).toMatchObject({
      pending: 2,
      oldestPendingAt: iso(now - 5 * MINUTE),
      lastProgressAt: null,
    });

    // 404 の記事（見出しなし）を諦めると、最後に進んだ時刻が記録される
    await runPageArticles(world, feedId);
    const after = await status();
    expect(after?.pending).toBe(0);
    expect(after?.lastProgressAt).not.toBeNull();
  });
});

describe("ベル（docs/decisions/notifications.md の 8）", () => {
  it("購読して最初の取得で見つけた記事では鳴らず、2 回目以降の取得で見つけた記事が言葉に当たれば鳴る", async () => {
    const world = createWorld({ push: true });
    const recent = iso(world.now().getTime() - HOUR);
    world.list.cards = [{ url: world.article({ published: recent }), title: "Rust の古い記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    const bell = await requestApp(world.platform, "/api/v1/bells", {
      method: "POST",
      json: { words: "Rust", feedId },
      token: user.token,
    });
    expect(bell.status).toBe(201);
    const device = await createDevice();
    const endpoint = world.service.endpoint(device);
    const registered = await requestApp(world.platform, "/api/v1/push/registration", {
      method: "PUT",
      token: null,
      headers: await createSessionHeaders(user.id),
      json: { endpoint, expirationTime: null, keys: device.keys },
    });
    expect(registered.status).toBe(204);
    world.advance(SECOND);

    await world.drain();
    expect(await articleRows(feedId)).toHaveLength(1);
    expect(world.service.delivered(endpoint)).toEqual([]);

    world.advance(HOUR);
    world.list.cards = [
      {
        url: world.article({ published: iso(world.now().getTime() - MINUTE) }),
        title: "Rust の新しい記事",
      },
      ...world.list.cards,
    ];
    await fetchList(world, feedId);

    expect(await articleRows(feedId)).toHaveLength(2);
    expect(world.service.delivered(endpoint)).toHaveLength(1);
    expect(JSON.stringify(world.service.delivered(endpoint)[0]?.payload)).toContain(
      "Rust の新しい記事",
    );
  });
});

/** 正規化した URL の SHA-256 の先頭 16 バイト（16 進）。基準の集まりと保留中の集まりの 1 件 */
async function urlHash(url: string) {
  const guid = normalizeSourceUrl(url);
  if (guid === null) throw new Error(`not an article URL: ${url}`);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(guid));
  return [...new Uint8Array(digest).slice(0, 16)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** URL の並びの集まり（行に持つ形を 16 進にしたもの） */
async function urlSet(urls: readonly string[]) {
  return (await Promise.all(urls.map(urlHash))).join("");
}

type LayoutRow = {
  baseline: string | null;
  pending: string | null;
  holds: number;
  acceptedAt: number | null;
  etag: string | null;
  code: string | null;
};

/** フィードの行の、一覧の作りの判定に使う状態と取得の記録 */
async function layoutOf(feedId: string) {
  return testDb
    .prepare(
      `SELECT CASE WHEN page_baseline IS NULL THEN NULL ELSE lower(hex(page_baseline)) END AS baseline,
        CASE WHEN page_pending IS NULL THEN NULL ELSE lower(hex(page_pending)) END AS pending,
        page_hold_count AS holds, page_accepted_at AS acceptedAt, etag, last_error_code AS code
      FROM feeds WHERE id = ?`,
    )
    .bind(feedId)
    .first<LayoutRow>();
}

/** 記事のページを置いたカードを n 枚作る。記事のページの公開日時は、今の 1 分前 */
function makeCards(world: World, n: number, title: string): Card[] {
  return Array.from({ length: n }, (_, i) => ({
    url: world.article({ published: iso(world.now().getTime() - MINUTE) }),
    title: `${title} ${i + 1}`,
  }));
}

/** 時計を進めて、一覧のページを取得する仕事を 1 回動かす（記事のページの仕事は動かさない） */
async function fetchListOnce(world: World, feedId: string, after = HOUR) {
  world.advance(after);
  passHostInterval();
  await runJob(world.platform, { type: "fetch-feed", feedId });
}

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

/** 届いた通知の中身に出た記事の見出し */
function deliveredTitles(world: World, endpoint: string, titles: readonly string[]) {
  const payloads = world.service.delivered(endpoint).map((d) => JSON.stringify(d.payload));
  return titles.filter((title) => payloads.some((payload) => payload.includes(title)));
}

describe("ページの作りが変わったら確かめてから取り込む（docs/decisions/page-feed-discovery.md の 5、9、10）", () => {
  it("購読して最初の取得では見えた URL のすべてを基準の集まりにし、上限で入れなかった古い記事は、あとの回で入れてもベルで鳴らない", async () => {
    const world = createWorld({ push: true, configValues: { pageFeedNewPerFetchCount: 2 } });
    const old = makeCards(world, 4, "Rust の古い記事");
    world.list.cards = old;
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    const endpoint = await ringOn(world, user.token, user.id, feedId, "Rust");

    // 最初の取得：2 件だけ入れ、見えた 4 件すべてを基準にする
    await world.drain();
    expect(await articleRows(feedId)).toHaveLength(2);
    expect(await layoutOf(feedId)).toMatchObject({
      baseline: await urlSet(old.map((card) => card.url)),
      pending: null,
      holds: 0,
      acceptedAt: world.now().getTime(),
    });

    // 2 回目：残りの古い 2 件を入れるが、基準にあった URL なので判定しない
    world.advance(HOUR);
    await fetchList(world, feedId);
    expect(await articleRows(feedId)).toHaveLength(4);
    expect(world.service.delivered(endpoint)).toEqual([]);

    // 3 回目：新しく出た記事は判定して鳴る
    world.advance(HOUR);
    const fresh = makeCards(world, 1, "Rust の新しい記事");
    world.list.cards = [...fresh, ...old];
    await fetchList(world, feedId);
    expect(await articleRows(feedId)).toHaveLength(5);
    expect(deliveredTitles(world, endpoint, ["Rust の新しい記事 1", "Rust の古い記事"])).toEqual([
      "Rust の新しい記事 1",
    ]);
    expect(world.service.delivered(endpoint)).toHaveLength(1);
  });

  it("基準と 1 件でも重なる回はふつうに受け入れ、前の基準にない URL の行だけを判定する。上限で入れなかった新しい URL は基準に入れず、次の回に入れるときに判定して鳴る", async () => {
    const world = createWorld({ push: true, configValues: { pageFeedNewPerFetchCount: 2 } });
    const old = makeCards(world, 1, "Rust の古い記事");
    world.list.cards = old;
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    const endpoint = await ringOn(world, user.token, user.id, feedId, "Rust");
    await world.drain();

    world.advance(HOUR);
    const fresh = makeCards(world, 3, "Rust の新しい記事");
    world.list.cards = [...fresh, ...old];
    await fetchList(world, feedId);
    // 上から 2 件を入れて判定する。入れなかった 3 件目は基準に入れない
    expect(
      deliveredTitles(world, endpoint, ["Rust の新しい記事 1", "Rust の新しい記事 2"]),
    ).toEqual(["Rust の新しい記事 1", "Rust の新しい記事 2"]);
    expect((await layoutOf(feedId))?.baseline).toBe(
      await urlSet([fresh[0], fresh[1], old[0]].map((card) => card?.url ?? "")),
    );

    world.advance(HOUR);
    world.list.cards = [...fresh, ...old];
    await fetchList(world, feedId);
    expect(await articleRows(feedId)).toHaveLength(4);
    expect(world.service.delivered(endpoint)).toHaveLength(3);
    expect(deliveredTitles(world, endpoint, ["Rust の新しい記事 3"])).toEqual([
      "Rust の新しい記事 3",
    ]);
    expect((await layoutOf(feedId))?.baseline).toBe(
      await urlSet([...fresh, ...old].map((card) => card.url)),
    );
  });

  it("基準がちょうど 5 件で 1 件も重ならない回は、行を入れず page_layout_changed を記録して今回の集まりを保留中にする。次の回に元の一覧に戻れば、ふつうに受け入れて保留を消す", async () => {
    const world = createWorld();
    const original = makeCards(world, 5, "元の記事");
    world.list.cards = original;
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await fetchListOnce(world, feedId, 0);
    const acceptedAt = world.now().getTime();
    const baseline = await urlSet(original.map((card) => card.url));
    expect(await queueRows(feedId)).toHaveLength(5);

    const wrong = makeCards(world, 3, "工事中");
    world.list.cards = wrong;
    await fetchListOnce(world, feedId);

    expect(await queueRows(feedId)).toHaveLength(5);
    expect(await queuedJobs("fetch-page-articles", feedId)).toHaveLength(1);
    expect(await layoutOf(feedId)).toEqual({
      baseline,
      pending: await urlSet(wrong.map((card) => card.url)),
      holds: 1,
      acceptedAt,
      etag: null,
      code: "page_layout_changed",
    });
    const res = await requestApp(world.platform, "/api/v1/feeds", { token: user.token });
    const { items } = (await res.json()) as { items: { id: string; lastErrorCode: string }[] };
    expect(items.find((f) => f.id === feedId)?.lastErrorCode).toBe("page_layout_changed");

    // 元の一覧に、新しい記事が 1 件足されて戻る
    const fresh = makeCards(world, 1, "新しい記事");
    world.list.cards = [...fresh, ...original];
    await fetchListOnce(world, feedId);

    const rows = await queueRows(feedId);
    expect(rows.map((row) => row.url)).toEqual([...original, ...fresh].map((card) => card.url));
    // 前の基準になかった新しい記事の行だけを、ベルで判定する
    expect(rows.at(-1)?.previous_success_at).toBe(acceptedAt);
    expect(await layoutOf(feedId)).toEqual({
      baseline: await urlSet([...fresh, ...original].map((card) => card.url)),
      pending: null,
      holds: 0,
      acceptedAt: world.now().getTime(),
      etag: null,
      code: null,
    });
  });

  it("保留した回は条件付き GET の記録を進めず、元の一覧に戻って 304 が返れば、受け入れて保留を消す", async () => {
    const world = createWorld();
    const original = makeCards(world, 5, "元の記事");
    world.list.cards = original;
    world.list.etag = '"v1"';
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await fetchListOnce(world, feedId, 0);
    const baseline = await urlSet(original.map((card) => card.url));

    world.list.cards = makeCards(world, 5, "工事中");
    world.list.etag = '"v2"';
    await fetchListOnce(world, feedId);
    expect(await layoutOf(feedId)).toMatchObject({
      baseline,
      holds: 1,
      etag: '"v1"',
      code: "page_layout_changed",
    });

    world.list.cards = original;
    world.list.etag = '"v1"';
    await fetchListOnce(world, feedId);

    const lists = world.fetched.filter((call) => call.url === world.listUrl);
    expect(lists.slice(-2).map((call) => call.ifNoneMatch)).toEqual(['"v1"', '"v1"']);
    expect(await layoutOf(feedId)).toEqual({
      baseline,
      pending: null,
      holds: 0,
      acceptedAt: world.now().getTime(),
      etag: '"v1"',
      code: null,
    });
    expect(await queueRows(feedId)).toHaveLength(5);
  });

  it("基準が 4 件なら、1 件も重ならなくてもふつうに受け入れ、新しい URL の行をベルで判定する", async () => {
    const world = createWorld();
    world.list.cards = makeCards(world, 4, "元の記事");
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await fetchListOnce(world, feedId, 0);
    const acceptedAt = world.now().getTime();

    const replaced = makeCards(world, 4, "入れ替わった記事");
    world.list.cards = replaced;
    await fetchListOnce(world, feedId);

    const rows = await queueRows(feedId);
    expect(rows).toHaveLength(8);
    expect(rows.slice(4).map((row) => row.previous_success_at)).toEqual(Array(4).fill(acceptedAt));
    expect(await layoutOf(feedId)).toMatchObject({
      baseline: await urlSet(replaced.map((card) => card.url)),
      pending: null,
      holds: 0,
      code: null,
    });
  });

  it("1 件も重ならない回が 2 回続いたあとの回は、新しい一覧として受け入れてベルで判定しない（保留中の集まりと半分に満たない重なりの回は保留する）", async () => {
    const world = createWorld({ push: true });
    const original = makeCards(world, 5, "Rust の元の記事");
    world.list.cards = original;
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    const endpoint = await ringOn(world, user.token, user.id, feedId, "Rust");
    await world.drain();
    const acceptedAt = (await layoutOf(feedId))?.acceptedAt;

    // 1 回目の保留（6 件）
    const first = makeCards(world, 6, "Rust の作り替え");
    world.list.cards = first;
    await fetchListOnce(world, feedId);
    expect(await layoutOf(feedId)).toMatchObject({ holds: 1, code: "page_layout_changed" });

    // 2 回目：保留中の 6 件と 2 件だけ重なる（小さいほうの半分の 3 件に満たない）ので、また保留する
    const second = [...first.slice(0, 2), ...makeCards(world, 4, "Rust の別の作り替え")];
    world.list.cards = second;
    await fetchListOnce(world, feedId);
    expect(await layoutOf(feedId)).toMatchObject({
      pending: await urlSet(second.map((card) => card.url)),
      holds: 2,
      acceptedAt,
      code: "page_layout_changed",
    });
    expect(await queueRows(feedId)).toEqual([]);

    // 3 回目：どの集まりとも重ならないが、2 回続けて保留したので新しい一覧として受け入れる
    world.advance(HOUR);
    const third = makeCards(world, 3, "Rust の新しい一覧");
    world.list.cards = third;
    await fetchList(world, feedId);
    expect(await articleRows(feedId)).toHaveLength(8);
    expect(world.service.delivered(endpoint)).toEqual([]);
    expect(await layoutOf(feedId)).toMatchObject({
      baseline: await urlSet(third.map((card) => card.url)),
      pending: null,
      holds: 0,
      code: null,
    });

    // 受け入れた一覧のあとに出た記事は鳴る
    world.advance(HOUR);
    world.list.cards = [...makeCards(world, 1, "Rust の続き"), ...third];
    await fetchList(world, feedId);
    expect(deliveredTitles(world, endpoint, ["Rust の続き 1", "Rust の新しい一覧"])).toEqual([
      "Rust の続き 1",
    ]);
  });

  it("保留中の集まりと、小さいほうの集まりのちょうど半分重なる回は、新しい一覧として受け入れ、ベルで判定しない", async () => {
    const world = createWorld();
    world.list.cards = makeCards(world, 5, "元の記事");
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await fetchListOnce(world, feedId, 0);

    const held = makeCards(world, 6, "新しい作り");
    world.list.cards = held;
    await fetchListOnce(world, feedId);
    expect(await layoutOf(feedId)).toMatchObject({ holds: 1, code: "page_layout_changed" });

    // 6 件のうち 3 件が保留中の集まりと重なる。8 件の一覧でも、小さいほう（6 件）の半分で比べる
    const next = [...held.slice(0, 3), ...makeCards(world, 5, "新しい作りの続き")];
    world.list.cards = next;
    await fetchListOnce(world, feedId);

    const rows = (await queueRows(feedId)).slice(5);
    expect(rows.map((row) => row.url)).toEqual(next.map((card) => card.url));
    expect(rows.every((row) => row.previous_success_at === null)).toBe(true);
    expect(await layoutOf(feedId)).toMatchObject({
      baseline: await urlSet(next.map((card) => card.url)),
      pending: null,
      holds: 0,
      code: null,
    });
  });

  it("前回受け入れてからちょうど 1 日たった回は、重ならなくても新しい一覧として受け入れる（1 日に満たなければ保留する）", async () => {
    const world = createWorld();
    world.list.cards = makeCards(world, 5, "元の記事");
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await fetchListOnce(world, feedId, 0);

    world.list.cards = makeCards(world, 5, "工事中");
    await fetchListOnce(world, feedId, DAY - SECOND);
    expect(await layoutOf(feedId)).toMatchObject({ holds: 1, code: "page_layout_changed" });

    const next = makeCards(world, 5, "新しい一覧");
    world.list.cards = next;
    await fetchListOnce(world, feedId, SECOND);

    const rows = (await queueRows(feedId)).slice(5);
    expect(rows.map((row) => row.url)).toEqual(next.map((card) => card.url));
    expect(rows.every((row) => row.previous_success_at === null)).toBe(true);
    expect(await layoutOf(feedId)).toMatchObject({
      baseline: await urlSet(next.map((card) => card.url)),
      pending: null,
      holds: 0,
      acceptedAt: world.now().getTime(),
      code: null,
    });
  });

  it("カードが 0 件の回は、集まり・保留の回数・ETag・待ちの行を変えない", async () => {
    const world = createWorld();
    world.list.cards = makeCards(world, 5, "元の記事");
    world.list.etag = '"v1"';
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await fetchListOnce(world, feedId, 0);
    world.list.cards = makeCards(world, 5, "工事中");
    world.list.etag = '"v2"';
    await fetchListOnce(world, feedId);
    const before = await layoutOf(feedId);
    expect(before).toMatchObject({ holds: 1, etag: '"v1"' });
    const rows = await queueRows(feedId);

    world.list.cards = [];
    world.list.etag = '"v3"';
    await fetchListOnce(world, feedId);

    expect(await layoutOf(feedId)).toEqual({ ...before, code: "no_articles" });
    expect(await queueRows(feedId)).toEqual(rows);
  });
});

describe("ページの作りの判定の途中で失敗する・ほかの操作と重なる（docs/decisions/page-feed-discovery.md の 9、10）", () => {
  it("行を入れたあとで集まりと取得の記録を書く前に落ちても、次の取得が同じ一覧を読み直し、行を重ねて入れない", async () => {
    const world = createWorld();
    const original = makeCards(world, 5, "元の記事");
    world.list.cards = original;
    world.list.etag = '"v1"';
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await fetchListOnce(world, feedId, 0);
    const before = await layoutOf(feedId);

    const fresh = makeCards(world, 2, "新しい記事");
    world.list.cards = [...fresh, ...original];
    world.list.etag = '"v2"';
    world.before(/^update "feeds" set .*"page_baseline"/s, async () => {
      throw new Error("落ちた");
    });
    world.advance(HOUR);
    passHostInterval();
    await expect(runJob(world.platform, { type: "fetch-feed", feedId })).rejects.toThrow();
    const inserted = await queueRows(feedId);
    expect(inserted).toHaveLength(7);
    expect(await layoutOf(feedId)).toEqual(before);

    await fetchListOnce(world, feedId);

    // 条件付き GET の記録が進んでいないので、同じ一覧を読み直す
    const lists = world.fetched.filter((call) => call.url === world.listUrl);
    expect(lists.at(-1)?.ifNoneMatch).toBe('"v1"');
    expect(await queueRows(feedId)).toEqual(inserted);
    expect(await layoutOf(feedId)).toMatchObject({
      baseline: await urlSet([...fresh, ...original].map((card) => card.url)),
      etag: '"v2"',
      code: null,
    });
  });

  it("行を入れてから集まりを書くまでに、記事のページの仕事が行を記事にして消しても、その URL を基準の集まりに入れる", async () => {
    const world = createWorld();
    const original = makeCards(world, 5, "元の記事");
    world.list.cards = original;
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await fetchListOnce(world, feedId, 0);
    await testDb
      .prepare("UPDATE page_article_queue SET next_attempt_at = ? WHERE feed_id = ?")
      .bind(world.now().getTime() + DAY, feedId)
      .run();

    const fresh = makeCards(world, 1, "新しい記事");
    world.list.cards = [...fresh, ...original];
    world.before(/select c\.value as guid from json_each/, async () => {
      passHostInterval();
      await runJob(world.platform, { type: "fetch-page-articles", feedId });
    });
    await fetchListOnce(world, feedId);

    expect(await articleByUrl(feedId, fresh[0]?.url ?? "")).toBeDefined();
    expect((await queueRows(feedId)).map((row) => row.url)).toEqual(
      original.map((card) => card.url),
    );
    expect((await layoutOf(feedId))?.baseline).toBe(
      await urlSet([...fresh, ...original].map((card) => card.url)),
    );
  });
});
