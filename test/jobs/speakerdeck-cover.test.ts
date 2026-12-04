import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getPageContent } from "../../src/db/page-contents";
import { articles } from "../../src/db/schema";
import { runJob } from "../../src/jobs";
import { runFetchFeed } from "../../src/jobs/fetch-feed";
import { sanitizeHtml } from "../../src/lib/sanitize-html";
import { createPageContentExtractor, loadNativeModule } from "../../src/platform/node/native";
import { NATIVE_MODULE } from "../db";
import { createTestPlatform, createUser, fakeFetch, requestApp, subscribeFeed } from "../helpers";

/*
 * 全文の中の Speaker Deck の印に、表紙（最初のスライド）の画像を 1 枚足す（docs/decisions/content.md の 34）。
 * 本文の中の埋め込みは、プレイヤーのページの最初の `.js-sd-slide` の `data-url` を使う（記事の URL がスライドの
 * ページの記事は test/jobs/speakerdeck-article.test.ts）。抜く仕事（extract-page）と、開いたときの抜き取りから動かす。
 *
 * プレイヤーのページは speakerdeck.com へ 1 本ずつ・1 秒空けて取る（決定の 17）ので、時計を差し替えて進める。
 * 順番待ちと robots.txt の結果はプロセスのメモリに持つので、このファイルの中で共有する（robots.txt は、どのテストでも
 * 同じものを返す）。
 */

const A = 'rel="noopener noreferrer nofollow"';
const ARTICLE_TEXT = "抜いた本文には、記事の内容が段落ごとに書かれています。".repeat(6);

/** 受け入れ条件の DevelopersIO の記事と、本文に埋め込まれたスライド */
const DEVIO_ARTICLE =
  "https://dev.classmethod.jp/articles/aws-devops-agent-athena-cross-account-opsmethod/";
const DEVIO_SLIDE_ID = "0ad3af9f92b446c99a7a2f63a69e3907";

/**
 * 検証用の文に置き換えた DevelopersIO の記事のページ（test/jobs/page-content.test.ts と同じ）。本文の段落のあいだに、
 * Speaker Deck のプレイヤーの iframe がある
 */
const DEVIO_PAGE_HTML = readFileSync(
  new URL("../fixtures/devio-speakerdeck-article.html", import.meta.url),
  "utf8",
);

/**
 * 2026-12-04 に https://speakerdeck.com/player/0ad3af9f92b446c99a7a2f63a69e3907 から取ったプレイヤーのページ。
 * スライドの文字起こしは検証用の文に、スライドのタイトルと書き手の名前・URL は検証用のものに置き換え、アバターの
 * 画像の URL も検証用のものにし、スライドのリンクの一覧（`data-links`）を空にし、インラインの script の中身を
 * 空にした。サイトの枠とマークアップ、スライドの画像の URL（`data-url`）は取ったときのまま
 */
const PLAYER_PAGE_HTML = readFileSync(
  new URL("../fixtures/speakerdeck-player-page.html", import.meta.url),
  "utf8",
);
/** 上のプレイヤーのページの、最初の `.js-sd-slide` の `data-url` */
const DEVIO_COVER = `https://files.speakerdeck.com/presentations/${DEVIO_SLIDE_ID}/slide_0.jpg?41524849`;

/** robots.txt で禁じたスライド（このファイルのどのテストでも、同じ robots.txt を返す） */
const DISALLOWED_ID = "d15a110bed0000000000000000000000";
const ROBOTS_TXT = `User-agent: *\nDisallow: /player/${DISALLOWED_ID}\n`;

/** 32 文字のスライドの ID を、番号から作る */
const slideId = (n: number) => `5d${String(n).padStart(30, "0")}`;
/** 11 文字の動画の ID を、番号から作る */
const videoId = (n: number) => `vid${String(n).padStart(8, "0")}`;
const player = (id: string) => `https://speakerdeck.com/player/${id}`;
const cover = (id: string) => `https://files.speakerdeck.com/presentations/${id}/slide_0.jpg?1`;
const watch = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const thumbnail = (id: string) => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
/** 画像を足した Speaker Deck の印のリンク */
const slideWithCover = (id: string, image = cover(id)) =>
  `<a href="${player(id)}" ${A} data-embed="speakerdeck:${id}"><img src="${image}">${player(id)}</a>`;
