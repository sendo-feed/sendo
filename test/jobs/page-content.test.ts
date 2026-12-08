import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  getPageContent,
  recordExtractedPageContent,
  recordFailedPageContent,
} from "../../src/db/page-contents";
import { articles } from "../../src/db/schema";
import { hostGate } from "../../src/fetcher/polite-fetch";
import { runJob } from "../../src/jobs";
import { runFetchFeed } from "../../src/jobs/fetch-feed";
import type { PageContentExtractor, Platform } from "../../src/platform";
import { createPageContentExtractor, loadNativeModule } from "../../src/platform/node/native";
import { NATIVE_MODULE } from "../db";
import { JPEG } from "../fixtures/images";
import {
  createTestPlatform,
  createUser,
  fakeFetch,
  requestApp,
  subscribeFeed,
  unusedReadArticlePage,
  useHostGateInterval,
} from "../helpers";

/*
 * 記事のページの本文（docs/decisions/content.md の 10〜15）。抜く処理（Rust）は差し替えて、
 * それ以外（仕事、DB での読み書き、API）を確かめる。Rust の処理は test/platform/node/ で確かめる。
 *
 * 同じホストへの取得の間隔（docs/decisions/content.md の 17）は、ファイル全体では待たない（useHostGateInterval）。
 * 間隔で期限までに拡大できる枚数が決まることを確かめる「同じホストへの取得が N ms かかるとき」だけ、その describe の
 * 中で本番の間隔（1 秒）に戻す。describe を出ると 0 に戻り、ほかのテストには漏れない
 */

/**
 * 本番の hostGate の間隔。ファイルを読んだとき（どの beforeAll よりも前）に読むので、下の useHostGateInterval(0) で
 * 縮める前の値になる（テストのファイルごとにモジュールを読み直す、Vitest の既定の isolate が前提）。決まった数ではなく hostGate から読むのは、本番の間隔が変わったら（0 にしたら）、間隔を
 * 確かめるテストも同じ値で流れて落ちるようにするため
 */
const PRODUCTION_HOST_INTERVAL_MS = hostGate.intervalMs;

useHostGateInterval(0);

const PAGE_HTML = "<html><body><article><p>ページの本文</p></article></body></html>";
const ARTICLE_TEXT = "抜いた本文には、記事の内容が段落ごとに書かれています。".repeat(6);

const rss = (links: string[], description = "要約") =>
  `<rss version="2.0"><channel><title>Blog</title><link>https://blog.example/</link>
    ${links.map((link, i) => `<item><title>記事 ${i}</title><link>${link}</link><guid>${i}</guid><description><![CDATA[${description}]]></description></item>`).join("")}
  </channel></rss>`;

/** 抜いたことにする処理。受け取った URL を記録する */
function fakeExtractor(html: string | null) {
  const calls: string[] = [];
  const extractor: PageContentExtractor = {
    async extract({ url }) {
      calls.push(url);
      return html === null ? null : { title: "記事", html, textLength: html.length };
    },
    readArticlePage: unusedReadArticlePage,
  };
  return { extractor, calls };
}

