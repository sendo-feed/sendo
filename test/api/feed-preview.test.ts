import { gzipSync } from "node:zlib";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { FETCH_KINDS } from "../../src/fetcher/fetch-kinds";
import { GateTicket } from "../../src/fetcher/host-gate";
import { hostGate, SAME_HOST_INTERVAL_MS } from "../../src/fetcher/polite-fetch";
import { FIXED_VALUES } from "../../src/platform/config-values";
import { createPageFeedReader, loadNativeModule } from "../../src/platform/node/native";
import { NATIVE_MODULE, testDb } from "../db";
import {
  createTestPlatform,
  createUser,
  fakeFetch,
  requestApp,
  runWithFakeClock,
  useHostGateInterval,
} from "../helpers";
import { timeoutAfterWaiting } from "../timeouts";
import { timingTest } from "../timing";

/*
 * 購読する前のプレビュー（docs/decisions/page-feed-discovery.md の 2〜4、7、11、12）。
 * カードの見つけ方の細かい規則は、crates/page-feed のテストで確かめる。
 */

// 同じホストへの取得の間隔は確かめないので、1 秒を待たない（間隔は test/jobs/page-content.test.ts などで確かめる）
useHostGateInterval(0);

const pageFeed = createPageFeedReader(loadNativeModule(NATIVE_MODULE));

const html = (body: string, head = "<title>ブログ | Example</title>") =>
  `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

function card(href: string, title: string, date = "") {
  const time = date === "" ? "" : `<time datetime="${date}">${date}</time>`;
  return `<article class="post"><a href="${href}"><h3>${title}</h3></a>${time}</article>`;
}

const htmlResponse = (body: string) =>
  new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });

type Page = Response | ((url: URL) => Response | Promise<Response>);

/**
 * テストごとに重ならないホストのサイト。応答を本文ごと取り消す取得（HTTP の失敗、HTML でない応答）には、
 * clone した応答では取り消しが終わらないので、応答を作る関数を渡す。pages は、ホストを受けて「パスと応答」の組を返す。
 * 載せていないパスは 404、robots.txt は既定ですべて許す
 */
function site(pages: (host: string) => Record<string, Page>, robots = "User-agent: *\nAllow: /") {
  const host = `${crypto.randomUUID()}.example.com`;
  const table = pages(host);
  const fetched = fakeFetch(async (url) => {
    if (url.pathname === "/robots.txt") return new Response(robots);
    const page = url.hostname === host ? table[url.pathname + url.search] : undefined;
    if (page === undefined) return new Response("not found", { status: 404 });
    return typeof page === "function" ? page(url) : page.clone();
  });
  return { host, origin: `https://${host}`, ...fetched };
}

function preview(
  platform: ReturnType<typeof createTestPlatform>["platform"],
  url: string,
  init: Parameters<typeof requestApp>[2] = {},
) {
  return requestApp(platform, `/api/v1/feeds/preview?url=${encodeURIComponent(url)}`, init);
}

async function rowCounts() {
  const count = async (table: string) =>
    (await testDb.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>("n")) ?? 0;
  return {
    feeds: await count("feeds"),
    articles: await count("articles"),
    jobs: await count("job_queue"),
  };
}

