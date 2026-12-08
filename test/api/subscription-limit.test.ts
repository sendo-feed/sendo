import { afterEach, describe, expect, it, vi } from "vitest";
import { findFeedByUrl } from "../../src/db/feeds";
import { countActiveSubscriptions } from "../../src/db/subscriptions";
import { runJob } from "../../src/jobs";
import type { Job } from "../../src/jobs/job";
import type { Platform } from "../../src/platform";
import { createPageFeedReader, loadNativeModule } from "../../src/platform/node/native";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import { NATIVE_MODULE, testDb } from "../db";
import {
  createTestPlatform,
  createUser,
  fakeFetch,
  recordingSyncUpdates,
  requestApp,
  statementHook,
  useHostGateInterval,
} from "../helpers";

// 同じホストへの取得の間隔は確かめないので、1 秒を待たない（間隔は test/jobs/page-content.test.ts などで確かめる）
useHostGateInterval(0);

/*
 * 利用者ごとの購読の数の上限（docs/decisions/subscriptions.md）。REST の購読と OPML の取り込み。MCP は
 * test/mcp/mcp.test.ts、Discord は test/api/discord.test.ts で確かめる。
 */

const pageFeed = createPageFeedReader(loadNativeModule(NATIVE_MODULE));

const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><title>Blog</title>
  <link>https://blog.example/</link><item><title>a</title><link>https://blog.example/a</link></item>
</channel></rss>`;

/** どの URL もフィードとして読める fetch */
function feedsEverywhere() {
  return fakeFetch((url) => {
    if (url.pathname === "/robots.txt") return new Response("");
    return new Response(RSS);
  });
}

function limitedPlatform(limit: number, overrides: Partial<Platform> = {}) {
  return createTestPlatform({
    fetch: feedsEverywhere().fetch,
    configValues: { ...defaultConfigValues(), subscriptionsPerUserCount: limit },
    ...overrides,
  });
}

const feedUrl = () => `https://${crypto.randomUUID()}.example.com/feed.xml`;

type FeedJson = { feed: { id: string; url: string } };

async function subscribe(platform: Platform, token: string, json: Record<string, unknown>) {
  return requestApp(platform, "/api/v1/feeds", { method: "POST", json, token });
}

