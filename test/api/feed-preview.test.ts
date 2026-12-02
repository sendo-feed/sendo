import { describe, expect, it, vi } from "vitest";
import { GateTicket } from "../../src/fetcher/host-gate";
import { hostGate } from "../../src/fetcher/polite-fetch";
import { createPageFeedReader, loadNativeModule } from "../../src/platform/node/native";
import { NATIVE_MODULE, testDb } from "../db";
import { createTestPlatform, fakeFetch, requestApp } from "../helpers";

/*
 * 購読する前のプレビュー（docs/decisions/page-feed-discovery.md の 2〜4、7、11、12）。
 * カードの見つけ方の細かい規則は、crates/page-feed のテストで確かめる。
 */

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

function preview(platform: ReturnType<typeof createTestPlatform>["platform"], url: string) {
  return requestApp(platform, `/api/v1/feeds/preview?url=${encodeURIComponent(url)}`);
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

    const responses = await Promise.all(sites.map((s) => preview(platform, `${s.origin}/blog`)));

    expect(responses.map((res) => res.status)).toEqual([200, 200, 200]);
    expect(most).toBe(1);
  });

  it("同時に進めるプレビューが 4 件のときは、5 件目を取りにいかずに 503（preview_busy）で断る", async () => {
    let release!: () => void;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sites = [0, 1, 2, 3, 4].map(() =>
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
    const { platform } = createTestPlatform({ fetch, pageFeed });

    const running = sites.slice(0, 4).map((s) => preview(platform, `${s.origin}/blog`));
    await vi.waitFor(() => expect(sites.slice(0, 4).every((s) => s.calls.length > 0)).toBe(true));
    const busy = await preview(platform, `${sites[4]?.origin}/blog`);
    release();
    const done = await Promise.all(running);

    expect(busy.status).toBe(503);
    expect(await busy.json()).toMatchObject({ error: { code: "preview_busy" } });
    expect(sites[4]?.calls).toEqual([]);
    expect(done.map((res) => res.status)).toEqual([200, 200, 200, 200]);
    // 終わったあとは、また受ける
    expect((await preview(platform, `${sites[4]?.origin}/blog`)).status).toBe(200);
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
