import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insertArticles } from "../../src/db/articles";
import { insertPageArticleCandidates } from "../../src/db/page-article-queue";
import { readFeedStorageUsage, readStorageUsage } from "../../src/db/storage";
import { runJob } from "../../src/jobs";
import type { Job } from "../../src/jobs/job";
import { runScheduled } from "../../src/jobs/schedule";
import type { PdfTextExtractor } from "../../src/platform";
import type { ConfigValues } from "../../src/platform/config-values";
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
import { TEST_USER } from "../fixtures/user";
import {
  clockedDatabase,
  createSessionHeaders,
  createTestPlatform,
  createUser,
  fakeFetch,
  requestApp,
  setFeedStorageBudgetBytes,
  setStorageLimitBytes,
  subscribeFeed,
  useHostGateInterval,
} from "../helpers";
import { createDevice, createPushService } from "../push-service";

// 同じホストへの取得の間隔は確かめないので、1 秒を待たない（間隔は test/jobs/page-content.test.ts などで確かめる）
useHostGateInterval(0);

/*
 * 記事の一覧のページから作るフィード（docs/decisions/page-feeds.md の 1〜8、page-feed-discovery.md の 1、2、5、
 * 7、10〜12）。購読は REST API、一覧のページの取得と記事のページの仕事は仕事の表（本番と同じ SQLite の表）から
 * 動かす。カードを見つける処理と本文を抜く処理は本物（Rust）。DB の時計は止めて、テストが進める。
 *
 * 同じホストへの取得の順番（fetcher/host-gate.ts）の間隔は、このファイルでは待たない（useHostGateInterval）。
 * Date だけを差し替えて止め、仕事を動かす前にテストが進める。記事のページは、記事ごとに別のホストに置く。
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
  await testDb
    .prepare(
      "UPDATE storage_usage SET limit_bytes = 10737418240, feed_limit_bytes = 10737418240 WHERE id = 1",
    )
    .run();
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/**
 * 同じホストへの取得の間隔（本番は 1 秒）を過ぎたことにする。このファイルでは間隔を 0 にしている（useHostGateInterval）
 * ので待ちには効かない。止めた時計を進める呼び出しは、ほかの期待（記録される時刻の並び）を変えないよう残している
 */
function passHostInterval() {
  vi.setSystemTime(Date.now() + 2 * SECOND);
}

/**
 * 時計、一覧のページと記事のページの配信元、仕事の表をそろえる。一覧のページは https://<ホスト>/blog に置き、
 * 中身（カード、名前、ETag）はテストが書き換える
 */
