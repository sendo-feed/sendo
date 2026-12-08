import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { MAX_CONTENT_BYTES } from "../../src/db/content";
import { getPageContent } from "../../src/db/page-contents";
import { articles } from "../../src/db/schema";
import { hostGate, SAME_HOST_INTERVAL_MS } from "../../src/fetcher/polite-fetch";
import { runJob } from "../../src/jobs";
import { runFetchFeed } from "../../src/jobs/fetch-feed";
import { findEmbedMarkers, sanitizeHtml } from "../../src/lib/sanitize-html";
import type { PageContentExtractor } from "../../src/platform";
import { createPageContentExtractor, loadNativeModule } from "../../src/platform/node/native";
import { NATIVE_MODULE } from "../db";
import { JPEG } from "../fixtures/images";
import {
  createTestPlatform,
  createUser,
  fakeFetch,
  requestApp,
  runWithFakeClock,
  subscribeFeed,
  unusedReadArticlePage,
  useHostGateInterval,
} from "../helpers";
import { timeoutAfterWaiting } from "../timeouts";

/*
 * 全文の中の YouTube の印に、oEmbed の thumbnail_url の画像を 1 枚足す（docs/decisions/content.md の 25）。
 * 抜く仕事（extract-page）と、開いたときの抜き取りから動かす。
 *
 * oEmbed は www.youtube.com へ 1 本ずつ・1 秒空けて取る（決定の 17）。間隔そのものを確かめるテストのほかは、間隔を
 * 縮めて実の時計で動かし（useHostGateInterval）、期限を確かめるテストだけを偽の時計で進める（runWithFakeClock）。
 * 順番待ちはプロセスのメモリに持つので、このファイルの中で共有する。
 */

useHostGateInterval(0);

const ARTICLE_TEXT = "抜いた本文には、記事の内容が段落ごとに書かれています。".repeat(6);
const A = 'rel="noopener noreferrer nofollow"';

/** 11 文字の動画の ID を、番号から作る */
const videoId = (n: number) => `vid${String(n).padStart(8, "0")}`;
const watch = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const thumbnail = (id: string) => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
/** 画像を足した印のリンク */
const markerWithImage = (id: string, image = thumbnail(id)) =>
  `<a href="${watch(id)}" ${A} data-embed="youtube:${id}"><img src="${image}">${watch(id)}</a>`;
/** 画像のない印のリンク */
const marker = (id: string) =>
  `<a href="${watch(id)}" ${A} data-embed="youtube:${id}">${watch(id)}</a>`;

/** 画像のない YouTube の印の動画（出てきた順、重なりなし。docs/decisions/content.md の 25） */
const findYoutubeVideos = (html: string, base: string) =>
  findEmbedMarkers(html, base)
    .filter((embed) => embed.service === "youtube")
    .map((embed) => embed.id);
const iframe = (src: string) =>
  `<iframe width="560" height="315" src="${src}" title="YouTube video player" frameborder="0" allowfullscreen></iframe>`;

/** 本物の抜く処理（Rust）が本文として選ぶ記事のページ */
const articlePage = (embeds: string[]) =>
  `<html><head><title>記事</title></head><body><article>${embeds
    .map((e) => `<p>${ARTICLE_TEXT}</p>${e}`)
    .join("")}<p>${ARTICLE_TEXT}</p></article></body></html>`;

const rss = (link: string, description: string) =>
  `<rss version="2.0"><channel><title>Blog</title><link>https://blog.example/</link><item><title>記事</title><link>${link}</link><guid>1</guid><description><![CDATA[${description}]]></description></item></channel></rss>`;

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

/** 動画の oEmbed の応答（動画の ID → 応答）。ないものは thumbnail_url のある JSON */
type Oembed = (id: string, signal: AbortSignal | undefined) => Response | Promise<Response>;
const oembedJson = (id: string, extra: Record<string, unknown> = {}) =>
  Response.json({
    title: `Video ${id}`,
    author_name: `Channel of ${id}`,
    thumbnail_url: thumbnail(id),
    type: "video",
    ...extra,
  });

/** oEmbed の URL から、動画の ID を読む */
function requestedVideo(url: URL): string | null {
  if (url.hostname !== "www.youtube.com" || url.pathname !== "/oembed") return null;
  const target = url.searchParams.get("url");
  return target === null ? null : new URL(target).searchParams.get("v");
}