/** 画像のない Speaker Deck の印のリンク */
const slide = (id: string) =>
  `<a href="${player(id)}" ${A} data-embed="speakerdeck:${id}">${player(id)}</a>`;
const videoWithImage = (id: string) =>
  `<a href="${watch(id)}" ${A} data-embed="youtube:${id}"><img src="${thumbnail(id)}">${watch(id)}</a>`;
const video = (id: string) =>
  `<a href="${watch(id)}" ${A} data-embed="youtube:${id}">${watch(id)}</a>`;

const slideIframe = (src: string) =>
  `<iframe class="speakerdeck-iframe" src="${src}" allowfullscreen></iframe>`;
const youtubeIframe = (id: string) =>
  `<iframe src="https://www.youtube.com/embed/${id}" allowfullscreen></iframe>`;

/** 本物の抜く処理（Rust）が本文として選ぶ記事のページ */
const articlePage = (embeds: string[]) =>
  `<html><head><title>記事</title></head><body><article>${embeds
    .map((e) => `<p>${ARTICLE_TEXT}</p>${e}`)
    .join("")}<p>${ARTICLE_TEXT}</p></article></body></html>`;

/** プレイヤーのページ。最初の `.js-sd-slide` の `data-url` が dataUrl（そのまま属性に書く） */
const playerPage = (dataUrl: string, padTo?: number) => {
  const page = `<!DOCTYPE html><html><body><div class="sd-player-slides"><div class="sd-player-slide js-sd-slide" data-url="${dataUrl}"></div><div class="sd-player-slide js-sd-slide" data-url="${dataUrl.replace("slide_0", "slide_1")}"></div></div></body></html>`;
  if (padTo === undefined) return page;
  return `${page}${" ".repeat(padTo - new TextEncoder().encode(page).byteLength)}`;
};

const html = (body: string) =>
  new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });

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

/** プレイヤーのページの応答（スライドの ID → 応答）。省くと、そのスライドの表紙の画像を書いたページ */
type Player = (id: string, signal: AbortSignal | undefined) => Response | Promise<Response>;

async function setUp(options: {
  /** 記事の URL。省くと、例のブログの記事 */
  link?: string;
  pageHtml: string;
  /** フィードの本文。省くと、短い要約 */
  feedContent?: string;
  player?: Player;
  /** YouTube の oEmbed の応答の本体。省くと、thumbnail_url のある JSON */
  oembedBody?: (id: string) => string;
  /** ほかの URL の応答。undefined なら、上の決まりで返す */
  respond?: (url: URL) => Response | undefined;
}) {
  const user = await createUser();
  const link = options.link ?? `https://${crypto.randomUUID()}.example.com/posts/1`;
  const feedUrl = `https://${crypto.randomUUID()}.example.com/feed.xml`;
  const fetched = fakeFetch((url, init) => {
    const custom = options.respond?.(url);
    if (custom) return custom;
    if (url.href === feedUrl) return new Response(rss(link, options.feedContent ?? "要約"));
    if (url.href === link) return html(options.pageHtml);
    if (url.hostname === "speakerdeck.com" && url.pathname === "/robots.txt") {
      return new Response(ROBOTS_TXT);
    }
    if (url.hostname === "speakerdeck.com" && url.pathname.startsWith("/player/")) {
      const id = url.pathname.slice("/player/".length);
      return (options.player ?? ((id) => html(playerPage(cover(id)))))(
        id,
        init?.signal ?? undefined,
      );
    }
    if (url.hostname === "www.youtube.com" && url.pathname === "/oembed") {
      const id = new URL(url.searchParams.get("url") ?? "").searchParams.get("v") ?? "";
      return new Response(
        options.oembedBody?.(id) ?? JSON.stringify({ thumbnail_url: thumbnail(id) }),
      );
    }
    return new Response(null, { status: 404 });
  });
  const { platform } = createTestPlatform({
    fetch: fetched.fetch,
    pageContent: createPageContentExtractor(loadNativeModule(NATIVE_MODULE)),
  });
  const feed = await subscribeFeed(platform, { userId: user.id, url: feedUrl });
  await withClock(() => runFetchFeed(platform, feed.id));
  const article = await platform.db
    .select()
    .from(articles)
    .where(eq(articles.feedId, feed.id))
    .get();
  if (!article) throw new Error("no article");
  const before = fetched.calls.length;
  const after = () => fetched.calls.slice(before).map(({ url }) => new URL(url));
  return {
    platform,
    user,
    article,
    link,
    /** 記事を取り込んだあとに取ったプレイヤーのページのスライドの ID（取った順） */
    playerFetches: () =>
      after()
        .filter((url) => url.hostname === "speakerdeck.com" && url.pathname.startsWith("/player/"))
        .map((url) => url.pathname.slice("/player/".length)),
    /** 記事を取り込んだあとに取った YouTube の oEmbed の動画の ID（取った順） */
    oembedFetches: () =>
      after()
        .filter((url) => url.hostname === "www.youtube.com" && url.pathname === "/oembed")
        .map((url) => new URL(url.searchParams.get("url") ?? "").searchParams.get("v")),
    /** 記事を取り込んだあとに、プレイヤーのページか YouTube の oEmbed を取った順（`<サービス>:<ID>`） */
    embedFetches: () =>
      after().flatMap((url) => {
        if (url.hostname === "speakerdeck.com" && url.pathname.startsWith("/player/")) {
          return [`speakerdeck:${url.pathname.slice("/player/".length)}`];
        }
        if (url.hostname === "www.youtube.com" && url.pathname === "/oembed") {
          const id = new URL(url.searchParams.get("url") ?? "").searchParams.get("v");
          return [`youtube:${id}`];
        }
        return [];
      }),
  };
}