async function setUp(
  options: { extracted?: string | null; feedContent?: string; pageHtml?: string } = {},
) {
  const user = await createUser();
  let now = new Date();
  const link = `https://${crypto.randomUUID()}.example.com/posts/1`;
  const page = fakeExtractor(
    options.extracted === undefined
      ? `<p onclick="x()">${ARTICLE_TEXT}<script>alert(1)</script></p><img src="/a.png">`
      : options.extracted,
  );
  const fetched = fakeFetch((url) =>
    url.href === link
      ? new Response(options.pageHtml ?? PAGE_HTML, {
          headers: { "content-type": "text/html; charset=utf-8" },
        })
      : new Response(rss([link], options.feedContent)),
  );
  const overrides: Partial<Platform> = {
    fetch: fetched.fetch,
    now: () => now,
    pageContent: page.extractor,
  };
  const { platform, enqueued } = createTestPlatform(overrides);
  const feed = await subscribeFeed(platform, { userId: user.id });
  await runFetchFeed(platform, feed.id);
  const article = await platform.db
    .select()
    .from(articles)
    .where(eq(articles.feedId, feed.id))
    .get();
  if (!article) throw new Error("no article");
  return {
    platform,
    enqueued,
    user,
    article,
    link,
    page,
    pageFetches: () => fetched.calls.filter((call) => call.url === link).length,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
}

describe("ページの本文の行", () => {
  it("抜けた行は、先に書いたほうを残す。抜けなかった記録は、抜けた行で上書きする", async () => {
    const t = await setUp();
    const { db } = t.platform;
    const now = new Date();
    const articleId = t.article.id;

    await recordFailedPageContent(db, { articleId, now });
    expect(await getPageContent(db, articleId)).toMatchObject({ status: "failed", html: null });

    expect(await recordExtractedPageContent(db, { articleId, html: "<p>一</p>", now })).toBe(
      "<p>一</p>",
    );
    // あとから抜いたほうは残らず、先に書いた本文が返る
    expect(await recordExtractedPageContent(db, { articleId, html: "<p>二</p>", now })).toBe(
      "<p>一</p>",
    );
    // 抜けた行は、抜けなかった記録で上書きしない
    await recordFailedPageContent(db, { articleId, now });
    expect(await getPageContent(db, articleId)).toMatchObject({
      status: "extracted",
      html: "<p>一</p>",
    });
  });

  it("記事の行が消えると、連鎖で消える", async () => {
    const t = await setUp();
    await runJob(t.platform, { type: "extract-page", articleId: t.article.id });
    expect(await getPageContent(t.platform.db, t.article.id)).toBeDefined();

    await t.platform.db.delete(articles).where(eq(articles.id, t.article.id)).run();
    expect(await getPageContent(t.platform.db, t.article.id)).toBeUndefined();
  });
});

describe("抜いている間に記事が消えたとき", () => {
  /** 抜いている間に、記事の行を消す（片付けと重なった場合） */
  const deletingExtractor = (t: Awaited<ReturnType<typeof setUp>>, html: string | null) => ({
    async extract() {
      await t.platform.db.delete(articles).where(eq(articles.id, t.article.id)).run();
      return html === null ? null : { title: "記事", html, textLength: html.length };
    },
    readArticlePage: unusedReadArticlePage,
  });

  it.each([
    ["抜けた", `<p>${ARTICLE_TEXT}</p>`],
    ["抜けなかった", null],
  ])("%s結果を書かずに終える（仕事は例外にしない）", async (_, html) => {
    const t = await setUp();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const platform = { ...t.platform, pageContent: deletingExtractor(t, html) };
    await runJob(platform, { type: "extract-page", articleId: t.article.id });
    expect(await getPageContent(t.platform.db, t.article.id)).toBeUndefined();
    vi.restoreAllMocks();
  });

  it("開いたときに抜いていたら、404（page_content_unavailable）を返す（500 にしない）", async () => {
    const t = await setUp();
    const platform = { ...t.platform, pageContent: deletingExtractor(t, `<p>${ARTICLE_TEXT}</p>`) };
    const res = await requestApp(platform, `/api/v1/articles/${t.article.id}/content?source=page`, {
      token: t.user.token,
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "page_content_unavailable" } });
  });
});