async function feedRows(url: string) {
  return (
    (await testDb
      .prepare("SELECT count(*) AS n FROM feeds WHERE url = ?")
      .bind(url)
      .first<number>("n")) ?? 0
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("購読の数の上限（REST）", () => {
  it("上限ちょうどまで購読でき、1 つ超えると 422（subscription_limit_reached）で、フィードも作らず取得も積まない", async () => {
    const user = await createUser();
    const { platform, enqueued } = limitedPlatform(2);
    for (const url of [feedUrl(), feedUrl()]) {
      expect((await subscribe(platform, user.token, { url })).status).toBe(201);
    }
    enqueued.length = 0;

    const over = feedUrl();
    const res = await subscribe(platform, user.token, { url: over });

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "subscription_limit_reached" } });
    expect(await feedRows(over)).toBe(0);
    expect(enqueued).toEqual([]);
    expect(await countActiveSubscriptions(platform.db, user.id)).toBe(2);
  });

  it("ほかの人が購読しているフィードも、上限なら購読せず、取得を積まない。すでに購読しているフィードは 200 で返す", async () => {
    const owner = await createUser();
    const user = await createUser();
    const { platform, enqueued } = limitedPlatform(1);
    const shared = feedUrl();
    expect((await subscribe(platform, owner.token, { url: shared })).status).toBe(201);
    const mine = feedUrl();
    const first = await subscribe(platform, user.token, { url: mine });
    expect(first.status).toBe(201);
    const { feed } = (await first.json()) as FeedJson;
    enqueued.length = 0;

    const refused = await subscribe(platform, user.token, { url: shared });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ error: { code: "subscription_limit_reached" } });

    const again = await subscribe(platform, user.token, { url: mine });
    expect(again.status).toBe(200);
    expect(((await again.json()) as FeedJson).feed.id).toBe(feed.id);
    expect(enqueued).toEqual([]);
  });

  it("購読をやめると数が戻り、また購読できる。やめたフィードを購読し直すのも新しい購読として数える", async () => {
    const user = await createUser();
    const { platform } = limitedPlatform(1);
    const first = feedUrl();
    const created = await subscribe(platform, user.token, { url: first });
    const { feed } = (await created.json()) as FeedJson;
    const second = feedUrl();
    expect((await subscribe(platform, user.token, { url: second })).status).toBe(422);

    const removed = await requestApp(platform, `/api/v1/feeds/${feed.id}`, {
      method: "DELETE",
      token: user.token,
    });
    expect(removed.status).toBe(204);
    expect((await subscribe(platform, user.token, { url: second })).status).toBe(201);
    // やめたフィードを購読し直すのは新しい購読なので、上限に達していれば断る
    expect((await subscribe(platform, user.token, { url: first })).status).toBe(422);
  });

  it("ワークスペースをまたいで 1 つの数として数える", async () => {
    const user = await createUser();
    const { platform } = limitedPlatform(2);
    const created = await requestApp(platform, "/api/v1/workspaces", {
      method: "POST",
      json: { name: "Personal" },
      token: user.token,
    });
    const { workspace } = (await created.json()) as { workspace: { id: string } };
    expect((await subscribe(platform, user.token, { url: feedUrl() })).status).toBe(201);
    expect(
      (await subscribe(platform, user.token, { url: feedUrl(), workspaceId: workspace.id })).status,
    ).toBe(201);

    expect(
      (await subscribe(platform, user.token, { url: feedUrl(), workspaceId: workspace.id })).status,
    ).toBe(422);
    expect((await subscribe(platform, user.token, { url: feedUrl() })).status).toBe(422);
  });

  it("並んで購読しても上限を超えない。数えるのと購読を作るのが同じ文の中にある", async () => {
    const user = await createUser();
    const base = limitedPlatform(2);
    expect((await subscribe(base.platform, user.token, { url: feedUrl() })).status).toBe(201);
    const later = feedUrl();
    let raced: Response | undefined;
    // 1 本目が購読を作る直前に、2 本目の購読を最後まで進める
    const hook = statementHook(/^\s*insert into "subscriptions"/i, async () => {
      raced = await subscribe(platform, user.token, { url: later });
    });
    const { platform, enqueued } = limitedPlatform(2, { db: hook.db });

    const first = await subscribe(platform, user.token, { url: feedUrl() });

    expect(hook.fired()).toBe(true);
    expect(raced?.status).toBe(201);
    expect(first.status).toBe(422);
    expect(await countActiveSubscriptions(platform.db, user.id)).toBe(2);
    // 断った購読のフィードは、間に作られていても取得を積まない
    const laterFeed = await findFeedByUrl(platform.db, later);
    expect(enqueued).toEqual([{ type: "fetch-feed", feedId: laterFeed?.id }]);
  });

  it("すでに上限を超えている利用者は、今の購読を保ち、上限を下回るまで新しい購読を断る", async () => {
    const user = await createUser();
    const before = limitedPlatform(3);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await subscribe(before.platform, user.token, { url: feedUrl() });
      ids.push(((await res.json()) as FeedJson).feed.id);
    }
    // 上限を 2 に下げて起動し直した
    const { platform } = limitedPlatform(2);
    const listed = await requestApp(platform, "/api/v1/feeds", { token: user.token });
    expect(((await listed.json()) as { items: unknown[] }).items).toHaveLength(3);
    expect((await subscribe(platform, user.token, { url: feedUrl() })).status).toBe(422);

    const remove = (id: string) =>
      requestApp(platform, `/api/v1/feeds/${id}`, { method: "DELETE", token: user.token });
    await remove(ids[0] ?? "");
    // 2 本で、まだ上限ちょうど
    expect((await subscribe(platform, user.token, { url: feedUrl() })).status).toBe(422);
    await remove(ids[1] ?? "");
    expect((await subscribe(platform, user.token, { url: feedUrl() })).status).toBe(201);
  });

  it("記事の一覧のページから作るフィードも、上限なら作らずに断る。すでに購読している一覧のページは 200 で返す", async () => {
    const user = await createUser();
    const host = `${crypto.randomUUID()}.example.com`;
    const cards = [1, 2, 3]
      .map((i) => `<article class="post"><a href="/posts/${i}"><h3>記事 ${i}</h3></a></article>`)
      .join("");
    const { fetch } = fakeFetch((url) => {
      if (url.pathname === "/robots.txt") return new Response("");
      if (url.hostname === host && (url.pathname === "/news" || url.pathname === "/blog")) {
        return new Response(
          `<!doctype html><html><head><title>ブログ</title></head><body>${cards}</body></html>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      return new Response("not found", { status: 404 });
    });
    const { platform, enqueued } = limitedPlatform(1, { fetch, pageFeed });
    const created = await subscribe(platform, user.token, { url: `https://${host}/news` });
    expect(created.status).toBe(201);
    enqueued.length = 0;

    const again = await subscribe(platform, user.token, { url: `https://${host}/news` });
    expect(again.status).toBe(200);
    const refused = await subscribe(platform, user.token, { url: `https://${host}/blog` });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ error: { code: "subscription_limit_reached" } });
    expect(await feedRows(`https://${host}/blog`)).toBe(0);
    expect(enqueued).toEqual([]);
  });

  it("サイトマップの方式のフィードも、上限なら作らずに断る", async () => {
    const user = await createUser();
    const host = `${crypto.randomUUID()}.example.com`;
    const sitemap = `<?xml version="1.0"?><urlset>${[1, 2, 3]
      .map((i) => `<url><loc>https://${host}/inside/post-${i}</loc></url>`)
      .join("")}</urlset>`;
    const { fetch } = fakeFetch((url) => {
      if (url.pathname === "/robots.txt") return new Response("");
      if (url.hostname === host && url.pathname === "/news") {
        return new Response(
          "<html><head><title>ニュース</title></head><body><div id=root></div></body></html>",
          { headers: { "content-type": "text/html" } },
        );
      }
      if (url.hostname === host && url.pathname === "/sitemap.xml") {
        return new Response(sitemap, { headers: { "content-type": "application/xml" } });
      }
      return new Response("not found", { status: 404 });
    });
    expect(
      (await subscribe(limitedPlatform(1).platform, user.token, { url: feedUrl() })).status,
    ).toBe(201);
    const { platform, enqueued } = limitedPlatform(1, { fetch, pageFeed });

    const refused = await subscribe(platform, user.token, {
      url: `https://${host}/news`,
      sitemapPrefixes: ["/inside/"],
    });

    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ error: { code: "subscription_limit_reached" } });
    expect(await feedRows(`https://${host}/news`)).toBe(0);
    expect(enqueued).toEqual([]);
  });
});