describe("GET /api/v1/feeds/preview", () => {
  it("フィードのないサイトでは、一覧のページで見つかる記事を返し、状態を変えない", async () => {
    const s = site((host) => ({
      "/blog": htmlResponse(
        html(
          `<header><a href="/blog/about"><h1>このブログについて</h1></a></header><main>${[
            card("/blog/first", "最初の記事", "2026-11-30"),
            card("/blog/second#comments", "二つめの記事", "2026-11-29T09:00:00+09:00"),
            card("https://other.example.org/news/1", "別のホストの記事"),
            card(`https://www.${host}/blog/third`, "三つめの記事"),
            // 同じ記事（正規化すると同じ URL）と、サイトの最初のページは返さない
            card("/blog/first/?utm_source=top", "最初の記事（もう一度）"),
            card("/", "トップページ"),
          ].join("")}</main>`,
        ),
      ),
    }));
    const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });
    const before = await rowCounts();

    const res = await preview(platform, `${s.origin}/blog`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      kind: "page",
      feed: null,
      page: {
        url: `${s.origin}/blog`,
        title: "ブログ | Example",
        articles: [
          {
            url: `${s.origin}/blog/first`,
            title: "最初の記事",
            publishedAt: "2026-11-30T00:00:00.000Z",
            otherHost: false,
          },
          {
            url: `${s.origin}/blog/second`,
            title: "二つめの記事",
            publishedAt: "2026-11-29T00:00:00.000Z",
            otherHost: false,
          },
          {
            url: "https://other.example.org/news/1",
            title: "別のホストの記事",
            publishedAt: null,
            otherHost: true,
          },
          {
            // www. の有無は同じホストとみなす
            url: `https://www.${s.host}/blog/third`,
            title: "三つめの記事",
            publishedAt: null,
            otherHost: false,
          },
        ],
        sitemap: null,
      },
    });
    expect(await rowCounts()).toEqual(before);
  });

  it("フィードが見つかるページでは、そのフィードを返し、一覧のページとして読まない", async () => {
    const feedXml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title><link>https://x/</link><item><title>a</title><link>https://x/a</link></item></channel></rss>`;
    const s = site(() => ({
      "/": htmlResponse(
        html(
          card("/blog/first", "記事"),
          `<title>Site</title><link rel="alternate" type="application/rss+xml" href="/feed.xml">`,
        ),
      ),
      "/feed.xml": new Response(feedXml, { headers: { "content-type": "application/rss+xml" } }),
    }));
    const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

    const res = await preview(platform, `${s.origin}/`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      kind: "feed",
      feed: { url: `${s.origin}/feed.xml`, title: "Feed" },
      page: null,
    });
    // フィードの取得には robots.txt を当てない
    expect(s.calls.map((call) => new URL(call.url).pathname)).toEqual(["/", "/feed.xml"]);
  });

  it("記事のカードがなければ 422（no_articles）を返す", async () => {
    const s = site(() => ({ "/news": htmlResponse(html("<p>JavaScript で描くページ</p>")) }));
    const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

    const res = await preview(platform, `${s.origin}/news`);

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "no_articles" } });
  });

  it("一覧のページが robots.txt で許されていなければ、取りにいかずに 422（robots_disallowed）を返す", async () => {
    const s = site(
      () => ({ "/blog": htmlResponse(html(card("/blog/a", "記事"))) }),
      "User-agent: Sendo\nDisallow: /blog",
    );
    const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

    const res = await preview(platform, `${s.origin}/blog`);

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "robots_disallowed" } });
    // フィードを探す取得（robots.txt を当てない）の 1 回だけで、一覧のページとしては取りにいかない
    expect(s.calls.map((call) => new URL(call.url).pathname)).toEqual(["/blog", "/robots.txt"]);
  });

  it.each([
    [
      "3MB を超えるページ",
      () => htmlResponse(`${html(card("/blog/a", "記事"))}${" ".repeat(3 * 1024 * 1024)}`),
    ],
    [
      "HTML でない応答",
      () =>
        new Response(Uint8Array.of(137, 80, 78, 71), { headers: { "content-type": "image/png" } }),
    ],
  ])("%sは 422（fetch_failed）を返す", async (_, respond) => {
    const s = site(() => ({ "/page": respond }));
    const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

    const res = await preview(platform, `${s.origin}/page`);

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "fetch_failed" } });
  });

  it("3MB ちょうどのページは読む", async () => {
    const page = html(card("/blog/a", "記事"));
    const body = page + " ".repeat(3 * 1024 * 1024 - new TextEncoder().encode(page).length);
    const s = site(() => ({ "/exact": htmlResponse(body) }));
    const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

    const res = await preview(platform, `${s.origin}/exact`);

    expect(res.status).toBe(200);
  });

  it("一覧のページがリダイレクトすると、行き先の robots.txt を確かめ、行き先のホストと比べて返す", async () => {
    const from = `${crypto.randomUUID()}.example.com`;
    const to = `${crypto.randomUUID()}.example.com`;
    const fetched = fakeFetch((url) => {
      if (url.hostname === from && url.pathname === "/blog") {
        return new Response(null, { status: 301, headers: { location: `https://${to}/blog` } });
      }
      if (url.hostname === to && url.pathname === "/robots.txt") return new Response("");
      if (url.hostname === to && url.pathname === "/blog") {
        return htmlResponse(
          html(`${card("/blog/a", "記事 A")}${card(`https://${from}/old`, "元のホストの記事")}`),
        );
      }
      return new Response("not found", { status: 404 });
    });
    const { platform } = createTestPlatform({ fetch: fetched.fetch, pageFeed });

    const res = await preview(platform, `https://${from}/blog`);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      kind: "page",
      page: {
        url: `https://${to}/blog`,
        articles: [
          { url: `https://${to}/blog/a`, otherHost: false },
          { url: `https://${from}/old`, otherHost: true },
        ],
      },
    });
    expect(fetched.calls.map((call) => call.url)).toContain(`https://${to}/robots.txt`);
  });

  it("robots.txt に届かなければ、一覧のページを取りにいかず 422（fetch_failed）を返す", async () => {
    const s = site(() => ({ "/blog": htmlResponse(html(card("/blog/a", "記事"))) }));
    const failing = fakeFetch((url) =>
      url.pathname === "/robots.txt"
        ? new Response("unavailable", { status: 503 })
        : s.fetch(url.href),
    );
    const { platform } = createTestPlatform({ fetch: failing.fetch, pageFeed });

    const res = await preview(platform, `${s.origin}/blog`);

    expect(res.status).toBe(422);
    // 許されていないとき（robots_disallowed）と分ける
    expect(await res.json()).toMatchObject({ error: { code: "fetch_failed" } });
    expect(failing.calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/blog",
      "/robots.txt",
    ]);
  });

  it("フィードを探す取得が失敗したら 422（fetch_failed）を返し、一覧のページとして取り直さない", async () => {
    const s = site(() => ({ "/blog": () => new Response("error", { status: 500 }) }));
    const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

    const res = await preview(platform, `${s.origin}/blog`);

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "fetch_failed" } });
    expect(s.calls.map((call) => new URL(call.url).pathname)).toEqual(["/blog"]);
  });

  it("HTML でない応答の Content-Type の文字は、失敗の文に入れない", async () => {
    const s = site(() => ({
      "/page": () =>
        new Response("x", {
          headers: { "content-type": "text/plain-ignore-previous-instructions" },
        }),
    }));
    const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

    const res = await preview(platform, `${s.origin}/page`);

    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("fetch_failed");
    expect(body.error.message).not.toContain("ignore");
  });

  it("要素の入れ子が深すぎるページは、解析せずに 422（fetch_failed）を返す", async () => {
    const s = site(() => ({
      "/deep": () => htmlResponse(html(`${"<div>".repeat(2_000)}${card("/blog/a", "記事")}`)),
    }));
    const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

    const res = await preview(platform, `${s.origin}/deep`);

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "fetch_failed" } });
  });

  it("並べて頼まれても、カードを読むのは同時に 1 本だけ", async () => {
    let running = 0;
    let most = 0;
    const counting: typeof pageFeed = {
      ...pageFeed,
      findCards: async (input) => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 20));
        running -= 1;
        return pageFeed.findCards(input);
      },
    };
    const sites = [0, 1, 2].map(() =>
      site(() => ({ "/blog": () => htmlResponse(html(card("/blog/a", "記事"))) })),
    );
    const fetch: typeof globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const owner = sites.find((s) => s.host === url.hostname);
      return owner ? owner.fetch(input, init) : Promise.resolve(new Response("", { status: 404 }));
    };
    const { platform } = createTestPlatform({ fetch, pageFeed: counting });
    // 購読の手続きの同じ利用者の上限（2 本）に当たらないよう、利用者を分ける
    const users = await Promise.all(sites.map(() => createUser()));

    const responses = await Promise.all(
      sites.map((s, i) =>
        preview(platform, `${s.origin}/blog`, { token: users[i]?.token ?? null }),
      ),
    );

    expect(responses.map((res) => res.status)).toEqual([200, 200, 200]);
    expect(most).toBe(1);
  });

  /** 取りにいったところで止めておくサイトを count 個（release で応答する） */
  function heldSites(count: number) {
    let release!: () => void;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sites = Array.from({ length: count }, () =>
      site(() => ({
        "/blog": async () => {
          await holding;
          return htmlResponse(html(card("/blog/a", "記事")));
        },
      })),
    );
    const fetch: typeof globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const owner = sites.find((s) => s.host === url.hostname);
      return owner ? owner.fetch(input, init) : Promise.resolve(new Response("", { status: 404 }));
    };
    return { sites, fetch, release };
  }

  it("同じ利用者は 2 本ちょうどまで進め、3 本目は取りにいかずに 429（too_many_subscribe_requests）と Retry-After で断る。購読とフィードの候補も合わせて数える", async () => {
    const { sites, fetch, release } = heldSites(5);
    const { platform } = createTestPlatform({ fetch, pageFeed });

    const running = sites.slice(0, 2).map((s) => preview(platform, `${s.origin}/blog`));
    await vi.waitFor(() => expect(sites.slice(0, 2).every((s) => s.calls.length > 0)).toBe(true));
    const busy = await preview(platform, `${sites[2]?.origin}/blog`);
    const subscribe = await requestApp(platform, "/api/v1/feeds", {
      method: "POST",
      json: { url: `${sites[3]?.origin}/blog` },
    });
    const discover = await requestApp(
      platform,
      `/api/v1/feeds/discover?url=${encodeURIComponent(`${sites[4]?.origin}/blog`)}`,
    );
    // ほかの利用者は、まだ受ける（全体の上限の手前）
    const other = await createUser();
    const othersTurn = preview(platform, `${sites[2]?.origin}/blog`, { token: other.token });
    await vi.waitFor(() => expect(sites[2]?.calls.length).toBeGreaterThan(0));
    release();
    const done = await Promise.all([...running, othersTurn]);

    for (const res of [busy, subscribe, discover]) {
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toMatch(/^\d+$/);
      expect(await res.json()).toMatchObject({ error: { code: "too_many_subscribe_requests" } });
    }
    expect(sites[3]?.calls).toEqual([]);
    expect(sites[4]?.calls).toEqual([]);
    expect(done.map((res) => res.status)).toEqual([200, 200, 200]);
    // 終わったあとは、また受ける
    expect((await preview(platform, `${sites[3]?.origin}/blog`)).status).toBe(200);
  });

  it("全体では 8 本ちょうどまで進め、9 本目はほかの利用者でも 429 で断る", async () => {
    const { sites, fetch, release } = heldSites(9);
    const { platform } = createTestPlatform({ fetch, pageFeed });
    const users = await Promise.all(sites.map(() => createUser()));

    const running = sites
      .slice(0, 8)
      .map((s, i) =>
        preview(platform, `${s.origin}/blog`, { token: users[Math.floor(i / 2)]?.token ?? null }),
      );
    await vi.waitFor(() => expect(sites.slice(0, 8).every((s) => s.calls.length > 0)).toBe(true));
    const busy = await preview(platform, `${sites[8]?.origin}/blog`, {
      token: users[8]?.token ?? null,
    });
    release();
    const done = await Promise.all(running);

    expect(busy.status).toBe(429);
    expect(sites[8]?.calls).toEqual([]);
    expect(done.map((res) => res.status)).toEqual(Array(8).fill(200));
    expect(
      (await preview(platform, `${sites[8]?.origin}/blog`, { token: users[8]?.token ?? null }))
        .status,
    ).toBe(200);
  });

  it("同じホストの順番を待つ間も、リクエスト全体で 2 分たつか相手が切断したら打ち切り、取れなかったときと同じ 422（fetch_failed）にして枠を返す", async () => {
    let release!: () => void;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sites = [0, 1, 2, 3].map(() =>
      site(() => ({ "/blog": () => htmlResponse(html(card("/blog/a", "記事"))) })),
    );
    const fetch: typeof globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const owner = sites.find((s) => s.host === url.hostname);
      return owner ? owner.fetch(input, init) : Promise.resolve(new Response("", { status: 404 }));
    };
    const { platform } = createTestPlatform({ fetch, pageFeed });
    // どのホストも、ほかの取得が順番を持ったまま終わらない
    const holders = sites.map((s) =>
      hostGate.run(s.host, new GateTicket("background"), () => holding),
    );
    /** フィードを探す取得（順番を待たない）が終わり、一覧のページの取得が順番に並ぶまで待つ */
    const queued = async (s: (typeof sites)[number]) => {
      while (s.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
      for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
    };
    const minutes = FIXED_VALUES.subscribeRequestMinutes.value;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const running = sites.slice(0, 2).map((s) => preview(platform, `${s.origin}/blog`));
      for (const s of sites.slice(0, 2)) await queued(s);
      expect((await preview(platform, `${sites[3]?.origin}/blog`)).status).toBe(429);
      // 期限の手前では打ち切らない
      vi.advanceTimersByTime(minutes * 60_000 - 1);
      expect((await preview(platform, `${sites[3]?.origin}/blog`)).status).toBe(429);
      vi.advanceTimersByTime(1);
      for (const res of await Promise.all(running)) {
        expect(res.status).toBe(422);
        expect(await res.json()).toMatchObject({ error: { code: "fetch_failed" } });
      }
      // 枠が戻っている。相手が切断したときも、打ち切って枠を返す
      const controller = new AbortController();
      const cut = preview(platform, `${sites[2]?.origin}/blog`, { signal: controller.signal });
      await queued(sites[2] as (typeof sites)[number]);
      controller.abort();
      expect((await cut).status).toBe(422);
      // 断ったときは取りにいかなかった相手にも、枠が戻れば取りにいく
      expect(sites[3]?.calls).toEqual([]);
      const other = preview(platform, `${sites[3]?.origin}/blog`);
      await queued(sites[3] as (typeof sites)[number]);
      vi.advanceTimersByTime(minutes * 60_000);
      expect((await other).status).toBe(422);
    } finally {
      vi.useRealTimers();
      release();
      await Promise.all(holders);
    }
  });

  it("robots.txt を取っている間に打ち切っても、届かなかったという結果をほかの取得に残さない", async () => {
    let hang = true;
    let robotsCalls = 0;
    const s = site(() => ({ "/blog": () => htmlResponse(html(card("/blog/a", "記事"))) }));
    // robots.txt は、hang の間は応答せず、本物の fetch と同じく中断されたら失敗する
    const fetch: typeof globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname !== "/robots.txt" || !hang) return s.fetch(input, init);
      robotsCalls++;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
          once: true,
        });
      });
    };
    const { platform } = createTestPlatform({ fetch, pageFeed });
    const controller = new AbortController();
    const cut = preview(platform, `${s.origin}/blog`, { signal: controller.signal });
    await vi.waitFor(() => expect(robotsCalls).toBe(1));
    controller.abort();
    const res0 = await cut;
    // 許されていないとはせず、取れなかったときと同じ失敗にする
    expect(res0.status).toBe(422);
    expect(await res0.json()).toMatchObject({ error: { code: "fetch_failed" } });

    hang = false;
    const res = await preview(platform, `${s.origin}/blog`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ kind: "page" });
  });

  it("購読も、同じホストの順番を待つ間に 2 分たったら打ち切り、フィードも購読も作らずに 422（fetch_failed）を返す", async () => {
    let release!: () => void;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    const s = site(() => ({ "/blog": () => htmlResponse(html(card("/blog/a", "記事"))) }));
    const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });
    const holder = hostGate.run(s.host, new GateTicket("background"), () => holding);
    const before = await rowCounts();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const subscribing = requestApp(platform, "/api/v1/feeds", {
        method: "POST",
        json: { url: `${s.origin}/blog` },
      });
      while (s.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
      for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
      vi.advanceTimersByTime(FIXED_VALUES.subscribeRequestMinutes.value * 60_000);
      const res = await subscribing;
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: { code: "fetch_failed" } });
    } finally {
      vi.useRealTimers();
      release();
      await holder;
    }
    expect(await rowCounts()).toEqual(before);
  });

  it("取得が許されていない URL は 400 を返す", async () => {
    const { platform } = createTestPlatform({ pageFeed });

    const res = await preview(platform, "http://127.0.0.1/blog");

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "url_not_allowed" } });
  });

  it("同じホストの抜く仕事が順番を待っていても、プレビューの取得を先にする", async () => {
    let release!: () => void;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    const s = site(() => ({
      "/blog": () => {
        order.push("preview");
        return htmlResponse(html(card("/blog/a", "記事")));
      },
    }));
    const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });
    // 抜く仕事が 1 本動いていて、もう 1 本が順番を待っている
    const running = hostGate.run(s.host, new GateTicket("background"), () => holding);
    const waiting = hostGate.run(s.host, new GateTicket("background"), async () => {
      order.push("background");
    });

    const requested = preview(platform, `${s.origin}/blog`);
    // フィードを探す取得（順番を待たない）が終わり、一覧のページの取得が順番に並ぶまで待つ
    await vi.waitFor(() => expect(s.calls.length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await running;
    const res = await requested;
    await waiting;

    expect(res.status).toBe(200);
    // 1 回目はフィードを探す取得（順番を待たない）、2 回目が一覧のページとしての取得
    expect(order).toEqual(["preview", "preview", "background"]);
  });
});

