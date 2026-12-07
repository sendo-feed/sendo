import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { articles } from "../../src/db/schema";
import { GateTicket } from "../../src/fetcher/host-gate";
import { hostGate } from "../../src/fetcher/polite-fetch";
import { runJob } from "../../src/jobs";
import type { Platform } from "../../src/platform";
import { TEST_TOKEN } from "../fixtures/user";
import { createTestPlatform, fakeFetch, requestApp, subscribeFeed, uniqueUrl } from "../helpers";

/*
 * RSS などのフィードの取得で、記事の URL が Speaker Deck のスライドのページの新しい記事に、そのページの og:image の
 * サムネイルを付ける（docs/decisions/content.md の 35、images.md の 7 の 7、10）。取得の仕事（fetch-feed）から動かす。
 *
 * スライドのページは speakerdeck.com へ 1 本ずつ・1 秒空けて取る（fetcher/host-gate.ts）。時計（Date と setTimeout、
 * AbortSignal.timeout）を差し替えて進め、間隔と 30 秒の打ち切りを待たずに済ませる。順番待ちと robots.txt の結果は
 * プロセスのメモリに持つので、robots.txt はこのファイルのどのテストでも同じものを返す。
 */

const HOST = "speakerdeck.com";

/** 受け入れ条件の入力（fixture は 2026-12-04 に取ったページ） */
const JMAP_URL = "https://speakerdeck.com/tascript/jmap-is-game-changer";
const JMAP_COVER =
  "https://files.speakerdeck.com/presentations/34fdb086664c4af3b97c5694903700fa/slide_0.jpg?41470359";
const JMAP_PAGE = await readFile(
  new URL("../fixtures/speakerdeck-slide-page.html", import.meta.url),
  "utf8",
);

/** robots.txt で禁じたユーザー */
const DISALLOWED_USER = "denied";

/** 32 文字の ID を、番号から作る */
const slideId = (n: number) => n.toString(16).padStart(32, "0");
const slideUrl = (n: number) => `https://speakerdeck.com/someone/slide-${n}`;
const coverUrl = (n: number) =>
  `https://files.speakerdeck.com/presentations/${slideId(n)}/slide_0.jpg?${n}`;

/** og:image を書いたスライドのページ */
const slidePage = (ogImage: string | null) =>
  new Response(
    `<!doctype html><html><head><title>Slide</title>${
      ogImage === null ? "" : `<meta property="og:image" content="${ogImage}">`
    }</head><body><p>transcript</p></body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  );

type Item = { link: string; guid?: string; author?: string; extra?: string };

/** はてなブックマークなどと同じく、記事のリンクが外のサイトの RSS */
function rss(items: readonly Item[]) {
  const body = items
    .map(
      (item, index) => `<item>
        <title>Story ${index}</title>
        <link>${item.link}</link>
        <guid isPermaLink="false">${item.guid ?? `https://b.example/s/${index}`}</guid>
        ${item.author ? `<author>${item.author}</author>` : ""}
        <pubDate>Thu, 13 Nov 2026 00:00:00 GMT</pubDate>
        <description>&lt;p&gt;summary ${index}&lt;/p&gt;</description>
        ${item.extra ?? ""}
      </item>`,
    )
    .join("");
  return `<?xml version="1.0"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel>
    <title>Bookmarks</title><link>https://b.example/</link>${body}</channel></rss>`;
}

let clock = Date.now();

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** 時計を差し替え、job を動かしながら進める */
async function withClock<T>(job: () => Promise<T>, step = 100): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(clock);
  // Node の AbortSignal.timeout は内部のタイマーを使うため、HostGate と同じ時計に合わせる
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
    return controller.signal;
  });
  try {
    let settled = false;
    const running = job().finally(() => {
      settled = true;
    });
    // 回数では打ち切らない。打ち切ると、負荷で本物の処理が延びて回数が足りなくなったときに、偽の時計が止まった
    // まま仕事が待ち続ける。本当に止まったときは、テストの時間の上限で落ちる
    while (!settled) {
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(step);
    }
    return await running;
  } finally {
    clock = Date.now() + 60_000;
    timeout.mockRestore();
    vi.useRealTimers();
  }
}

