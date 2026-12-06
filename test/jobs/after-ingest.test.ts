import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insertArticles } from "../../src/db/articles";
import { connectDiscord } from "../../src/db/discord";
import { readStorageUsage } from "../../src/db/storage";
import { runJob } from "../../src/jobs";
import type { IngestEntry } from "../../src/jobs/after-ingest";
import type { Job } from "../../src/jobs/job";
import {
  createPageContentExtractor,
  createPageFeedReader,
  loadNativeModule,
} from "../../src/platform/node/native";
import { NATIVE_MODULE, testDb } from "../db";
import {
  clockedDatabase,
  createSessionHeaders,
  createTestPlatform,
  createUser,
  fakeFetch,
  requestApp,
  setStorageLimitBytes,
} from "../helpers";
import { createDevice, createPushService } from "../push-service";

/*
 * 記事を取り込んだあとの処理（src/jobs/after-ingest.ts）を、取り込みの入口ごとに並べて確かめる。入口は、本番と
 * 同じく取得の仕事（runJob）と REST API から動かし、受信箱に配られたか、タグの判定・ベル・ページを抜く・言語の
 * 判定・解析・索引・片付けの仕事が積まれたかを見る。組み合わせは入口ごとに今の振る舞いのまま（そろえない）。
 *
 * - タグの判定は、その人の判定待ちの行（フィードの前の記事）を直接入れておき、判定の仕事が積まれるかで見る
 *   （判定待ちの行を作る埋め込みの用意は手間がかかるため）
 * - ベルは、フィードにベルを付け、端末を登録して、前回の成功のあとの記事で通知の行が作られるかで見る
 * - 配る途中で落ちた回は、記事の行を直接入れてまねる
 *
 * 最後のテストは、afterIngest を呼ぶ場所（src/ のすべて）と、ここの入口の一覧を突き合わせる。呼ぶ場所を
 * 足したら、ENTRIES にも入口を足す。
 */

const native = loadNativeModule(NATIVE_MODULE);
const SECOND = 1000;
const HOUR = 60 * 60 * SECOND;

const ORIGIN = "https://reader.example.com";
const DISCORD = {
  clientId: "101",
  clientSecret: "test-discord-secret",
  botToken: "test-bot-token",
  redirectUri: `${ORIGIN}/api/v1/integrations/discord/callback`,
};
const DISCORD_USER = "102";
const DISCORD_EPOCH_MS = 1420070400000;
const READ = String((1 << 10) | (1 << 16));

type Step =
  | "delivered"
  | "judge"
  | "bell"
  | "extract"
  | "language"
  | "analysis"
  | "search"
  | "cleanUp"
  | "reclaimFeed";