type Setup = Awaited<ReturnType<typeof setUp>>;

/**
 * 差し替えた時計の今。順番待ち（HostGate）は前の取得が終わった時刻をメモリに持つので、テストを
 * またいで時計が戻らないようにする
 */
let clock = Date.now();

// 偽の時計を進めながら、本物の抜く処理（Rust）と DB の番も回すので、重いときは 5 秒を超えることがある
vi.setConfig({ testTimeout: 30_000 });

afterEach(() => {
  vi.restoreAllMocks();
});

/** 時計を差し替え、job を動かしながら進める（同じホストへの 1 秒の間隔と、取得の期限を待たない） */
async function withClock<T>(job: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(clock);
  // Node の AbortSignal.timeout は内部のタイマーを使うため、HostGate と同じ時計に合わせる
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
    return controller.signal;
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    let settled = false;
    const running = job().finally(() => {
      settled = true;
    });
    while (!settled) {
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(100);
    }
    return await running;
  } finally {
    clock = Date.now() + 60_000;
    timeout.mockRestore();
    vi.useRealTimers();
  }
}

const extract = (t: Setup) =>
  withClock(() => runJob(t.platform, { type: "extract-page", articleId: t.article.id }));

/** 全文の API の応答の本文（開いたときの抜き取りを含む） */
async function pageContent(t: Setup): Promise<string> {
  const res = await withClock(async () =>
    requestApp(t.platform, `/api/v1/articles/${t.article.id}/content?source=page`, {
      token: t.user.token,
    }),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { html: string }).html;
}

const storedHtml = async (t: Setup) => {
  const row = await getPageContent(t.platform.db, t.article.id);
  expect(row?.status).toBe("extracted");
  return row?.html ?? "";
};

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** 返すときの、中継の URL にした画像の正規表現 */
const relay = (url: string) =>
  `<img src="/api/v1/images\\?url=${escapeRegExp(encodeURIComponent(url))}&amp;sig=[\\w-]{22}">`;

