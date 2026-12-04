import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_CONTENT_BYTES } from "../../src/db/content";
import { getPageContent } from "../../src/db/page-contents";
import { articles } from "../../src/db/schema";
import { runJob } from "../../src/jobs";
import { runFetchFeed } from "../../src/jobs/fetch-feed";
import type { PageContentExtractor } from "../../src/platform";
import { createPageContentExtractor, loadNativeModule } from "../../src/platform/node/native";
import { NATIVE_MODULE } from "../db";
import {
  createTestPlatform,
  createUser,
  fakeFetch,
  requestApp,
  subscribeFeed,
  unusedReadArticlePage,
} from "../helpers";

/*
 * 記事の URL が Speaker Deck のスライドのページなら、全文（B）は今までどおりページから抜き、その先頭にスライドの
 * 印のリンクの段落を 1 つ足す。ID は Speaker Deck の oEmbed で知る（docs/decisions/content.md の 33）。
 * 抜く仕事（extract-page）と、開いたときの抜き取りから動かす。
 *
 * スライドのページと oEmbed は speakerdeck.com へ 1 本ずつ・1 秒空けて取る（決定の 17）ので、時計を差し替えて
 * 進める。順番待ちはプロセスのメモリに持つので、このファイルの中で共有する。
 */

const SLIDE_PAGE = "https://speakerdeck.com/tascript/jmap-is-game-changer";
const SLIDE_ID = "34fdb086664c4af3b97c5694903700fa";
const PLAYER = `https://speakerdeck.com/player/${SLIDE_ID}`;
/** 全文の先頭に足す印の段落（画像なし） */
const MARKER = `<p><a href="${PLAYER}" rel="noopener noreferrer nofollow" data-embed="speakerdeck:${SLIDE_ID}">${PLAYER}</a></p>`;
/** 表紙の画像。下のスライドのページの og:image（決定の 34） */
const COVER = `https://files.speakerdeck.com/presentations/${SLIDE_ID}/slide_0.jpg?41470359`;
/** 全文の先頭に足す印の段落に、スライドのページの og:image を足したもの */
const MARKER_WITH_COVER = `<p><a href="${PLAYER}" rel="noopener noreferrer nofollow" data-embed="speakerdeck:${SLIDE_ID}"><img src="${COVER}">${PLAYER}</a></p>`;
const ARTICLE_TEXT = "抜いた本文には、スライドの文字起こしが段落ごとに書かれています。".repeat(6);

/**
 * 2026-12-04 に https://speakerdeck.com/tascript/jmap-is-game-changer から取ったページ。スライドの文字起こし
 * （各スライドの文とリンクの title）は長さをそろえた検証用の文に、スライドのタイトルと説明、書き手の名前は検証用の
 * 文に置き換え、アバターの画像の URL も検証用のものにし、インラインの script の中身を空にし、関連のスライドの一覧
 * （ほかの人のスライド）を落とした。サイトの枠とマークアップは取ったときのまま
 */
const SLIDE_PAGE_HTML = readFileSync(
  new URL("../fixtures/speakerdeck-slide-page.html", import.meta.url),
  "utf8",
);

/**
 * 同じ日に取った、上のスライドのページの oEmbed の応答。title と author_name は検証用のものにした。html は取った
 * ときのまま
 */
const oembedJson = (id = SLIDE_ID) =>
  Response.json({
    type: "rich",
    version: 1.0,
    provider_name: "Speaker Deck",
    provider_url: "https://speakerdeck.com/",
    title: "検証用のスライドのタイトル",
    author_name: "Test Speaker",
    author_url: "https://speakerdeck.com/tascript",
    html: `<iframe id="talk_frame_1634090" class="speakerdeck-iframe" src="https://speakerdeck.com/player/${id}" width="710" height="399" style="aspect-ratio:710/399; border:0; padding:0; margin:0; background:transparent;" frameborder="0" allowtransparency="true" allowfullscreen="allowfullscreen"></iframe>\n`,
    width: 710,
    height: 399,
    ratio: 1.7777777777777777,
  });

type Oembed = (target: string, signal: AbortSignal | undefined) => Response | Promise<Response>;

const rss = (link: string) =>
  `<rss version="2.0"><channel><title>はてなブックマーク - 人気エントリー - 総合</title><link>https://b.hatena.ne.jp/hotentry/all</link><item><title>スライド</title><link>${link}</link><guid>1</guid><description><![CDATA[要約]]></description></item></channel></rss>`;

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