describe("取り込んだときに抜く", () => {
  it("取得の仕事は、新しい記事ごとに、ページから抜く仕事を積む", async () => {
    const t = await setUp();
    expect(t.enqueued).toContainEqual({ type: "extract-page", articleId: t.article.id });
  });

  it("抜く仕事は、抜いてサニタイズした本文を行に入れる。2 回目は取りにいかない", async () => {
    const t = await setUp();
    await runJob(t.platform, { type: "extract-page", articleId: t.article.id });
    await runJob(t.platform, { type: "extract-page", articleId: t.article.id });

    const row = await getPageContent(t.platform.db, t.article.id);
    expect(row?.status).toBe("extracted");
    expect(row?.html).toContain("抜いた本文");
    expect(row?.html).not.toContain("<script");
    expect(row?.html).not.toContain("onclick");
    // 抜く処理には、取ってきたページの URL を渡す
    expect(t.page.calls).toEqual([t.link]);
    expect(t.pageFetches()).toBe(1);

    // 開いたときは、取りにいかずに行から返す
    const res = await requestApp(
      t.platform,
      `/api/v1/articles/${t.article.id}/content?source=page`,
      {
        token: t.user.token,
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { html: string; source: string };
    expect(body.source).toBe("page");
    expect(body.html).toContain("抜いた本文");
    // 画像は中継の URL に書き換える
    expect(body.html).toContain("/api/v1/images?");
    expect(t.pageFetches()).toBe(1);
  });

  it("Imgur の公式埋め込みの直リンクは、本物の抜く処理を通しても、画像を 1 枚だけ足して置く", async () => {
    // 抜く処理（Rust）が引用の class を残すので、保存する前の最初のサニタイズで見分けられる
    const embed =
      '<blockquote class="imgur-embed-pub" lang="ja" data-id="abc123">' +
      '<a href="https://i.imgur.com/abc123.jpeg">View post on imgur.com</a></blockquote>';
    const paragraphs = Array.from({ length: 6 }, () => `<p>${ARTICLE_TEXT}</p>`).join("");
    const t = await setUp({
      pageHtml: `<html><head><title>記事</title></head><body><article>${paragraphs}${embed}<p>${ARTICLE_TEXT}</p></article></body></html>`,
    });
    const platform = {
      ...t.platform,
      pageContent: createPageContentExtractor(loadNativeModule(NATIVE_MODULE)),
    };
    await runJob(platform, { type: "extract-page", articleId: t.article.id });

    const row = await getPageContent(platform.db, t.article.id);
    expect(row?.status).toBe("extracted");
    expect(row?.html).toContain(
      'View post on imgur.com</a><img src="https://i.imgur.com/abc123.jpeg"></blockquote>',
    );
    expect(row?.html?.match(/<img /g)).toHaveLength(1);

    const res = await requestApp(platform, `/api/v1/articles/${t.article.id}/content?source=page`, {
      token: t.user.token,
    });
    const body = (await res.json()) as { html: string };
    expect(
      body.html.match(
        /<img src="\/api\/v1\/images\?url=https%3A%2F%2Fi\.imgur\.com%2Fabc123\.jpeg&amp;sig=/g,
      ),
    ).toHaveLength(1);
  });

  it("Imgur の公式埋め込みの、文字のない投稿のページのリンクは、本物の抜く処理を通しても URL を文字にして置く", async () => {
    const embed =
      '<blockquote class="imgur-embed-pub" lang="en" data-id="abc123" data-context="false">' +
      '<p><a href="//imgur.com/abc123"></a></p></blockquote>';
    const paragraphs = Array.from({ length: 6 }, () => `<p>${ARTICLE_TEXT}</p>`).join("");
    const t = await setUp({
      pageHtml: `<html><head><title>記事</title></head><body><article>${paragraphs}${embed}<p>${ARTICLE_TEXT}</p></article></body></html>`,
    });
    const platform = {
      ...t.platform,
      pageContent: createPageContentExtractor(loadNativeModule(NATIVE_MODULE)),
    };
    await runJob(platform, { type: "extract-page", articleId: t.article.id });

    const row = await getPageContent(platform.db, t.article.id);
    expect(row?.status).toBe("extracted");
    const text =
      '<a href="https://imgur.com/abc123" rel="noopener noreferrer nofollow">https://imgur.com/abc123</a>';
    expect(row?.html).toContain(text);
    expect(row?.html?.split(text)).toHaveLength(2);

    const res = await requestApp(platform, `/api/v1/articles/${t.article.id}/content?source=page`, {
      token: t.user.token,
    });
    const body = (await res.json()) as { html: string };
    expect(body.html).toContain(text);
    expect(t.pageFetches()).toBe(1);
  });

  it("X の公式の埋め込みコードの引用は、本物の抜く処理を通しても、投稿の ID の印を付けて置き、返す", async () => {
    // 抜く処理（Rust）が引用の class を残すので、保存する前の最初のサニタイズで見分けられる。
    // そのあとのサニタイズは、印のある引用として調べ直す
    const embed =
      '<blockquote class="twitter-tweet" data-conversation="none"><p lang="ja" dir="ltr">投稿の文</p>' +
      "&mdash; 名前 (@example_user) " +
      '<a href="https://x.com/example_user/status/1234567890123456789?ref_src=twsrc%5Etfw">November 21, 2026</a></blockquote>';
    const paragraphs = Array.from({ length: 6 }, () => `<p>${ARTICLE_TEXT}</p>`).join("");
    const t = await setUp({
      pageHtml: `<html><head><title>記事</title></head><body><article>${paragraphs}${embed}<p>${ARTICLE_TEXT}</p></article></body></html>`,
    });
    const platform = {
      ...t.platform,
      pageContent: createPageContentExtractor(loadNativeModule(NATIVE_MODULE)),
    };
    await runJob(platform, { type: "extract-page", articleId: t.article.id });

    const marked =
      '<blockquote data-x-post="1234567890123456789"><p>投稿の文</p>— 名前 (@example_user) ' +
      '<a href="https://x.com/example_user/status/1234567890123456789?ref_src=twsrc%5Etfw" rel="noopener noreferrer nofollow">November 21, 2026</a></blockquote>';
    const row = await getPageContent(platform.db, t.article.id);
    expect(row?.status).toBe("extracted");
    expect(row?.html).toContain(marked);

    const res = await requestApp(platform, `/api/v1/articles/${t.article.id}/content?source=page`, {
      token: t.user.token,
    });
    const body = (await res.json()) as { html: string };
    expect(body.html).toContain(marked);
  });

  it("DevelopersIO の登壇資料の記事のページの Speaker Deck の埋め込みは、本物の抜く処理を通しても、スライドの印を付けて置き、返す", async () => {
    // 2026-12-04 に https://dev.classmethod.jp/articles/aws-devops-agent-athena-cross-account-opsmethod/ から
    // 取ったページ。記事の文（見出し、要約、本文、本文の中の画像の alt と図の中身）は、長さをそろえた検証用の文に
    // 置き換え、書き手の名前と著者のページ・画像の URL も検証用のものにし、記事のデータを持つインラインの script の中身は空にした。サイトの枠とマークアップは取ったときのまま
    const page = readFileSync(
      new URL("../fixtures/devio-speakerdeck-article.html", import.meta.url),
      "utf8",
    );
    const t = await setUp({ pageHtml: page });
    const platform = {
      ...t.platform,
      pageContent: createPageContentExtractor(loadNativeModule(NATIVE_MODULE)),
    };
    await runJob(platform, { type: "extract-page", articleId: t.article.id });

    const player = "https://speakerdeck.com/player/0ad3af9f92b446c99a7a2f63a69e3907";
    const marked = `<a href="${player}" rel="noopener noreferrer nofollow" data-embed="speakerdeck:0ad3af9f92b446c99a7a2f63a69e3907">${player}</a>`;
    const row = await getPageContent(platform.db, t.article.id);
    expect(row?.status).toBe("extracted");
    // 本文の段落のあいだに、印の付いたリンクとして残る
    expect(row?.html).toContain(
      `検証用の文7。検証用に置き換えた文章です。もとの記事</p>\n${marked}\n<p>検証用の文8。`,
    );
    expect(row?.html?.split("data-embed=").length).toBe(2);
    // 本文の中のほかの埋め込み（図とリンクのカード）は、今までどおり印のないリンク
    expect(row?.html).toContain('<a href="https://embed.zenn.studio/mermaid#zenn-embedded__0"');

    const res = await requestApp(platform, `/api/v1/articles/${t.article.id}/content?source=page`, {
      token: t.user.token,
    });
    const body = (await res.json()) as { html: string };
    expect(body.html).toContain(marked);
  });

  it("抜けなければ記録し、仕事ではやり直さない", async () => {
    const t = await setUp({ extracted: null });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await runJob(t.platform, { type: "extract-page", articleId: t.article.id });
    await runJob(t.platform, { type: "extract-page", articleId: t.article.id });
    expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({ status: "failed" });
    expect(t.pageFetches()).toBe(1);
    vi.restoreAllMocks();
  });

  it("消えた記事の仕事は、何もしない", async () => {
    const t = await setUp();
    await t.platform.db.delete(articles).where(eq(articles.id, t.article.id)).run();
    await runJob(t.platform, { type: "extract-page", articleId: t.article.id });
    expect(t.pageFetches()).toBe(0);
  });
});

describe("画像を拡大したあとの本文", () => {
  describe("同じホストへの取得の間隔（本番と同じ 1 秒）", () => {
    useHostGateInterval(PRODUCTION_HOST_INTERVAL_MS);

    it.each([
      { latency: 0, enlarged: 9, lastFetchAt: 26_000, abortsBody: false },
      { latency: 750, enlarged: 8, lastFetchAt: 43_750, abortsBody: false },
      { latency: 950, enlarged: 7, lastFetchAt: 44_850, abortsBody: true },
    ])(
      "同じホストへの取得が $latency ms かかるとき、期限までの $enlarged 枚を拡大する",
      async ({ latency, enlarged, lastFetchAt, abortsBody }) => {
        const origin = `https://${crypto.randomUUID()}.example.com`;
        const images = Array.from({ length: 9 }, (_, index) => ({
          thumbnail: `${origin}/thumb-${index}.jpg`,
          target: `${origin}/view-${index}.html`,
          full: `${origin}/full-${index}.jpg`,
        }));
        const tags = (image: (typeof images)[number], src: string) =>
          `<a href="${image.target}" rel="noopener noreferrer nofollow"><img src="${src}"></a>`;
        const t = await setUp({
          extracted: `<p>${ARTICLE_TEXT}</p>${images.map((image) => tags(image, image.thumbnail)).join("")}`,
        });
        t.page.extractor.images = {
          links: async () => images,
          candidates: async ({ url }) =>
            images.filter((image) => image.target === url).map(({ full }) => full),
          compare: async (_thumbnail, full) => ({ eligible: true, matches: full !== null }),
          replace: async (html, link, full) => html.replace(link.thumbnail, full),
          leadImages: async () => ({ lead: [], later: [] }),
          samePicture: async () => false,
          removeImage: async (html) => html,
        };
        const firstImageFetch = Promise.withResolvers<number>();
        const fetched: { url: string; startedAt: number }[] = [];
        const readAbortedAt: number[] = [];
        const fetchPage = t.platform.fetch;
        t.platform.fetch = async (input, init) => {
          const url = String(input);
          if (!url.startsWith(`${origin}/`)) return fetchPage(input, init);
          if (url === `${origin}/robots.txt`) return new Response(null, { status: 404 });

          const startedAt = Date.now();
          fetched.push({ url, startedAt });
          firstImageFetch.resolve(startedAt);
          const isHtml = url.endsWith(".html");
          const bytes = isHtml ? new TextEncoder().encode("<img>") : JPEG;
          const headers = { "content-type": isHtml ? "text/html" : "image/jpeg" };
          if (latency === 0) return new Response(bytes, { headers });

          const signal = init?.signal;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const timer = setTimeout(() => {
                signal?.removeEventListener("abort", abort);
                controller.enqueue(bytes);
                controller.close();
              }, latency);
              function abort() {
                clearTimeout(timer);
                readAbortedAt.push(Date.now());
                controller.error(signal?.reason);
              }
              signal?.addEventListener("abort", abort, { once: true });
            },
          });
          return new Response(stream, { headers });
        };

        vi.useFakeTimers();
        // Node の AbortSignal.timeout は内部のタイマーを使うため、HostGate と同じ時計に合わせる。
        const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
          const controller = new AbortController();
          setTimeout(() => controller.abort(), ms);
          return controller.signal;
        });
        try {
          const job = runJob(t.platform, { type: "extract-page", articleId: t.article.id });
          const startedAt = await firstImageFetch.promise;
          await vi.advanceTimersByTimeAsync(45_000 + 1_000);
          await job;

          expect(fetched.at(-1)?.startedAt).toBe(startedAt + lastFetchAt);
          expect(readAbortedAt).toEqual(abortsBody ? [startedAt + 45_000] : []);
          expect(fetched.filter(({ url }) => url.includes("/full-")).map(({ url }) => url)).toEqual(
            images.slice(0, enlarged + Number(abortsBody)).map(({ full }) => full),
          );
          const row = await getPageContent(t.platform.db, t.article.id);
          expect(row).toMatchObject({
            status: "extracted",
            html: `<p>${ARTICLE_TEXT}</p>${images
              .map((image, index) => tags(image, index < enlarged ? image.full : image.thumbnail))
              .join("")}`,
          });
        } finally {
          timeout.mockRestore();
          vi.useRealTimers();
        }
      },
    );
  });

  it("長い画像 URL で上限を超えても、元の画像を残して本文を保存する", async () => {
    const original = `<p>${ARTICLE_TEXT}</p><a href="https://photos.example/view"><img src="https://photos.example/thumb.png"></a>`;
    const t = await setUp({ extracted: original });
    t.page.extractor.images = {
      links: async () => [
        { thumbnail: "https://photos.example/thumb.png", target: "https://photos.example/view" },
      ],
      candidates: async () => [],
      compare: async () => ({ eligible: true, matches: true }),
      replace: async () =>
        `<p>${ARTICLE_TEXT}</p><img src="https://photos.example/${"a".repeat(256 * 1024)}.png">`,
      leadImages: async () => ({ lead: [], later: [] }),
      samePicture: async () => false,
      removeImage: async (html) => html,
    };
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    const fetchPage = t.platform.fetch;
    const images = fakeFetch((url) =>
      url.pathname === "/robots.txt" ? new Response(null, { status: 404 }) : new Response(png),
    );
    t.platform.fetch = (input, init) =>
      String(input).startsWith("https://photos.example/")
        ? images.fetch(input, init)
        : fetchPage(input, init);
    await runJob(t.platform, { type: "extract-page", articleId: t.article.id });
    const row = await getPageContent(t.platform.db, t.article.id);
    expect(row?.status).toBe("extracted");
    expect(row?.html).toContain('src="https://photos.example/thumb.png"');
    expect(row?.html).toContain(ARTICLE_TEXT);
  });
});