/** 時計の上で ms だけ待つ。中断されたら中断の理由で失敗する（本物の fetch と同じ） */
function wait(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });
}

type PageResponder = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

/** 既定のスライドのページ：受け入れ条件の入力は fixture、番号のスライドはその番号の表紙 */
const defaultPage: PageResponder = (url) => {
  if (url.href === JMAP_URL)
    return new Response(JMAP_PAGE, { headers: { "content-type": "text/html" } });
  const match = /^\/someone\/slide-(\d+)$/.exec(url.pathname);
  if (match) return slidePage(coverUrl(Number(match[1])));
  return new Response("not found", { status: 404 });
};

async function setup(items: () => readonly Item[], page: PageResponder = defaultPage) {
  const feedUrl = uniqueUrl("rss");
  const fake = fakeFetch((url, init) => {
    if (url.href === feedUrl) return new Response(rss(items()));
    if (url.hostname === HOST && url.pathname === "/robots.txt") {
      return new Response(`User-agent: *\nDisallow: /${DISALLOWED_USER}/\n`);
    }
    if (url.hostname === HOST) return page(url, init);
    return new Response("not found", { status: 404 });
  });
  const { platform } = createTestPlatform({ fetch: fake.fetch });
  // 購読している人の受信箱に配られる（本番と同じく、購読してから取得する）
  const feed = await subscribeFeed(platform, { url: feedUrl });
  const articlesOf = async () => {
    const rows = await platform.db
      .select()
      .from(articles)
      .where(eq(articles.feedId, feed.id))
      .all();
    return new Map(rows.map((row) => [row.guid, row]));
  };
  /** 取りにいったスライドのページの URL（取りにいった順。robots.txt を除く） */
  const pageCalls = () =>
    fake.calls
      .map((call) => new URL(call.url))
      .filter((url) => url.hostname === HOST && url.pathname !== "/robots.txt")
      .map((url) => url.href);
  return { platform, feed, calls: fake.calls, articlesOf, pageCalls };
}

const fetchFeed = (platform: Platform, feedId: string) =>
  withClock(() => runJob(platform, { type: "fetch-feed", feedId }));

async function expectFeedSucceeded(platform: Platform, feedId: string) {
  const feed = await platform.db.query.feeds.findFirst({
    where: (feeds, { eq }) => eq(feeds.id, feedId),
  });
  expect(feed?.lastErrorCode).toBeNull();
  expect(feed?.lastSuccessfulFetchAt).not.toBeNull();
}

