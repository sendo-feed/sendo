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
 * RSS などのフィードの取得で、YouTube の動画の新しい記事に oEmbed のサムネイルと作者を付ける
 * （docs/decisions/content.md の 23、26、images.md の 7、10）。取得の仕事（fetch-feed）から動かす。
 *
 * oEmbed は www.youtube.com へ 1 本ずつ・1 秒空けて取る（fetcher/host-gate.ts）。時計（Date と setTimeout、
 * AbortSignal.timeout）を差し替えて進め、間隔と 30 秒の打ち切りを待たずに済ませる。
 */

const OEMBED_HOST = "www.youtube.com";

/** 11 文字の動画の ID を、番号から作る */
const videoId = (n: number) => `vid${String(n).padStart(8, "0")}`;

type Item = { link: string; guid?: string; author?: string; extra?: string };

/** Lobsters の形の RSS（記事のリンクは外のサイト、guid は Lobsters の話の URL、本文は「Comments」のリンクだけ） */
function lobstersRss(items: readonly Item[]) {
  const body = items
    .map(
      (item, index) => `<item>
        <title>Story ${index}</title>
        <link>${item.link}</link>
        <guid isPermaLink="false">${item.guid ?? `https://lobste.rs/s/${index}`}</guid>
        ${item.author ? `<author>${item.author}</author>` : ""}
        <pubDate>Thu, 13 Nov 2026 00:00:00 GMT</pubDate>
        <comments>https://lobste.rs/s/${index}</comments>
        <description>&lt;p&gt;&lt;a href="https://lobste.rs/s/${index}"&gt;Comments&lt;/a&gt;&lt;/p&gt;</description>
        ${item.extra ?? ""}
      </item>`,
    )
    .join("");
  return `<?xml version="1.0"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel>
    <title>Lobsters</title><link>https://lobste.rs/</link>${body}</channel></rss>`;
}

const oembedJson = (id: string, extra: Record<string, unknown> = {}) =>
  Response.json({
    title: `Video <b>${id}</b> &amp; more`,
    author_name: `Channel of ${id}`,
    thumbnail_url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    type: "video",
    ...extra,
  });

/** oEmbed の URL から、動画の ID を読む */
function requestedVideo(url: URL): string | null {
  if (url.hostname !== OEMBED_HOST || url.pathname !== "/oembed") return null;
  const target = url.searchParams.get("url");
  return target === null ? null : new URL(target).searchParams.get("v");
}

/**
 * 差し替えた時計の今。順番待ち（HostGate）は前の取得が終わった時刻をメモリに持つので、テストをまたいで時計が
 * 戻らないようにする
 */
let clock = Date.now();

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** 時計を差し替え、job を動かしながら進める。before は、時計を差し替えたあと job の前に呼ぶ */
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
      // DB は本物の非同期なので、本物のイベントループにも番を回す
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

/**
 * フィードと oEmbed の配信元をそろえる。oembed は動画の ID ごとの応答（なければ 404）。フィードの取得は
 * 取得の仕事で動かす
 */
async function setup(
  rss: () => string,
  oembed: (id: string, init: RequestInit | undefined) => Response | Promise<Response> = (id) =>
    oembedJson(id),
) {
  const feedUrl = uniqueUrl("rss");
  const fake = fakeFetch((url, init) => {
    if (url.href === feedUrl) return new Response(rss());
    const id = requestedVideo(url);
    if (id !== null) return oembed(id, init);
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
  /** 取りにいった oEmbed の動画の ID（取りにいった順） */
  const oembedCalls = () =>
    fake.calls.flatMap((call) => {
      const id = requestedVideo(new URL(call.url));
      return id === null ? [] : [id];
    });
  return { platform, feed, feedUrl, calls: fake.calls, articlesOf, oembedCalls };
}

const fetchFeed = (platform: Platform, feedId: string) =>
  withClock(() => runJob(platform, { type: "fetch-feed", feedId }));

describe("RSS のフィードの YouTube の動画の記事（docs/decisions/content.md の 26）", () => {
  it("Lobsters の形の RSS で、リンクが https://youtu.be/<ID> の新しい記事にサムネイルと作者が付く。フィードに作者があればフィードの作者を使い、要約はフィードのまま。API は中継の URL で返す", async () => {
    const t = await setup(() =>
      lobstersRss([
        { link: `https://youtu.be/${videoId(1)}` },
        { link: `https://youtu.be/${videoId(2)}`, author: "alice@example.com (alice)" },
        { link: "https://blog.example/post" },
      ]),
    );
    await fetchFeed(t.platform, t.feed.id);

    const saved = await t.articlesOf();
    const first = saved.get("https://lobste.rs/s/0");
    expect(first).toMatchObject({
      thumbnailUrl: `https://i.ytimg.com/vi/${videoId(1)}/hqdefault.jpg`,
      author: `Channel of ${videoId(1)}`,
      title: "Story 0",
    });
    expect(first?.summary).toContain("Comments");
    const second = saved.get("https://lobste.rs/s/1");
    expect(second?.thumbnailUrl).toBe(`https://i.ytimg.com/vi/${videoId(2)}/hqdefault.jpg`);
    expect(second?.author).not.toBeNull();
    expect(second?.author).not.toBe(`Channel of ${videoId(2)}`);
    expect(saved.get("https://lobste.rs/s/2")).toMatchObject({ thumbnailUrl: null, author: null });
    // 動画の URL はそろえて oEmbed に渡す。robots.txt は取りにいかない
    expect(t.oembedCalls()).toEqual([videoId(1), videoId(2)]);
    expect(t.calls.map((call) => call.url)).toContain(
      `https://${OEMBED_HOST}/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId(1)}`)}`,
    );
    expect(t.calls.some((call) => call.url.endsWith("/robots.txt"))).toBe(false);
    expect(t.calls.some((call) => new URL(call.url).hostname === "youtu.be")).toBe(false);

    // API では中継の URL にして返す（docs/decisions/images.md の 9）
    const res = await requestApp(t.platform, "/api/v1/articles?limit=100", { token: TEST_TOKEN });
    expect(res.status).toBe(200);
    const { items } = (await res.json()) as {
      items: { id: string; thumbnailUrl: string | null }[];
    };
    const thumbnailUrl = items.find((item) => item.id === first?.id)?.thumbnailUrl ?? "";
    expect(thumbnailUrl).toMatch(/^\/api\/v1\/images\?url=/);
    expect(new URL(thumbnailUrl, "https://reader.example").searchParams.get("url")).toBe(
      `https://i.ytimg.com/vi/${videoId(1)}/hqdefault.jpg`,
    );
  });

  it.each([
    `https://www.youtube.com/watch?v=${videoId(1)}&list=PLxx`,
    `https://youtube.com/watch?v=${videoId(1)}`,
    `https://m.youtube.com/watch?v=${videoId(1)}`,
    `https://www.youtube.com/shorts/${videoId(1)}`,
    `https://www.youtube.com/live/${videoId(1)}`,
    `https://www.youtube.com/embed/${videoId(1)}`,
    `https://www.youtube-nocookie.com/embed/${videoId(1)}`,
    `https://youtube-nocookie.com/embed/${videoId(1)}`,
  ])("リンクが %s の記事にも付く", async (link) => {
    const t = await setup(() => lobstersRss([{ link }]));
    await fetchFeed(t.platform, t.feed.id);
    expect((await t.articlesOf()).get("https://lobste.rs/s/0")?.thumbnailUrl).toBe(
      `https://i.ytimg.com/vi/${videoId(1)}/hqdefault.jpg`,
    );
    expect(t.oembedCalls()).toEqual([videoId(1)]);
  });

  it.each([
    `http://www.youtube.com/watch?v=${videoId(1)}`,
    "https://www.youtube.com/playlist?list=PLxxxxxxxx",
    "https://youtu.be/abcdefghij",
    "https://youtu.be/abcdefghijkl",
    `https://music.youtube.com/watch?v=${videoId(1)}`,
    `https://vimeo.com/${videoId(1)}`,
  ])("リンクが %s の記事では取りにいかない", async (link) => {
    const t = await setup(() => lobstersRss([{ link }]));
    await fetchFeed(t.platform, t.feed.id);
    expect((await t.articlesOf()).get("https://lobste.rs/s/0")?.thumbnailUrl).toBeNull();
    expect(t.oembedCalls()).toEqual([]);
  });

  it("フィードにサムネイル（media:thumbnail、本文の <img>）がある記事では、oEmbed を取りにいかない", async () => {
    const t = await setup(() =>
      lobstersRss([
        {
          link: `https://youtu.be/${videoId(1)}`,
          extra: '<media:thumbnail url="https://feed.example/t.jpg"/>',
        },
        {
          link: `https://youtu.be/${videoId(2)}`,
          extra:
            '<content:encoded xmlns:content="http://purl.org/rss/1.0/modules/content/"><![CDATA[<p><img src="https://feed.example/b.jpg" width="640"></p>]]></content:encoded>',
        },
        { link: `https://youtu.be/${videoId(3)}` },
      ]),
    );
    await fetchFeed(t.platform, t.feed.id);
    const saved = await t.articlesOf();
    expect(saved.get("https://lobste.rs/s/0")?.thumbnailUrl).toBe("https://feed.example/t.jpg");
    expect(saved.get("https://lobste.rs/s/1")?.thumbnailUrl).toBe("https://feed.example/b.jpg");
    expect(t.oembedCalls()).toEqual([videoId(3)]);
  });

  it("すでに入っている記事（同じ guid）のためには取りにいかず、あとの取得でサムネイルを変えない", async () => {
    let items: Item[] = [{ link: `https://youtu.be/${videoId(1)}` }];
    let available = false;
    const t = await setup(
      () => lobstersRss(items),
      (id) => (available ? oembedJson(id) : new Response("gone", { status: 404 })),
    );
    await fetchFeed(t.platform, t.feed.id);
    expect((await t.articlesOf()).get("https://lobste.rs/s/0")?.thumbnailUrl).toBeNull();
    expect(t.oembedCalls()).toEqual([videoId(1)]);

    // 次の取得：同じ記事は取りにいかず、新しい記事だけ取る
    available = true;
    items = [...items, { link: `https://youtu.be/${videoId(2)}` }];
    await fetchFeed(t.platform, t.feed.id);
    const saved = await t.articlesOf();
    expect(saved.get("https://lobste.rs/s/0")?.thumbnailUrl).toBeNull();
    expect(saved.get("https://lobste.rs/s/1")?.thumbnailUrl).toBe(
      `https://i.ytimg.com/vi/${videoId(2)}/hqdefault.jpg`,
    );
    expect(t.oembedCalls()).toEqual([videoId(1), videoId(2)]);
  });

  it("1 回の取得で 10 件ちょうどまでは取り（取れなかった記事も数える）、11 件目からはサムネイルなしで入る", async () => {
    const t = await setup(
      () =>
        lobstersRss(
          Array.from({ length: 12 }, (_, i) => ({ link: `https://youtu.be/${videoId(i + 1)}` })),
        ),
      (id) => (id === videoId(1) ? new Response("private", { status: 401 }) : oembedJson(id)),
    );
    await fetchFeed(t.platform, t.feed.id);
    const saved = await t.articlesOf();
    expect(saved.size).toBe(12);
    expect(t.oembedCalls()).toEqual(Array.from({ length: 10 }, (_, i) => videoId(i + 1)));
    expect(saved.get("https://lobste.rs/s/0")?.thumbnailUrl).toBeNull();
    expect(saved.get("https://lobste.rs/s/9")?.thumbnailUrl).toBe(
      `https://i.ytimg.com/vi/${videoId(10)}/hqdefault.jpg`,
    );
    expect(saved.get("https://lobste.rs/s/10")?.thumbnailUrl).toBeNull();
    expect(saved.get("https://lobste.rs/s/11")?.thumbnailUrl).toBeNull();
  });

  it("順番待ちを含めて 30 秒になったら、走っている取得を打ち切り、残りは取りにいかずにサムネイルなしで入れる。取得の仕事は失敗にしない", async () => {
    // 1 件の応答に 8 秒かかる：0〜8、9〜17、18〜26 秒は取れ、27 秒に始めた 4 件目は 30 秒で打ち切られる
    const t = await setup(
      () =>
        lobstersRss(
          Array.from({ length: 5 }, (_, i) => ({ link: `https://youtu.be/${videoId(i + 1)}` })),
        ),
      async (id, init) => {
        await wait(8_000, init?.signal);
        return oembedJson(id);
      },
    );
    await fetchFeed(t.platform, t.feed.id);
    const saved = await t.articlesOf();
    expect(saved.size).toBe(5);
    expect([0, 1, 2, 3, 4].map((i) => saved.get(`https://lobste.rs/s/${i}`)?.thumbnailUrl)).toEqual(
      [
        `https://i.ytimg.com/vi/${videoId(1)}/hqdefault.jpg`,
        `https://i.ytimg.com/vi/${videoId(2)}/hqdefault.jpg`,
        `https://i.ytimg.com/vi/${videoId(3)}/hqdefault.jpg`,
        null,
        null,
      ],
    );
    expect(t.oembedCalls()).toEqual([videoId(1), videoId(2), videoId(3), videoId(4)]);
    const feed = await t.platform.db.query.feeds.findFirst({
      where: (feeds, { eq }) => eq(feeds.id, t.feed.id),
    });
    expect(feed?.lastErrorCode).toBeNull();
    expect(feed?.lastSuccessfulFetchAt).not.toBeNull();
  });

  it("www.youtube.com の順番を待つ間に 30 秒になったら、取りにいかずにサムネイルなしで入れる", async () => {
    const t = await setup(() =>
      lobstersRss([
        { link: `https://youtu.be/${videoId(1)}` },
        { link: `https://youtu.be/${videoId(2)}` },
      ]),
    );
    let release!: () => void;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held: Promise<void> | undefined;
    await withClock(async () => {
      // ほかの取得が www.youtube.com の順番を持ったまま
      held = hostGate.run(OEMBED_HOST, new GateTicket("background"), () => holding);
      await runJob(t.platform, { type: "fetch-feed", feedId: t.feed.id });
    }, 1_000);
    release();
    await held;
    const saved = await t.articlesOf();
    expect(saved.size).toBe(2);
    expect([...saved.values()].map((row) => row.thumbnailUrl)).toEqual([null, null]);
    expect(t.oembedCalls()).toEqual([]);
  });

  it.each([
    ["404", () => new Response("not found", { status: 404 })],
    ["401", () => new Response("unauthorized", { status: 401 })],
    ["500", () => new Response("error", { status: 500 })],
    [
      "JSON でない",
      () => new Response("<html></html>", { headers: { "content-type": "text/html" } }),
    ],
    ["JSON の配列", () => Response.json([{ thumbnail_url: "https://i.ytimg.com/a.jpg" }])],
    ["thumbnail_url が文字列でない", () => Response.json({ thumbnail_url: 1, author_name: ["x"] })],
    [
      "thumbnail_url が data:",
      () => Response.json({ thumbnail_url: "data:image/png;base64,AAAA" }),
    ],
    ["thumbnail_url が javascript:", () => Response.json({ thumbnail_url: "javascript:alert(1)" })],
    [
      "thumbnail_url が 2,000 文字を超える",
      () => Response.json({ thumbnail_url: `https://i.ytimg.com/${"a".repeat(1_982)}` }),
    ],
    ["64KiB を超える", () => Response.json({ title: "a".repeat(64 * 1024) })],
  ])("oEmbed が %s のときは、サムネイルなしで記事は入る", async (_, respond) => {
    const t = await setup(() => lobstersRss([{ link: `https://youtu.be/${videoId(1)}` }]), respond);
    await fetchFeed(t.platform, t.feed.id);
    const saved = (await t.articlesOf()).get("https://lobste.rs/s/0");
    expect(saved).toMatchObject({ title: "Story 0", thumbnailUrl: null });
    expect(t.oembedCalls()).toEqual([videoId(1)]);
  });

  it("thumbnail_url がちょうど 2,000 文字なら使う", async () => {
    const thumbnail = `https://i.ytimg.com/${"a".repeat(2_000 - "https://i.ytimg.com/".length)}`;
    expect(thumbnail).toHaveLength(2_000);
    const t = await setup(
      () => lobstersRss([{ link: `https://youtu.be/${videoId(1)}` }]),
      () => Response.json({ thumbnail_url: thumbnail }),
    );
    await fetchFeed(t.platform, t.feed.id);
    expect((await t.articlesOf()).get("https://lobste.rs/s/0")).toMatchObject({
      thumbnailUrl: thumbnail,
      author: null,
    });
  });

  it("応答がちょうど 64KiB なら受け、リダイレクトがちょうど 5 回なら取る", async () => {
    const base = { thumbnail_url: "https://i.ytimg.com/vi/x/hqdefault.jpg", title: "" };
    const pad = 64 * 1024 - JSON.stringify(base).length;
    const exact = JSON.stringify({ ...base, title: "a".repeat(pad) });
    expect(new TextEncoder().encode(exact)).toHaveLength(64 * 1024);
    const t = await setup(
      () =>
        lobstersRss([
          { link: `https://youtu.be/${videoId(1)}` },
          { link: `https://youtu.be/${videoId(2)}` },
        ]),
      (id, _init) => (id === videoId(1) ? new Response(exact) : oembedJson(id)),
    );
    // 2 件目は、同じ URL に hop を足して 5 回リダイレクトしてから返す
    const redirecting = t.platform.fetch;
    t.platform.fetch = async (input, init) => {
      const url = new URL(String(input));
      const hop = Number(url.searchParams.get("hop") ?? "0");
      if (requestedVideo(url) === videoId(2) && hop < 5) {
        url.searchParams.set("hop", String(hop + 1));
        return new Response(null, { status: 302, headers: { location: url.href } });
      }
      return redirecting(input, init);
    };
    await fetchFeed(t.platform, t.feed.id);
    const saved = await t.articlesOf();
    expect(saved.get("https://lobste.rs/s/0")?.thumbnailUrl).toBe(
      "https://i.ytimg.com/vi/x/hqdefault.jpg",
    );
    expect(saved.get("https://lobste.rs/s/1")?.thumbnailUrl).toBe(
      `https://i.ytimg.com/vi/${videoId(2)}/hqdefault.jpg`,
    );
  });

  it("author_name はタグを除いて 500 文字で切る", async () => {
    const t = await setup(
      () => lobstersRss([{ link: `https://youtu.be/${videoId(1)}` }]),
      (id) => oembedJson(id, { author_name: `<b>${"あ".repeat(600)}</b>` }),
    );
    await fetchFeed(t.platform, t.feed.id);
    expect((await t.articlesOf()).get("https://lobste.rs/s/0")?.author).toBe(
      `${"あ".repeat(499)}…`,
    );
  });

  it("10 秒で応答がなければ時間切れにして、サムネイルなしで入れる", async () => {
    const t = await setup(
      () => lobstersRss([{ link: `https://youtu.be/${videoId(1)}` }]),
      async (id, init) => {
        await wait(60_000, init?.signal);
        return oembedJson(id);
      },
    );
    await fetchFeed(t.platform, t.feed.id);
    expect((await t.articlesOf()).get("https://lobste.rs/s/0")?.thumbnailUrl).toBeNull();
  });

  it("リダイレクトは行き先ごとに SSRF の守りをかけ、内側の宛先へは取りにいかない", async () => {
    const t = await setup(
      () => lobstersRss([{ link: `https://youtu.be/${videoId(1)}` }]),
      () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/oembed" } }),
    );
    await fetchFeed(t.platform, t.feed.id);
    expect((await t.articlesOf()).get("https://lobste.rs/s/0")?.thumbnailUrl).toBeNull();
    expect(t.calls.some((call) => call.url.includes("127.0.0.1"))).toBe(false);
  });
});