beforeEach(async () => {
  await testDb.prepare("DELETE FROM page_article_queue").run();
  await testDb
    .prepare(
      "UPDATE storage_usage SET limit_bytes = 10737418240, feed_limit_bytes = 10737418240 WHERE id = 1",
    )
    .run();
  // 同じホストへの取得の順番（fetcher/host-gate.ts）を待たずに済むよう、時計を止めてテストが進める
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

function advance(ms: number) {
  vi.setSystemTime(Date.now() + ms);
}

/** RSS の 1 件 */
type Item = { guid: string; link?: string };

/** 公開フィード、一覧のページ、記事のページ、Discord、Web Push の配信元をそろえる */
function createWorld() {
  const host = `${crypto.randomUUID()}.example.com`;
  const rss = { items: [] as Item[], etag: '"v1"' };
  const list = { cards: [] as string[] };
  const discord = { messageIds: [] as string[] };
  const service = createPushService();
  const article = (id: string) => `https://${id}.example.net/posts/1`;
  const paragraphs = Array.from(
    { length: 8 },
    (_, i) =>
      `<p>これは記事の本文の段落 ${i} です。本文だと判断できるように、ある程度の長さの文章を、いくつかの段落に分けて書いておきます。</p>`,
  ).join("");
  const htmlResponse = (body: string) =>
    new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
  const fake = fakeFetch(async (url, init) => {
    if (service.has(url)) return service.receive(url, init);
    if (url.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /");
    if (url.origin === "https://discord.com") return discordResponse(url, discord.messageIds);
    if (url.hostname === host && url.pathname === "/feed.xml") {
      if (new Headers(init?.headers).get("if-none-match") === rss.etag) {
        return new Response(null, { status: 304, headers: { etag: rss.etag } });
      }
      const items = rss.items
        .map(
          (item) =>
            `<item><title>記事 ${item.guid}</title><guid>${item.guid}</guid>${
              item.link ? `<link>${item.link}</link>` : "<description>本文</description>"
            }<pubDate>${new Date(Date.now() - 60 * SECOND).toUTCString()}</pubDate></item>`,
        )
        .join("");
      return new Response(
        `<?xml version="1.0"?><rss version="2.0"><channel><title>Blog</title><link>https://${host}/</link>${items}</channel></rss>`,
        { headers: { etag: rss.etag, "content-type": "application/rss+xml" } },
      );
    }
    if (url.hostname === host && url.pathname === "/blog") {
      const cards = list.cards
        .map(
          (card) => `<article class="post"><a href="${card}"><h3>記事 ${card}</h3></a></article>`,
        )
        .join("");
      return htmlResponse(
        `<!doctype html><html><head><title>ブログ</title></head><body><main>${cards}</main></body></html>`,
      );
    }
    if (url.hostname.endsWith(".example.net")) {
      return htmlResponse(
        `<!doctype html><html><head><title>記事</title></head><body><nav>メニュー</nav><article><h1>見出し</h1>${paragraphs}</article></body></html>`,
      );
    }
    return new Response("not found", { status: 404 });
  });
  const clock = {
    get ms() {
      return Date.now();
    },
  };
  const { platform, enqueued } = createTestPlatform({
    db: clockedDatabase(clock),
    fetch: fake.fetch,
    now: () => new Date(),
    pageFeed: createPageFeedReader(native),
    pageContent: createPageContentExtractor(native),
    discord: DISCORD,
    push: { subject: "mailto:admin@example.com", readerOrigin: ORIGIN },
  });
  return {
    platform,
    enqueued,
    service,
    rss,
    list,
    discord,
    article,
    feedUrl: `https://${host}/feed.xml`,
    listUrl: `https://${host}/blog`,
  };
}

type World = ReturnType<typeof createWorld>;

/** Discord の API のうち、取得の仕事と購読が呼ぶものだけ（test/api/discord.test.ts と同じ形） */
function discordResponse(url: URL, messageIds: readonly string[]): Response {
  const path = url.pathname;
  if (path === "/api/v10/guilds/201") {
    return Response.json({
      owner_id: "104",
      icon: null,
      roles: [{ id: "201", permissions: READ }],
    });
  }
  if (path === "/api/v10/channels/301") {
    return Response.json({
      id: "301",
      guild_id: "201",
      type: 5,
      name: "releases",
      permission_overwrites: [],
    });
  }
  if (path.startsWith("/api/v10/guilds/201/members/")) return Response.json({ roles: [] });
  if (path === "/api/v10/channels/301/messages") {
    const after = url.searchParams.get("after");
    const limit = Number(url.searchParams.get("limit"));
    const ascending = [...messageIds].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
    const page =
      after === null
        ? ascending.slice(-limit)
        : ascending.filter((id) => BigInt(id) > BigInt(after)).slice(0, limit);
    return Response.json(
      page.reverse().map((id) => ({
        id,
        channel_id: "301",
        type: 0,
        content: `投稿 ${id}`,
        author: { username: "alice" },
        timestamp: new Date(Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS).toISOString(),
        attachments: [],
        embeds: [],
      })),
    );
  }
  return new Response(null, { status: 404 });
}

const messageIdAt = (ms: number) => ((BigInt(ms - DISCORD_EPOCH_MS) << 22n) + 1n).toString();

/** REST API で購読し、フィードの ID を返す */
async function subscribeByApi(world: World, token: string, url: string) {
  const res = await requestApp(world.platform, "/api/v1/feeds", {
    method: "POST",
    json: { url },
    token,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { feed: { id: string } }).feed.id;
}

/**
 * フィードにベルを付けて端末を登録し、フィードの今の記事に判定待ちの行を入れる（タグの判定の仕事が積まれるかを見る
 * ため）。前回の成功のあとに入る記事が、ベルで判定される
 */
async function prepareObservation(
  world: World,
  user: { id: string; token: string },
  feedId: string,
) {
  const bell = await requestApp(world.platform, "/api/v1/bells", {
    method: "POST",
    json: { feedId },
    token: user.token,
  });
  expect(bell.status).toBe(201);
  const device = await createDevice();
  const registered = await requestApp(world.platform, "/api/v1/push/registration", {
    method: "PUT",
    token: null,
    headers: await createSessionHeaders(user.id),
    json: { endpoint: world.service.endpoint(device), expirationTime: null, keys: device.keys },
  });
  expect(registered.status).toBe(204);
  const { results } = await testDb
    .prepare("SELECT id FROM articles WHERE feed_id = ?")
    .bind(feedId)
    .all<{ id: string }>();
  expect(results.length).toBeGreaterThan(0);
  for (const { id } of results) {
    await testDb
      .prepare("INSERT INTO tag_judge_queue (user_id, article_id) VALUES (?, ?)")
      .bind(user.id, id)
      .run();
  }
  advance(HOUR);
  world.enqueued.length = 0;
}

/** フィードの記事のうち、ids にないもの（この回に入った記事） */
async function articlesOf(feedId: string, except: readonly string[]) {
  const { results } = await testDb
    .prepare("SELECT id FROM articles WHERE feed_id = ?")
    .bind(feedId)
    .all<{ id: string }>();
  return results.map((row) => row.id).filter((id) => !except.includes(id));
}

/** 取り込みの回のあとに見えるもの。ids はこの回に入った（または配り直す）記事 */
async function observe(
  world: World,
  user: { id: string; token: string },
  ids: readonly string[],
): Promise<Step[]> {
  const jobs = world.enqueued;
  const touches = (job: Job) =>
    ("articleIds" in job && (job.articleIds ?? []).some((id) => ids.includes(id))) ||
    ("articleId" in job && ids.includes(job.articleId));
  const res = await requestApp(world.platform, "/api/v1/articles?limit=100", { token: user.token });
  const inbox = ((await res.json()) as { items: { id: string }[] }).items.map((item) => item.id);
  const { results: bells } = await testDb
    .prepare(
      `SELECT article_id FROM bell_notifications WHERE user_id = ? AND article_id IN (SELECT value FROM json_each(?))`,
    )
    .bind(user.id, JSON.stringify(ids))
    .all();
  const seen: Record<Step, boolean> = {
    delivered: ids.length > 0 && ids.every((id) => inbox.includes(id)),
    judge: jobs.some((job) => job.type === "judge-tags" && job.userId === user.id),
    bell: bells.length > 0,
    extract: jobs.some((job) => job.type === "extract-page" && touches(job)),
    language: jobs.some((job) => job.type === "detect-article-languages" && touches(job)),
    analysis: jobs.some((job) => job.type === "analyze-articles" && touches(job)),
    search: jobs.some((job) => job.type === "index-article-search"),
    cleanUp: jobs.some((job) => job.type === "clean-up"),
    reclaimFeed: jobs.some((job) => job.type === "reclaim-feed-storage"),
  };
  return (Object.keys(seen) as Step[]).filter((step) => seen[step]);
}

type Scenario = { expected: Step[]; run: () => Promise<Step[]> };

/** 公開フィードを購読し、1 件目を取り込んで、観察の準備をする */
async function feedWorld() {
  const world = createWorld();
  const user = await createUser();
  world.rss.items = [{ guid: "first", link: world.article("first") }];
  const feedId = await subscribeByApi(world, user.token, world.feedUrl);
  await runJob(world.platform, { type: "fetch-feed", feedId });
  const before = await articlesOf(feedId, []);
  await prepareObservation(world, user, feedId);
  return { world, user, feedId, before };
}

/** 一覧のページを購読し、1 件目の記事を取り込んで、観察の準備をし、2 件目の待ちの行を入れる */
async function pageWorld() {
  const world = createWorld();
  const user = await createUser();
  world.list.cards = [world.article(crypto.randomUUID())];
  const feedId = await subscribeByApi(world, user.token, world.listUrl);
  advance(2 * SECOND);
  await runJob(world.platform, { type: "fetch-feed", feedId });
  advance(2 * SECOND);
  await runJob(world.platform, { type: "fetch-page-articles", feedId });
  const before = await articlesOf(feedId, []);
  await prepareObservation(world, user, feedId);
  world.list.cards = [world.article(crypto.randomUUID()), ...world.list.cards];
  await runJob(world.platform, { type: "fetch-feed", feedId });
  advance(2 * SECOND);
  world.enqueued.length = 0;
  return { world, user, feedId, before };
}

/** 入口の一覧。afterIngest の入口の種類ごとに、本番の入口から動かして、見えたものを返す */
const ENTRIES: Record<IngestEntry["kind"], Scenario> = {
  feed: {
    expected: ["delivered", "judge", "bell", "extract", "language", "analysis", "search"],
    async run() {
      const { world, user, feedId, before } = await feedWorld();
      // URL のある記事は抜く仕事を、URL のない記事は解析を積む
      world.rss.items = [
        { guid: "first", link: world.article("first") },
        { guid: "linked", link: world.article("linked") },
        { guid: "unlinked" },
      ];
      world.rss.etag = '"v2"';
      expect(await runJob(world.platform, { type: "fetch-feed", feedId })).toBeUndefined();
      const ids = await articlesOf(feedId, before);
      expect(ids).toHaveLength(2);
      return observe(world, user, ids);
    },
  },
  "feed-not-modified": {
    expected: ["delivered", "judge"],
    async run() {
      const { world, user, feedId } = await feedWorld();
      // 前の回が、記事を入れたあと配る途中で落ちていた
      const id = crypto.randomUUID();
      await insertArticles(world.platform.db, [
        {
          id,
          feedId,
          guid: "crashed",
          url: null,
          title: "落ちた回の記事",
          publishedAt: new Date(),
        },
      ]);
      await runJob(world.platform, { type: "fetch-feed", feedId });
      return observe(world, user, [id]);
    },
  },
  "feed-storage-full": {
    expected: ["delivered", "judge", "cleanUp"],
    async run() {
      const { world, user, feedId } = await feedWorld();
      const id = crypto.randomUUID();
      await insertArticles(world.platform.db, [
        {
          id,
          feedId,
          guid: "crashed",
          url: null,
          title: "落ちた回の記事",
          publishedAt: new Date(),
        },
      ]);
      // 保存容量が上限に届いていて、新しい記事は入れない
      const usage = await readStorageUsage(world.platform.db);
      setStorageLimitBytes(world.platform, usage.bytes);
      world.rss.items = [{ guid: "new", link: world.article("new") }];
      world.rss.etag = '"v2"';
      const before = await articlesOf(feedId, []);
      await runJob(world.platform, { type: "fetch-feed", feedId });
      expect(await articlesOf(feedId, before)).toEqual([]);
      return observe(world, user, [id]);
    },
  },
  discord: {
    expected: ["delivered", "judge", "bell", "language", "analysis", "search"],
    async run() {
      const world = createWorld();
      const user = await createUser();
      await connectDiscord(world.platform.db, user.id, DISCORD_USER);
      world.discord.messageIds = [messageIdAt(Date.now() - 60 * SECOND)];
      const res = await requestApp(
        world.platform,
        `${ORIGIN}/api/v1/integrations/discord/subscriptions`,
        {
          method: "POST",
          json: { url: "https://discord.com/channels/201/301" },
          token: null,
          headers: await createSessionHeaders(user.id),
        },
      );
      expect(res.status).toBe(201);
      const { feedId } = (await res.json()) as { feedId: string };
      await runJob(world.platform, { type: "fetch-discord", feedId });
      const before = await articlesOf(feedId, []);
      await prepareObservation(world, user, feedId);
      world.discord.messageIds = [
        ...world.discord.messageIds,
        messageIdAt(Date.now() - 60 * SECOND),
      ];
      await runJob(world.platform, { type: "fetch-discord", feedId });
      const ids = await articlesOf(feedId, before);
      expect(ids).toHaveLength(1);
      return observe(world, user, ids);
    },
  },
  "page-article": {
    // 記事のページから本文を抜けたので、抜く仕事は積まず、解析を積む
    expected: ["delivered", "judge", "bell", "language", "analysis", "search"],
    async run() {
      const { world, user, feedId, before } = await pageWorld();
      await runJob(world.platform, { type: "fetch-page-articles", feedId });
      const ids = await articlesOf(feedId, before);
      expect(ids).toHaveLength(1);
      return observe(world, user, ids);
    },
  },
  "page-article-refused": {
    expected: ["cleanUp"],
    async run() {
      const { world, user, feedId, before } = await pageWorld();
      // 取りにいく前の確かめは通るが、記事の行は全体の上限で断られる
      const usage = await readStorageUsage(world.platform.db);
      setStorageLimitBytes(world.platform, usage.bytes + 1000);
      await runJob(world.platform, { type: "fetch-page-articles", feedId });
      expect(await articlesOf(feedId, before)).toEqual([]);
      return observe(world, user, []);
    },
  },
};

describe("記事を取り込んだあとの処理（src/jobs/after-ingest.ts）", () => {
  it.each(Object.entries(ENTRIES))(
    "%s の入口は、今と同じ組み合わせで後処理をする",
    async (_, scenario) => {
      expect(await scenario.run()).toEqual(scenario.expected);
    },
  );

  it("afterIngest を呼ぶ場所は、入口の一覧（ENTRIES）と 1 対 1 に対応する", () => {
    const root = path.resolve(import.meta.dirname, "../../src");
    const files = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && file !== path.join("jobs", "after-ingest.ts"))
      .map((file) => ({ file, text: readFileSync(path.join(root, file), "utf8") }));
    const calls: { file: string; kind: string | undefined }[] = [];
    for (const { file, text } of files) {
      for (const match of text.matchAll(/\bafterIngest\s*\(/g)) {
        // 呼ぶ場所は、入口の種類を文字で書く（afterIngest(platform, { kind: "…", … })）
        const kind = /^afterIngest\s*\(\s*[\w.]+\s*,\s*\{\s*kind:\s*"([\w-]+)"/.exec(
          text.slice(match.index),
        )?.[1];
        calls.push({ file, kind });
      }
    }
    expect(calls.filter((call) => call.kind === undefined)).toEqual([]);
    const kinds = calls.map((call) => call.kind).sort();
    // 1 つの入口の種類を呼ぶ場所は 1 つ。呼ぶ場所を足したら、入口の種類とこの一覧を足す
    expect(kinds).toEqual(Object.keys(ENTRIES).sort());
  });
});