describe("抜いた本文の長さ", () => {
  it.each([
    [
      "サイトの紹介文だけ",
      "<p>ニュースを紹介するサイトです。公式アカウントもフォローしてください。</p>",
    ],
    [
      "コメント欄の案内だけ",
      "<p>この記事へのコメント（アプリに投稿されたコメントを表示しています）</p>",
    ],
    ["文字参照で長く見える", `<p>${"&#x6587;".repeat(60)}</p>`],
    ["タグと属性で長く見える", `<p title="${"説明".repeat(100)}">案内</p>`],
    ["サニタイズでほとんど消える", `<p>案内</p><script>${"文字".repeat(100)}</script>`],
    ["補助平面の文字も1文字で数える", `<p>${"𠮷".repeat(60)}</p>`],
    ["99文字の本文", `<p>${"文".repeat(99)}</p>`],
    ["空の本文", "<p> \n &nbsp; </p>"],
  ])("%sなら成功として保存せず、仕事ではやり直さない", async (_, html) => {
    const t = await setUp({ extracted: html });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runJob(t.platform, { type: "extract-page", articleId: t.article.id });
      await runJob(t.platform, { type: "extract-page", articleId: t.article.id });
      expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({
        status: "failed",
        html: null,
      });
      expect(t.pageFetches()).toBe(1);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("100文字の日本語の本文は、文字参照を戻してから数えて保存する", async () => {
    const t = await setUp({ extracted: `<p>${"&#x6587;".repeat(100)}</p>` });
    await runJob(t.platform, { type: "extract-page", articleId: t.article.id });
    expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({
      status: "extracted",
    });
  });

  it("短すぎたら404を返し、フィードの本文は残す。1日後に開けば取り直せる", async () => {
    const feedContent = `<p>${ARTICLE_TEXT.repeat(4)}</p>`;
    const t = await setUp({
      extracted: "<p>サイトの紹介</p>",
      feedContent,
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const path = `/api/v1/articles/${t.article.id}/content`;
    try {
      const page = await requestApp(t.platform, `${path}?source=page`, { token: t.user.token });
      expect(page.status).toBe(404);
      expect(await page.json()).toMatchObject({ error: { code: "page_content_unavailable" } });

      const feed = await requestApp(t.platform, path, { token: t.user.token });
      expect(feed.status).toBe(200);
      expect(await feed.json()).toMatchObject({ source: "feed", html: feedContent });

      await requestApp(t.platform, `${path}?source=page`, { token: t.user.token });
      expect(t.pageFetches()).toBe(1);
      t.advance(24 * 60 * 60 * 1000 + 1000);
      t.platform.pageContent = fakeExtractor(`<p>${ARTICLE_TEXT}</p>`).extractor;
      const retry = await requestApp(t.platform, `${path}?source=page`, { token: t.user.token });
      expect(retry.status).toBe(200);
      expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({
        status: "extracted",
      });
      expect(t.pageFetches()).toBe(2);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("開いたときに抜く（API）", () => {
  it("まだ抜いていなければ、そのリクエストの中で抜いて返す", async () => {
    const t = await setUp();
    const path = `/api/v1/articles/${t.article.id}/content?source=page`;

    const res = await requestApp(t.platform, path, { token: t.user.token });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ source: "page" });
    await requestApp(t.platform, path, { token: t.user.token });
    expect(t.pageFetches()).toBe(1);
  });

  it("抜けなければ 404 にし、1 日たってから取りにいき直す", async () => {
    const t = await setUp({ extracted: null });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const path = `/api/v1/articles/${t.article.id}/content?source=page`;

    const res = await requestApp(t.platform, path, { token: t.user.token });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "page_content_unavailable" } });
    await requestApp(t.platform, path, { token: t.user.token });
    expect(t.pageFetches()).toBe(1);

    t.advance(24 * 60 * 60 * 1000 + 1000);
    await requestApp(t.platform, path, { token: t.user.token });
    expect(t.pageFetches()).toBe(2);
    vi.restoreAllMocks();
  });

  it("ほかの人の記事は、ページを取りにいかずに 404", async () => {
    const t = await setUp();
    const other = await createUser();
    const res = await requestApp(
      t.platform,
      `/api/v1/articles/${t.article.id}/content?source=page`,
      {
        token: other.token,
      },
    );
    expect(res.status).toBe(404);
    expect(t.pageFetches()).toBe(0);
  });
});

describe("記事の URL が YouTube の動画（docs/decisions/content.md の 24）", () => {
  const VIDEO = "xm6jNMSFT7g";
  const WATCH = `https://www.youtube.com/watch?v=${VIDEO}`;
  const MARKER = `<p><a href="${WATCH}" rel="noopener noreferrer nofollow" data-embed="youtube:${VIDEO}">${WATCH}</a></p>`;

  /**
   * 記事の URL が link の RSS を取り込む。YouTube への取得はすべて記録し、oEmbed は 404 にする（全文の印は画像なしの
   * まま。画像を足すのは test/jobs/youtube-content-thumbnails.test.ts で確かめる）
   */
  async function setUpVideo(link: string) {
    const user = await createUser();
    const page = fakeExtractor(`<p>${ARTICLE_TEXT}</p>`);
    const fetched = fakeFetch((url) =>
      url.hostname === "blog.example" || url.hostname.endsWith(".example.com")
        ? new Response(rss([link]))
        : url.protocol === "http:"
          ? new Response(PAGE_HTML, { headers: { "content-type": "text/html; charset=utf-8" } })
          : new Response("not found", { status: 404 }),
    );
    const { platform, enqueued } = createTestPlatform({
      fetch: fetched.fetch,
      pageContent: page.extractor,
    });
    const feed = await subscribeFeed(platform, { userId: user.id });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await runFetchFeed(platform, feed.id);
    vi.restoreAllMocks();
    const article = await platform.db
      .select()
      .from(articles)
      .where(eq(articles.feedId, feed.id))
      .get();
    if (!article) throw new Error("no article");
    /** 記事を取り込んだあとに、YouTube へ取りにいった数（oEmbed は数えない） */
    const before = fetched.calls.length;
    const pageFetches = () =>
      fetched.calls
        .slice(before)
        .filter((call) => /youtube\.com|youtu\.be/.test(new URL(call.url).hostname))
        .filter((call) => new URL(call.url).pathname !== "/oembed").length;
    /** 記事を取り込んだあとに取った oEmbed の数（全文の印の画像のため。content.md の 25） */
    const contentOembedFetches = () =>
      fetched.calls.slice(before).filter((call) => new URL(call.url).pathname === "/oembed").length;
    /** 取り込むときに取った YouTube の oEmbed の数 */
    const oembedFetches = fetched.calls
      .slice(0, before)
      .filter((call) => new URL(call.url).pathname === "/oembed").length;
    const fetchedUrls = () => fetched.calls.slice(before).map((call) => call.url);
    return {
      platform,
      enqueued,
      user,
      article,
      page,
      pageFetches,
      oembedFetches,
      contentOembedFetches,
      fetchedUrls,
    };
  }

  it("抜く仕事は、YouTube のページを取りにいかず、印のリンク 1 つだけの全文を抜けたものとして置き、返す", async () => {
    const t = await setUpVideo(`https://youtu.be/${VIDEO}?t=30`);
    expect(t.oembedFetches).toBe(1);
    expect(t.enqueued).toContainEqual({ type: "extract-page", articleId: t.article.id });
    const queued = t.enqueued.length;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await runJob(t.platform, { type: "extract-page", articleId: t.article.id });
    vi.restoreAllMocks();

    // oEmbed が 404 なので、印は画像なしのまま、抜けたものとして置く
    expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({
      status: "extracted",
      html: MARKER,
    });
    expect(t.pageFetches()).toBe(0);
    expect(t.contentOembedFetches()).toBe(1);
    expect(t.page.calls).toEqual([]);
    // ほかの全文と同じく、抜いたあとに言語の判定と解析を積む
    const types = t.enqueued.slice(queued).map((job) => job.type);
    expect(types).toContain("detect-article-languages");
    expect(types).toContain("analyze-articles");

    const res = await requestApp(
      t.platform,
      `/api/v1/articles/${t.article.id}/content?source=page`,
      {
        token: t.user.token,
      },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ source: "page", html: MARKER });
  });

  it("開いたときの抜き取りも、YouTube のページを取りにいかずに同じ全文を作る", async () => {
    const t = await setUpVideo(WATCH);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await requestApp(
      t.platform,
      `/api/v1/articles/${t.article.id}/content?source=page`,
      {
        token: t.user.token,
      },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ source: "page", html: MARKER });
    expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({
      status: "extracted",
      html: MARKER,
    });
    expect(t.pageFetches()).toBe(0);
    expect(t.contentOembedFetches()).toBe(1);
  });

  it("http の URL、再生リスト（再生リストの埋め込みを含む）、チャンネルのライブの埋め込みは動画として扱わず、oEmbed を取らず、今までどおりページを取りにいく", async () => {
    for (const link of [
      `http://www.youtube.com/watch?v=${VIDEO}`,
      "https://www.youtube.com/playlist?list=PLxxxxxxxxxxxxxxxx",
      "https://www.youtube.com/embed/videoseries?list=PLxxxxxxxxxxxxxxxx",
      "https://www.youtube.com/embed/live_stream?channel=UCxxxxxxxxxxxxxxxxxxxxxx",
    ]) {
      const t = await setUpVideo(link);
      expect(t.oembedFetches, link).toBe(0);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await runJob(t.platform, { type: "extract-page", articleId: t.article.id });
      vi.restoreAllMocks();
      // 記事のページそのものを取りにいく（robots.txt だけではない）
      expect(t.fetchedUrls(), link).toContain(new URL(link).href);
      const row = await getPageContent(t.platform.db, t.article.id);
      expect(row?.html ?? "", link).not.toContain("data-embed");
    }
  });
});