async function setUp(options: {
  pageHtml?: string;
  /** 記事の URL。省くと、例のブログの記事 */
  link?: string;
  extractor?: PageContentExtractor;
  feedContent?: string;
  oembed?: Oembed;
  respond?: (url: URL, init: RequestInit | undefined) => Response | Promise<Response> | undefined;
}) {
  const user = await createUser();
  const link = options.link ?? `https://${crypto.randomUUID()}.example.com/posts/1`;
  const feedUrl = `https://${crypto.randomUUID()}.example.com/feed.xml`;
  /** oEmbed を取りにいった時刻 */
  const oembedTimes: number[] = [];
  const fetched = fakeFetch((url, init) => {
    const custom = options.respond?.(url, init);
    if (custom) return custom;
    if (url.href === feedUrl) return new Response(rss(link, options.feedContent ?? "要約"));
    const id = requestedVideo(url);
    if (id !== null) {
      oembedTimes.push(Date.now());
      return (options.oembed ?? ((id) => oembedJson(id)))(id, init?.signal ?? undefined);
    }
    if (url.href === link) {
      return new Response(options.pageHtml ?? articlePage([]), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    return new Response(null, { status: 404 });
  });
  const { platform } = createTestPlatform({
    fetch: fetched.fetch,
    pageContent: options.extractor ?? createPageContentExtractor(loadNativeModule(NATIVE_MODULE)),
  });
  const feed = await subscribeFeed(platform, { userId: user.id, url: feedUrl });
  // 記事の URL が動画なら、取り込むときにも oEmbed を取る（content.md の 26）
  await runFetchFeed(platform, feed.id);
  const article = await platform.db
    .select()
    .from(articles)
    .where(eq(articles.feedId, feed.id))
    .get();
  if (!article) throw new Error("no article");
  const before = fetched.calls.length;
  return {
    platform,
    user,
    article,
    link,
    oembedTimes,
    /** 記事を取り込んだあとに取った oEmbed の動画の ID（取った順） */
    oembedFetches: () =>
      fetched.calls
        .slice(before)
        .map(({ url }) => requestedVideo(new URL(url)))
        .filter((id) => id !== null),
    calls: () => fetched.calls.slice(before).map(({ url }) => url),
  };
}

beforeEach(() => {
  // 取れなかったときの警告をテストの出力に出さない
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

const extract = (t: Awaited<ReturnType<typeof setUp>>) =>
  runJob(t.platform, { type: "extract-page", articleId: t.article.id });

async function pageContent(t: Awaited<ReturnType<typeof setUp>>) {
  const res = await requestApp(t.platform, `/api/v1/articles/${t.article.id}/content?source=page`, {
    token: t.user.token,
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { html: string }).html;
}

const relay = (url: string) =>
  `<img src="/api/v1/images\\?url=${encodeURIComponent(url).replace(/[.?*]/g, "\\$&")}&amp;sig=[\\w-]{22}">`;

describe("全文の中の YouTube の印（docs/decisions/content.md の 25）", () => {
  it("本文の iframe を替えた印のリンクの中の先頭に、oEmbed の thumbnail_url の画像を 1 枚足し、返すときは中継の URL にする", async () => {
    const id = videoId(1);
    const t = await setUp({
      pageHtml: articlePage([iframe(`https://www.youtube.com/embed/${id}?start=30`)]),
    });
    await extract(t);

    const row = await getPageContent(t.platform.db, t.article.id);
    expect(row?.status).toBe("extracted");
    expect(row?.html).toContain(markerWithImage(id));
    expect(row?.html?.match(/<img /g)).toHaveLength(1);
    expect(t.oembedFetches()).toEqual([id]);
    // 画像そのものは、取り込むときには取らない
    expect(t.calls().some((url) => url.startsWith("https://i.ytimg.com/"))).toBe(false);
    // 通し直しても画像は増えず、画像のない印もない
    expect(sanitizeHtml(row?.html ?? "", t.link)).toBe(row?.html);
    expect(findYoutubeVideos(row?.html ?? "", t.link)).toEqual([]);

    // 返すときのサニタイズでも、印のリンクの中の画像は残り、中継の URL になる
    const body = await pageContent(t);
    expect(body).toMatch(
      new RegExp(
        `<a href="${watch(id).replace(/[.?]/g, "\\$&")}" ${A} data-embed="youtube:${id}">${relay(thumbnail(id))}${watch(id).replace(/[.?]/g, "\\$&")}</a>`,
      ),
    );
  });

  it("開いたときの抜き取りでも、同じく画像を足す", async () => {
    const id = videoId(2);
    const t = await setUp({
      pageHtml: articlePage([iframe(`https://www.youtube-nocookie.com/embed/${id}`)]),
    });
    const body = await pageContent(t);
    expect(body).toMatch(new RegExp(relay(thumbnail(id))));
    expect((await getPageContent(t.platform.db, t.article.id))?.html).toContain(
      markerWithImage(id),
    );
    expect(t.oembedFetches()).toEqual([id]);
  });

  it("記事の URL が動画の記事（RSS）の、印だけの全文にも画像を足す", async () => {
    const id = videoId(3);
    const t = await setUp({ link: `https://youtu.be/${id}` });
    await extract(t);

    expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({
      status: "extracted",
      html: `<p>${markerWithImage(id)}</p>`,
    });
    // YouTube のページは取らず、oEmbed だけを取る（取り込むときの oEmbed とは別に、全文のために 1 回）
    expect(t.calls()).toEqual([
      `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watch(id))}`,
    ]);
  });

  it("同じ動画の印がいくつあっても oEmbed は 1 回だけ取り、それぞれに足す。取るのは 12 件ちょうどまでで、13 件目からは画像なしの印のまま", async () => {
    const ids = Array.from({ length: 13 }, (_, i) => videoId(100 + i));
    const [first] = ids as [string];
    const embeds = ids.map((id) => iframe(`https://www.youtube.com/embed/${id}`));
    // 同じ動画を、別の形の埋め込みでもう 2 回置く
    embeds.splice(1, 0, iframe(`https://www.youtube-nocookie.com/embed/${first}`));
    embeds.push(iframe(`https://www.youtube.com/embed/${first}?start=10`));
    const t = await setUp({ pageHtml: articlePage(embeds) });
    await extract(t);

    expect(t.oembedFetches()).toEqual(ids.slice(0, 12));
    const html = (await getPageContent(t.platform.db, t.article.id))?.html ?? "";
    expect(html.split(markerWithImage(first)).length - 1).toBe(3);
    for (const id of ids.slice(1, 12)) expect(html).toContain(markerWithImage(id));
    expect(html).toContain(marker(ids[12] ?? ""));
    expect(html).not.toContain(thumbnail(ids[12] ?? ""));
  });

  it(
    "www.youtube.com へは 1 本ずつ、本番と同じ 1 秒空けて取る",
    async () => {
      // このテストだけ、間隔を本番の値に戻して実の時計で待つ
      onTestFinished(hostGate.overrideInterval(SAME_HOST_INTERVAL_MS));
      const ids = Array.from({ length: 3 }, (_, i) => videoId(150 + i));
      const t = await setUp({
        pageHtml: articlePage(ids.map((id) => iframe(`https://www.youtube.com/embed/${id}`))),
      });
      await extract(t);

      expect(t.oembedFetches()).toEqual(ids);
      for (const [index, time] of t.oembedTimes.entries()) {
        // タイマーと Date.now の刻みの差の分だけ緩める
        if (index > 0) {
          expect(time - (t.oembedTimes[index - 1] ?? 0)).toBeGreaterThanOrEqual(
            SAME_HOST_INTERVAL_MS - 5,
          );
        }
      }
    },
    timeoutAfterWaiting(3 * SAME_HOST_INTERVAL_MS),
  );

  it("oEmbed が 10 秒で応答を返さなければ時間切れにし、画像なしの印のまま全文を保存する", async () => {
    const id = videoId(4);
    const t = await setUp({
      pageHtml: articlePage([iframe(`https://www.youtube.com/embed/${id}`)]),
      // 応答は 20 秒後。10 秒の時間切れより遅く、全体の期限より早いので、10 秒で切れなければ取れてしまう
      oembed: (id, signal) => wait(20_000, signal).then(() => oembedJson(id)),
    });
    await runWithFakeClock(() => extract(t));

    const row = await getPageContent(t.platform.db, t.article.id);
    expect(row?.status).toBe("extracted");
    expect(row?.html).toContain(marker(id));
    expect(row?.html).not.toContain("<img");
    expect(t.oembedFetches()).toEqual([id]);
  });

  it.each<[string, Oembed]>([
    ["404", () => new Response("Not Found", { status: 404 })],
    ["401", () => new Response("Unauthorized", { status: 401 })],
    ["JSON でない", () => new Response("<html></html>")],
    ["JSON の配列", () => Response.json([{ thumbnail_url: thumbnail("x") }])],
    ["thumbnail_url が文字列でない", (id) => oembedJson(id, { thumbnail_url: 1 })],
    [
      "thumbnail_url が http ／ https でない",
      (id) => oembedJson(id, { thumbnail_url: "ftp://i.ytimg.com/a.jpg" }),
    ],
    [
      "thumbnail_url が 2,000 文字を超える",
      (id) =>
        oembedJson(id, {
          thumbnail_url: `https://i.ytimg.com/${"a".repeat(2_001 - "https://i.ytimg.com/".length)}`,
        }),
    ],
  ])("oEmbed が %s なら、画像なしの印のまま全文を保存する", async (_, oembed) => {
    const id = videoId(4);
    const t = await setUp({
      pageHtml: articlePage([iframe(`https://www.youtube.com/embed/${id}`)]),
      oembed,
    });
    await extract(t);

    const row = await getPageContent(t.platform.db, t.article.id);
    expect(row?.status).toBe("extracted");
    expect(row?.html).toContain(marker(id));
    expect(row?.html).not.toContain("<img");
    expect(t.oembedFetches()).toEqual([id]);
  });

  it("thumbnail_url がちょうど 2,000 文字なら足す", async () => {
    const id = videoId(5);
    const image = `https://i.ytimg.com/${"a".repeat(2_000 - "https://i.ytimg.com/".length)}`;
    const t = await setUp({
      pageHtml: articlePage([iframe(`https://www.youtube.com/embed/${id}`)]),
      oembed: (id) => oembedJson(id, { thumbnail_url: image }),
    });
    await extract(t);

    expect((await getPageContent(t.platform.db, t.article.id))?.html).toContain(
      markerWithImage(id, image),
    );
  });

  it("oEmbed のリダイレクトは行き先ごとに SSRF の守りをかけ、内側の宛先へは取りにいかない", async () => {
    const id = videoId(6);
    const t = await setUp({
      pageHtml: articlePage([iframe(`https://www.youtube.com/embed/${id}`)]),
      oembed: () =>
        new Response(null, { status: 302, headers: { location: "http://127.0.0.1/oembed" } }),
    });
    await extract(t);

    expect(t.calls().some((url) => url.startsWith("http://127.0.0.1"))).toBe(false);
    const row = await getPageContent(t.platform.db, t.article.id);
    expect(row?.status).toBe("extracted");
    expect(row?.html).toContain(marker(id));
  });
});

describe("上限を Imgur の投稿のページ（22）と本文の画像（20、21）と分け合う", () => {
  const imgurEmbed = (path: string) =>
    `<blockquote class="imgur-embed-pub" lang="en" data-id="x"><p><a href="//imgur.com/${path}"></a></p></blockquote>`;
  const imgurPage = (id: string) =>
    `<!doctype html><html><head><meta property="og:type" content="article"><meta property="og:image" content="https://i.imgur.com/${id}.jpeg"></head><body></body></html>`;
  const html = (body: string) =>
    new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });

  it("22 のあと、20 の前に取る。20 は残りの上限で動く", async () => {
    const id = videoId(7);
    const photos = `https://${crypto.randomUUID()}.example.com`;
    const extractor = createPageContentExtractor(loadNativeModule(NATIVE_MODULE));
    extractor.images = {
      links: async () => [{ thumbnail: `${photos}/thumb.jpg`, target: `${photos}/full.jpg` }],
      candidates: async () => [],
      compare: async () => ({ eligible: true, matches: true }),
      replace: async (html, link, full) => html.replace(link.thumbnail, full),
      leadImages: async () => ({ lead: [], later: [] }),
      samePicture: async () => false,
      removeImage: async (html) => html,
    };
    const t = await setUp({
      extractor,
      pageHtml: articlePage([
        iframe(`https://www.youtube.com/embed/${id}`),
        imgurEmbed("Ord1"),
        `<p><a href="${photos}/full.jpg"><img src="${photos}/thumb.jpg"></a></p>`,
      ]),
      respond: (url) => {
        if (url.host === "imgur.com") {
          if (url.pathname === "/robots.txt") return new Response(null, { status: 404 });
          return html(imgurPage("Ord1"));
        }
        if (url.origin !== photos) return undefined;
        if (url.pathname === "/robots.txt") return new Response(null, { status: 404 });
        return new Response(JPEG, { headers: { "content-type": "image/jpeg" } });
      },
    });
    await extract(t);

    const order = t
      .calls()
      // 記事のページと robots.txt を除いた、本文の外の取得
      .filter((url) => url !== t.link && !url.endsWith("/robots.txt"))
      .map((url) => new URL(url).host);
    expect(order).toEqual([
      "imgur.com",
      "www.youtube.com",
      new URL(photos).host,
      new URL(photos).host,
    ]);
    const row = await getPageContent(t.platform.db, t.article.id);
    expect(row?.html).toContain(markerWithImage(id));
    expect(row?.html).toContain('<img src="https://i.imgur.com/Ord1.jpeg">');
    expect(row?.html).toContain(`<img src="${photos}/full.jpg">`);
  });

  it("22 が回数の上限（36 回）を使い切ったら、oEmbed は取りにいかず、画像なしの印のまま", async () => {
    const id = videoId(8);
    const t = await setUp({
      pageHtml: articlePage([
        ...Array.from({ length: 12 }, (_, i) => imgurEmbed(`Hop${i}`)),
        iframe(`https://www.youtube.com/embed/${id}`),
      ]),
      respond: (url) => {
        if (url.host !== "imgur.com") return undefined;
        if (url.pathname === "/robots.txt") return new Response(null, { status: 404 });
        // どの投稿も、2 回のリダイレクトのあとでページを返す（1 件で 3 回の取得）。12 件で 36 回
        const hop = /^\/(?:(hop\d)\/)?(Hop\d+)$/.exec(url.pathname);
        if (!hop) return new Response(null, { status: 404 });
        const next = hop[1] === undefined ? "hop1" : hop[1] === "hop1" ? "hop2" : null;
        if (next === null) return html(imgurPage(hop[2] ?? ""));
        return new Response(null, {
          status: 301,
          headers: { location: `https://imgur.com/${next}/${hop[2]}` },
        });
      },
    });
    await extract(t);

    expect(t.oembedFetches()).toEqual([]);
    const row = await getPageContent(t.platform.db, t.article.id);
    expect(row?.status).toBe("extracted");
    expect(row?.html).toContain(marker(id));
  });

  it("45 秒の期限を過ぎたら、残りの動画は取りにいかない", async () => {
    // どの oEmbed も、応答に 8 秒かかる。1 件に 9 秒（応答と、同じホストへの間隔 1 秒）で、期限までに 5〜6 件
    const ids = Array.from({ length: 12 }, (_, i) => videoId(200 + i));
    const t = await setUp({
      pageHtml: articlePage(ids.map((id) => iframe(`https://www.youtube.com/embed/${id}`))),
      oembed: (id, signal) => wait(8_000, signal).then(() => oembedJson(id)),
    });
    await runWithFakeClock(() => extract(t));

    const fetched = t.oembedFetches();
    expect(fetched.length).toBeGreaterThanOrEqual(5);
    expect(fetched.length).toBeLessThan(12);
    const row = await getPageContent(t.platform.db, t.article.id);
    expect(row?.status).toBe("extracted");
    expect(row?.html).toContain(markerWithImage(ids[0] ?? ""));
    expect(row?.html).toContain(marker(ids[11] ?? ""));
  });
});

describe("oEmbed を取りにいかない場合", () => {
  /** 抜いたことにする処理（抜いた HTML をそのまま返す） */
  const fakeExtractor = (extracted: string): PageContentExtractor => ({
    async extract() {
      return { title: "記事", html: extracted, textLength: extracted.length };
    },
    readArticlePage: unusedReadArticlePage,
  });

  it("サニタイズしたあとで 100 文字に満たない本文では、取りにいかない", async () => {
    const t = await setUp({
      extractor: fakeExtractor(
        `<p>短い</p>${iframe(`https://www.youtube.com/embed/${videoId(9)}`)}`,
      ),
    });
    await extract(t);

    expect((await getPageContent(t.platform.db, t.article.id))?.status).toBe("failed");
    expect(t.oembedFetches()).toEqual([]);
  });

  it.each([
    { over: 0, added: true },
    { over: 1, added: false },
  ])("画像を足した本文が上限を $over バイト超えるなら、足す: $added", async ({ over, added }) => {
    const id = videoId(10 + over);
    const images = new Map([[id, thumbnail(id)]]);
    const extractedWith = (n: number) =>
      `<p>${ARTICLE_TEXT}</p>${iframe(`https://www.youtube.com/embed/${id}`)}<p>${"a".repeat(n)}</p>`;
    const base = "https://blog.example.com/";
    const size = (extracted: string, withImages: boolean) =>
      new TextEncoder().encode(
        sanitizeHtml(extracted, base, withImages ? { youtubeThumbnails: images } : {}),
      ).byteLength;
    // 足したあとの本文が、ちょうど上限（＋ over バイト）になるように埋める
    const extracted = extractedWith(MAX_CONTENT_BYTES + over - size(extractedWith(0), true));
    expect(size(extracted, true)).toBe(MAX_CONTENT_BYTES + over);
    expect(size(extracted, false)).toBeLessThanOrEqual(MAX_CONTENT_BYTES);
    const t = await setUp({ extractor: fakeExtractor(extracted) });
    await extract(t);

    expect(t.oembedFetches()).toEqual([id]);
    const row = await getPageContent(t.platform.db, t.article.id);
    expect(row?.status).toBe("extracted");
    expect(row?.html?.includes(markerWithImage(id))).toBe(added);
    expect(row?.html?.includes(marker(id))).toBe(!added);
  });

  it("フィードの本文の印には画像を足さず、oEmbed を取りにいかない", async () => {
    const id = videoId(12);
    const t = await setUp({
      feedContent: `<p>${ARTICLE_TEXT}</p>${iframe(`https://www.youtube.com/embed/${id}`)}`,
    });
    const res = await requestApp(t.platform, `/api/v1/articles/${t.article.id}/content`, {
      token: t.user.token,
    });
    const body = ((await res.json()) as { html: string }).html;
    expect(body).toContain(marker(id));
    expect(body).not.toContain("<img");
    expect(t.oembedFetches()).toEqual([]);
  });
});

describe("サニタイズ（docs/decisions/content.md の 2、25）", () => {
  const base = "https://blog.example.com/";
  const id = videoId(13);
  const thumbnails = new Map([[id, thumbnail(id)]]);

  it("印のリンクの中にサニタイズのあとに残る画像がすでにあれば、足さず、取る動画にも数えない", () => {
    const withImage = `<p><a href="${watch(id)}" data-embed="youtube:x"><img src="https://example.com/a.jpg">見る</a></p>`;
    expect(findYoutubeVideos(withImage, base)).toEqual([]);
    expect(sanitizeHtml(withImage, base, { youtubeThumbnails: thumbnails })).toBe(
      `<p><a href="${watch(id)}" ${A} data-embed="youtube:${id}"><img src="https://example.com/a.jpg">見る</a></p>`,
    );
  });

  it("リンクの文字は残し、先頭に足す。印のない YouTube へのリンクには足さない", () => {
    const html = `<p><a href="${watch(id)}" data-embed="">動画を見る</a> <a href="${watch(id)}">ふつうのリンク</a></p>`;
    expect(findYoutubeVideos(html, base)).toEqual([id]);
    expect(sanitizeHtml(html, base, { youtubeThumbnails: thumbnails })).toBe(
      `<p><a href="${watch(id)}" ${A} data-embed="youtube:${id}"><img src="${thumbnail(id)}">動画を見る</a> <a href="${watch(id)}" ${A}>ふつうのリンク</a></p>`,
    );
  });

  it("取りにいく 12 件に、表紙の画像を知っているスライドの 1 件を足した 13 件ちょうどまでを返し、それより多くは集めない", () => {
    const ids = Array.from({ length: 14 }, (_, i) => videoId(300 + i));
    const html = sanitizeHtml(
      ids.map((v) => iframe(`https://www.youtube.com/embed/${v}`)).join(""),
      base,
    );
    expect(findYoutubeVideos(html, base)).toEqual(ids.slice(0, 13));
    // 14 件目の印にも、画像があれば足す（取りにいかないので、ふつうは画像がない）
    const fourteenth = ids[13] ?? "";
    expect(
      sanitizeHtml(html, base, {
        youtubeThumbnails: new Map([[fourteenth, thumbnail(fourteenth)]]),
      }),
    ).toContain(markerWithImage(fourteenth));
  });

  it("画像のない印の動画を、出てきた順に重なりなく返す", () => {
    const other = videoId(14);
    const html = [id, other, id].map((v) => iframe(`https://www.youtube.com/embed/${v}`)).join("");
    expect(findYoutubeVideos(sanitizeHtml(html, base), base)).toEqual([id, other]);
  });
});