function createWorld(
  options: {
    configValues?: Partial<ConfigValues>;
    push?: boolean;
    admin?: boolean;
    pdfText?: PdfTextExtractor;
  } = {},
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
    ...(options.pdfText && { pdfText: options.pdfText }),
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

  it("一覧のページの失敗は、一覧のページの下限から延ばした次の取得の時刻を記録する", async () => {
    // 下限を 1 日より長くし、上限もそろうことで、公開フィードの下限（上限 1 日）と見分ける（docs/decisions/page-feed-discovery.md の 8）
    const world = createWorld({ configValues: { pageFeedFetchIntervalMinutes: 2 * 24 * 60 } });
    world.list.cards = [{ url: world.article(), title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });

    world.list.cards = [];
    world.advance(2 * DAY);
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });

    const feed = await testDb
      .prepare(
        "SELECT error_count AS errors, last_error_code AS code, next_fetch_at AS next FROM feeds WHERE id = ?",
      )
      .bind(feedId)
      .first<{ errors: number; code: string; next: number }>();
    expect(feed).toEqual({
      errors: 1,
      code: "no_articles",
      next: world.now().getTime() + 2 * DAY,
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

  it("フィードの予算で行を入れられない回は、行を入れず、ETag を進めず、予算に届いたことをログに出す。ちょうどの予算なら入れる", async () => {
    const world = createWorld();
    world.list.cards = [{ url: world.article(), title: "記事" }];
    world.list.etag = '"v1"';
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    await dropJobs();
    const rows = await queueRows(feedId);
    const added = { url: world.article(), title: "新しい記事" };
    world.list.cards = [added, ...world.list.cards];
    world.list.etag = '"v2"';
    const etag = () =>
      testDb.prepare("SELECT etag FROM feeds WHERE id = ?").bind(feedId).first("etag");
    const used = (await readFeedStorageUsage(world.platform.db, feedId))?.bytes ?? 0;
    const guid = normalizeSourceUrl(added.url) ?? added.url;
    const row = rowBytes({ url: added.url, guid, title: added.title });
    // 1 バイト足りない予算。全体の上限には十分な空きがある
    setFeedStorageBudgetBytes(world.platform, used + row - 1);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      world.advance(HOUR);
      passHostInterval();
      await runJob(world.platform, { type: "fetch-feed", feedId });
      expect(warn).toHaveBeenCalledWith("feed_storage_budget_reached", {
        feedId,
        budgetBytes: used + row - 1,
        usedBytes: used,
      });
    } finally {
      warn.mockRestore();
    }
    expect(await queueRows(feedId)).toEqual(rows);
    expect(await etag()).toBe('"v1"');

    setFeedStorageBudgetBytes(world.platform, used + row);
    world.advance(HOUR);
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    expect(await queueRows(feedId)).toHaveLength(2);
    expect((await readFeedStorageUsage(world.platform.db, feedId))?.bytes).toBe(used + row);
    expect(await etag()).toBe('"v2"');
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

describe("フィードの予算（docs/decisions/retention.md の 8）", () => {
  it("記事の行がフィードの予算で断られたら、保存容量のときと同じく回数と次に試す時刻を戻し、全体の片付けは積まない", async () => {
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
    // 取りにいく前の確かめ（使用量に最小の見積もり 2KiB を足す）は通るが、記事の行（2KiB の見積もりにタイトルなどを
    // 足す）は入らない予算。全体の上限には十分な空きがある
    const usage = await readFeedStorageUsage(world.platform.db, feedId);
    setFeedStorageBudgetBytes(world.platform, (usage?.bytes ?? 0) + ARTICLE_ROW_BYTES);

    await world.drain();

    expect(world.fetchCount(first)).toBe(1);
    expect(world.fetchCount(second)).toBe(0);
    expect(await articleRows(feedId)).toEqual([]);
    expect(await queueRows(feedId)).toEqual(before);
    expect(await queuedJobs("fetch-page-articles", feedId)).toEqual([]);
    expect(world.ran.filter((type) => type === "clean-up")).toEqual([]);
  });

  it("使用量に記事の行の最小の見積もり（2KiB）を足すと予算を超えるフィードは、記事のページを取りにいかず、回数に数えず、待ちの行を遅れに数えない。ほかのフィードの一覧のページは影響を受けない", async () => {
    const world = createWorld({ admin: true });
    const first = world.article({});
    const second = world.article({});
    const third = world.article({});
    // 見出しを長くして、このフィードの使用量を、ほかのフィードの記事と本文が予算に収まる大きさにする
    world.list.cards = [
      { url: first, title: `一つめ${"あ".repeat(490)}` },
      { url: second, title: `二つめ${"い".repeat(490)}` },
      { url: third, title: `三つめ${"う".repeat(490)}` },
    ];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    // ほかのフィード（別のホストの一覧のページ）。予算は同じ値（デプロイで 1 つ）
    const other = createWorld({ admin: true });
    const otherArticle = other.article({});
    other.list.cards = [{ url: otherArticle, title: "ほかの記事" }];
    const otherFeedId = await subscribed(other, user.token);
    await dropJobs();
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    const before = await queueRows(feedId);
    const budget = (await feedUsed(world, feedId)) + ARTICLE_ROW_BYTES - 1;
    setFeedStorageBudgetBytes(world.platform, budget);
    setFeedStorageBudgetBytes(other.platform, budget);

    await world.drain();

    expect(world.fetchCount(first)).toBe(0);
    expect(world.fetchCount(second)).toBe(0);
    expect(world.fetchCount(third)).toBe(0);
    expect(await queueRows(feedId)).toEqual(before);
    expect(await queuedJobs("fetch-page-articles", feedId)).toEqual([]);
    expect(await budgetDeferred(feedId)).toBe(true);
    // 予算で後回しにした待ちの行は、待っている数にも、いちばん古い待ちの時刻にも数えない
    expect(await pageArticleBacklog(world)).toMatchObject({ pending: 0, oldestPendingAt: null });

    // ほかのフィードの一覧のページは読まれ、その待ちの行は数え、記事のページを取って記事にする
    passHostInterval();
    await runJob(other.platform, { type: "fetch-feed", feedId: otherFeedId });
    expect(await pageArticleBacklog(other)).toMatchObject({
      pending: 1,
      oldestPendingAt: iso(other.now().getTime()),
    });
    await other.drain();
    expect(other.fetchCount(otherArticle)).toBe(1);
    expect((await articleRows(otherFeedId)).map((row) => row.url)).toEqual([otherArticle]);
    expect(other.ran).not.toContain("extract-page");
    expect(await budgetDeferred(otherFeedId)).toBe(false);
    expect(await pageArticleBacklog(other)).toMatchObject({ pending: 0 });
    // 予算の手前のフィードは、そのまま
    expect(world.fetchCount(first)).toBe(0);
    expect(await queueRows(feedId)).toEqual(before);
  });

  it("最小の見積もりを足して予算ちょうどなら取りにいき、記事の行が予算で断られたら、回数を戻して後回しの印を付ける。全体の上限にも届けば遅れに数える", async () => {
    const world = createWorld({ admin: true });
    /** 記事のページを取りにいっている間に読んだ積み残し */
    const duringFetch: unknown[] = [];
    const first = world.article(async () => {
      duringFetch.push(await pageArticleBacklog(world));
      return html(articleHtml({}));
    });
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
    setFeedStorageBudgetBytes(world.platform, (await feedUsed(world, feedId)) + ARTICLE_ROW_BYTES);

    await world.drain();

    // 確かめは通って取りにいくが、記事の行（2KiB の見積もりにタイトルなどを足す）は予算で断られる
    expect(world.fetchCount(first)).toBe(1);
    expect(world.fetchCount(second)).toBe(0);
    expect(await articleRows(feedId)).toEqual([]);
    expect(await queueRows(feedId)).toEqual(before);
    expect(await budgetDeferred(feedId)).toBe(true);
    expect(await pageArticleBacklog(world)).toMatchObject({ pending: 0, oldestPendingAt: null });

    // 次の回も、予算の確かめを通って取りにいく間は印が残り、遅れに数えない。断られたら印は残る
    await runPageArticles(world, feedId);
    expect(world.fetchCount(first)).toBe(2);
    expect(duringFetch.at(-1)).toMatchObject({ pending: 0 });
    expect(await budgetDeferred(feedId)).toBe(true);
    expect(await queueRows(feedId)).toEqual(before);

    // 全体の残りが、記事の行の最小の見積もりと購読する人（1 人）の受信箱の分に足りない（上限の手前）。印があっても、
    // 全体で書けない待ちとして数える
    await testDb
      .prepare("UPDATE storage_usage SET limit_bytes = bytes + ? WHERE id = 1")
      .bind(ARTICLE_ROW_BYTES + INBOX_ROW_BYTES - 1)
      .run();
    expect(await budgetDeferred(feedId)).toBe(true);
    expect(await pageArticleBacklog(world)).toMatchObject({ pending: 2 });
    await testDb
      .prepare("UPDATE storage_usage SET limit_bytes = bytes + ? WHERE id = 1")
      .bind(ARTICLE_ROW_BYTES + INBOX_ROW_BYTES)
      .run();
    expect(await pageArticleBacklog(world)).toMatchObject({ pending: 0 });

    // 全体の上限にも届いた。全体の上限で書けない待ちは、予算でも書けなくても数える
    const used = await feedUsed(world, feedId);
    const total = await usedBytes();
    setStorageLimitBytes(world.platform, total, ((used + 1024) * 100) / total);
    await runPageArticles(world, feedId);

    expect(world.fetchCount(first)).toBe(2);
    expect(await budgetDeferred(feedId)).toBe(false);
    expect(await pageArticleBacklog(world)).toMatchObject({
      pending: 2,
      oldestPendingAt: iso(before[0]?.next_attempt_at ?? 0),
    });
  });

  it("フィードの片付けで予算が空くと、次の裏の区切りで取りにいき、後回しの印を消す", async () => {
    const world = createWorld({ admin: true });
    // 一覧から消えた古い記事（片付けで消せる）。本文を大きくして、片付けで空く分を多くする
    const old = world.article(() =>
      html(
        articleHtml({}).replace(
          "</article>",
          `${"<p>古い記事の長い本文です。片付けで空く分を多くするために繰り返します。</p>".repeat(200)}</article>`,
        ),
      ),
    );
    world.list.cards = [{ url: old, title: "古い記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await world.drain();
    expect((await articleRows(feedId)).map((row) => row.url)).toEqual([old]);

    const fresh = world.article({});
    world.list.cards = [{ url: fresh, title: "新しい記事" }];
    setFeedStorageBudgetBytes(world.platform, (await feedUsed(world, feedId)) + 1024);
    world.advance(HOUR);
    await fetchList(world, feedId);

    // 一覧の行は入るが、記事のページは取りにいかない。圧迫を検知して、そのフィードの片付けを積んだ
    expect(world.fetchCount(fresh)).toBe(0);
    expect(await queueRows(feedId)).toHaveLength(1);
    expect(await budgetDeferred(feedId)).toBe(true);
    expect(world.ran).toContain("reclaim-feed-storage");
    // 片付けの前の裏の区切りでは、まだ取りにいかない
    await world.schedule();
    await world.drain();
    expect(world.fetchCount(fresh)).toBe(0);

    await runJob(world.platform, { type: "reclaim-feed-storage", feedId });
    expect((await articleRows(feedId)).map((row) => row.url)).toEqual([]);
    expect(world.fetchCount(fresh)).toBe(0);

    await world.schedule();
    await world.drain();

    expect(world.fetchCount(fresh)).toBe(1);
    expect((await articleRows(feedId)).map((row) => row.url)).toEqual([fresh]);
    expect(await queueRows(feedId)).toEqual([]);
    expect(await budgetDeferred(feedId)).toBe(false);
  });
});

/** 記事の行の最小の見積もりと、受信箱の 1 行の見積もり（docs/decisions/retention.md の 2） */
const ARTICLE_ROW_BYTES = 2048;
const INBOX_ROW_BYTES = 512;

/** フィードの予算に数えた使用量 */
async function feedUsed(world: World, feedId: string) {
  return (await readFeedStorageUsage(world.platform.db, feedId))?.bytes ?? 0;
}

/** フィードの予算で後回しにしている印があるか */
async function budgetDeferred(feedId: string) {
  const row = await testDb
    .prepare("SELECT 1 AS x FROM page_article_budget_deferrals WHERE feed_id = ?")
    .bind(feedId)
    .first();
  return row !== null;
}

/** 今の状態の API（本番の読み方）で、page-article の積み残しを読む */
async function pageArticleBacklog(world: World) {
  const res = await requestApp(
    createTestPlatform({ db: world.platform.db, now: world.now, auth: world.platform.auth })
      .platform,
    "/api/v1/admin/status",
  );
  expect(res.status).toBe(200);
  const { backlogs } = (await res.json()) as {
    backlogs: { name: string; pending: number; oldestPendingAt: string | null }[];
  };
  return backlogs.find((row) => row.name === "page-article");
}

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

    // フィードの予算で後回しにしていて、今も予算に空きのないフィードは、拾い直しの枠を埋めないよう後に回す。予算に
    // 届いた使用量と印は、作るのに手間がかかるので直接書く
    await testDb
      .prepare("INSERT INTO page_article_budget_deferrals (feed_id) VALUES (?)")
      .bind(feeds[2] ?? "")
      .run();
    const reached = await testDb
      .prepare(
        "UPDATE feed_storage_usage SET bytes = bytes + (SELECT feed_limit_bytes FROM storage_usage WHERE id = 1) WHERE feed_id = ? RETURNING bytes",
      )
      .bind(feeds[2] ?? "")
      .first<number>("bytes");
    const repicked = async () => {
      enqueued.splice(0);
      await runScheduled(platform, new Date(Math.floor(now / slot) * slot));
      return enqueued.filter((job) => job.type === "fetch-page-articles");
    };

    expect(await repicked()).toEqual([
      { type: "fetch-page-articles", feedId: feeds[0] },
      { type: "fetch-page-articles", feedId: feeds[1] },
    ]);

    // 片付けで予算が空けば、印が残っていても後に回さない
    await testDb
      .prepare(
        "UPDATE feed_storage_usage SET bytes = bytes - (SELECT feed_limit_bytes FROM storage_usage WHERE id = 1) WHERE feed_id = ?",
      )
      .bind(feeds[2] ?? "")
      .run();
    expect(reached).toBeGreaterThan(0);
    expect(await repicked()).toEqual([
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

/** フィードの記事の「フィードに載っている」印（URL ごと。1 か 0） */
async function marksOf(feedId: string) {
  const { results } = await testDb
    .prepare("SELECT url, in_current_feed AS mark FROM articles WHERE feed_id = ?")
    .bind(feedId)
    .all<{ url: string; mark: number }>();
  return Object.fromEntries(results.map((row) => [row.url, row.mark]));
}

/** 記事の行に入っているか */
async function hasArticle(feedId: string, url: string) {
  return (await articleByUrl(feedId, url)) !== undefined;
}

/** 決めた取得の間隔と、次の取得の時刻（今からの長さ） */
async function scheduleOf(world: World, feedId: string) {
  const row = await testDb
    .prepare("SELECT fetch_interval_ms AS interval, next_fetch_at AS next FROM feeds WHERE id = ?")
    .bind(feedId)
    .first<{ interval: number | null; next: number }>();
  return { interval: row?.interval ?? null, wait: (row?.next ?? 0) - world.now().getTime() };
}

/** 記事のページを置かない URL のカードを n 枚作る（一覧の取得だけを動かすテストのため） */
function plainCards(n: number, title: string): Card[] {
  const host = `${crypto.randomUUID()}.example.com`;
  return Array.from({ length: n }, (_, i) => ({
    url: `https://${host}/posts/${i + 1}`,
    title: `${title} ${i + 1}`,
  }));
}

/** フィードの記事を直接入れる（何日も前からの記事を、取得と記事のページの仕事を繰り返さずに用意する） */
async function addArticles(
  world: World,
  feedId: string,
  rows: readonly { url: string; publishedAt: Date; timeKnown?: boolean }[],
) {
  await insertArticles(
    world.platform.db,
    rows.map((row) => ({
      id: crypto.randomUUID(),
      feedId,
      guid: normalizeSourceUrl(row.url) ?? row.url,
      url: row.url,
      title: "記事",
      summary: null,
      author: null,
      thumbnailUrl: null,
      publishedAt: row.publishedAt,
      publishedTimeKnown: row.timeKnown ?? false,
    })),
  );
}

describe("フィードに載っている印（docs/decisions/page-feed-discovery.md の 6、retention.md の 3）", () => {
  it("一覧を最後まで読めた取得で、一覧から消えた記事の印を外す。一覧に戻れば印を付け、外れた記事は片付けの対象になる", async () => {
    const world = createWorld();
    const cards = makeCards(world, 3, "記事");
    const [a, b, c] = cards.map((card) => card.url) as [string, string, string];
    world.list.cards = cards;
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await world.drain();
    expect(await marksOf(feedId)).toEqual({ [a]: 1, [b]: 1, [c]: 1 });

    // c が一覧から消える
    world.advance(HOUR);
    world.list.cards = cards.slice(0, 2);
    await fetchList(world, feedId);
    expect(await marksOf(feedId)).toEqual({ [a]: 1, [b]: 1, [c]: 0 });

    // 一覧に戻ると、印が付く
    world.advance(HOUR);
    world.list.cards = cards;
    await fetchList(world, feedId);
    expect(await marksOf(feedId)).toEqual({ [a]: 1, [b]: 1, [c]: 1 });

    // また消えたあとで、容量が圧迫すると、印の外れた c だけを片付ける（スターはどれにも付けていない）
    world.advance(HOUR);
    world.list.cards = cards.slice(0, 2);
    await fetchList(world, feedId);
    await testDb
      .prepare(
        "UPDATE storage_usage SET reclaiming = 0, eviction_batches = 0, eviction_day = -1, reclaim_token = NULL, reclaim_until = 0 WHERE id = 1",
      )
      .run();
    setStorageLimitBytes(world.platform, Math.floor((await usedBytes()) / 2));
    await runJob(world.platform, { type: "clean-up" });

    expect(await hasArticle(feedId, c)).toBe(false);
    expect(await hasArticle(feedId, a)).toBe(true);
    expect(await hasArticle(feedId, b)).toBe(true);
  });

  it("カードがちょうど 200 枚の回は、見えなくなった記事の印を外さない（199 枚の回は外す）", async () => {
    const world = createWorld();
    const cards = makeCards(world, 2, "記事");
    const [a, b] = cards.map((card) => card.url) as [string, string];
    world.list.cards = cards;
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await world.drain();
    expect(await marksOf(feedId)).toEqual({ [a]: 1, [b]: 1 });

    // a が消え、b と新しいカードで 200 枚に届く。上限に届いた回は、最後まで読めたとみなさない
    const fresh = plainCards(199, "新しい記事");
    world.list.cards = [cards[1] as Card, ...fresh];
    await fetchListOnce(world, feedId);
    expect(await queueRows(feedId)).toHaveLength(50);
    expect(await marksOf(feedId)).toEqual({ [a]: 1, [b]: 1 });

    // 199 枚なら最後まで読めたので、a の印を外す
    world.list.cards = [cards[1] as Card, ...fresh.slice(0, 198)];
    await fetchListOnce(world, feedId);
    expect(await marksOf(feedId)).toEqual({ [a]: 0, [b]: 1 });
  });

  it("カードが 0 件の回と、page_layout_changed で保留した回は、印を外さない", async () => {
    const world = createWorld();
    const cards = makeCards(world, 5, "元の記事");
    world.list.cards = cards;
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await world.drain();
    const all = Object.fromEntries(cards.map((card) => [card.url, 1]));
    expect(await marksOf(feedId)).toEqual(all);

    world.list.cards = [];
    await fetchListOnce(world, feedId);
    expect((await layoutOf(feedId))?.code).toBe("no_articles");
    expect(await marksOf(feedId)).toEqual(all);

    world.list.cards = makeCards(world, 5, "工事中");
    await fetchListOnce(world, feedId);
    expect((await layoutOf(feedId))?.code).toBe("page_layout_changed");
    expect(await marksOf(feedId)).toEqual(all);

    // 元の一覧から 1 件消えた回は、ふつうに受け入れて、消えた記事の印を外す
    world.list.cards = cards.slice(1);
    await fetchListOnce(world, feedId);
    expect((await layoutOf(feedId))?.code).toBeNull();
    expect(await marksOf(feedId)).toEqual({ ...all, [cards[0]?.url ?? ""]: 0 });
  });

  it("待ちの行から作った記事は、記事にしたときに一覧に見えていれば印が付いている。見えなくなってから記事にした行は、次に最後まで読めた取得で外れる", async () => {
    const world = createWorld();
    const [a, c] = makeCards(world, 2, "記事") as [Card, Card];
    world.list.cards = [a, c];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    // 最初の取得では待ちの行だけを入れ、記事のページの仕事は動かさない
    await fetchListOnce(world, feedId, 0);
    expect(await queueRows(feedId)).toHaveLength(2);

    // a は見えたまま、c は消え、b が出る。最後まで読めた回でも、まだ記事のない a と c には印を付け替える記事がない
    const [b] = makeCards(world, 1, "新しい記事") as [Card];
    world.list.cards = [b, a];
    await fetchListOnce(world, feedId);
    expect(await marksOf(feedId)).toEqual({});

    await runPageArticles(world, feedId);
    expect(await marksOf(feedId)).toEqual({ [a.url]: 1, [b.url]: 1, [c.url]: 1 });

    world.advance(HOUR);
    await fetchList(world, feedId);
    expect(await marksOf(feedId)).toEqual({ [a.url]: 1, [b.url]: 1, [c.url]: 0 });
  });
});

describe("フィードに載っている印を一度に多く外す（docs/decisions/page-feed-discovery.md の 6）", () => {
  it("長く載っていた記事が一度に 501 件見えなくなっても、すべての印を外す（1 つの文で外すのは 500 行まで）", async () => {
    const world = createWorld();
    const [kept] = makeCards(world, 1, "残る記事") as [Card];
    world.list.cards = [kept];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    const gone = plainCards(501, "消えた記事");
    await addArticles(
      world,
      feedId,
      [kept, ...gone].map((card) => ({ url: card.url, publishedAt: world.now() })),
    );
    let unmarkStatements = 0;
    const counted = () =>
      world.before(/^update articles set in_current_feed = 0/, async () => {
        unmarkStatements += 1;
        counted();
      });
    counted();

    await fetchListOnce(world, feedId, 0);

    const marks = await marksOf(feedId);
    expect(marks[kept.url]).toBe(1);
    expect(gone.filter((card) => marks[card.url] !== 0)).toEqual([]);
    expect(unmarkStatements).toBe(2);
  });
});

describe("フィードに載っている印の途中で失敗する・ほかの操作と重なる（docs/decisions/page-feed-discovery.md の 6、10）", () => {
  it("印を付けたあと、外す前に落ちても、次の取得が同じ一覧を読み直して、見えなくなった記事の印を外す", async () => {
    const world = createWorld();
    const cards = makeCards(world, 3, "記事");
    world.list.cards = cards;
    world.list.etag = '"v1"';
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await world.drain();
    const [a, b, c] = cards.map((card) => card.url) as [string, string, string];

    world.list.cards = cards.slice(0, 2);
    world.list.etag = '"v2"';
    world.before(/^update articles set in_current_feed = 0/, async () => {
      throw new Error("落ちた");
    });
    world.advance(HOUR);
    passHostInterval();
    await expect(runJob(world.platform, { type: "fetch-feed", feedId })).rejects.toThrow();
    // 外し損ねた印は、片付けから守られる側に残る。条件付き GET の記録も進まない
    expect(await marksOf(feedId)).toEqual({ [a]: 1, [b]: 1, [c]: 1 });
    expect((await layoutOf(feedId))?.etag).toBe('"v1"');

    await fetchListOnce(world, feedId);
    expect(world.fetched.filter((call) => call.url === world.listUrl).at(-1)?.ifNoneMatch).toBe(
      '"v1"',
    );
    expect(await marksOf(feedId)).toEqual({ [a]: 1, [b]: 1, [c]: 0 });
    expect((await layoutOf(feedId))?.etag).toBe('"v2"');
  });

  it("印を付け替える直前に、記事のページの仕事が待ちの行を記事にしても、見えている記事には印が付き、見えなくなった記事の印は外れる", async () => {
    const world = createWorld();
    const [a, c] = makeCards(world, 2, "記事") as [Card, Card];
    world.list.cards = [a, c];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await fetchListOnce(world, feedId, 0);
    expect(await queueRows(feedId)).toHaveLength(2);

    // c が消えた一覧を読む取得の、印を付ける文の直前に、記事のページの仕事が a と c を記事にする
    world.list.cards = [a];
    world.before(/^update articles set in_current_feed = 1/, async () => {
      passHostInterval();
      await runJob(world.platform, { type: "fetch-page-articles", feedId });
    });
    await fetchListOnce(world, feedId);

    expect(await queueRows(feedId)).toEqual([]);
    expect(await marksOf(feedId)).toEqual({ [a.url]: 1, [c.url]: 0 });
  });
});

describe("一覧のページのフィードの取得の間隔（docs/decisions/page-feed-discovery.md の 8、jobs.md の 7、11）", () => {
  it.each([
    { fetch: 120, page: 60, expected: 120, label: "FETCH_INTERVAL_MINUTES のほうが長い" },
    { fetch: 60, page: 60, expected: 60, label: "2 つがちょうど等しい" },
  ])(
    "$label（FETCH_INTERVAL_MINUTES=$fetch、PAGE_FEED_FETCH_INTERVAL_MINUTES=$page）なら、一覧のページのフィードの次の取得は $expected 分より早くならない。失敗して延ばす間隔も $expected 分から延ばす",
    async ({ fetch, page, expected }) => {
      const configValues = { fetchIntervalMinutes: fetch, pageFeedFetchIntervalMinutes: page };
      const world = createWorld({ configValues });
      world.list.cards = makeCards(world, 3, "記事");
      const user = await createUser();
      const feedId = await subscribed(world, user.token);
      await dropJobs();
      // 見つけたばかりの 3 件で、ペースは下限より速い
      await fetchListOnce(world, feedId, 0);
      expect(await scheduleOf(world, feedId)).toEqual({
        interval: expected * MINUTE,
        wait: expected * MINUTE,
      });

      // まだ間隔を決めていない一覧のページのフィードが失敗すると、下限の倍で延ばす
      const other = createWorld({ configValues });
      other.list.cards = makeCards(other, 1, "記事");
      const otherFeedId = await subscribed(other, user.token);
      await dropJobs();
      other.list.cards = [];
      await fetchListOnce(other, otherFeedId, 0);
      expect((await layoutOf(otherFeedId))?.code).toBe("no_articles");
      expect((await scheduleOf(other, otherFeedId)).wait).toBe(2 * expected * MINUTE);
    },
  );

  it("FETCH_INTERVAL_MINUTES=15 でも、一覧のページのフィードの次の取得は 60 分より早くならない。失敗して延ばす間隔も 60 分から延ばす。ふつうのフィードは 15 分のまま", async () => {
    const world = createWorld({ configValues: { fetchIntervalMinutes: 15 } });
    world.list.cards = makeCards(world, 3, "記事");
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    // 見つけたばかりの 3 件で、ペースは下限より速い
    await fetchListOnce(world, feedId, 0);
    expect(await scheduleOf(world, feedId)).toEqual({ interval: HOUR, wait: HOUR });

    // ふつうのフィード：数分おきに記事が出るので、下限の 15 分
    const rssUrl = `https://${crypto.randomUUID()}.example.com/feed.xml`;
    const items = [1, 2, 3]
      .map(
        (minutes) =>
          `<item><title>記事 ${minutes}</title><link>https://rss.example/${minutes}</link><pubDate>${new Date(
            world.now().getTime() - minutes * MINUTE,
          ).toUTCString()}</pubDate></item>`,
      )
      .join("");
    world.pages.set(
      rssUrl,
      () =>
        new Response(
          `<?xml version="1.0"?><rss version="2.0"><channel><title>RSS</title>${items}</channel></rss>`,
          {
            headers: { "content-type": "application/rss+xml" },
          },
        ),
    );
    const res = await world.subscribe(user.token, rssUrl);
    expect(res.status).toBe(201);
    const rssFeedId = ((await res.json()) as { feed: { id: string } }).feed.id;
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId: rssFeedId });
    expect(await scheduleOf(world, rssFeedId)).toEqual({
      interval: 15 * MINUTE,
      wait: 15 * MINUTE,
    });

    // まだ間隔を決めていない一覧のページのフィードが失敗すると、60 分の倍で延ばす（15 分なら 30 分）
    const other = createWorld({ configValues: { fetchIntervalMinutes: 15 } });
    other.list.cards = makeCards(other, 1, "記事");
    const otherFeedId = await subscribed(other, user.token);
    await dropJobs();
    other.list.cards = [];
    await fetchListOnce(other, otherFeedId, 0);
    expect((await layoutOf(otherFeedId))?.code).toBe("no_articles");
    expect((await scheduleOf(other, otherFeedId)).wait).toBe(2 * HOUR);
  });

  it("FETCH_INTERVAL_MINUTES=15 でも、枠で決める時刻は 60 分より早くならない", async () => {
    const world = createWorld({ configValues: { fetchIntervalMinutes: 15 } });
    // UTC の 06:30。28 日前まで毎日 07:00 に記事が出ていて、次の枠は 30 分あと
    world.clock.ms = Math.ceil(world.clock.ms / DAY) * DAY + 6 * HOUR + 30 * MINUTE;
    const daily = Array.from({ length: 28 }, (_, i) => ({
      url: `https://${world.host}/posts/daily-${i + 1}`,
      publishedAt: new Date(world.clock.ms - (i + 1) * DAY + 30 * MINUTE),
      timeKnown: true,
    }));
    world.list.cards = [{ url: daily[0]?.url ?? "", title: "毎朝の記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await testDb
      .prepare("UPDATE feeds SET created_at = ? WHERE id = ?")
      .bind(world.clock.ms - 40 * DAY, feedId)
      .run();
    await addArticles(world, feedId, daily);

    await fetchListOnce(world, feedId, 0);
    // 枠がなければ、直近 7 日の記事がすべて枠の中なので、枠の外のペースは上限（1 日）になる。枠の 07:00 は
    // 30 分あとだが、下限の 60 分にする
    expect(await queueRows(feedId)).toEqual([]);
    expect(await scheduleOf(world, feedId)).toEqual({ interval: HOUR, wait: HOUR });
  });

  it("PAGE_FEED_FETCH_INTERVAL_MINUTES=2000（1 日を超える）なら、間隔の上限も 2000 分になる", async () => {
    const world = createWorld({ configValues: { pageFeedFetchIntervalMinutes: 2000 } });
    world.list.cards = makeCards(world, 2, "記事");
    world.list.etag = '"v1"';
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await fetchListOnce(world, feedId, 0);
    expect(await scheduleOf(world, feedId)).toEqual({
      interval: 2000 * MINUTE,
      wait: 2000 * MINUTE,
    });

    // 8 日あとの 304。直近 7 日に記事も待ちの行もないので上限になり、上限は 1 日ではなく 2000 分
    await fetchListOnce(world, feedId, 8 * DAY);
    expect((await layoutOf(feedId))?.code).toBeNull();
    expect(await scheduleOf(world, feedId)).toEqual({
      interval: 2000 * MINUTE,
      wait: 2000 * MINUTE,
    });
  });

  it("毎日 1 件の新しい URL が見つかる一覧では、まだ記事にしていない待ちの行の見つけた時刻もペースに数え、記事の数だけのときより短く決める（諦めた行は数えない）", async () => {
    const world = createWorld();
    const now = world.now().getTime();
    const posted = plainCards(3, "記事");
    const waiting = plainCards(3, "待ちの記事");
    const [givenUp] = plainCards(1, "諦めた記事") as [Card];
    const [fresh] = plainCards(1, "今日の記事") as [Card];
    world.list.cards = [fresh, ...waiting, ...posted];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    // 6・5・4 日前に見つけて記事にしたもの、3・2・1 日前に見つけてまだ記事にしていないもの、6 日半前に見つけて
    // 諦めたもの
    await addArticles(
      world,
      feedId,
      posted.map((card, i) => ({ url: card.url, publishedAt: new Date(now - (6 - i) * DAY) })),
    );
    for (const [i, card] of waiting.entries()) {
      await addCandidates(world, feedId, [card], new Date(now - (3 - i) * DAY));
    }
    await addCandidates(world, feedId, [givenUp], new Date(now - 6.5 * DAY));
    await testDb
      .prepare("UPDATE page_article_queue SET given_up_at = ? WHERE url = ?")
      .bind(now - DAY, givenUp.url)
      .run();

    // 今日の取得で 1 件見つける
    await fetchListOnce(world, feedId, 0);
    expect((await queueRows(feedId)).map((row) => row.url)).toContain(fresh.url);

    // 記事 3 件と待ちの行 4 件：いちばん古い 6 日前 ÷ 7 件の 3 分の 1（記事 3 件だけなら 6 日 ÷ 3 件の 3 分の 1 で 16 時間）
    const expected = Math.round((6 * DAY) / 7 / 3);
    expect(expected).toBeLessThan(16 * HOUR);
    expect(await scheduleOf(world, feedId)).toEqual({ interval: expected, wait: expected });
  });

  it("1 回に入れる数の上限で入れなかった URL が残った回は、次の取得を下限の間隔にする（上限ちょうどで残らなければペースで決める）", async () => {
    const world = createWorld({ configValues: { pageFeedNewPerFetchCount: 2 } });
    const now = world.now().getTime();
    const [old] = plainCards(1, "古い記事") as [Card];
    const first = plainCards(2, "記事");
    world.list.cards = [...first, old];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await addArticles(world, feedId, [{ url: old.url, publishedAt: new Date(now - 6 * DAY) }]);

    // 新しい 2 件をちょうど入れ、残りはない：記事 1 件と待ちの行 2 件のペース（6 日 ÷ 3 件の 3 分の 1）
    await fetchListOnce(world, feedId, 0);
    expect(await queueRows(feedId)).toHaveLength(2);
    expect(await scheduleOf(world, feedId)).toEqual({ interval: 16 * HOUR, wait: 16 * HOUR });

    // 新しい 3 件のうち 2 件だけを入れ、1 件が残る：ペースによらず下限の 60 分
    const second = plainCards(3, "続きの記事");
    world.list.cards = [...second, ...first, old];
    await fetchListOnce(world, feedId);
    expect(await queueRows(feedId)).toHaveLength(4);
    expect(await scheduleOf(world, feedId)).toEqual({ interval: HOUR, wait: HOUR });

    // 次の回に残りを入れれば、ペースに戻る
    await fetchListOnce(world, feedId);
    expect(await queueRows(feedId)).toHaveLength(5);
    const paced = await scheduleOf(world, feedId);
    expect(paced.interval).toBeGreaterThan(HOUR);
    expect(paced.wait).toBe(paced.interval);
  });
});

/**
 * www.youtube.com への順番（HostGate）は、前の取得が終わった時刻をプロセスのメモリに持つ。テストごとに戻る Date の
 * 時計で、前のテストが進めた時刻を待たないよう、YouTube のテストの間は時計を戻さない
 */
let youtubeClock = Date.now();

describe("YouTube の動画の記事（docs/decisions/page-feeds.md の 10、content.md の 23）", () => {
  beforeEach(() => {
    vi.setSystemTime(Math.max(Date.now(), youtubeClock));
  });
  afterEach(() => {
    youtubeClock = Date.now() + 2 * SECOND;
  });

  const VIDEO = "xm6jNMSFT7g";
  const WATCH = `https://www.youtube.com/watch?v=${VIDEO}`;
  const oembedUrl = (videoId: string) =>
    `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`;
  const oembed = (videoId: string) => ({
    title: `動画の <b>タイトル</b> ${videoId}`,
    author_name: "チャンネルの名前",
    thumbnail_url: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    type: "video",
  });

  /** 記事の行の、サムネイル・作者・要約 */
  async function articleMedia(feedId: string, url: string) {
    return testDb
      .prepare(
        "SELECT id, title, summary, author, thumbnail_url, published_at, published_time_known FROM articles WHERE feed_id = ? AND url = ?",
      )
      .bind(feedId, url)
      .first<{
        id: string;
        title: string;
        summary: string | null;
        author: string | null;
        thumbnail_url: string | null;
        published_at: number;
        published_time_known: number;
      }>();
  }

  /** 印のリンク 1 つだけの全文（content.md の 24） */
  const MARKER = `<p><a href="${WATCH}" rel="noopener noreferrer nofollow" data-embed="youtube:${VIDEO}">${WATCH}</a></p>`;
  /** 印のリンクの中の先頭に、oEmbed の thumbnail_url の画像を足した全文（content.md の 25） */
  const MARKER_WITH_IMAGE = `<p><a href="${WATCH}" rel="noopener noreferrer nofollow" data-embed="youtube:${VIDEO}"><img src="https://i.ytimg.com/vi/${VIDEO}/hqdefault.jpg">${WATCH}</a></p>`;

  async function pageContentRow(articleId: string) {
    return testDb
      .prepare("SELECT status, html FROM page_contents WHERE article_id = ?")
      .bind(articleId)
      .first<{ status: string; html: string | null }>();
  }

  /** www.youtube.com へ取りにいった URL */
  const youtubeFetches = (world: World) =>
    world.fetched
      .map((call) => call.url)
      .filter((url) => new URL(url).hostname === "www.youtube.com");

  it("一覧のカードの YouTube の動画は、YouTube のページを取らずに oEmbed で記事にする。タイトルは一覧の見出し、サムネイルは中継の URL、作者はチャンネル名、要約は null、全文は印のリンク 1 つだけにする", async () => {
    const world = createWorld();
    world.pages.set(oembedUrl(VIDEO), () => Response.json(oembed(VIDEO)));
    world.list.cards = [{ url: WATCH, title: "一覧の見出し", date: "2026-11-20" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await world.drain();

    const article = await articleMedia(feedId, WATCH);
    expect(article).toMatchObject({
      title: "一覧の見出し",
      summary: null,
      author: "チャンネルの名前",
      thumbnail_url: `https://i.ytimg.com/vi/${VIDEO}/hqdefault.jpg`,
      published_at: Date.parse("2026-11-20T00:00:00Z"),
      published_time_known: 0,
    });
    // 全文は、そろえた URL へのリンク 1 つの段落に、埋め込みの印を付けたもの（content.md の 24）。印には、記事に
    // するときに取った oEmbed の画像を足す（取り直さない。content.md の 25）
    expect(await pageContentRow(article?.id ?? "")).toEqual({
      status: "extracted",
      html: MARKER_WITH_IMAGE,
    });
    expect(world.ran).not.toContain("extract-page");
    // YouTube のページと robots.txt は取りにいかず、oEmbed だけを 1 回取る
    expect(youtubeFetches(world)).toEqual([oembedUrl(VIDEO)]);
    expect(await queueRows(feedId)).toEqual([]);
    // ほかの全文と同じく、言語の判定と解析を積む（解析は、抜けたと記録したときだけ積まれる）
    expect(world.ran).toContain("detect-article-languages");
    expect(world.ran).toContain("analyze-articles");
    const content = await requestApp(
      world.platform,
      `/api/v1/articles/${article?.id}/content?source=page`,
      { token: user.token },
    );
    expect(content.status).toBe(200);
    // 返すときは、印のリンクの中の画像も残り、中継の URL になる
    const returned = ((await content.json()) as { html: string }).html;
    expect(returned).toMatch(
      new RegExp(
        `^<p><a href="${WATCH.replace(/[.?]/g, "\\$&")}" rel="noopener noreferrer nofollow" data-embed="youtube:${VIDEO}"><img src="/api/v1/images\\?url=${encodeURIComponent(`https://i.ytimg.com/vi/${VIDEO}/hqdefault.jpg`).replace(/[.]/g, "\\$&")}&amp;sig=[\\w-]{22}">`,
      ),
    );
    const res = await requestApp(world.platform, "/api/v1/articles?limit=100", {
      token: user.token,
    });
    const { items } = (await res.json()) as {
      items: { url: string; thumbnailUrl: string | null; author: string | null }[];
    };
    const item = items.find((entry) => entry.url === WATCH);
    expect(item?.thumbnailUrl).toMatch(/^\/api\/v1\/images\?url=/);
    expect(
      new URL(item?.thumbnailUrl ?? "", "https://reader.example").searchParams.get("url"),
    ).toBe(`https://i.ytimg.com/vi/${VIDEO}/hqdefault.jpg`);
  });

  it("動画でない記事のページの本文にある YouTube の iframe は、記事を作る仕事が oEmbed を取り、印のリンクの中に画像を足して全文を置く（content.md の 25）", async () => {
    const world = createWorld();
    world.pages.set(oembedUrl(VIDEO), () => Response.json(oembed(VIDEO)));
    const paragraphs = Array.from(
      { length: 8 },
      (_, i) =>
        `<p>これは記事の本文の段落 ${i} です。本文だと判断できるように、ある程度の長さの文章を、いくつかの段落に分けて書いておきます。</p>`,
    ).join("");
    const page = world.article(() =>
      html(
        `<!doctype html><html><head><title>記事</title></head><body><article>${paragraphs}<iframe src="https://www.youtube.com/embed/${VIDEO}?start=5" allowfullscreen></iframe>${paragraphs}</article></body></html>`,
      ),
    );
    world.list.cards = [{ url: page, title: "一覧の見出し" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await world.drain();

    const article = await articleMedia(feedId, page);
    // 記事のサムネイルは付けない（記事の URL は動画でない）
    expect(article).toMatchObject({ title: "一覧の見出し", thumbnail_url: null });
    const row = await pageContentRow(article?.id ?? "");
    expect(row?.status).toBe("extracted");
    expect(row?.html).toContain(
      `<a href="${WATCH}" rel="noopener noreferrer nofollow" data-embed="youtube:${VIDEO}"><img src="https://i.ytimg.com/vi/${VIDEO}/hqdefault.jpg">${WATCH}</a>`,
    );
    expect(world.ran).not.toContain("extract-page");
    // oEmbed は 1 回だけ取り、YouTube の robots.txt は取らない
    expect(youtubeFetches(world)).toEqual([oembedUrl(VIDEO)]);
  });

  it("一覧の見出しがなければ oEmbed の title（タグを除く）を使い、公開日時は見つけた時刻にする", async () => {
    const world = createWorld();
    world.list.cards = [{ url: world.article(), title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    const shorts = `https://youtu.be/${VIDEO}`;
    world.pages.set(oembedUrl(VIDEO), () => Response.json(oembed(VIDEO)));
    await addCandidates(world, feedId, [{ url: shorts }]);

    await runPageArticles(world, feedId);

    expect(await articleMedia(feedId, shorts)).toMatchObject({
      title: `動画の タイトル ${VIDEO}`,
      author: "チャンネルの名前",
      thumbnail_url: `https://i.ytimg.com/vi/${VIDEO}/hqdefault.jpg`,
      published_at: world.now().getTime(),
      published_time_known: 0,
    });
    expect(world.fetchCount(shorts)).toBe(0);
    // 全文の印のリンクは、そろえた URL にする
    const article = await articleMedia(feedId, shorts);
    expect(await pageContentRow(article?.id ?? "")).toEqual({
      status: "extracted",
      html: MARKER_WITH_IMAGE,
    });
    expect(youtubeFetches(world)).toEqual([oembedUrl(VIDEO)]);
  });

  it("一覧の見出しがあれば、oEmbed が取れなくてもサムネイルと作者なしで記事にし、やり直さない", async () => {
    const world = createWorld();
    world.pages.set(oembedUrl(VIDEO), () => new Response("busy", { status: 503 }));
    world.list.cards = [{ url: WATCH, title: "一覧の見出し" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await world.drain();

    const article = await articleMedia(feedId, WATCH);
    expect(article).toMatchObject({
      title: "一覧の見出し",
      author: null,
      thumbnail_url: null,
      summary: null,
    });
    expect(await pageContentRow(article?.id ?? "")).toEqual({ status: "extracted", html: MARKER });
    expect(await queueRows(feedId)).toEqual([]);
    expect(youtubeFetches(world)).toEqual([oembedUrl(VIDEO)]);
  });

  it("見出しのある行が 5 回目の途中で落ちたら、取りにいかずに諦めて記事にし、全文は印のリンク 1 つだけにする", async () => {
    const world = createWorld();
    vi.spyOn(console, "error").mockImplementation(() => {});
    world.list.cards = [{ url: world.article(), title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    world.pages.set(oembedUrl(VIDEO), () => Response.json(oembed(VIDEO)));
    await addCandidates(world, feedId, [{ url: WATCH, title: "一覧の見出し" }]);

    // 1〜5 回目は、oEmbed を取ったあと、記事を入れるところで落ちる
    for (const wait of [0, 10 * MINUTE, HOUR, 6 * HOUR, DAY]) {
      world.advance(wait);
      world.before(/insert into "articles"/, async () => {
        throw new Error("crashed while inserting");
      });
      await runPageArticles(world, feedId);
    }
    expect(await articleMedia(feedId, WATCH)).toBeNull();
    expect(await queueRows(feedId)).toMatchObject([{ attempts: 5 }]);
    expect(youtubeFetches(world)).toHaveLength(5);

    world.advance(DAY);
    await runPageArticles(world, feedId);

    // 取りにいかずに、見出しで記事にする（サムネイルと作者はない）
    expect(youtubeFetches(world)).toHaveLength(5);
    const article = await articleMedia(feedId, WATCH);
    expect(article).toMatchObject({ title: "一覧の見出し", thumbnail_url: null, author: null });
    expect(await pageContentRow(article?.id ?? "")).toEqual({ status: "extracted", html: MARKER });
    expect(await queueRows(feedId)).toEqual([]);
  });

  it("記事を入れてから抜いた結果の行を書く前に落ちたら、抜く仕事が YouTube のページを取らずに印だけの全文を作る", async () => {
    const world = createWorld();
    vi.spyOn(console, "error").mockImplementation(() => {});
    world.pages.set(oembedUrl(VIDEO), () => Response.json(oembed(VIDEO)));
    world.list.cards = [{ url: WATCH, title: "一覧の見出し" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    world.before(/insert into page_contents/, async () => {
      throw new Error("crashed after inserting the article");
    });

    await world.drain();
    const article = await articleMedia(feedId, WATCH);
    expect(article).toMatchObject({ title: "一覧の見出し" });
    expect(await pageContentRow(article?.id ?? "")).toBeNull();

    // ジョブの表のやり直し（1 分あと）が続きから進め、抜く仕事を積む
    world.advance(2 * MINUTE);
    await world.drain();

    expect(world.ran.filter((type) => type === "extract-page")).toHaveLength(1);
    // 抜く仕事が、印だけの全文を作り直し、oEmbed を取り直して画像を足す（page-feeds.md の 10、content.md の 24、25）
    expect(await pageContentRow(article?.id ?? "")).toEqual({
      status: "extracted",
      html: MARKER_WITH_IMAGE,
    });
    expect(await queueRows(feedId)).toEqual([]);
    // YouTube のページは取りにいかない（oEmbed は記事にするときと、抜く仕事の 2 回）
    expect(youtubeFetches(world)).toEqual([oembedUrl(VIDEO), oembedUrl(VIDEO)]);
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["503", () => new Response("busy", { status: 503 })],
    ["429", () => new Response("slow down", { status: 429 })],
    [
      "つながらない",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("見出しがなく oEmbed が %s なら、10 分あとにやり直し、取れたら記事にする", async (_, fail) => {
    const world = createWorld();
    world.list.cards = [{ url: world.article(), title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    let failing = true;
    world.pages.set(oembedUrl(VIDEO), () => (failing ? fail() : Response.json(oembed(VIDEO))));
    await addCandidates(world, feedId, [{ url: WATCH }]);
    const t0 = world.now().getTime();

    await runPageArticles(world, feedId);
    expect(await articleMedia(feedId, WATCH)).toBeNull();
    expect(await queueRows(feedId)).toMatchObject([
      { attempts: 1, next_attempt_at: t0 + 10 * MINUTE, given_up_at: null },
    ]);

    failing = false;
    world.advance(10 * MINUTE);
    await runPageArticles(world, feedId);
    expect(await articleMedia(feedId, WATCH)).toMatchObject({
      title: `動画の タイトル ${VIDEO}`,
      thumbnail_url: `https://i.ytimg.com/vi/${VIDEO}/hqdefault.jpg`,
    });
    expect(await queueRows(feedId)).toEqual([]);
  });

  it("見出しがなく oEmbed の時間切れが 5 回続いたら諦め、記事にしない", async () => {
    const world = createWorld();
    world.list.cards = [{ url: world.article(), title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    world.pages.set(oembedUrl(VIDEO), () => {
      throw new DOMException("timed out", "TimeoutError");
    });
    // 時間切れは fetchPage の中で中断の合図を見て決める。ここでは中断の合図を立ててから投げる
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 10 * SECOND
        ? AbortSignal.abort(new DOMException("timed out", "TimeoutError"))
        : timeout(ms),
    );
    await addCandidates(world, feedId, [{ url: WATCH }]);
    const waits = [10 * MINUTE, HOUR, 6 * HOUR, DAY];

    await runPageArticles(world, feedId);
    for (const wait of waits) {
      expect(await queueRows(feedId)).toMatchObject([{ given_up_at: null }]);
      world.advance(wait);
      await runPageArticles(world, feedId);
    }

    expect(youtubeFetches(world)).toHaveLength(5);
    expect(await articleMedia(feedId, WATCH)).toBeNull();
    expect(await queueRows(feedId)).toMatchObject([
      { attempts: 5, given_up_at: world.now().getTime() },
    ]);
  });

  it.each<[string, () => Response]>([
    ["404", () => new Response("not found", { status: 404 })],
    ["401", () => new Response("unauthorized", { status: 401 })],
    ["JSON でない", () => html("<p>not json</p>")],
    ["大きすぎる", () => Response.json({ title: "a".repeat(64 * 1024) })],
    [
      "リダイレクトが多すぎる",
      () =>
        new Response(null, {
          status: 302,
          headers: { location: oembedUrl(VIDEO) },
        }),
    ],
    ["title がない", () => Response.json({ ...oembed(VIDEO), title: undefined })],
    ["title が空", () => Response.json({ ...oembed(VIDEO), title: "  <b></b> " })],
  ])("見出しがなく oEmbed が %s なら、やり直さずに諦め、記事にしない", async (_, respond) => {
    const world = createWorld();
    world.list.cards = [{ url: world.article(), title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    world.pages.set(oembedUrl(VIDEO), respond);
    await addCandidates(world, feedId, [{ url: WATCH }]);

    await runPageArticles(world, feedId);

    expect(await articleMedia(feedId, WATCH)).toBeNull();
    expect(await queueRows(feedId)).toMatchObject([
      { attempts: 1, given_up_at: world.now().getTime() },
    ]);
  });

  it.each([
    ["再生リスト", "https://www.youtube.com/playlist?list=PLxxxxxxxxxxxxxxxx"],
    ["再生リストの埋め込み", "https://www.youtube.com/embed/videoseries?list=PLxxxxxxxxxxxxxxxx"],
    [
      "チャンネルのライブの埋め込み",
      "https://www.youtube.com/embed/live_stream?channel=UCxxxxxxxxxxxxxxxxxxxxxx",
    ],
  ])(
    "%s は動画として扱わず、oEmbed を取らずにふつうの記事のページとして取りにいく",
    async (_, playlist) => {
      const world = createWorld();
      world.list.cards = [{ url: world.article(), title: "記事" }];
      const user = await createUser();
      const feedId = await subscribed(world, user.token);
      await dropJobs();
      world.pages.set(playlist, () => html(articleHtml({ title: "再生リスト" })));
      await addCandidates(world, feedId, [{ url: playlist, title: "再生リスト" }]);

      await runPageArticles(world, feedId);

      expect(world.fetchCount(playlist)).toBe(1);
      expect(youtubeFetches(world).filter((url) => url.includes("/oembed"))).toEqual([]);
      const article = await articleMedia(feedId, playlist);
      expect(article).toMatchObject({ thumbnail_url: null });
      expect((await pageContentRow(article?.id ?? ""))?.html ?? "").not.toContain("data-embed");
    },
  );
});

describe("Speaker Deck のスライドのページの記事（docs/decisions/page-feeds.md の 6、content.md の 33、34）", () => {
  const SLIDE_PAGE = "https://speakerdeck.com/tascript/jmap-is-game-changer";
  const SLIDE_ID = "34fdb086664c4af3b97c5694903700fa";
  const PLAYER = `https://speakerdeck.com/player/${SLIDE_ID}`;
  // 表紙の画像は、取ったスライドのページの og:image（content.md の 34）
  const COVER = `https://files.speakerdeck.com/presentations/${SLIDE_ID}/slide_0.jpg?41470359`;
  const MARKER = `<p><a href="${PLAYER}" rel="noopener noreferrer nofollow" data-embed="speakerdeck:${SLIDE_ID}"><img src="${COVER}">${PLAYER}</a></p>`;
  const OEMBED = `https://speakerdeck.com/oembed.json?url=${encodeURIComponent(SLIDE_PAGE)}`;
  // test/jobs/speakerdeck-article.test.ts と同じ、検証用の文に置き換えたスライドのページ
  const SLIDE_PAGE_HTML = readFileSync(
    new URL("../fixtures/speakerdeck-slide-page.html", import.meta.url),
    "utf8",
  );

  it("一覧のカードのスライドのページは、記事を作る仕事が oEmbed で ID を知り、抜いた全文の先頭に、取ったページの og:image の画像を足した印の段落を足して置く", async () => {
    const world = createWorld();
    world.pages.set(`${SLIDE_PAGE}?slide=2`, () => html(SLIDE_PAGE_HTML));
    world.pages.set(OEMBED, () =>
      Response.json({
        type: "rich",
        html: `<iframe class="speakerdeck-iframe" src="${PLAYER}" width="710" height="399"></iframe>`,
      }),
    );
    world.list.cards = [{ url: `${SLIDE_PAGE}?slide=2`, title: "一覧の見出し" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await world.drain();

    const article = await testDb
      .prepare("SELECT id FROM articles WHERE feed_id = ?")
      .bind(feedId)
      .first<{ id: string }>();
    const row = await testDb
      .prepare("SELECT status, html FROM page_contents WHERE article_id = ?")
      .bind(article?.id ?? "")
      .first<{ status: string; html: string | null }>();
    expect(row?.status).toBe("extracted");
    expect(row?.html?.startsWith(`${MARKER}\n`)).toBe(true);
    expect(row?.html).toContain("検証用のスライドの文1。");
    expect(world.ran).not.toContain("extract-page");
    // oEmbed には、見つけたままの URL からクエリを落とした URL を渡す
    expect(world.fetched.map((call) => call.url).filter((url) => url.includes("oembed"))).toEqual([
      OEMBED,
    ]);
    // 表紙の画像のために、プレイヤーのページは取らない
    expect(world.fetched.some((call) => call.url.includes("/player/"))).toBe(false);
  });
});

/** `%PDF-` で始まる、決めた大きさの PDF のバイト列（中身は文字のないもの。文字は差し替えた pdfText が返す） */
function pdfBytes(size = 1024): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode("%PDF-1.7\n"));
  for (let i = 9; i < size; i++) bytes[i] = i % 251;
  return bytes;
}

const pdfResponse =
  (bytes: Uint8Array, type = "application/pdf") =>
  () =>
    new Response(bytes, {
      headers: { "content-type": type, "content-length": String(bytes.length) },
    });

/** PDF の本文に使う、下限（100 文字）を超える段落 */
const PDF_PARAGRAPH =
  "当社は本日開催の取締役会において、通期の連結業績予想を修正することを決議いたしました。修正の理由は次のとおりです。";

/**
 * PDF の文字を抜く処理の差し替え。渡されたバイト列ごとに、titles に置いたタイトルで抜けたと返す（置いていなければ
 * 空のタイトル）。fail に置いたバイト列は抜けなかったと返す
 */
function fakePdfText() {
  const titles = new Map<Uint8Array, string>();
  const fail = new Set<Uint8Array>();
  const calls: Uint8Array[] = [];
  let unavailable = false;
  const extractor: PdfTextExtractor = {
    async extract(bytes) {
      calls.push(bytes);
      if (unavailable) return { status: "unavailable", reason: "spawn failed in the test" };
      const key = [...titles.keys(), ...fail].find(
        (known) => known.byteLength === bytes.byteLength && known.every((b, i) => b === bytes[i]),
      );
      if (key !== undefined && fail.has(key)) return { status: "failed", reason: "test" };
      return {
        status: "ok",
        html: `<p>${PDF_PARAGRAPH}</p><hr><p>${PDF_PARAGRAPH}</p>`,
        title: (key && titles.get(key)) ?? "",
      };
    },
  };
  return {
    extractor,
    titles,
    fail,
    calls,
    setUnavailable(value: boolean) {
      unavailable = value;
    },
  };
}

async function pdfKeyOf(articleId: string) {
  return testDb
    .prepare("SELECT key FROM article_pdfs WHERE article_id = ?")
    .bind(articleId)
    .first<string>("key");
}

async function pdfRowCount(feedId: string) {
  return testDb
    .prepare(
      "SELECT count(*) AS n FROM article_pdfs p JOIN articles a ON a.id = p.article_id WHERE a.feed_id = ?",
    )
    .bind(feedId)
    .first<number>("n");
}

async function pdfAttemptCount(feedId: string) {
  return testDb
    .prepare("SELECT count(*) AS n FROM pdf_fetch_attempts WHERE feed_id = ?")
    .bind(feedId)
    .first<number>("n");
}

async function pageContentHtml(articleId: string) {
  return testDb
    .prepare("SELECT html FROM page_contents WHERE article_id = ?")
    .bind(articleId)
    .first<string | null>("html");
}

describe("PDF の記事（docs/decisions/page-feeds.md の 11、content.md の 27〜31）", () => {
  it("一覧のカードが PDF を指すと、記事のページの仕事が PDF を保管し、抜いた文字を全文にして受信箱に配る。タイトルは一覧の見出し、公開日時は一覧の日付、要約は null", async () => {
    const world = createWorld({
      pdfText: createPdfTextExtractor({ command: PDF_TEXT_EXECUTABLE }),
    });
    const bytes = irPdf();
    const url = world.article(pdfResponse(bytes));
    const listed = iso(world.now().getTime() - 2 * DAY).slice(0, 10);
    world.list.cards = [{ url, title: "一覧の見出し", date: listed }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await world.drain();

    const article = await articleByUrl(feedId, url);
    expect(article).toMatchObject({
      title: "一覧の見出し",
      summary: null,
      published_at: Date.parse(`${listed}T00:00:00Z`),
      published_time_known: 0,
    });
    const id = article?.id ?? "";
    // PDF は取ったバイト列のまま保管し、抜いた文字を全文にする
    const key = await pdfKeyOf(id);
    expect(key).toMatch(/^pdf\//);
    expect(await world.platform.content.getBytes(key ?? "")).toEqual(bytes);
    expect(await pageContentStatus(id)).toBe("extracted");
    expect(await pageContentHtml(id)).toContain(IR_PDF_WORD);
    // 全文の API は PDF があることを伝え、PDF の API が配る
    const content = await requestApp(world.platform, `/api/v1/articles/${id}/content?source=page`, {
      token: user.token,
    });
    expect(content.status).toBe(200);
    expect(await content.json()).toMatchObject({ hasPdf: true });
    const pdf = await requestApp(world.platform, `/api/v1/articles/${id}/pdf`, {
      token: user.token,
    });
    expect(pdf.status).toBe(200);
    expect(new Uint8Array(await pdf.arrayBuffer())).toEqual(bytes);
    // ふつうの記事と同じ入口：受信箱、タグの判定、言語の判定、解析、検索の索引。抜く仕事は積まない
    expect((await inbox(world, user.token)).map((item) => item.url)).toEqual([url]);
    expect(world.ran).toContain("detect-article-languages");
    expect(world.ran).toContain("analyze-articles");
    expect(world.ran).toContain("index-article-search");
    expect(world.ran).not.toContain("extract-page");
    expect(world.fetchCount(url)).toBe(1);
    expect(await pdfAttemptCount(feedId)).toBe(1);
    expect(await queueRows(feedId)).toEqual([]);
  });

  it("見出しのない行は PDF の文書情報のタイトルを使い、公開日時は見つけた時刻にする。文書情報のタイトルもなければ記事にせず諦める", async () => {
    const pdfText = fakePdfText();
    const world = createWorld({ pdfText: pdfText.extractor });
    const titled = pdfBytes(2048);
    pdfText.titles.set(titled, "  決算短信  ");
    const untitled = pdfBytes(3072);
    pdfText.titles.set(untitled, "   ");
    const withTitle = world.article(pdfResponse(titled));
    const withoutTitle = world.article(pdfResponse(untitled));
    const user = await createUser();
    world.list.cards = [{ url: world.article({}), title: "ほかの記事" }];
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    const foundAt = world.now().getTime();
    await addCandidates(world, feedId, [{ url: withTitle }, { url: withoutTitle }]);

    await runPageArticles(world, feedId);

    expect(await articleByUrl(feedId, withTitle)).toMatchObject({
      title: "決算短信",
      published_at: foundAt,
      published_time_known: 0,
      summary: null,
    });
    expect(await articleByUrl(feedId, withoutTitle)).toBeUndefined();
    expect(await queueRows(feedId)).toMatchObject([
      { url: withoutTitle, given_up_at: expect.any(Number) },
    ]);
    // 諦めた行の PDF は置かない
    expect(await pdfRowCount(feedId)).toBe(1);
  });

  it("文字が抜けない PDF は、読めたタイトルで記事にし、PDF を保管して抜けなかったと記録する", async () => {
    const pdfText = fakePdfText();
    const world = createWorld({ pdfText: pdfText.extractor });
    const bytes = pdfBytes();
    pdfText.fail.add(bytes);
    const url = world.article(pdfResponse(bytes));
    world.list.cards = [{ url, title: "画像だけの資料" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await world.drain();

    const article = await articleByUrl(feedId, url);
    expect(article).toMatchObject({ title: "画像だけの資料" });
    expect(await pdfKeyOf(article?.id ?? "")).toMatch(/^pdf\//);
    expect(await pageContentStatus(article?.id ?? "")).toBe("failed");
    expect(world.ran).not.toContain("extract-page");
    expect(await queueRows(feedId)).toEqual([]);
  });

  it("PDF_MAX_MIB ちょうどの PDF は保管し、1 バイト超える PDF は保管せず、見出しがあればリンクだけの記事にし、なければ諦める", async () => {
    const pdfText = fakePdfText();
    const world = createWorld({ pdfText: pdfText.extractor, configValues: { pdfMaxMib: 1 } });
    const exact = world.article(pdfResponse(pdfBytes(1024 * 1024)));
    const over = world.article(pdfResponse(pdfBytes(1024 * 1024 + 1)));
    const overUntitled = world.article(pdfResponse(pdfBytes(1024 * 1024 + 1)));
    world.list.cards = [
      { url: exact, title: "ちょうど" },
      { url: over, title: "超える" },
    ];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await world.drain();
    await addCandidates(world, feedId, [{ url: overUntitled }]);
    await runPageArticles(world, feedId);

    const exactArticle = await articleByUrl(feedId, exact);
    expect(await pdfKeyOf(exactArticle?.id ?? "")).toMatch(/^pdf\//);
    expect(await pageContentStatus(exactArticle?.id ?? "")).toBe("extracted");
    const overArticle = await articleByUrl(feedId, over);
    expect(overArticle).toMatchObject({ title: "超える" });
    expect(await pdfKeyOf(overArticle?.id ?? "")).toBeNull();
    expect(await pageContentStatus(overArticle?.id ?? "")).toBe("failed");
    // 大きすぎるのは確かな失敗。やり直さずに諦める
    expect(world.fetchCount(over)).toBe(1);
    expect(await articleByUrl(feedId, overUntitled)).toBeUndefined();
    expect(await queueRows(feedId)).toMatchObject([
      { url: overUntitled, attempts: 1, given_up_at: expect.any(Number) },
    ]);
    expect(pdfText.calls).toHaveLength(1);
  });

  it("先頭が %PDF- でない PDF の応答は、確かな失敗としてやり直さずに諦め、見出しで記事にする", async () => {
    const pdfText = fakePdfText();
    const world = createWorld({ pdfText: pdfText.extractor });
    const url = world.article(pdfResponse(new TextEncoder().encode("<html>not a pdf</html>")));
    world.list.cards = [{ url, title: "PDF と名乗るページ" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);

    await world.drain();

    const article = await articleByUrl(feedId, url);
    expect(article).toMatchObject({ title: "PDF と名乗るページ" });
    expect(await pdfKeyOf(article?.id ?? "")).toBeNull();
    expect(await pageContentStatus(article?.id ?? "")).toBe("failed");
    expect(pdfText.calls).toEqual([]);
    expect(world.fetchCount(url)).toBe(1);
  });

  it("保存容量の空きがなくて PDF を置けないときは、PDF なしの記事にして抜けなかったと記録し、そのフィードのほかの行も進める", async () => {
    const pdfText = fakePdfText();
    const world = createWorld({ pdfText: pdfText.extractor });
    const first = world.article(pdfResponse(pdfBytes(64 * 1024)));
    const second = world.article(pdfResponse(pdfBytes(64 * 1024)));
    world.list.cards = [
      { url: first, title: "一つめ" },
      { url: second, title: "二つめ" },
    ];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    // 記事の行（2KiB の見積もりを含む）は 2 件とも入るが、64KiB の PDF は置けない上限
    setStorageLimitBytes(
      world.platform,
      (await readStorageUsage(world.platform.db)).bytes + 16 * 1024,
    );

    await world.drain();

    for (const url of [first, second]) {
      const article = await articleByUrl(feedId, url);
      expect(article, url).toBeDefined();
      expect(await pdfKeyOf(article?.id ?? "")).toBeNull();
      expect(await pageContentStatus(article?.id ?? "")).toBe("failed");
    }
    expect(await queueRows(feedId)).toEqual([]);
    expect(world.ran).not.toContain("extract-page");
  });

  it("記事の行が保存容量で断られたら、PDF を置かず、回数と次に試す時刻を戻して空きを待つ", async () => {
    const pdfText = fakePdfText();
    const world = createWorld({ pdfText: pdfText.extractor });
    const url = world.article(pdfResponse(pdfBytes()));
    world.list.cards = [{ url, title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    passHostInterval();
    await runJob(world.platform, { type: "fetch-feed", feedId });
    const before = await queueRows(feedId);
    const pdfSizes = () =>
      testDb
        .prepare("SELECT count(*) AS n FROM content_sizes WHERE key >= 'pdf/' AND key < 'pdf0'")
        .first<number>("n");
    const sizesBefore = await pdfSizes();
    setStorageLimitBytes(world.platform, (await readStorageUsage(world.platform.db)).bytes + 1024);

    await world.drain();

    expect(world.fetchCount(url)).toBe(1);
    expect(await articleRows(feedId)).toEqual([]);
    expect(await queueRows(feedId)).toEqual(before);
    // PDF の容量を確保せず、置かない
    expect(await pdfSizes()).toBe(sizesBefore);
  });

  it("記事を入れてから PDF の行を書く前に落ちたら、抜く仕事が PDF を取り直して保管し、記事と PDF が 1 つずつになる", async () => {
    const pdfText = fakePdfText();
    const world = createWorld({ pdfText: pdfText.extractor });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const url = world.article(pdfResponse(pdfBytes()));
    world.list.cards = [{ url, title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    world.before(/insert into article_pdfs/, async () => {
      throw new Error("crashed after storing the pdf file");
    });

    await world.drain();
    const article = await articleByUrl(feedId, url);
    expect(article).toBeDefined();
    expect(await pdfKeyOf(article?.id ?? "")).toBeNull();
    expect(await pageContentStatus(article?.id ?? "")).toBeNull();

    // ジョブの表のやり直し（1 分あと）が続きから進め、抜く仕事を積む
    world.advance(2 * MINUTE);
    await world.drain();

    expect(world.ran.filter((type) => type === "extract-page")).toHaveLength(1);
    expect(world.fetchCount(url)).toBe(2);
    expect(await articleRows(feedId)).toHaveLength(1);
    expect(await pdfRowCount(feedId)).toBe(1);
    expect(await pageContentStatus(article?.id ?? "")).toBe("extracted");
    expect(await queueRows(feedId)).toEqual([]);
    expect((await inbox(world, user.token)).map((item) => item.id)).toEqual([article?.id]);
  });

  it("PDF の行を書いてから抜いた結果の行を書く前に落ちたら、抜く仕事が取り直さずに保管した PDF から抜く", async () => {
    const pdfText = fakePdfText();
    const world = createWorld({ pdfText: pdfText.extractor });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const bytes = pdfBytes();
    const url = world.article(pdfResponse(bytes));
    world.list.cards = [{ url, title: "記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    world.before(/insert into page_contents/, async () => {
      throw new Error("crashed after recording the pdf");
    });

    await world.drain();
    world.advance(2 * MINUTE);
    await world.drain();

    const article = await articleByUrl(feedId, url);
    expect(world.fetchCount(url)).toBe(1);
    expect(await articleRows(feedId)).toHaveLength(1);
    expect(await pdfRowCount(feedId)).toBe(1);
    expect(await pageContentStatus(article?.id ?? "")).toBe("extracted");
    expect(pdfText.calls).toHaveLength(2);
    expect(pdfText.calls[1]).toEqual(bytes);
  });

  it("フィードごとの PDF の試みの上限で断ったら、本文を読まずに一時的な失敗としてやり直し、24 時間たって空けば記事にする", async () => {
    const pdfText = fakePdfText();
    const world = createWorld({
      pdfText: pdfText.extractor,
      configValues: { pdfFetchesPerFeedPerDayCount: 1 },
    });
    const first = pdfBytes(2048);
    const second = pdfBytes(3072);
    pdfText.titles.set(first, "一つめの資料");
    pdfText.titles.set(second, "二つめの資料");
    const firstUrl = world.article(pdfResponse(first));
    const secondUrl = world.article(pdfResponse(second));
    world.list.cards = [{ url: world.article({}), title: "ほかの記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await addCandidates(world, feedId, [{ url: firstUrl }, { url: secondUrl }]);
    const t0 = world.now().getTime();

    await runPageArticles(world, feedId);

    expect(await articleByUrl(feedId, firstUrl)).toMatchObject({ title: "一つめの資料" });
    expect(await articleByUrl(feedId, secondUrl)).toBeUndefined();
    expect(await queueRows(feedId)).toMatchObject([
      { url: secondUrl, attempts: 1, next_attempt_at: t0 + 10 * MINUTE, given_up_at: null },
    ]);
    expect(await pdfAttemptCount(feedId)).toBe(1);
    expect(pdfText.calls).toHaveLength(1);

    // 2〜4 回目は、24 時間の中なので断られる
    let at = t0;
    for (const wait of [10 * MINUTE, HOUR, 6 * HOUR]) {
      at += wait;
      world.clock.ms = at;
      await runPageArticles(world, feedId);
    }
    expect(await queueRows(feedId)).toMatchObject([{ attempts: 4, given_up_at: null }]);
    expect(await pdfAttemptCount(feedId)).toBe(1);
    // 5 回目は 24 時間のあと。空いたので読んで記事にする
    world.clock.ms = at + DAY;
    await runPageArticles(world, feedId);
    expect(await articleByUrl(feedId, secondUrl)).toMatchObject({ title: "二つめの資料" });
    expect(await pdfRowCount(feedId)).toBe(2);
    expect(await queueRows(feedId)).toEqual([]);
  });

  it("PDF の文字を抜く子のプロセスを 5 回目まで起こせなければ諦め、見出しのある行は PDF なしで見出しの記事にし、見出しのない行は記事にしない", async () => {
    const pdfText = fakePdfText();
    const world = createWorld({ pdfText: pdfText.extractor });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const titledUrl = world.article(pdfResponse(pdfBytes(2048)));
    const untitledUrl = world.article(pdfResponse(pdfBytes(3072)));
    world.list.cards = [{ url: world.article({}), title: "ほかの記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await addCandidates(world, feedId, [
      { url: titledUrl, title: "一覧の見出し" },
      { url: untitledUrl },
    ]);
    const t0 = world.now().getTime();
    pdfText.setUnavailable(true);

    let at = t0;
    await runPageArticles(world, feedId);
    for (const wait of [10 * MINUTE, HOUR, 6 * HOUR, DAY]) {
      expect(await articleRows(feedId)).toEqual([]);
      at += wait;
      world.clock.ms = at;
      await runPageArticles(world, feedId);
    }

    expect(world.fetchCount(titledUrl)).toBe(5);
    const article = await articleByUrl(feedId, titledUrl);
    expect(article).toMatchObject({ title: "一覧の見出し", published_at: t0 });
    expect(await pdfKeyOf(article?.id ?? "")).toBeNull();
    expect(await pageContentStatus(article?.id ?? "")).toBe("failed");
    expect(await articleByUrl(feedId, untitledUrl)).toBeUndefined();
    expect(await queueRows(feedId)).toMatchObject([
      { url: untitledUrl, attempts: 5, given_up_at: expect.any(Number) },
    ]);
  });

  it("PDF の文字を抜く子のプロセスを起こせなければ、一時的な失敗としてやり直し、PDF の試みはやり直しの回も数える", async () => {
    const pdfText = fakePdfText();
    const world = createWorld({ pdfText: pdfText.extractor });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bytes = pdfBytes();
    pdfText.titles.set(bytes, "資料");
    const url = world.article(pdfResponse(bytes));
    world.list.cards = [{ url: world.article({}), title: "ほかの記事" }];
    const user = await createUser();
    const feedId = await subscribed(world, user.token);
    await dropJobs();
    await addCandidates(world, feedId, [{ url }]);
    const t0 = world.now().getTime();
    pdfText.setUnavailable(true);

    await runPageArticles(world, feedId);

    expect(await articleByUrl(feedId, url)).toBeUndefined();
    expect(await queueRows(feedId)).toMatchObject([
      { attempts: 1, next_attempt_at: t0 + 10 * MINUTE, given_up_at: null },
    ]);

    pdfText.setUnavailable(false);
    world.clock.ms = t0 + 10 * MINUTE;
    await runPageArticles(world, feedId);

    const article = await articleByUrl(feedId, url);
    expect(article).toMatchObject({ title: "資料" });
    expect(await pdfKeyOf(article?.id ?? "")).toMatch(/^pdf\//);
    expect(await pdfAttemptCount(feedId)).toBe(2);
    expect(await queueRows(feedId)).toEqual([]);
  });
});