describe("RSS のフィードの Speaker Deck のスライドの記事（docs/decisions/content.md の 35）", () => {
  it("サムネイルのない記事の URL が https://speakerdeck.com/tascript/jmap-is-game-changer なら、そのページの og:image がサムネイルになる。作者と要約はフィードのまま。API は中継の URL で返す", async () => {
    const t = await setup(() => [
      { link: JMAP_URL, author: "bob@example.com (bob)" },
      { link: "https://blog.example/post" },
    ]);
    await fetchFeed(t.platform, t.feed.id);

    const saved = await t.articlesOf();
    const first = saved.get("https://b.example/s/0");
    expect(first).toMatchObject({ thumbnailUrl: JMAP_COVER, title: "Story 0" });
    expect(first?.author).toContain("bob");
    expect(first?.summary).toContain("summary 0");
    expect(saved.get("https://b.example/s/1")).toMatchObject({ thumbnailUrl: null, author: null });
    // スライドのページだけを取り、robots.txt を確かめる。oEmbed は取らない
    expect(t.pageCalls()).toEqual([JMAP_URL]);
    expect(t.calls.some((call) => call.url === `https://${HOST}/robots.txt`)).toBe(true);
    expect(t.calls.some((call) => call.url.includes("oembed"))).toBe(false);
    await expectFeedSucceeded(t.platform, t.feed.id);

    const res = await requestApp(t.platform, "/api/v1/articles?limit=100", { token: TEST_TOKEN });
    expect(res.status).toBe(200);
    const { items } = (await res.json()) as {
      items: { id: string; thumbnailUrl: string | null }[];
    };
    const thumbnailUrl = items.find((item) => item.id === first?.id)?.thumbnailUrl ?? "";
    expect(thumbnailUrl).toMatch(/^\/api\/v1\/images\?url=/);
    expect(new URL(thumbnailUrl, "https://reader.example").searchParams.get("url")).toBe(
      JMAP_COVER,
    );
  });

  it("記事の URL のクエリとハッシュは落として取る。ホストの大文字も同じスライドのページとする", async () => {
    const t = await setup(() => [
      { link: `${slideUrl(1)}?slide=41#top` },
      { link: "https://SpeakerDeck.com/someone/slide-2" },
    ]);
    await fetchFeed(t.platform, t.feed.id);
    const saved = await t.articlesOf();
    expect(saved.get("https://b.example/s/0")?.thumbnailUrl).toBe(coverUrl(1));
    expect(saved.get("https://b.example/s/1")?.thumbnailUrl).toBe(coverUrl(2));
    expect(t.pageCalls()).toEqual([slideUrl(1), slideUrl(2)]);
  });

  it.each([
    "http://speakerdeck.com/someone/slide-1",
    "https://speakerdeck.com/someone",
    "https://speakerdeck.com/someone/slide-1/",
    "https://speakerdeck.com/someone/slide-1/extra",
    "https://www.speakerdeck.com/someone/slide-1",
    "https://speakerdeck.com:8443/someone/slide-1",
    "https://user@speakerdeck.com/someone/slide-1",
  ])("記事の URL が %s なら取りにいかない", async (link) => {
    const t = await setup(() => [{ link }]);
    await fetchFeed(t.platform, t.feed.id);
    expect((await t.articlesOf()).get("https://b.example/s/0")?.thumbnailUrl).toBeNull();
    expect(t.pageCalls()).toEqual([]);
  });

  it("フィードにサムネイル（media:thumbnail、本文の <img>）がある記事では、ページを取りにいかない", async () => {
    const t = await setup(() => [
      { link: slideUrl(1), extra: '<media:thumbnail url="https://feed.example/t.jpg"/>' },
      {
        link: slideUrl(2),
        extra:
          '<content:encoded xmlns:content="http://purl.org/rss/1.0/modules/content/"><![CDATA[<p><img src="https://feed.example/b.jpg" width="640"></p>]]></content:encoded>',
      },
      { link: slideUrl(3) },
    ]);
    await fetchFeed(t.platform, t.feed.id);
    const saved = await t.articlesOf();
    expect(saved.get("https://b.example/s/0")?.thumbnailUrl).toBe("https://feed.example/t.jpg");
    expect(saved.get("https://b.example/s/1")?.thumbnailUrl).toBe("https://feed.example/b.jpg");
    expect(saved.get("https://b.example/s/2")?.thumbnailUrl).toBe(coverUrl(3));
    expect(t.pageCalls()).toEqual([slideUrl(3)]);
  });

  it("すでに入っている記事（同じ guid）のためには取りにいかず、あとの取得でサムネイルを変えない", async () => {
    let items: Item[] = [{ link: slideUrl(1) }];
    let available = false;
    const t = await setup(
      () => items,
      (url, init) => (available ? defaultPage(url, init) : new Response("gone", { status: 404 })),
    );
    await fetchFeed(t.platform, t.feed.id);
    expect((await t.articlesOf()).get("https://b.example/s/0")?.thumbnailUrl).toBeNull();

    available = true;
    items = [...items, { link: slideUrl(2) }];
    await fetchFeed(t.platform, t.feed.id);
    const saved = await t.articlesOf();
    expect(saved.get("https://b.example/s/0")?.thumbnailUrl).toBeNull();
    expect(saved.get("https://b.example/s/1")?.thumbnailUrl).toBe(coverUrl(2));
    expect(t.pageCalls()).toEqual([slideUrl(1), slideUrl(2)]);
  });

  it("robots.txt で禁じられたページは取らず、サムネイルなしで入れる。取得の仕事は失敗にしない", async () => {
    const denied = `https://speakerdeck.com/${DISALLOWED_USER}/slide-1`;
    const t = await setup(() => [{ link: denied }, { link: slideUrl(2) }]);
    await fetchFeed(t.platform, t.feed.id);
    const saved = await t.articlesOf();
    expect(saved.get("https://b.example/s/0")?.thumbnailUrl).toBeNull();
    expect(saved.get("https://b.example/s/1")?.thumbnailUrl).toBe(coverUrl(2));
    expect(t.pageCalls()).toEqual([slideUrl(2)]);
    await expectFeedSucceeded(t.platform, t.feed.id);
  });

  const files = "https://files.speakerdeck.com/presentations";
  it.each([
    ["404", () => new Response("not found", { status: 404 })],
    ["500", () => new Response("error", { status: 500 })],
    ["og:image がない", () => slidePage(null)],
    [
      "og:image が別のホスト",
      () => slidePage(`https://evil.example/presentations/${slideId(1)}/a.jpg`),
    ],
    [
      "og:image が http",
      () => slidePage(`http://files.speakerdeck.com/presentations/${slideId(1)}/a.jpg`),
    ],
    [
      "og:image が presentations の下でない",
      () => slidePage(`https://files.speakerdeck.com/other/${slideId(1)}/a.jpg`),
    ],
    ["og:image の ID が大文字", () => slidePage(`${files}/${slideId(1).replace(/0/g, "A")}/a.jpg`)],
    ["og:image の ID が 31 文字", () => slidePage(`${files}/${slideId(1).slice(1)}/a.jpg`)],
    ["og:image の ID が空", () => slidePage(`${files}//a.jpg`)],
    ["og:image の ID のあとに / がない", () => slidePage(`${files}/${slideId(1)}`)],
    ["og:image が ID の下を外れる", () => slidePage(`${files}/${slideId(1)}/../x/a.jpg`)],
    [
      "og:image が 2,000 文字を超える",
      () => slidePage(`${files}/${slideId(1)}/${"a".repeat(2_000)}`),
    ],
    ["HTML でない", () => Response.json({ og: "image" })],
  ])(
    "ページが %s のときは、サムネイルなしで記事は入り、取得の仕事は失敗にならない",
    async (_, respond) => {
      const t = await setup(() => [{ link: slideUrl(1) }], respond);
      await fetchFeed(t.platform, t.feed.id);
      expect((await t.articlesOf()).get("https://b.example/s/0")).toMatchObject({
        title: "Story 0",
        thumbnailUrl: null,
      });
      expect(t.pageCalls()).toEqual([slideUrl(1)]);
      await expectFeedSucceeded(t.platform, t.feed.id);
    },
  );

  it("og:image が 24 文字の ID で、ちょうど 2,000 文字なら使う。og:image が複数あれば最初の 1 つ", async () => {
    const prefix = `${files}/${"a".repeat(24)}/`;
    const cover = `${prefix}${"b".repeat(2_000 - prefix.length)}`;
    expect(cover).toHaveLength(2_000);
    const t = await setup(
      () => [{ link: slideUrl(1) }, { link: slideUrl(2) }],
      (url) =>
        url.pathname.endsWith("-1")
          ? slidePage(cover)
          : new Response(
              `<html><head><meta property="og:image" content="https://evil.example/a.jpg"><meta property="og:image" content="${coverUrl(2)}"></head></html>`,
              { headers: { "content-type": "text/html" } },
            ),
    );
    await fetchFeed(t.platform, t.feed.id);
    const saved = await t.articlesOf();
    expect(saved.get("https://b.example/s/0")?.thumbnailUrl).toBe(cover);
    expect(saved.get("https://b.example/s/1")?.thumbnailUrl).toBeNull();
  });

  it("10 秒で応答がなければ時間切れにして、サムネイルなしで入れる", async () => {
    const t = await setup(
      () => [{ link: slideUrl(1) }],
      async (url, init) => {
        await wait(60_000, init?.signal);
        return defaultPage(url, init);
      },
    );
    await fetchFeed(t.platform, t.feed.id);
    expect((await t.articlesOf()).get("https://b.example/s/0")?.thumbnailUrl).toBeNull();
    await expectFeedSucceeded(t.platform, t.feed.id);
  });

  it("1 回の取得で 10 件ちょうどまでは取り（取れなかった記事も数える）、11 件目からはサムネイルなしで入る", async () => {
    const t = await setup(
      () => Array.from({ length: 12 }, (_, i) => ({ link: slideUrl(i + 1) })),
      (url, init) =>
        url.pathname.endsWith("-1")
          ? new Response("gone", { status: 404 })
          : defaultPage(url, init),
    );
    await fetchFeed(t.platform, t.feed.id);
    const saved = await t.articlesOf();
    expect(saved.size).toBe(12);
    expect(t.pageCalls()).toEqual(Array.from({ length: 10 }, (_, i) => slideUrl(i + 1)));
    expect(saved.get("https://b.example/s/0")?.thumbnailUrl).toBeNull();
    expect(saved.get("https://b.example/s/9")?.thumbnailUrl).toBe(coverUrl(10));
    expect(saved.get("https://b.example/s/10")?.thumbnailUrl).toBeNull();
    expect(saved.get("https://b.example/s/11")?.thumbnailUrl).toBeNull();
  });

  it("上限は YouTube の oEmbed とは別に数える（YouTube の 10 件と Speaker Deck の 10 件を、どちらも取る）", async () => {
    const youtube = (n: number) => `https://youtu.be/vid${String(n).padStart(8, "0")}`;
    const t = await setup(() => [
      ...Array.from({ length: 10 }, (_, i) => ({ link: youtube(i + 1) })),
      ...Array.from({ length: 10 }, (_, i) => ({ link: slideUrl(i + 1) })),
    ]);
    const original = t.platform.fetch;
    t.platform.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "www.youtube.com" && url.pathname === "/oembed") {
        return Response.json({ thumbnail_url: "https://i.ytimg.com/vi/x/hqdefault.jpg" });
      }
      return original(input, init);
    };
    await fetchFeed(t.platform, t.feed.id);
    const saved = await t.articlesOf();
    expect(saved.size).toBe(20);
    for (let i = 0; i < 10; i++) {
      expect(saved.get(`https://b.example/s/${i}`)?.thumbnailUrl).toBe(
        "https://i.ytimg.com/vi/x/hqdefault.jpg",
      );
      expect(saved.get(`https://b.example/s/${i + 10}`)?.thumbnailUrl).toBe(coverUrl(i + 1));
    }
  });

  it("順番待ちを含めて 30 秒になったら、走っている取得を打ち切り、残りは取りにいかずにサムネイルなしで入れる。取得の仕事は失敗にしない", async () => {
    // 1 件の応答に 8 秒かかる：0〜8、9〜17、18〜26 秒は取れ、27 秒に始めた 4 件目は 30 秒で打ち切られる
    const t = await setup(
      () => Array.from({ length: 5 }, (_, i) => ({ link: slideUrl(i + 1) })),
      async (url, init) => {
        await wait(8_000, init?.signal);
        return defaultPage(url, init);
      },
    );
    await fetchFeed(t.platform, t.feed.id);
    const saved = await t.articlesOf();
    expect(saved.size).toBe(5);
    expect([0, 1, 2, 3, 4].map((i) => saved.get(`https://b.example/s/${i}`)?.thumbnailUrl)).toEqual(
      [coverUrl(1), coverUrl(2), coverUrl(3), null, null],
    );
    expect(t.pageCalls()).toEqual([slideUrl(1), slideUrl(2), slideUrl(3), slideUrl(4)]);
    await expectFeedSucceeded(t.platform, t.feed.id);
  });

  it("30 秒になったら、まだ覚えていない robots.txt の取得を待たずに打ち切る", async () => {
    // 1〜3 件目は 8 秒ずつかかり、4 件目（27 秒に始める）は、まだ robots.txt を覚えていない別のオリジンへ
    // リダイレクトし、その robots.txt は応答しない（robots.txt の上限の 10 秒まで待つと 37 秒になる）
    const slow = `https://${new URL(uniqueUrl("slow")).hostname}`;
    const t = await setup(
      () => Array.from({ length: 4 }, (_, i) => ({ link: slideUrl(i + 1) })),
      async (url, init) => {
        if (url.pathname.endsWith("-4")) {
          return new Response(null, { status: 302, headers: { location: `${slow}/slide` } });
        }
        await wait(8_000, init?.signal);
        return defaultPage(url, init);
      },
    );
    let slowRobotsRequested = false;
    const original = t.platform.fetch;
    t.platform.fetch = async (input, init) => {
      if (String(input) === `${slow}/robots.txt`) {
        slowRobotsRequested = true;
        await wait(600_000, init?.signal);
      }
      return original(input, init);
    };
    let elapsed = 0;
    await withClock(async () => {
      const startedAt = Date.now();
      await runJob(t.platform, { type: "fetch-feed", feedId: t.feed.id });
      elapsed = Date.now() - startedAt;
      // 待つのをやめた取得は、robots.txt の時間の上限で終わり、speakerdeck.com の順番を返す。順番が空くまで
      // 偽の時計の上で待つ（次のテストのため）
      await hostGate.run(HOST, new GateTicket("background"), async () => {});
    });
    const saved = await t.articlesOf();
    expect([0, 1, 2, 3].map((i) => saved.get(`https://b.example/s/${i}`)?.thumbnailUrl)).toEqual([
      coverUrl(1),
      coverUrl(2),
      coverUrl(3),
      null,
    ]);
    expect(elapsed).toBeLessThan(31_000);
    // 4 件目は、リダイレクト先の robots.txt を待つ場面を通った
    expect(t.pageCalls()).toContain(slideUrl(4));
    expect(slowRobotsRequested).toBe(true);
    await expectFeedSucceeded(t.platform, t.feed.id);
  });

  it("speakerdeck.com の順番を待つ間に 30 秒になったら、取りにいかずにサムネイルなしで入れる", async () => {
    const t = await setup(() => [{ link: slideUrl(1) }, { link: slideUrl(2) }]);
    let release!: () => void;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held: Promise<void> | undefined;
    await withClock(async () => {
      // ほかの取得が speakerdeck.com の順番を持ったまま
      held = hostGate.run(HOST, new GateTicket("background"), () => holding);
      await runJob(t.platform, { type: "fetch-feed", feedId: t.feed.id });
    }, 1_000);
    release();
    await held;
    const saved = await t.articlesOf();
    expect(saved.size).toBe(2);
    expect([...saved.values()].map((row) => row.thumbnailUrl)).toEqual([null, null]);
    expect(t.pageCalls()).toEqual([]);
    await expectFeedSucceeded(t.platform, t.feed.id);
  });

  it("リダイレクトは行き先ごとに SSRF の守りをかけ、内側の宛先へは取りにいかない", async () => {
    const t = await setup(
      () => [{ link: slideUrl(1) }],
      () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/slide" } }),
    );
    await fetchFeed(t.platform, t.feed.id);
    expect((await t.articlesOf()).get("https://b.example/s/0")?.thumbnailUrl).toBeNull();
    expect(t.calls.some((call) => call.url.includes("127.0.0.1"))).toBe(false);
  });
});