describe("全文の中の Speaker Deck の印の表紙の画像（docs/decisions/content.md の 34）", () => {
  it("DevelopersIO の登壇資料の記事は、本文の埋め込みの印のリンクの中の先頭に、プレイヤーのページの最初の .js-sd-slide の data-url の画像を足し、返すときは中継の URL にする", async () => {
    const t = await setUp({
      link: DEVIO_ARTICLE,
      pageHtml: DEVIO_PAGE_HTML,
      player: () => html(PLAYER_PAGE_HTML),
    });
    await extract(t);

    const stored = await storedHtml(t);
    expect(stored).toContain(
      `検証用の文7。検証用に置き換えた文章です。もとの記事</p>\n${slideWithCover(DEVIO_SLIDE_ID, DEVIO_COVER)}\n<p>検証用の文8。`,
    );
    expect(stored.match(/data-embed=/g)).toHaveLength(1);
    expect(t.playerFetches()).toEqual([DEVIO_SLIDE_ID]);
    // 通し直しても画像は増えない
    expect(sanitizeHtml(stored, DEVIO_ARTICLE)).toBe(stored);

    const body = await pageContent(t);
    expect(body).toMatch(
      new RegExp(
        `<a href="${escapeRegExp(player(DEVIO_SLIDE_ID))}" ${A} data-embed="speakerdeck:${DEVIO_SLIDE_ID}">${relay(DEVIO_COVER)}${escapeRegExp(player(DEVIO_SLIDE_ID))}</a>`,
      ),
    );
  });

  it("開いたときの抜き取りでも、同じ全文を作る", async () => {
    const t = await setUp({
      link: DEVIO_ARTICLE,
      pageHtml: DEVIO_PAGE_HTML,
      player: () => html(PLAYER_PAGE_HTML),
    });
    const body = await pageContent(t);

    expect(body).toMatch(new RegExp(relay(DEVIO_COVER)));
    expect(await storedHtml(t)).toContain(slideWithCover(DEVIO_SLIDE_ID, DEVIO_COVER));
    expect(t.playerFetches()).toEqual([DEVIO_SLIDE_ID]);
  });

  it.each<[string, (id: string) => string]>([
    ["ほかのスライドの ID", () => cover(slideId(999))],
    ["ほかのホスト", (id) => `https://speakerdeck.com/presentations/${id}/slide_0.jpg`],
    ["http", (id) => `http://files.speakerdeck.com/presentations/${id}/slide_0.jpg`],
    ["ID のあとに / がない", (id) => `https://files.speakerdeck.com/presentations/${id}.jpg`],
    [
      "整えると ID の下を外れる",
      (id) => `https://files.speakerdeck.com/presentations/${id}/../../x.jpg`,
    ],
    [
      "2,000 文字を超える",
      (id) => {
        const head = `https://files.speakerdeck.com/presentations/${id}/`;
        return `${head}${"a".repeat(2_001 - head.length)}`;
      },
    ],
  ])("data-url が %s なら足さない", async (_, dataUrl) => {
    const id = slideId(1);
    const t = await setUp({
      pageHtml: articlePage([slideIframe(player(id))]),
      player: (id) => html(playerPage(dataUrl(id))),
    });
    await extract(t);

    const stored = await storedHtml(t);
    expect(stored).toContain(slide(id));
    expect(stored).not.toContain("<img");
    expect(t.playerFetches()).toEqual([id]);
  });

  it("data-url がちょうど 2,000 文字なら足す。値は文字参照を戻したものを使う", async () => {
    const id = slideId(2);
    const head = `https://files.speakerdeck.com/presentations/${id}/slide_0.jpg?a=1&b=`;
    const image = `${head}${"a".repeat(2_000 - head.length)}`;
    const t = await setUp({
      pageHtml: articlePage([slideIframe(player(id))]),
      player: () => html(playerPage(image.replace("&", "&amp;"))),
    });
    await extract(t);

    expect(await storedHtml(t)).toContain(slideWithCover(id, image.replace("&", "&amp;")));
  });

  it.each<[string, Player]>([
    ["404", () => new Response("Not Found", { status: 404 })],
    // 応答を返さない（10 秒の時間切れ）
    ["時間切れ", (id, signal) => wait(60_000, signal).then(() => html(playerPage(cover(id))))],
    ["HTML でない", (id) => Response.json({ url: cover(id) })],
    [
      "`.js-sd-slide` がない",
      (id) => html(`<div class="sd-player-slide" data-url="${cover(id)}">`),
    ],
  ])("プレイヤーのページが %s なら足さず、全文の保存は失敗にならない", async (_, respond) => {
    const id = slideId(3);
    const t = await setUp({ pageHtml: articlePage([slideIframe(player(id))]), player: respond });
    await extract(t);

    const stored = await storedHtml(t);
    expect(stored).toContain(slide(id));
    expect(stored).not.toContain("<img");
    expect(t.playerFetches()).toEqual([id]);
  });

  it("取れなかったスライドがあっても、残りのスライドと動画は取りにいき、足す", async () => {
    const [failed, slow, ok] = [slideId(10), slideId(11), slideId(12)];
    const vid = videoId(10);
    const t = await setUp({
      pageHtml: articlePage([
        slideIframe(player(failed)),
        slideIframe(player(slow)),
        slideIframe(player(DISALLOWED_ID)),
        slideIframe(player(ok)),
        youtubeIframe(vid),
      ]),
      player: (id, signal) => {
        if (id === failed) return new Response("Not Found", { status: 404 });
        if (id === slow) return wait(60_000, signal).then(() => html(playerPage(cover(id))));
        return html(playerPage(cover(id)));
      },
    });
    await extract(t);

    expect(t.embedFetches()).toEqual([
      `speakerdeck:${failed}`,
      `speakerdeck:${slow}`,
      `speakerdeck:${ok}`,
      `youtube:${vid}`,
    ]);
    const stored = await storedHtml(t);
    expect(stored).toContain(slide(failed));
    expect(stored).toContain(slide(slow));
    expect(stored).toContain(slide(DISALLOWED_ID));
    expect(stored).toContain(slideWithCover(ok));
    expect(stored).toContain(videoWithImage(vid));
  });

  it("22 の Imgur の投稿のページが回数の上限（36 回）を使い切ったら、プレイヤーのページは取りにいかず、画像なしの印のまま", async () => {
    const id = slideId(13);
    const imgurEmbed = (path: string) =>
      `<blockquote class="imgur-embed-pub" lang="en" data-id="x"><p><a href="//imgur.com/${path}"></a></p></blockquote>`;
    const imgurPage = (post: string) =>
      `<!doctype html><html><head><meta property="og:type" content="article"><meta property="og:image" content="https://i.imgur.com/${post}.jpeg"></head><body></body></html>`;
    const t = await setUp({
      pageHtml: articlePage([
        ...Array.from({ length: 12 }, (_, i) => imgurEmbed(`Hop${i}`)),
        slideIframe(player(id)),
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

    expect(t.playerFetches()).toEqual([]);
    const stored = await storedHtml(t);
    expect(stored).toContain('<img src="https://i.imgur.com/Hop0.jpeg">');
    expect(stored).toContain(slide(id));
  });

  it("robots.txt で禁じられたプレイヤーのページは取らず、足さず、全文の保存は失敗にならない", async () => {
    const t = await setUp({ pageHtml: articlePage([slideIframe(player(DISALLOWED_ID))]) });
    await extract(t);

    const stored = await storedHtml(t);
    expect(stored).toContain(slide(DISALLOWED_ID));
    expect(stored).not.toContain("<img");
    expect(t.playerFetches()).toEqual([]);
  });

  it("最初の .js-sd-slide の data-url を使う（2 つめ以降は見ない）", async () => {
    const id = slideId(4);
    const t = await setUp({
      pageHtml: articlePage([slideIframe(player(id))]),
      player: (id) => html(playerPage(`https://example.com/${id}.jpg`) + playerPage(cover(id))),
    });
    await extract(t);

    expect(await storedHtml(t)).toContain(slide(id));
  });

  it("同じ ID の印が 2 つあっても、プレイヤーのページは 1 回だけ取り、両方に足す", async () => {
    const id = slideId(5);
    const t = await setUp({
      pageHtml: articlePage([slideIframe(player(id)), slideIframe(`${player(id)}?slide=3`)]),
    });
    await extract(t);

    expect(t.playerFetches()).toEqual([id]);
    expect((await storedHtml(t)).split(slideWithCover(id)).length - 1).toBe(2);
  });

  it("YouTube の動画と合わせて 12 件ちょうどまで本文に出る順に取り、13 件目からは画像なしの印のまま", async () => {
    // スライドと動画を交互に置く（スライド 7 件、動画 6 件）
    const embeds = Array.from({ length: 13 }, (_, i) =>
      i % 2 === 0
        ? { service: "speakerdeck", id: slideId(100 + i) }
        : { service: "youtube", id: videoId(100 + i) },
    );
    const t = await setUp({
      pageHtml: articlePage(
        embeds.map(({ service, id }) =>
          service === "speakerdeck" ? slideIframe(player(id)) : youtubeIframe(id),
        ),
      ),
    });
    await extract(t);

    expect(t.embedFetches()).toEqual(
      embeds.slice(0, 12).map(({ service, id }) => `${service}:${id}`),
    );
    const stored = await storedHtml(t);
    for (const { service, id } of embeds.slice(0, 12)) {
      expect(stored).toContain(service === "speakerdeck" ? slideWithCover(id) : videoWithImage(id));
    }
    expect(stored).toContain(slide(embeds[12]?.id ?? ""));
  });

  it("本体の大きさの上限（25MiB）を YouTube の oEmbed と分け合い、ちょうど使い切ったら残りのスライドは取りにいかない", async () => {
    const LIMIT = 25 * 1024 * 1024;
    const PAGE = LIMIT / 10;
    const vid = videoId(200);
    const oembed = JSON.stringify({ thumbnail_url: thumbnail(vid) });
    const oembedBytes = new TextEncoder().encode(oembed).byteLength;
    const ids = Array.from({ length: 11 }, (_, i) => slideId(200 + i));
    // 動画の oEmbed と、10 件のプレイヤーのページで、ちょうど 25MiB になる
    const sizes = ids.map((_, i) => (i < 9 ? PAGE : i === 9 ? PAGE - oembedBytes : PAGE));
    const t = await setUp({
      pageHtml: articlePage([youtubeIframe(vid), ...ids.map((id) => slideIframe(player(id)))]),
      player: (id) => html(playerPage(cover(id), sizes[ids.indexOf(id)])),
      oembedBody: () => oembed,
    });
    await extract(t);

    expect(t.oembedFetches()).toEqual([vid]);
    expect(t.playerFetches()).toEqual(ids.slice(0, 10));
    const stored = await storedHtml(t);
    expect(stored).toContain(videoWithImage(vid));
    for (const id of ids.slice(0, 10)) expect(stored).toContain(slideWithCover(id));
    expect(stored).toContain(slide(ids[10] ?? ""));
  });

  it("フィードの本文の印には画像を足さず、プレイヤーのページを取りにいかない", async () => {
    const id = slideId(6);
    const t = await setUp({
      pageHtml: articlePage([]),
      feedContent: `<p>${ARTICLE_TEXT}</p>${slideIframe(player(id))}`,
    });
    const res = await requestApp(t.platform, `/api/v1/articles/${t.article.id}/content`, {
      token: t.user.token,
    });
    expect(res.status).toBe(200);
    const body = ((await res.json()) as { html: string }).html;
    expect(body).toContain(slide(id));
    expect(body).not.toContain("<img");
    expect(t.playerFetches()).toEqual([]);
  });

  it("印のリンクの中にサニタイズのあとに残る画像がすでにあれば、足さず、取りにいかない", async () => {
    const id = slideId(7);
    const t = await setUp({
      pageHtml: articlePage([
        `<p><a href="${player(id)}" data-embed="x"><img src="https://example.com/a.jpg">スライド</a></p>`,
      ]),
    });
    await extract(t);

    expect(t.playerFetches()).toEqual([]);
    expect(await storedHtml(t)).toContain(
      `<a href="${player(id)}" ${A} data-embed="speakerdeck:${id}"><img src="https://example.com/a.jpg">スライド</a>`,
    );
  });

  it("印のないスライドへのリンクには、足さず、取りにいかない", async () => {
    const id = slideId(8);
    const t = await setUp({
      pageHtml: articlePage([`<p><a href="${player(id)}">スライド</a></p>`]),
    });
    await extract(t);

    expect(t.playerFetches()).toEqual([]);
    expect(await storedHtml(t)).toContain(`<a href="${player(id)}" ${A}>スライド</a>`);
  });
});

describe("サニタイズ（docs/decisions/content.md の 2、34）", () => {
  const base = "https://blog.example.com/";
  const id = slideId(9);
  const covers = new Map([[id, cover(id)]]);

  it("iframe を替えた印と、保存した印のリンクの両方の先頭に足し、リンクの文字は残す", () => {
    expect(sanitizeHtml(slideIframe(player(id)), base, { speakerdeckCovers: covers })).toBe(
      slideWithCover(id),
    );
    expect(
      sanitizeHtml(`<p><a href="${player(id)}" data-embed="">スライドを見る</a></p>`, base, {
        speakerdeckCovers: covers,
      }),
    ).toBe(
      `<p><a href="${player(id)}" ${A} data-embed="speakerdeck:${id}"><img src="${cover(id)}">スライドを見る</a></p>`,
    );
  });

  it("YouTube の画像の表は、Speaker Deck の印には使わない", () => {
    expect(sanitizeHtml(slideIframe(player(id)), base, { youtubeThumbnails: covers })).toBe(
      slide(id),
    );
    expect(
      sanitizeHtml(video(videoId(9)), base, {
        speakerdeckCovers: new Map([[videoId(9), cover(id)]]),
      }),
    ).toBe(video(videoId(9)));
  });
});