function opml(urls: readonly string[]) {
  const outlines = urls.map((url) => `<outline text="f" xmlUrl="${url}"/>`).join("");
  return `<opml version="2.0"><body>${outlines}</body></opml>`;
}

function postOpml(platform: Platform, token: string, urls: readonly string[]) {
  return requestApp(platform, "/api/v1/opml", {
    method: "POST",
    body: opml(urls),
    headers: { "content-type": "text/x-opml" },
    token,
  });
}

async function runImports(platform: Platform, enqueued: Job[]) {
  const imports = enqueued.filter((job) => job.type === "import-feeds");
  enqueued.length = 0;
  for (const job of imports) await runJob(platform, job);
}

describe("購読の数の上限（OPML の取り込み）", () => {
  it("入りきらない分を、OPML の中の順で後ろから skipped に subscription_limit_reached で返し、積まない。すでに購読しているフィードは数えず、飛ばさない", async () => {
    const user = await createUser();
    const { platform, enqueued } = limitedPlatform(3);
    const subscribed = feedUrl();
    expect((await subscribe(platform, user.token, { url: subscribed })).status).toBe(201);
    enqueued.length = 0;
    const [a, b, c, d] = [feedUrl(), feedUrl(), feedUrl(), feedUrl()];

    const res = await postOpml(platform, user.token, [a, subscribed, b, c, d]);

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      accepted: 3,
      skippedCount: 2,
      skipped: [
        { url: c, reason: "subscription_limit_reached" },
        { url: d, reason: "subscription_limit_reached" },
      ],
    });
    const queued = enqueued.flatMap((job) =>
      job.type === "import-feeds" ? job.feeds.map((feed) => feed.url) : [],
    );
    expect(queued).toEqual([a, subscribed, b]);

    await runImports(platform, enqueued);
    expect(await countActiveSubscriptions(platform.db, user.id)).toBe(3);
    expect(await feedRows(c)).toBe(0);
    expect(await feedRows(d)).toBe(0);
    const fetched = enqueued.flatMap((job) => (job.type === "fetch-feed" ? [job.feedId] : []));
    expect(fetched).toHaveLength(2);
  });

  it("上限ちょうどに収まる OPML は飛ばさない", async () => {
    const user = await createUser();
    const { platform, enqueued } = limitedPlatform(2);
    const urls = [feedUrl(), feedUrl()];

    const res = await postOpml(platform, user.token, urls);

    expect(await res.json()).toEqual({ accepted: 2, skippedCount: 0, skipped: [] });
    await runImports(platform, enqueued);
    expect(await countActiveSubscriptions(platform.db, user.id)).toBe(2);
  });

  it("受け付けたあとに並んだ取り込みで超えた分は、仕事が 1 件ずつ失敗にし、フィードも取得も作らず、構造化ログにだけ出す", async () => {
    const user = await createUser();
    const { platform, enqueued } = limitedPlatform(3);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = [feedUrl(), feedUrl()];
    const second = [feedUrl(), feedUrl()];
    // 続けて 2 つ送り、前の仕事が動く前にあとのものも受け付ける
    expect(await (await postOpml(platform, user.token, first)).json()).toMatchObject({
      accepted: 2,
    });
    expect(await (await postOpml(platform, user.token, second)).json()).toMatchObject({
      accepted: 2,
    });

    const imports = enqueued.filter((job) => job.type === "import-feeds");
    await runImports(platform, enqueued);

    expect(await countActiveSubscriptions(platform.db, user.id)).toBe(3);
    // 仕事が動いた順に、上限までは購読する
    expect(await feedRows(second[0] ?? "")).toBe(1);
    expect(await feedRows(second[1] ?? "")).toBe(0);
    const fetched = enqueued.flatMap((job) => (job.type === "fetch-feed" ? [job.feedId] : []));
    expect(fetched).toHaveLength(3);
    expect(warn).toHaveBeenCalledWith("subscription_limit_reached", {
      userId: user.id,
      refused: 1,
      limit: 3,
    });

    // 失敗にした分はやり直さない。同じ仕事をもう一度動かしても、購読は増えず、すでに購読した分は保つ
    enqueued.length = 0;
    warn.mockClear();
    for (const job of imports) await runJob(platform, job);
    expect(await countActiveSubscriptions(platform.db, user.id)).toBe(3);
    expect(await feedRows(second[1] ?? "")).toBe(0);
    expect(enqueued.filter((job) => job.type === "fetch-feed")).toEqual([]);
    expect(warn).toHaveBeenCalledWith("subscription_limit_reached", {
      userId: user.id,
      refused: 1,
      limit: 3,
    });
  });

  it("仕事のときにすべて上限で断っても、先に作った OPML のフォルダを同期で知らせる", async () => {
    const user = await createUser();
    const base = limitedPlatform(1);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await requestApp(base.platform, "/api/v1/opml", {
      method: "POST",
      body: `<opml version="2.0"><body><outline text="News"><outline text="f" xmlUrl="${feedUrl()}"/></outline></body></opml>`,
      headers: { "content-type": "text/x-opml" },
      token: user.token,
    });
    expect(await res.json()).toMatchObject({ accepted: 1 });
    const imports = base.enqueued.filter((job) => job.type === "import-feeds");
    // 受け付けたあとに、別の購読で上限に達した
    expect((await subscribe(base.platform, user.token, { url: feedUrl() })).status).toBe(201);
    const { syncUpdates, notified } = recordingSyncUpdates();
    const { platform } = limitedPlatform(1, { syncUpdates });

    for (const job of imports) await runJob(platform, job);

    expect(await countActiveSubscriptions(platform.db, user.id)).toBe(1);
    const folders = (await (
      await requestApp(platform, "/api/v1/folders", { token: user.token })
    ).json()) as { items: { name: string }[] };
    expect(folders.items.map((folder) => folder.name)).toEqual(["News"]);
    expect(notified).toEqual([user.id]);
  });

  it("上限に達した利用者でも、すでに購読しているフィードは仕事で断らず、フォルダに入っていなければ OPML のフォルダに入れる", async () => {
    const user = await createUser();
    const { platform, enqueued } = limitedPlatform(1);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const subscribed = feedUrl();
    const created = await subscribe(platform, user.token, { url: subscribed });
    const { feed } = (await created.json()) as FeedJson;
    enqueued.length = 0;

    const res = await requestApp(platform, "/api/v1/opml", {
      method: "POST",
      body: `<opml version="2.0"><body><outline text="Tech"><outline text="f" xmlUrl="${subscribed}"/></outline></body></opml>`,
      headers: { "content-type": "text/x-opml" },
      token: user.token,
    });
    expect(await res.json()).toEqual({ accepted: 1, skippedCount: 0, skipped: [] });
    await runImports(platform, enqueued);

    const folders = (await (
      await requestApp(platform, "/api/v1/folders", { token: user.token })
    ).json()) as {
      items: { id: string; name: string }[];
    };
    const tech = folders.items.find((folder) => folder.name === "Tech");
    const listed = (await (
      await requestApp(platform, "/api/v1/feeds", { token: user.token })
    ).json()) as {
      items: { id: string; folderId: string | null }[];
    };
    expect(listed.items).toEqual([expect.objectContaining({ id: feed.id, folderId: tech?.id })]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("仕事がフィードを作ってから購読するまでに、ほかの購読で上限に達したら、購読せず取得も積まない", async () => {
    const user = await createUser();
    const base = limitedPlatform(1);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const url = feedUrl();
    expect((await postOpml(base.platform, user.token, [url])).status).toBe(202);
    const imports = base.enqueued.filter((job) => job.type === "import-feeds");
    let raced: Response | undefined;
    const hook = statementHook(/^\s*insert into "subscriptions"/i, async () => {
      raced = await subscribe(base.platform, user.token, { url: feedUrl() });
    });
    const { platform, enqueued } = limitedPlatform(1, { db: hook.db });

    for (const job of imports) await runJob(platform, job);

    expect(hook.fired()).toBe(true);
    expect(raced?.status).toBe(201);
    expect(await countActiveSubscriptions(platform.db, user.id)).toBe(1);
    // フィードは間に作られているが、購読がないので取得を積まない
    expect(await feedRows(url)).toBe(1);
    expect(enqueued).toEqual([]);
  });

  it("すでにあるフィードでも、仕事のときに上限なら購読しない", async () => {
    const owner = await createUser();
    const user = await createUser();
    const { platform, enqueued } = limitedPlatform(1);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const shared = feedUrl();
    expect((await subscribe(platform, owner.token, { url: shared })).status).toBe(201);
    expect((await postOpml(platform, user.token, [shared])).status).toBe(202);
    const imports = enqueued.filter((job) => job.type === "import-feeds");
    expect(imports).toHaveLength(1);
    // 受け付けたあとに、別の購読で上限に達した
    expect((await subscribe(platform, user.token, { url: feedUrl() })).status).toBe(201);
    enqueued.length = 0;

    for (const job of imports) await runJob(platform, job);

    expect(await countActiveSubscriptions(platform.db, user.id)).toBe(1);
    expect(enqueued).toEqual([]);
  });
});