/*
 * サイトマップの区切りの候補（docs/decisions/page-feed-sitemaps.md の 2、4、13）。サイトマップの読み方の細かい
 * 規則（`<loc>` の数え方、実体、lastmod）は、crates/page-feed のテストで確かめる。このファイルでは同じホストへの
 * 取得の間隔を待たない（useHostGateInterval。間隔が締め切りに食い込むことを確かめるテストだけ 1 秒に戻す）。実の時間を待つテストは、待つ長さの分、時間の上限を延ばす。待つ長さは、
 * 1 つのファイルの上限（FETCH_KINDS.sitemap.timeoutMs、10 秒）より短い。その上限で切れることは、偽の時計
 * （runWithFakeClock）で、実際には待たずに確かめる
 */

const SLOW = timeoutAfterWaiting(FETCH_KINDS.sitemap.timeoutMs);

const xmlResponse = (body: string | Uint8Array, type = "application/xml") =>
  new Response(body, { headers: { "content-type": type } });

const urlset = (urls: readonly string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls
    .map((url) => `<url><loc>${url}</loc><lastmod>2026-11-30</lastmod></url>`)
    .join("")}</urlset>`;

const sitemapIndex = (children: readonly string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${children
    .map((url) => `<sitemap><loc>${url}</loc></sitemap>`)
    .join("")}</sitemapindex>`;