/** 抜いたことにする処理 */
function fakeExtractor(html: string): PageContentExtractor {
  return {
    async extract() {
      return { title: "スライド", html, textLength: html.length };
    },
    readArticlePage: unusedReadArticlePage,
  };
}

async function setUp(options: {
  /** 記事の URL。省くと、受け入れ条件のスライドのページ */
  link?: string;
  pageHtml?: string;
  extractor?: PageContentExtractor;
  oembed?: Oembed;
  /** プレイヤーのページの応答。省くと、スライドのページと同じ HTML */
  player?: () => Response;
  robotsTxt?: string;
}) {
  const user = await createUser();
  const link = options.link ?? SLIDE_PAGE;
  const feedUrl = `https://${crypto.randomUUID()}.example.com/hotentry.rss`;
  const fetched = fakeFetch((url, init) => {
    if (url.href === feedUrl) return new Response(rss(link));
    if (url.hostname === "speakerdeck.com" && url.pathname === "/robots.txt") {
      return new Response(options.robotsTxt ?? "User-agent: *\nAllow: /\n");
    }
    if (url.hostname === "speakerdeck.com" && url.pathname === "/oembed.json") {
      return (options.oembed ?? (() => oembedJson()))(
        url.searchParams.get("url") ?? "",
        init?.signal ?? undefined,
      );
    }
    if (options.player && url.pathname.startsWith("/player/")) return options.player();
    if (url.hostname.endsWith("speakerdeck.com")) {
      return new Response(options.pageHtml ?? SLIDE_PAGE_HTML, {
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
  // 取り込むときにもスライドのページを取る（記事のサムネイル。決定の 35）ので、同じ時計の上で動かす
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
    /** 記事を取り込んだあとに取った oEmbed の URL（取った順） */
    oembedFetches: () =>
      after()
        .filter((url) => url.pathname === "/oembed.json")
        .map((url) => url.href),
    /** 記事を取り込んだあとに取ったプレイヤーのページの URL（取った順） */
    playerFetches: () =>
      after()
        .filter((url) => url.pathname.startsWith("/player/"))
        .map((url) => url.href),
    /** 記事を取り込んだあとに取った記事のページの数 */
    pageFetches: () => after().filter((url) => url.href === new URL(link).href).length,
  };
}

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

type Setup = Awaited<ReturnType<typeof setUp>>;

const extract = (t: Setup) =>
  withClock(() => runJob(t.platform, { type: "extract-page", articleId: t.article.id }));

/** 全文の API の応答の本文（開いたときの抜き取りを含む） */
async function pageContent(t: Setup): Promise<{ status: number; html?: string }> {
  const res = await withClock(async () =>
    requestApp(t.platform, `/api/v1/articles/${t.article.id}/content?source=page`, {
      token: t.user.token,
    }),
  );
  if (res.status !== 200) return { status: res.status };
  return { status: 200, html: ((await res.json()) as { html: string }).html };
}

/** 中継の URL にした画像の正規表現 */
const relay = (url: string) =>
  `<img src="/api/v1/images\\?url=${escapeRegExp(encodeURIComponent(url))}&amp;sig=[\\w-]{22}">`;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** 返すときの、先頭の印の段落の正規表現。image は画像の正規表現 */
const markerPattern = (image: string, id = SLIDE_ID) => {
  const player = escapeRegExp(`https://speakerdeck.com/player/${id}`);
  return `<p><a href="${player}" rel="noopener noreferrer nofollow" data-embed="speakerdeck:${id}">${image}${player}</a></p>`;
};

const oembedUrl = (page: string) =>
  `https://speakerdeck.com/oembed.json?url=${encodeURIComponent(page)}`;

describe("記事の URL が Speaker Deck のスライドのページ（docs/decisions/content.md の 33）", () => {
  it("はてなブックマークに入ったスライドのページは、本物の抜く処理で文字起こしを抜き、先頭に oEmbed で知った ID の印の段落を 1 つ足して置き、返す", async () => {
    const t = await setUp({});
    // 取り込むときに、スライドのページの og:image が記事のサムネイルになっている（決定の 35）
    expect(t.article.thumbnailUrl).toBe(COVER);
    await extract(t);

    const row = await getPageContent(t.platform.db, t.article.id);
    expect(row?.status).toBe("extracted");
    const html = row?.html ?? "";
    expect(html.startsWith(`${MARKER_WITH_COVER}\n`)).toBe(true);
    expect(html.split("data-embed=").length).toBe(2);
    // ページから抜いた文字起こしは残る
    expect(html).toContain("検証用のスライドの文1。");
    expect(html).toContain("検証用のスライドの文105。");
    expect(html).toContain("検証用の続きの文1。");
    expect(t.oembedFetches()).toEqual([oembedUrl(SLIDE_PAGE)]);
    expect(t.pageFetches()).toBe(1);

    // 表紙の画像は、抜くために取ったスライドのページの og:image で、プレイヤーのページは取らない（決定の 34）
    expect(t.playerFetches()).toEqual([]);

    // 返すときのサニタイズを通しても、印と画像が残る（画像は中継の URL になる）
    expect((await pageContent(t)).html).toMatch(new RegExp(`^${markerPattern(relay(COVER))}\n`));
  });

  it("開いたときの抜き取りも、同じ全文を作る", async () => {
    const t = await setUp({});
    const opened = await pageContent(t);

    expect(opened.status).toBe(200);
    expect(opened.html).toMatch(new RegExp(`^${markerPattern(relay(COVER))}\n`));
    expect(opened.html).toContain("検証用のスライドの文1。");
    const row = await getPageContent(t.platform.db, t.article.id);
    expect(row?.status).toBe("extracted");
    expect(row?.html?.startsWith(`${MARKER_WITH_COVER}\n`)).toBe(true);
    expect(t.oembedFetches()).toEqual([oembedUrl(SLIDE_PAGE)]);
  });

  it("クエリやハッシュの付いた URL は、クエリとハッシュを落とした URL を oEmbed に渡し、同じく印を足す", async () => {
    const id = "9cf9a0552d5d4680bdec0fe2332f7a77";
    const player = `https://speakerdeck.com/player/${id}`;
    const t = await setUp({
      link: "https://speakerdeck.com/tkyowa/kakaku-com-ai-driven-system-renewal-202611?slide=41#top",
      extractor: fakeExtractor(`<p>${ARTICLE_TEXT}</p>`),
      oembed: () => oembedJson(id),
    });
    await extract(t);

    expect(t.oembedFetches()).toEqual([
      oembedUrl("https://speakerdeck.com/tkyowa/kakaku-com-ai-driven-system-renewal-202611"),
    ]);
    expect((await getPageContent(t.platform.db, t.article.id))?.html).toBe(
      `<p><a href="${player}" rel="noopener noreferrer nofollow" data-embed="speakerdeck:${id}">${player}</a></p>\n<p>${ARTICLE_TEXT}</p>`,
    );
  });

  it("ホストの大文字は区別しない", async () => {
    const t = await setUp({
      link: "https://SpeakerDeck.com/tascript/jmap-is-game-changer",
      extractor: fakeExtractor(`<p>${ARTICLE_TEXT}</p>`),
    });
    await extract(t);

    expect(t.oembedFetches()).toEqual([oembedUrl(SLIDE_PAGE)]);
    expect((await getPageContent(t.platform.db, t.article.id))?.html).toBe(
      `${MARKER_WITH_COVER}\n<p>${ARTICLE_TEXT}</p>`,
    );
  });

  it.each([
    ["ユーザーのページ", "https://speakerdeck.com/tascript"],
    ["3 段のパス", "https://speakerdeck.com/tascript/jmap-is-game-changer/stats"],
    ["末尾の /", "https://speakerdeck.com/tascript/jmap-is-game-changer/"],
    ["http", "http://speakerdeck.com/tascript/jmap-is-game-changer"],
    ["ほかのホスト", "https://www.speakerdeck.com/tascript/jmap-is-game-changer"],
  ])(
    "スライドのページでない URL（%s）は、oEmbed を取らず、印を足さない今の全文にする",
    async (_, link) => {
      const t = await setUp({ link, extractor: fakeExtractor(`<p>${ARTICLE_TEXT}</p>`) });
      await extract(t);

      expect(t.oembedFetches()).toEqual([]);
      expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({
        status: "extracted",
        html: `<p>${ARTICLE_TEXT}</p>`,
      });
    },
  );

  it.each<[string, Oembed]>([
    // スライドでない URL（プレイヤーの URL を含む）は 404 が返る
    ["404", () => new Response("Not Found", { status: 404 })],
    ["500", () => new Response("Internal Server Error", { status: 500 })],
    // 応答を返さない（10 秒の時間切れ）
    ["時間切れ", (_, signal) => wait(60_000, signal).then(() => oembedJson())],
    ["JSON でない", () => new Response("<html></html>")],
    ["JSON の配列", () => Response.json([{ html: `<iframe src="${PLAYER}"></iframe>` }])],
    ["64KiB を超える", () => new Response(`{"html":"${"a".repeat(65_536)}"}`)],
    ["html がない", () => Response.json({ type: "rich" })],
    ["html が文字列でない", () => Response.json({ html: 1 })],
    ["html に iframe がない", () => Response.json({ html: `<a href="${PLAYER}">slide</a>` })],
    [
      "最初の iframe がプレイヤーでない",
      () =>
        Response.json({
          html: `<iframe src="https://speakerdeck.com/embed/${SLIDE_ID}"></iframe><iframe src="${PLAYER}"></iframe>`,
        }),
    ],
    [
      "iframe が http",
      () => Response.json({ html: `<iframe src="http://speakerdeck.com/player/${SLIDE_ID}">` }),
    ],
    [
      "ID が大文字",
      () =>
        Response.json({
          html: `<iframe src="https://speakerdeck.com/player/${SLIDE_ID.toUpperCase()}">`,
        }),
    ],
    [
      "ID が 33 文字",
      () =>
        Response.json({
          html: `<iframe src="https://speakerdeck.com/player/${SLIDE_ID}a">`,
        }),
    ],
  ])("oEmbed が %s なら、印を足さない今の全文にし、抜く仕事は失敗にしない", async (_, oembed) => {
    const t = await setUp({ extractor: fakeExtractor(`<p>${ARTICLE_TEXT}</p>`), oembed });
    await extract(t);

    expect(t.oembedFetches()).toEqual([oembedUrl(SLIDE_PAGE)]);
    expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({
      status: "extracted",
      html: `<p>${ARTICLE_TEXT}</p>`,
    });
  });

  it("oEmbed の iframe の src は、文字参照を戻し、oEmbed の URL を基準に絶対の URL にしてから調べる。クエリは落とす", async () => {
    const t = await setUp({
      extractor: fakeExtractor(`<p>${ARTICLE_TEXT}</p>`),
      oembed: () => Response.json({ html: `<iframe src="/player/${SLIDE_ID}?slide=3&amp;a=1">` }),
    });
    await extract(t);

    expect((await getPageContent(t.platform.db, t.article.id))?.html).toBe(
      `${MARKER_WITH_COVER}\n<p>${ARTICLE_TEXT}</p>`,
    );
  });

  it("oEmbed には robots.txt を当てない", async () => {
    const t = await setUp({
      extractor: fakeExtractor(`<p>${ARTICLE_TEXT}</p>`),
      robotsTxt: "User-agent: *\nDisallow: /oembed.json\n",
    });
    await extract(t);

    expect((await getPageContent(t.platform.db, t.article.id))?.html).toBe(
      `${MARKER_WITH_COVER}\n<p>${ARTICLE_TEXT}</p>`,
    );
  });

  it("ページから抜けなければ、oEmbed を取らず、抜けなかったと記録する", async () => {
    const t = await setUp({ extractor: fakeExtractor("<p>短い</p>") });
    await extract(t);

    expect(t.oembedFetches()).toEqual([]);
    expect((await getPageContent(t.platform.db, t.article.id))?.status).toBe("failed");
  });

  it("抜いた全文の中に同じ ID の印があっても、先頭の印は足す", async () => {
    const embedded = `<iframe class="speakerdeck-iframe" src="${PLAYER}?slide=2"></iframe>`;
    const t = await setUp({ extractor: fakeExtractor(`<p>${ARTICLE_TEXT}</p>${embedded}`) });
    await extract(t);

    const html = (await getPageContent(t.platform.db, t.article.id))?.html ?? "";
    expect(html.startsWith(`${MARKER_WITH_COVER}\n<p>${ARTICLE_TEXT}</p>`)).toBe(true);
    expect(html.split(`data-embed="speakerdeck:${SLIDE_ID}"`).length - 1).toBe(2);
    // 本文の中の同じ ID の印にも、スライドのページの og:image を足し、プレイヤーのページは取らない（決定の 34）
    expect(html.split(`<img src="${COVER}">`).length - 1).toBe(2);
    expect(t.playerFetches()).toEqual([]);
  });

  describe("表紙の画像（決定の 34）", () => {
    const withOgImage = (value: string | null) =>
      SLIDE_PAGE_HTML.replace(
        /<meta property="og:image" content="[^"]*">/,
        value === null ? "" : `<meta property="og:image" content="${value}">`,
      );

    it.each<[string, string | null]>([
      ["og:image がない", null],
      ["og:image がほかのスライドの画像", COVER.replace(SLIDE_ID, "0".repeat(32))],
      ["og:image がほかのホスト", COVER.replace("files.speakerdeck.com", "files.example.com")],
    ])("%s なら足さず、プレイヤーのページも取らない", async (_, ogImage) => {
      const embedded = `<iframe src="${PLAYER}?slide=2"></iframe>`;
      const t = await setUp({
        pageHtml: withOgImage(ogImage),
        extractor: fakeExtractor(`<p>${ARTICLE_TEXT}</p>${embedded}`),
      });
      await extract(t);

      const html = (await getPageContent(t.platform.db, t.article.id))?.html ?? "";
      expect(html.startsWith(`${MARKER}\n<p>${ARTICLE_TEXT}</p>`)).toBe(true);
      expect(html).not.toContain("<img");
      expect(t.playerFetches()).toEqual([]);
    });

    it("本文の中のほかのスライドの印は、プレイヤーのページを取って足す", async () => {
      const other = "0123456789abcdef01234567";
      const otherPlayer = `https://speakerdeck.com/player/${other}`;
      const otherCover = `https://files.speakerdeck.com/presentations/${other}/slide_0.jpg`;
      const t = await setUp({
        extractor: fakeExtractor(`<p>${ARTICLE_TEXT}</p><iframe src="${otherPlayer}"></iframe>`),
        player: () =>
          new Response(`<div class="js-sd-slide" data-url="${otherCover}"></div>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
      });
      await extract(t);

      expect((await getPageContent(t.platform.db, t.article.id))?.html).toBe(
        `${MARKER_WITH_COVER}\n<p>${ARTICLE_TEXT}</p><a href="${otherPlayer}" rel="noopener noreferrer nofollow" data-embed="speakerdeck:${other}"><img src="${otherCover}">${otherPlayer}</a>`,
      );
      expect(t.playerFetches()).toEqual([otherPlayer]);
    });
  });

  describe("256KB の上限", () => {
    /** サニタイズしたあとの大きさが bytes ちょうどになる本文 */
    const contentOf = (bytes: number) => {
      const head = `<p>${ARTICLE_TEXT}</p><p>`;
      const tail = "</p>";
      const used = new TextEncoder().encode(head + tail).byteLength;
      return `${head}${"a".repeat(bytes - used)}${tail}`;
    };
    const markerBytes = new TextEncoder().encode(`${MARKER}\n`).byteLength;

    it("足したあとがちょうど 256KB なら足す", async () => {
      const content = contentOf(MAX_CONTENT_BYTES - markerBytes);
      const t = await setUp({ extractor: fakeExtractor(content) });
      await extract(t);

      expect((await getPageContent(t.platform.db, t.article.id))?.html).toBe(
        `${MARKER}\n${content}`,
      );
    });

    it("先頭の印を足せなくても、本文の中の同じ ID の印にはスライドのページの og:image を足し、プレイヤーのページは取らない。画像を足したあとがちょうど 256KB なら足す", async () => {
      const embedded = `<iframe src="${PLAYER}"></iframe>`;
      const inBody = `<a href="${PLAYER}" rel="noopener noreferrer nofollow" data-embed="speakerdeck:${SLIDE_ID}">${PLAYER}</a>`;
      const imageBytes = new TextEncoder().encode(`<img src="${COVER}">`).byteLength;
      const head = `<p>${ARTICLE_TEXT}</p>${embedded}<p>`;
      const used = new TextEncoder().encode(`<p>${ARTICLE_TEXT}</p>${inBody}<p></p>`).byteLength;
      // 画像を足すと、ちょうど 256KB になる本文（先頭の印は、画像より大きいので足せない）
      const padding = "a".repeat(MAX_CONTENT_BYTES - imageBytes - used);
      const t = await setUp({ extractor: fakeExtractor(`${head}${padding}</p>`) });
      await extract(t);

      const html = (await getPageContent(t.platform.db, t.article.id))?.html ?? "";
      expect(html).toBe(
        `<p>${ARTICLE_TEXT}</p>${inBody.replace(`">${PLAYER}</a>`, `"><img src="${COVER}">${PLAYER}</a>`)}<p>${padding}</p>`,
      );
      expect(new TextEncoder().encode(html).byteLength).toBe(MAX_CONTENT_BYTES);
      expect(t.playerFetches()).toEqual([]);
    });

    it("足したあとが 256KB を超えたら、足す前の本文にする", async () => {
      const content = contentOf(MAX_CONTENT_BYTES - markerBytes + 1);
      const t = await setUp({ extractor: fakeExtractor(content) });
      await extract(t);

      expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({
        status: "extracted",
        html: content,
      });
    });
  });
});