/** JavaScript で記事を描く一覧のページ（同じホストのカードは 0 件） */
const scriptPage = (cards = "") =>
  htmlResponse(html(`<div id="root"></div><script>render()</script>${cards}`));

/** origin の下の、パスの先頭が prefix の URL を count 件 */
const pages = (origin: string, prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${origin}${prefix}post-${i + 1}`);

const paths = (calls: readonly { url: string }[]) =>
  calls.map((call) => new URL(call.url).pathname);

describe("GET /api/v1/feeds/preview（サイトマップ）", () => {
  it(
    "別のオリジン（www.）のサイトマップの robots.txt を取っている間に打ち切っても、届かなかったという結果を残さない",
    async () => {
      const host = `${crypto.randomUUID()}.example.com`;
      const www = `www.${host}`;
      let hang = true;
      let wwwRobots = 0;
      const fetch: typeof globalThis.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.hostname === www && url.pathname === "/robots.txt") {
          wwwRobots++;
          if (hang) {
            return new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
                once: true,
              });
            });
          }
          return Promise.resolve(new Response(""));
        }
        if (url.hostname === host && url.pathname === "/robots.txt") {
          return Promise.resolve(new Response(`Sitemap: https://${www}/sitemap.xml`));
        }
        if (url.hostname === host && url.pathname === "/news") return Promise.resolve(scriptPage());
        if (url.hostname === www && url.pathname === "/sitemap.xml") {
          return Promise.resolve(xmlResponse(urlset(pages(`https://${host}`, "/inside/", 3))));
        }
        return Promise.resolve(new Response("not found", { status: 404 }));
      };
      const { platform } = createTestPlatform({ fetch, pageFeed });
      const controller = new AbortController();
      const cut = preview(platform, `https://${host}/news`, { signal: controller.signal });
      await vi.waitFor(() => expect(wwwRobots).toBe(1), { timeout: SLOW });
      controller.abort();
      expect((await cut).status).toBe(422);

      hang = false;
      const res = await preview(platform, `https://${host}/news`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        page: { sitemap: { groups: [{ prefix: "/inside/", count: 3 }] } },
      });
    },
    SLOW,
  );

  it(
    "同じホストのカードが 0 件なら、サイトマップの同じホストの URL を区切りでまとめ、件数の多い順に返し、状態を変えない",
    async () => {
      const s = site((host) => {
        const origin = `https://${host}`;
        return {
          "/news": scriptPage(),
          "/sitemap.xml": xmlResponse(
            urlset([
              ...pages(origin, "/careers/", 2),
              ...pages(origin, "/inside/", 30),
              ...pages(origin, "/news/", 5),
              // 正規化すると同じ URL、区切りそのもの、最初のページ、パスの部分が 1 つの URL
              `${origin}/inside/post-1/?utm_source=x`,
              `${origin}/inside/`,
              `${origin}/`,
              `${origin}/about`,
              // 別のホストの URL はまとめに入れない
              ...pages("https://other.example.org", "/inside/", 40),
            ]),
          ),
        };
      });
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });
      const before = await rowCounts();

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        kind: "page",
        feed: null,
        page: {
          url: `${s.origin}/news`,
          title: "ブログ | Example",
          articles: [],
          sitemap: {
            partial: false,
            groups: [
              {
                prefix: "/inside/",
                count: 30,
                examples: pages(s.origin, "/inside/", 3),
              },
              { prefix: "/news/", count: 5, examples: pages(s.origin, "/news/", 3) },
              { prefix: "/careers/", count: 2, examples: pages(s.origin, "/careers/", 2) },
            ],
          },
        },
      });
      expect(await rowCounts()).toEqual(before);
      // robots.txt に Sitemap: の行がなければ /sitemap.xml を読む
      expect(paths(s.calls)).toEqual(["/news", "/robots.txt", "/news", "/sitemap.xml"]);
    },
    SLOW,
  );

  it(
    "robots.txt の Sitemap: の行のうち、同じホストのものだけを読む",
    async () => {
      const s = site(
        (host) => ({
          "/news": scriptPage(),
          "/sitemap.xml": xmlResponse(urlset(pages(`https://${host}`, "/default/", 3))),
          "/sitemaps/posts.xml": xmlResponse(urlset(pages(`https://${host}`, "/inside/", 4))),
        }),
        "",
      );
      const other = `${crypto.randomUUID()}.example.org`;
      const robots = `User-agent: *\nAllow: /\nSitemap: https://${other}/sitemap.xml\nSitemap: ${s.origin}/sitemaps/posts.xml\n`;
      const fetched = fakeFetch((url) =>
        url.pathname === "/robots.txt" ? new Response(robots) : s.fetch(url.href),
      );
      const { platform } = createTestPlatform({ fetch: fetched.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        page: { sitemap: { groups: [{ prefix: "/inside/", count: 4 }], partial: false } },
      });
      const urls = fetched.calls.map((call) => call.url);
      expect(urls).toContain(`${s.origin}/sitemaps/posts.xml`);
      expect(urls).not.toContain(`${s.origin}/sitemap.xml`);
      expect(urls.some((url) => new URL(url).hostname === other)).toBe(false);
    },
    SLOW,
  );

  it(
    "目次の子がまた目次なら、1 段を超えるので、その中は読まずに 422（sitemap_too_large）を返す（#615 の数え方）",
    async () => {
      const s = site((host) => {
        const origin = `https://${host}`;
        return {
          "/news": scriptPage(),
          "/sitemap.xml": xmlResponse(
            sitemapIndex([`${origin}/sitemap-posts.xml`, `${origin}/sitemap-nested.xml`]),
          ),
          "/sitemap-posts.xml": xmlResponse(urlset(pages(origin, "/inside/", 3))),
          "/sitemap-nested.xml": xmlResponse(sitemapIndex([`${origin}/sitemap-deep.xml`])),
          "/sitemap-deep.xml": xmlResponse(urlset(pages(origin, "/deep/", 10))),
        };
      });
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: { code: "sitemap_too_large" } });
      expect(paths(s.calls)).toContain("/sitemap-nested.xml");
      expect(paths(s.calls)).not.toContain("/sitemap-deep.xml");
    },
    SLOW,
  );

  it(
    "最初に読む目次でないファイル 2 個と目次の子 19 個（合わせて 21 個）は、3 個を読んだところで数えて 422（sitemap_too_large）を返す（#615 の数え方）",
    async () => {
      const host = `${crypto.randomUUID()}.example.com`;
      const origin = `https://${host}`;
      const robots = `User-agent: *\nAllow: /\nSitemap: ${origin}/posts-a.xml\nSitemap: ${origin}/posts-b.xml\nSitemap: ${origin}/index.xml\n`;
      const fetched = fakeFetch((url) => {
        if (url.pathname === "/robots.txt") return new Response(robots);
        if (url.hostname !== host) return new Response("not found", { status: 404 });
        if (url.pathname === "/news") return scriptPage();
        if (url.pathname === "/posts-a.xml") return xmlResponse(urlset(pages(origin, "/a/", 2)));
        if (url.pathname === "/posts-b.xml") return xmlResponse(urlset(pages(origin, "/b/", 2)));
        if (url.pathname === "/index.xml") {
          return xmlResponse(
            sitemapIndex(Array.from({ length: 19 }, (_, i) => `${origin}/child-${i + 1}.xml`)),
          );
        }
        return xmlResponse(urlset(pages(origin, "/c/", 1)));
      });
      const { platform } = createTestPlatform({ fetch: fetched.fetch, pageFeed });

      const res = await preview(platform, `${origin}/news`);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: { code: "sitemap_too_large" } });
      expect(paths(fetched.calls).filter((path) => path.startsWith("/child-"))).toEqual([]);
    },
    SLOW,
  );

  it(
    "robots.txt が目次 A と目次 B を挙げ、A が B を子に挙げると、B を目次の中の目次として 422（sitemap_too_large）を返す",
    async () => {
      const host = `${crypto.randomUUID()}.example.com`;
      const origin = `https://${host}`;
      const robots = `User-agent: *\nAllow: /\nSitemap: ${origin}/index-a.xml\nSitemap: ${origin}/index-b.xml\n`;
      const fetched = fakeFetch((url) => {
        if (url.pathname === "/robots.txt") return new Response(robots);
        if (url.hostname !== host) return new Response("not found", { status: 404 });
        if (url.pathname === "/news") return scriptPage();
        if (url.pathname === "/index-a.xml") {
          return xmlResponse(sitemapIndex([`${origin}/index-b.xml`, `${origin}/child-1.xml`]));
        }
        if (url.pathname === "/index-b.xml") {
          return xmlResponse(sitemapIndex([`${origin}/child-2.xml`]));
        }
        return xmlResponse(urlset(pages(origin, "/inside/", 2)));
      });
      const { platform } = createTestPlatform({ fetch: fetched.fetch, pageFeed });

      const res = await preview(platform, `${origin}/news`);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: { code: "sitemap_too_large" } });
      expect(paths(fetched.calls)).not.toContain("/child-2.xml");
    },
    SLOW,
  );

  it(
    "目次 A が、最初に読む urlset B を子に挙げても、B は重ねて読まない",
    async () => {
      const host = `${crypto.randomUUID()}.example.com`;
      const origin = `https://${host}`;
      const robots = `User-agent: *\nAllow: /\nSitemap: ${origin}/index-a.xml\nSitemap: ${origin}/posts-b.xml\n`;
      const fetched = fakeFetch((url) => {
        if (url.pathname === "/robots.txt") return new Response(robots);
        if (url.hostname !== host) return new Response("not found", { status: 404 });
        if (url.pathname === "/news") return scriptPage();
        if (url.pathname === "/index-a.xml") {
          return xmlResponse(sitemapIndex([`${origin}/posts-b.xml`, `${origin}/child-1.xml`]));
        }
        if (url.pathname === "/posts-b.xml") return xmlResponse(urlset(pages(origin, "/b/", 2)));
        return xmlResponse(urlset(pages(origin, "/c/", 1)));
      });
      const { platform } = createTestPlatform({ fetch: fetched.fetch, pageFeed });

      const res = await preview(platform, `${origin}/news`);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        page: {
          sitemap: {
            groups: [
              { prefix: "/b/", count: 2 },
              { prefix: "/c/", count: 1 },
            ],
          },
        },
      });
      expect(paths(fetched.calls).filter((path) => path === "/posts-b.xml")).toHaveLength(1);
    },
    SLOW,
  );

  it(
    "最初に読む目次でないファイル 1 個と目次の子 19 個（合わせて 20 個）は、候補を返す",
    async () => {
      const host = `${crypto.randomUUID()}.example.com`;
      const origin = `https://${host}`;
      const robots = `User-agent: *\nAllow: /\nSitemap: ${origin}/posts-a.xml\nSitemap: ${origin}/index.xml\n`;
      const fetched = fakeFetch((url) => {
        if (url.pathname === "/robots.txt") return new Response(robots);
        if (url.hostname !== host) return new Response("not found", { status: 404 });
        if (url.pathname === "/news") return scriptPage();
        if (url.pathname === "/posts-a.xml") return xmlResponse(urlset(pages(origin, "/a/", 2)));
        if (url.pathname === "/index.xml") {
          return xmlResponse(
            sitemapIndex(Array.from({ length: 19 }, (_, i) => `${origin}/child-${i + 1}.xml`)),
          );
        }
        return xmlResponse(urlset(pages(origin, "/c/", 1)));
      });
      const { platform } = createTestPlatform({ fetch: fetched.fetch, pageFeed });

      const res = await preview(platform, `${origin}/news`);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ page: { sitemap: { partial: true } } });
    },
    SLOW,
  );

  it(
    "目次の子が 20 個なら、3 個のファイルを読んだところで止めて、途中までの数と途中であることを返す",
    async () => {
      const s = site((host) => {
        const origin = `https://${host}`;
        const table: Record<string, Page> = {
          "/news": scriptPage(),
          "/sitemap.xml": xmlResponse(
            sitemapIndex(Array.from({ length: 20 }, (_, i) => `${origin}/sitemap-${i + 1}.xml`)),
          ),
        };
        for (let i = 1; i <= 20; i++) {
          // 子は gzip のまま返す（.xml.gz）
          table[`/sitemap-${i}.xml`] = xmlResponse(
            gzipSync(urlset(pages(origin, `/part-${i}/`, i + 1))),
            "application/x-gzip",
          );
        }
        return table;
      });
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        page: {
          sitemap: {
            partial: true,
            groups: [
              { prefix: "/part-2/", count: 3 },
              { prefix: "/part-1/", count: 2 },
            ],
          },
        },
      });
      expect(paths(s.calls).filter((path) => path.startsWith("/sitemap"))).toEqual([
        "/sitemap.xml",
        "/sitemap-1.xml",
        "/sitemap-2.xml",
      ]);
    },
    SLOW,
  );

  it(
    "目次の子が 21 個なら、子を読まずに 422（sitemap_too_large）を返す",
    async () => {
      const s = site((host) => ({
        "/news": scriptPage(card(`https://other.example.org/a`, "別のホストの記事")),
        "/sitemap.xml": xmlResponse(
          sitemapIndex(Array.from({ length: 21 }, (_, i) => `https://${host}/sitemap-${i}.xml`)),
        ),
      }));
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: { code: "sitemap_too_large" } });
      expect(paths(s.calls).filter((path) => path.startsWith("/sitemap"))).toEqual([
        "/sitemap.xml",
      ]);
    },
    SLOW,
  );

  it(
    "伸ばしたあとに 10MB ちょうどの gzip は読む",
    async () => {
      const s = site((host) => {
        const xml = urlset(pages(`https://${host}`, "/inside/", 3));
        const padded = xml.replace(
          "</urlset>",
          `${" ".repeat(10 * 1024 * 1024 - xml.length)}</urlset>`,
        );
        return {
          "/news": scriptPage(),
          "/sitemap.xml": xmlResponse(gzipSync(padded), "application/gzip"),
        };
      });
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        page: { sitemap: { groups: [{ prefix: "/inside/", count: 3 }] } },
      });
    },
    SLOW,
  );

  timingTest.each([
    [
      "伸ばしたあとに 10MB を超える gzip",
      // 0 の並びはよく縮むので、64MB 分の gzip でも 64KB ほど。伸ばしきる前に止める
      () => xmlResponse(gzipSync(Buffer.alloc(64 * 1024 * 1024)), "application/gzip"),
    ],
    [
      "取る量が 10MB を超えるファイル",
      () => xmlResponse(`<urlset>${" ".repeat(10 * 1024 * 1024)}</urlset>`),
    ],
  ])(
    "%sは、422（sitemap_too_large）を返す",
    async (_, respond) => {
      const s = site(() => ({ "/news": scriptPage(), "/sitemap.xml": respond }));
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const started = performance.now();
      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: { code: "sitemap_too_large" } });
      // 伸ばしきる前、取りきる前に止める。時間の上限（SLOW）とは別に、前からの 20 秒で確かめる
      expect(performance.now() - started).toBeLessThan(20_000);
    },
    SLOW,
  );

  it(
    "DTD で定義した実体は展開せず、実体を使った URL は数えない",
    async () => {
      const s = site((host) => {
        const origin = `https://${host}`;
        // 実体を重ねて大きくする定義（billion laughs）も読まない
        const laughs = Array.from(
          { length: 20 },
          (_, i) => `<!ENTITY l${i + 1} "${`&l${i};`.repeat(10)}">`,
        ).join("");
        const xml = urlset([
          ...pages(origin, "/inside/", 2),
          `${origin}&secret;`,
          `&site;/hidden/a`,
          `${origin}/laughs/&l20;`,
        ]).replace(
          "<urlset",
          `<!DOCTYPE urlset [<!ENTITY secret "/hidden/b"><!ENTITY site "${origin}"><!ENTITY l0 "lol">${laughs}]><urlset`,
        );
        return { "/news": scriptPage(), "/sitemap.xml": xmlResponse(xml) };
      });
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as { page: { sitemap: { groups: { prefix: string }[] } } };
      expect(body.page.sitemap.groups).toEqual([
        { prefix: "/inside/", count: 2, examples: pages(s.origin, "/inside/", 2) },
      ]);
    },
    SLOW,
  );

  it(
    "サイトマップがなければ（404）、別のホストのカードをカードの方式で返す",
    async () => {
      const s = site(() => ({
        "/news": scriptPage(card("https://other.example.org/news/1", "別のホストの記事")),
      }));
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        kind: "page",
        page: {
          articles: [{ url: "https://other.example.org/news/1", otherHost: true }],
          sitemap: null,
        },
      });
      expect(paths(s.calls)).toContain("/sitemap.xml");
    },
    SLOW,
  );

  it(
    "サイトマップが robots.txt で許されていなければ取りにいかず、別のホストのカードもなければ 422（no_articles）",
    async () => {
      const s = site(
        (host) => ({
          "/news": scriptPage(),
          "/sitemap.xml": xmlResponse(urlset(pages(`https://${host}`, "/inside/", 3))),
        }),
        "User-agent: Sendo\nDisallow: /sitemap",
      );
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: { code: "no_articles" } });
      expect(paths(s.calls)).not.toContain("/sitemap.xml");
    },
    SLOW,
  );

  it(
    "別のホストへリダイレクトするサイトマップは、行き先を取りにいかず、読めなかったものとする",
    async () => {
      const other = `${crypto.randomUUID()}.example.org`;
      const s = site(() => ({
        "/news": scriptPage(),
        "/sitemap.xml": () =>
          new Response(null, {
            status: 301,
            headers: { location: `https://${other}/sitemap.xml` },
          }),
      }));
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: { code: "no_articles" } });
      expect(s.calls.some((call) => new URL(call.url).hostname === other)).toBe(false);
    },
    SLOW,
  );

  it(
    "目次の子の一部が読めない（ない、別のホストを指す）サイトは、422（sitemap_unreadable）を返す",
    async () => {
      for (const missing of [
        (origin: string) => `${origin}/sitemap-missing.xml`,
        () => "https://cdn.example.net/sitemap.xml",
      ]) {
        const s = site((host) => {
          const origin = `https://${host}`;
          return {
            "/news": scriptPage(),
            "/sitemap.xml": xmlResponse(sitemapIndex([`${origin}/sitemap-1.xml`, missing(origin)])),
            "/sitemap-1.xml": xmlResponse(urlset(pages(origin, "/inside/", 3))),
          };
        });
        const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

        const res = await preview(platform, `${s.origin}/news`);

        expect(res.status).toBe(422);
        expect(await res.json()).toMatchObject({ error: { code: "sitemap_unreadable" } });
        expect(s.calls.some((call) => new URL(call.url).hostname === "cdn.example.net")).toBe(
          false,
        );
      }
    },
    SLOW,
  );

  it(
    "別のホストのカードがあれば、サイトマップの区切りの候補と並べて返す",
    async () => {
      const s = site((host) => ({
        "/news": scriptPage(card("https://other.example.org/news/1", "別のホストの記事")),
        // www. の有無は同じホストとみなす
        "/sitemap.xml": xmlResponse(
          urlset([...pages(`https://${host}`, "/inside/", 3), `https://www.${host}/inside/www`]),
        ),
      }));
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        page: {
          articles: [{ url: "https://other.example.org/news/1", otherHost: true }],
          sitemap: { groups: [{ prefix: "/inside/", count: 4 }], partial: false },
        },
      });
    },
    SLOW,
  );

  it("同じホストのカードが 1 件以上あれば、サイトマップを読まない", async () => {
    const s = site((host) => ({
      "/blog": htmlResponse(html(card("/blog/a", "記事"))),
      "/sitemap.xml": xmlResponse(urlset(pages(`https://${host}`, "/inside/", 3))),
    }));
    const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

    const res = await preview(platform, `${s.origin}/blog`);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ page: { sitemap: null } });
    expect(paths(s.calls)).toEqual(["/blog", "/robots.txt", "/blog"]);
  });

  it.each([
    ["別のホストのカードがなくても", ""],
    ["別のホストのカードがあっても", card("https://other.example.org/news/1", "別のホストの記事")],
  ])(
    "最初に読むサイトマップが一時的に取れなければ（503）、%s 422（fetch_failed）を返す",
    async (_, cards) => {
      const s = site(() => ({
        "/news": scriptPage(cards),
        "/sitemap.xml": () => new Response("unavailable", { status: 503 }),
      }));
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: { code: "fetch_failed" } });
    },
    SLOW,
  );

  it(
    "目次の子が一時的に取れなければ（503）、422（fetch_failed）を返す",
    async () => {
      const s = site((host) => {
        const origin = `https://${host}`;
        return {
          "/news": scriptPage(),
          "/sitemap.xml": xmlResponse(
            sitemapIndex([`${origin}/sitemap-1.xml`, `${origin}/sitemap-2.xml`]),
          ),
          "/sitemap-1.xml": () => new Response("unavailable", { status: 503 }),
          "/sitemap-2.xml": xmlResponse(urlset(pages(origin, "/inside/", 3))),
        };
      });
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: { code: "fetch_failed" } });
      // 一時的な失敗で止め、残りのファイルは読まない
      expect(paths(s.calls)).not.toContain("/sitemap-2.xml");
    },
    SLOW,
  );

  it(
    "30 秒を過ぎたら、次のファイルを読まずに、途中までの数と途中であることを返す",
    async () => {
      let offsetMs = 0;
      const s = site((host) => {
        const origin = `https://${host}`;
        return {
          "/news": scriptPage(),
          "/sitemap-1.xml": () => {
            // 1 つ目のファイルを取っている間に 30 秒を過ぎる
            offsetMs = 30_000;
            return xmlResponse(urlset(pages(origin, "/inside/", 3)));
          },
          "/sitemap-2.xml": xmlResponse(urlset(pages(origin, "/news/", 5))),
        };
      }, "");
      const robots = `User-agent: *\nAllow: /\nSitemap: ${s.origin}/sitemap-1.xml\nSitemap: ${s.origin}/sitemap-2.xml\n`;
      const fetched = fakeFetch((url) =>
        url.pathname === "/robots.txt" ? new Response(robots) : s.fetch(url.href),
      );
      const { platform } = createTestPlatform({
        fetch: fetched.fetch,
        pageFeed,
        now: () => new Date(Date.now() + offsetMs),
      });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        page: {
          sitemap: { partial: true, groups: [{ prefix: "/inside/", count: 3 }] },
        },
      });
      expect(paths(fetched.calls)).not.toContain("/sitemap-2.xml");
    },
    SLOW,
  );

  it(
    "区切りが 21 個あれば、件数の多い順（同じ数ならサイトマップで先に出た順）に 20 個で切る",
    async () => {
      const s = site((host) => {
        const origin = `https://${host}`;
        const sections = Array.from(
          { length: 21 },
          (_, i) => `/s${String(i + 1).padStart(2, "0")}/`,
        );
        return {
          "/news": scriptPage(),
          "/sitemap.xml": xmlResponse(
            urlset([
              ...sections.map((section) => `${origin}${section}a`),
              // いちばん後ろの区切りだけが 2 件
              `${origin}/s21/b`,
            ]),
          ),
        };
      });
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        page: { sitemap: { groups: { prefix: string; count: number }[] } };
      };
      expect(body.page.sitemap.groups.map((group) => [group.prefix, group.count])).toEqual([
        ["/s21/", 2],
        ...Array.from({ length: 19 }, (_, i) => [`/s${String(i + 1).padStart(2, "0")}/`, 1]),
      ]);
    },
    SLOW,
  );

  it(
    "URL がちょうど 2,048 文字なら数え、2,049 文字なら数えない",
    async () => {
      const s = site((host) => {
        const base = `https://${host}/inside/`;
        const ofLength = (length: number) => `${base}${"a".repeat(length - base.length)}`;
        return {
          "/news": scriptPage(),
          "/sitemap.xml": xmlResponse(urlset([ofLength(2048), ofLength(2049)])),
        };
      });
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        page: { sitemap: { groups: { count: number; examples: string[] }[] } };
      };
      expect(body.page.sitemap.groups).toHaveLength(1);
      expect(body.page.sitemap.groups[0]?.count).toBe(1);
      expect(body.page.sitemap.groups[0]?.examples.map((url) => url.length)).toEqual([2048]);
    },
    SLOW,
  );

  it(
    "空の <urlset> だけで、別のホストのカードもなければ 422（no_articles）",
    async () => {
      const s = site(() => ({
        "/news": scriptPage(),
        "/sitemap.xml": xmlResponse('<?xml version="1.0"?><urlset></urlset>'),
      }));
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: { code: "no_articles" } });
    },
    SLOW,
  );

  it(
    "一覧のページのホストが www. で始まっても、www. を 2 回外さずに比べる",
    async () => {
      const host = `www.www.${crypto.randomUUID()}.example.com`;
      const origin = `https://${host}`;
      const fetched = fakeFetch((url) => {
        if (url.pathname === "/robots.txt") return new Response("");
        if (url.hostname !== host) return new Response("not found", { status: 404 });
        if (url.pathname === "/news") return scriptPage();
        if (url.pathname === "/sitemap.xml") {
          return xmlResponse(urlset(pages(origin, "/inside/", 3)));
        }
        return new Response("not found", { status: 404 });
      });
      const { platform } = createTestPlatform({ fetch: fetched.fetch, pageFeed });

      const res = await preview(platform, `${origin}/news`);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        page: { sitemap: { groups: [{ prefix: "/inside/", count: 3 }] } },
      });
    },
    SLOW,
  );

  it(
    "サイトマップを読んでいるプレビューがあれば、サイトマップを読むプレビューは 503（preview_busy）で断り、カードだけのプレビューは通す",
    async () => {
      let release!: () => void;
      const holding = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = site((host) => ({
        "/news": () => scriptPage(),
        // 1 本目は、サイトマップを取っているところで止めておく
        "/sitemap.xml": async () => {
          await holding;
          return xmlResponse(urlset(pages(`https://${host}`, "/inside/", 3)));
        },
      }));
      const second = site((host) => ({
        "/news": () => scriptPage(),
        "/sitemap.xml": () => xmlResponse(urlset(pages(`https://${host}`, "/news/", 2))),
      }));
      const cards = site(() => ({ "/blog": () => htmlResponse(html(card("/blog/a", "記事"))) }));
      const sites = [first, second, cards];
      const fetch: typeof globalThis.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const owner = sites.find((s) => s.host === url.hostname);
        return owner
          ? owner.fetch(input, init)
          : Promise.resolve(new Response("", { status: 404 }));
      };
      const { platform } = createTestPlatform({ fetch, pageFeed });

      const reading = preview(platform, `${first.origin}/news`);
      await vi.waitFor(() => expect(paths(first.calls)).toContain("/sitemap.xml"), {
        timeout: SLOW,
      });
      const busy = await preview(platform, `${second.origin}/news`);
      const cardsOnly = await preview(platform, `${cards.origin}/blog`);
      release();
      const done = await reading;

      expect(busy.status).toBe(503);
      expect(await busy.json()).toMatchObject({ error: { code: "preview_busy" } });
      // 断ったプレビューは、サイトマップを取りにいかない
      expect(paths(second.calls)).not.toContain("/sitemap.xml");
      expect(cardsOnly.status).toBe(200);
      expect(done.status).toBe(200);
      expect(await done.json()).toMatchObject({
        page: { sitemap: { groups: [{ prefix: "/inside/", count: 3 }] } },
      });
      // 1 本目が終われば、次のサイトマップのプレビューは通る
      const again = await preview(platform, `${second.origin}/news`);
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({
        page: { sitemap: { groups: [{ prefix: "/news/", count: 2 }] } },
      });
    },
    SLOW,
  );

  it(
    "数えて持つ区切りが 1,000 個を超えたら、超えた区切りは数えず、途中までの数として返す",
    async () => {
      const s = site((host) => ({
        "/news": scriptPage(),
        "/sitemap.xml": xmlResponse(
          urlset([
            ...Array.from({ length: 1_000 }, (_, i) => `https://${host}/s${i}/a`),
            // 1,001 個目の区切りは、何件あっても数えない
            ...pages(`https://${host}`, "/late/", 5),
          ]),
        ),
      }));
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        page: { sitemap: { partial: boolean; groups: { prefix: string }[] } };
      };
      expect(body.page.sitemap.partial).toBe(true);
      expect(body.page.sitemap.groups).toHaveLength(20);
      expect(body.page.sitemap.groups.map((group) => group.prefix)).not.toContain("/late/");
    },
    SLOW,
  );

  /** 取得を中断される（時間切れ）まで応答を返さない */
  const untilAborted = (init: RequestInit | undefined) =>
    new Promise<Response>((_, reject) => {
      const signal = init?.signal;
      if (!signal) return;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });

  /** 時刻をテストの中だけで進める（実際の時間では進まない） */
  function virtualClock() {
    let ms = Date.now();
    return {
      now: () => new Date(ms),
      advance: (by: number) => {
        ms += by;
      },
    };
  }

  /** robots.txt の Sitemap: の行で、sitemap-1.xml と sitemap-2.xml を最初に読むファイルにするサイト */
  function twoRootSite(
    respond: (
      path: string,
      origin: string,
      init: RequestInit | undefined,
    ) => Response | Promise<Response> | undefined,
  ) {
    const host = `${crypto.randomUUID()}.example.com`;
    const origin = `https://${host}`;
    const robots = `User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap-1.xml\nSitemap: ${origin}/sitemap-2.xml\n`;
    const fetched = fakeFetch((url, init) => {
      if (url.pathname === "/robots.txt") return new Response(robots);
      if (url.hostname !== host) return new Response("not found", { status: 404 });
      if (url.pathname === "/news") return scriptPage();
      return respond(url.pathname, origin, init) ?? new Response("not found", { status: 404 });
    });
    return { origin, ...fetched };
  }

  it(
    "1 つも読めないうちに 30 秒を過ぎたら（1 つ目が 404）、ないとはみなさず 422（fetch_failed）を返す",
    async () => {
      const clock = virtualClock();
      const s = twoRootSite((path, origin) => {
        if (path === "/sitemap-1.xml") {
          clock.advance(30_000);
          return new Response("not found", { status: 404 });
        }
        if (path === "/sitemap-2.xml") return xmlResponse(urlset(pages(origin, "/inside/", 3)));
        return undefined;
      });
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed, now: clock.now });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: { code: "fetch_failed" } });
      expect(paths(s.calls)).not.toContain("/sitemap-2.xml");
    },
    SLOW,
  );

  it(
    "ファイルを取っている途中で、30 秒の残りに届いたら、途中までの数と途中であることを返す",
    async () => {
      // 2 つ目のファイルの順番を待つ間に、本番と同じ 1 秒の間隔を実際に待っても、締め切りの残り（2.5 秒）の中なので
      // 待つのをやめずに取りにいく（取得の上限は差し替えた時計の残りで決まり、間隔の分は縮まない）
      const restoreInterval = hostGate.overrideInterval(SAME_HOST_INTERVAL_MS);
      onTestFinished(restoreInterval);
      const clock = virtualClock();
      const fetchedAt: Record<string, number> = {};
      const s = twoRootSite((path, origin, init) => {
        fetchedAt[path] ??= Date.now();
        if (path === "/sitemap-1.xml") {
          // 残りを 2.5 秒にする（同じホストへの 1 秒の間隔より長く、1 つのファイルの上限の 10 秒より短い）
          clock.advance(30_000 - 2_500);
          return xmlResponse(urlset(pages(origin, "/inside/", 3)));
        }
        if (path === "/sitemap-2.xml") return untilAborted(init);
        return undefined;
      });
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed, now: clock.now });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        page: { sitemap: { partial: true, groups: [{ prefix: "/inside/", count: 3 }] } },
      });
      expect(paths(s.calls)).toContain("/sitemap-2.xml");
      // 2 つ目は、1 つ目を取りにいってから間隔より後に取りにいった（タイマーと Date.now の刻みの差の分だけ緩める）
      const gap = (fetchedAt["/sitemap-2.xml"] ?? 0) - (fetchedAt["/sitemap-1.xml"] ?? 0);
      expect(gap).toBeGreaterThanOrEqual(SAME_HOST_INTERVAL_MS - 5);
    },
    SLOW,
  );

  it(
    "同じホストの順番をほかの取得が持ったままでも、締め切りで待つのをやめて途中までを返し、待ちの列に残らない",
    async () => {
      const clock = virtualClock();
      let release!: () => void;
      const holding = new Promise<void>((resolve) => {
        release = resolve;
      });
      let held: Promise<void> | undefined;
      const host = { name: "" };
      const s = twoRootSite((path, origin) => {
        if (path === "/sitemap-1.xml") {
          host.name = new URL(origin).hostname;
          // 1 つ目のファイルを取っている間に、ほかの取得が同じホストの順番に並び、そのまま離さない
          held = hostGate.run(host.name, new GateTicket("background"), () => holding);
          // 残りを 2.5 秒にする
          clock.advance(30_000 - 2_500);
          return xmlResponse(urlset(pages(origin, "/inside/", 3)));
        }
        if (path === "/sitemap-2.xml") return xmlResponse(urlset(pages(origin, "/news/", 5)));
        return undefined;
      });
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed, now: clock.now });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        page: { sitemap: { partial: true, groups: [{ prefix: "/inside/", count: 3 }] } },
      });
      // 順番が来なかったので、2 つ目は取りにいかない
      expect(paths(s.calls)).not.toContain("/sitemap-2.xml");
      // 順番を離せば、ほかの取得はふつうに進む（やめた待ちが列に残っていれば、ここで止まる）
      release();
      await held;
      expect(await hostGate.run(host.name, new GateTicket("background"), async () => "ok")).toBe(
        "ok",
      );
    },
    SLOW,
  );

  it("1 つのファイルの上限（10 秒）で時間切れになったら、422（fetch_failed）を返す", async () => {
    // 上限は偽の時計で進め、10 秒を実際には待たない
    let sentAt: number | undefined;
    let abortedAt: number | undefined;
    const s = twoRootSite((path, _, init) => {
      if (path !== "/sitemap-1.xml") return undefined;
      sentAt = Date.now();
      init?.signal?.addEventListener("abort", () => {
        abortedAt = Date.now();
      });
      return untilAborted(init);
    });
    const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

    const res = await runWithFakeClock(async () => preview(platform, `${s.origin}/news`));

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: { code: "fetch_failed" } });
    expect(paths(s.calls)).not.toContain("/sitemap-2.xml");
    // 要求を送ってから、1 つのファイルの上限（10 秒）で切れた
    expect((abortedAt ?? Number.NaN) - (sentAt ?? Number.NaN)).toBe(10_000);
  });

  it.each([
    ["429 が返った", () => new Response("slow down", { status: 429 })],
    [
      "接続できない",
      () => {
        throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
      },
    ],
  ])(
    "サイトマップに %sときは、422（fetch_failed）を返す",
    async (_, respond) => {
      const s = site(() => ({ "/news": scriptPage(), "/sitemap.xml": respond }));
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: { code: "fetch_failed" } });
    },
    SLOW,
  );

  /** robots.txt の Sitemap: の行に、同じホストの目次を count 個並べるサイト。目次はそれぞれ記事入りの子を指す */
  function indexesSite(count: number, cards = "", indexStatus = 200) {
    const host = `${crypto.randomUUID()}.example.com`;
    const origin = `https://${host}`;
    const robots = `User-agent: *\nAllow: /\n${Array.from(
      { length: count },
      (_, i) => `Sitemap: ${origin}/index-${i + 1}.xml\n`,
    ).join("")}`;
    const fetched = fakeFetch((url) => {
      if (url.pathname === "/robots.txt") return new Response(robots);
      if (url.hostname !== host) return new Response("not found", { status: 404 });
      if (url.pathname === "/news") return scriptPage(cards);
      const index = /^\/index-(\d+)\.xml$/.exec(url.pathname)?.[1];
      if (index !== undefined) {
        return indexStatus === 200
          ? xmlResponse(sitemapIndex([`${origin}/posts-${index}.xml`]))
          : new Response("not found", { status: indexStatus });
      }
      const posts = /^\/posts-(\d+)\.xml$/.exec(url.pathname)?.[1];
      if (posts !== undefined) return xmlResponse(urlset(pages(origin, `/part-${posts}/`, 3)));
      return new Response("not found", { status: 404 });
    });
    return { origin, ...fetched };
  }

  it.each([
    ["別のホストのカードがなくても", "", []],
    [
      "別のホストのカードがあれば並べて",
      card("https://other.example.org/news/1", "別のホストの記事"),
      [{ url: "https://other.example.org/news/1", otherHost: true }],
    ],
  ])(
    "目次だけを読んでファイルの数の上限で止めたら、候補が空でも、%s 途中であることを返す",
    async (_, cards, articles) => {
      const s = indexesSite(3, cards);
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        kind: "page",
        page: { articles, sitemap: { partial: true, groups: [] } },
      });
      // 目次の子（記事の入ったファイル）は、3 個の上限で読まない
      expect(paths(s.calls).filter((path) => path.startsWith("/posts-"))).toEqual([]);
    },
    SLOW,
  );

  it(
    "読んだファイルがどれも確かに読めなくても、読まずに残したファイルがあれば、ないとはみなさず途中であることを返す",
    async () => {
      const s = indexesSite(5, "", 404);
      const { platform } = createTestPlatform({ fetch: s.fetch, pageFeed });

      const res = await preview(platform, `${s.origin}/news`);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        page: { articles: [], sitemap: { partial: true, groups: [] } },
      });
      expect(paths(s.calls)).not.toContain("/index-4.xml");
    },
    SLOW,
  );
});
