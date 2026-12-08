import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app";
import { getArticlePdfKey } from "../../src/db/article-pdfs";
import { CONTENT_NOTE_GRACE_MS, noteContentKeys } from "../../src/db/content";
import { getPageContent } from "../../src/db/page-contents";
import { articles } from "../../src/db/schema";
import { readEvictionCandidates, readStorageUsage } from "../../src/db/storage";
import { createAccessToken } from "../../src/db/tokens";
import { pdfTotalLimitBytes } from "../../src/fetcher/article-pdf";
import { PdfTextUnavailableError } from "../../src/fetcher/page-content";
import { rustWorkArea } from "../../src/fetcher/rust-work-area";
import { runJob } from "../../src/jobs";
import { runCleanUp } from "../../src/jobs/clean-up";
import { runFetchFeed } from "../../src/jobs/fetch-feed";
import type { Job } from "../../src/jobs/job";
import type {
  ArticleAnalyzer,
  LanguageDetector,
  ObjectStore,
  PageContentExtractor,
  PdfTextExtractor,
  Platform,
} from "../../src/platform";
import { readTranslationConfig, type TranslationConfig } from "../../src/platform/config";
import { type ConfigValues, FIXED_VALUES } from "../../src/platform/config-values";
import { createSqliteJobQueue } from "../../src/platform/node/job-queue";
import { createLanguageDetector, loadNativeModule } from "../../src/platform/node/native";
import { createPdfTextExtractor } from "../../src/platform/node/pdf-text";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import { createClaudeTranslator } from "../../src/translation/claude";
import { NATIVE_MODULE, PDF_TEXT_EXECUTABLE, testDb } from "../db";
import {
  hugeXrefWidthPdf,
  IR_PDF_WORD,
  imageOnlyPdf,
  irPdf,
  objectStreamBomb,
} from "../fixtures/pdfs";
import {
  addToInbox,
  createTestPlatform,
  createUser,
  fakeArticleAnalysis,
  fakeFetch,
  requestApp,
  setStorageLimitBytes,
  statementHook,
  subscribeFeed,
  unusedReadArticlePage,
  useHostGateInterval,
  withStorageLimitBytes,
} from "../helpers";
import { timingTest } from "../timing";

// 同じホストへの取得の間隔は確かめないので、1 秒を待たない（間隔は test/jobs/page-content.test.ts などで確かめる）
useHostGateInterval(0);

/*
 * 記事の URL が PDF のとき、PDF を保管して配る（docs/decisions/content.md の 27〜30）。取得の仕事で記事を取り込み、
 * 本番と同じく、ページから抜く仕事（extract-page）か、全文の API（開いたときの抜き取り）から PDF を取りにいく。
 */

const MIB = 1024 * 1024;
const DEFAULT_PDF_MAX_BYTES = 20 * MIB;

/** `%PDF-` で始まる、決めた大きさの PDF のバイト列 */
function pdfBytes(size = 1024): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode("%PDF-1.7\n"));
  for (let i = 9; i < size; i++) bytes[i] = i % 251;
  return bytes;
}

const rss = (links: readonly string[]) =>
  `<rss version="2.0"><channel><title>IR</title><link>https://ir.example/</link>
    ${links.map((link, i) => `<item><title>決算短信 ${i}</title><link>${link}</link><guid>${i}</guid><description>要約</description></item>`).join("")}
  </channel></rss>`;

/** HTML の抜く処理は呼ばれないはず（PDF は HTML の抜く処理に渡さない。PDF の文字は pdfText で抜く） */
function unusedExtractor() {
  const calls: string[] = [];
  const extractor: PageContentExtractor = {
    async extract({ url }) {
      calls.push(url);
      return null;
    },
    readArticlePage: unusedReadArticlePage,
  };
  return { extractor, calls };
}

/** PDF の文字を抜く処理。テストの既定の PDF は文字のない中身なので、いつも抜けなかったと返す */
function failingPdfText() {
  const calls: Uint8Array[] = [];
  const extractor: PdfTextExtractor = {
    async extract(bytes) {
      calls.push(bytes);
      return { status: "failed", reason: "the test pdf has no text" };
    },
  };
  return { extractor, calls };
}

type Respond = () => Response | Promise<Response>;

async function setUp(
  options: {
    pdf?: Respond;
    robots?: string;
    link?: string;
    content?: (store: ObjectStore) => ObjectStore;
    /** フィードに並べる PDF の記事の数（既定 1） */
    count?: number;
    /** 本物のジョブの表を使う（開いたときの抜く仕事の枠を確かめる） */
    queue?: boolean;
    configValues?: Partial<ConfigValues>;
    /** 返す PDF（既定は、文字のない中身の、`%PDF-` で始まるバイト列） */
    bytes?: Uint8Array;
    /** PDF の文字を抜く処理（既定は、いつも抜けなかったと返す） */
    pdfText?: PdfTextExtractor;
    languageDetection?: LanguageDetector;
    articleAnalysis?: ArticleAnalyzer;
  } = {},
) {
  const user = await createUser();
  const host = `${crypto.randomUUID()}.example.com`;
  const link = options.link ?? `https://${host}/ja/ir/news/__icsFiles/afieldfile/ITC_J.pdf`;
  const links = [
    link,
    ...Array.from(
      { length: (options.count ?? 1) - 1 },
      (_, i) => `https://${i + 1}-${host}/ir/report.pdf`,
    ),
  ];
  const bytes = options.bytes ?? pdfBytes();
  let now = new Date();
  let respond: Respond =
    options.pdf ??
    (() =>
      new Response(bytes, {
        headers: { "content-type": "application/pdf", "content-length": String(bytes.length) },
      }));
  const fetched = fakeFetch((url) => {
    if (url.pathname === "/robots.txt") {
      return options.robots === undefined
        ? new Response("", { status: 404 })
        : new Response(options.robots, { headers: { "content-type": "text/plain" } });
    }
    if (links.includes(url.href)) return respond();
    return new Response(rss(links));
  });
  const page = unusedExtractor();
  const pdfText = failingPdfText();
  const clock = () => now;
  const jobs = options.queue
    ? createSqliteJobQueue(createTestPlatform().platform.db, { now: clock })
    : undefined;
  const { platform: base, enqueued } = createTestPlatform({
    fetch: fetched.fetch,
    now: clock,
    pageContent: page.extractor,
    pdfText: options.pdfText ?? pdfText.extractor,
    ...(options.languageDetection && { languageDetection: options.languageDetection }),
    ...(options.articleAnalysis && { articleAnalysis: options.articleAnalysis }),
    ...(jobs && { jobs }),
    configValues: { ...defaultConfigValues(), ...options.configValues },
  });
  const platform: Platform = options.content
    ? { ...base, content: options.content(base.content) }
    : base;
  const feed = await subscribeFeed(platform, { userId: user.id });
  await runFetchFeed(platform, feed.id);
  const byLink = new Map(
    (await platform.db.select().from(articles).where(eq(articles.feedId, feed.id))).map((row) => [
      row.url,
      row,
    ]),
  );
  const feedArticles = links.map((url) => {
    const row = byLink.get(url);
    if (!row) throw new Error(`no article for ${url}`);
    return row;
  });
  const [article] = feedArticles;
  if (!article) throw new Error("no article");
  return {
    feedArticles,
    /** 本物のジョブの表の、ページから抜く仕事を動かす（ほかの種類の仕事は、動かさずに終える） */
    runExtractJobs: async () => {
      if (!jobs) throw new Error("no queue");
      for (let round = 0; round < 20; round++) {
        const ran = await jobs.runDue(
          (job) => (job.type === "extract-page" ? runJob(platform, job) : Promise.resolve()),
          50,
        );
        if (ran === 0) return;
      }
      throw new Error("jobs kept coming");
    },
    platform,
    enqueued,
    user,
    article,
    link,
    bytes,
    extractorCalls: page.calls,
    /** 既定の PDF の文字を抜く処理に渡したバイト列 */
    pdfTextCalls: pdfText.calls,
    pdfFetches: () => fetched.calls.filter((call) => call.url === link),
    allPdfFetches: () => fetched.calls.filter((call) => links.includes(call.url)),
    setRespond: (next: Respond) => {
      respond = next;
    },
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
    contentPath: `/api/v1/articles/${article.id}/content?source=page`,
    pdfPath: `/api/v1/articles/${article.id}/pdf`,
  };
}

type Setup = Awaited<ReturnType<typeof setUp>>;

const extractJob = (t: Setup, platform: Platform = t.platform) =>
  runJob(platform, { type: "extract-page", articleId: t.article.id });

/** 開いたときに積んだ、記事の抜く仕事（記事ごとの枠） */
const queuedInteractive = async (articleId: string) =>
  (
    await testDb
      .prepare("SELECT attempts FROM job_queue WHERE slot = ?")
      .bind(`extract-page:${articleId}`)
      .all()
  ).results;

/** 書き留めの行 */
const notes = async (keys: readonly string[]) =>
  (
    await testDb
      .prepare("SELECT key FROM content_notes WHERE key IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(keys))
      .all()
  ).results;

/** 容量の管理行の大きさ */
const reservedBytes = async (key: string) =>
  (
    await testDb.prepare("SELECT bytes FROM content_sizes WHERE key = ?").bind(key).all<{
      bytes: number;
    }>()
  ).results[0]?.bytes;

/** pdf/ で始まる名前で置き場に置かれたファイル（ディレクトリを読まず、書き留めと行から集めた名前で確かめる） */
async function expectStoredOnce(t: Setup) {
  const key = await getArticlePdfKey(t.platform.db, t.article.id);
  expect(key).toMatch(/^pdf\/[0-9a-f]{32}$/);
  expect(await t.platform.content.getBytes(key ?? "")).toEqual(t.bytes);
  return key ?? "";
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("記事の URL が PDF のとき、保管して配る", () => {
  it("抜く仕事が PDF を保管し、PDF の API が同じバイト列を決めたヘッダーで返す。全文の API は PDF があることを伝える", async () => {
    const t = await setUp();
    await extractJob(t);

    // Accept に application/pdf を足して取りにいく
    expect(t.pdfFetches()).toHaveLength(1);
    expect(t.pdfFetches()[0]?.headers.get("accept")).toContain("application/pdf");
    // PDF は抜く処理（HTML の）に渡さない
    expect(t.extractorCalls).toEqual([]);
    await expectStoredOnce(t);
    // 保管した PDF のバイト列から文字を抜く。テストの PDF は文字のない中身なので、抜けなかったと記録する
    // （取りにいき直さない）
    expect(t.pdfTextCalls).toEqual([t.bytes]);
    expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({ status: "failed" });

    const pdf = await requestApp(t.platform, t.pdfPath, { token: t.user.token });
    expect(pdf.status).toBe(200);
    expect(new Uint8Array(await pdf.arrayBuffer())).toEqual(t.bytes);
    expect(Object.fromEntries(pdf.headers)).toMatchObject({
      "content-type": "application/pdf",
      "content-length": String(t.bytes.length),
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin",
      "referrer-policy": "no-referrer",
      "content-disposition": `attachment; filename="${t.article.id}.pdf"`,
    });
    expect(pdf.headers.get("cache-control")).toMatch(/^private, max-age=\d{7,}/);

    // Range 要求は受けず、いつも全体を返す
    const ranged = await requestApp(t.platform, t.pdfPath, {
      token: t.user.token,
      headers: { range: "bytes=0-9" },
    });
    expect(ranged.status).toBe(200);
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(t.bytes);

    const content = await requestApp(t.platform, t.contentPath, { token: t.user.token });
    expect(content.status).toBe(200);
    expect(await content.json()).toEqual({ html: "", source: "page", hasPdf: true });
    // 全文の API を開いても、取りにいき直さない
    expect(t.pdfFetches()).toHaveLength(1);
  });

  it("開いたときの抜き取りは、PDF を読まずにやめて抜く仕事を積むだけにし、その仕事が保管する", async () => {
    const t = await setUp({ queue: true });
    // 取り込んだときの抜く仕事はまだ動いていない（取り込みのあとすぐに開いた）
    const first = await requestApp(t.platform, t.contentPath, { token: t.user.token });
    expect(first.status).toBe(404);
    expect(await first.json()).toMatchObject({ error: { code: "page_content_unavailable" } });
    // 取りにいったが、PDF と分かったところでやめ、置かず、抜けなかったとも記録しない
    expect(t.pdfFetches()).toHaveLength(1);
    expect(await getArticlePdfKey(t.platform.db, t.article.id)).toBeUndefined();
    expect(await getPageContent(t.platform.db, t.article.id)).toBeUndefined();
    expect(await queuedInteractive(t.article.id)).toEqual([{ attempts: 0 }]);

    // 仕事がまだ終わっていない間は、何度開いても取りにいかず、仕事も積まない
    for (let i = 0; i < 3; i++) {
      const again = await requestApp(t.platform, t.contentPath, { token: t.user.token });
      expect(again.status).toBe(404);
    }
    expect(t.pdfFetches()).toHaveLength(1);
    expect(await queuedInteractive(t.article.id)).toHaveLength(1);

    // 仕事（取り込んだときの仕事と、開いたときの仕事）が PDF を保管する。取りにいくのは仕事の 1 回だけ
    await t.runExtractJobs();
    expect(t.pdfFetches()).toHaveLength(2);
    await expectStoredOnce(t);
    expect(await queuedInteractive(t.article.id)).toEqual([]);
    const done = await requestApp(t.platform, t.contentPath, { token: t.user.token });
    expect(await done.json()).toEqual({ html: "", source: "page", hasPdf: true });
    expect(t.pdfFetches()).toHaveLength(2);
  });

  it("抜けなかった記録から 1 日たって開くと、開いたときの仕事が取りにいき直して保管する。PDF のある記事は取りにいかない", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await setUp({
      queue: true,
      pdf: () => new Response("unavailable", { status: 503 }),
    });
    await t.runExtractJobs();
    expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({ status: "failed" });
    expect(t.pdfFetches()).toHaveLength(1);

    // 1 日たつまでは、開いても取りにいかず、仕事も積まない
    t.setRespond(() => new Response(t.bytes, { headers: { "content-type": "application/pdf" } }));
    await requestApp(t.platform, t.contentPath, { token: t.user.token });
    expect(t.pdfFetches()).toHaveLength(1);
    expect(await queuedInteractive(t.article.id)).toEqual([]);

    // 1 日たって開くと、PDF と分かったところでやめて仕事を積み、仕事が取りにいき直して保管する
    t.advance(FIXED_VALUES.pageContentRetryDays.value * 24 * 60 * 60 * 1000 + 60_000);
    const res = await requestApp(t.platform, t.contentPath, { token: t.user.token });
    expect(res.status).toBe(404);
    expect(await queuedInteractive(t.article.id)).toHaveLength(1);
    await t.runExtractJobs();
    expect(t.pdfFetches()).toHaveLength(3);
    await expectStoredOnce(t);

    // PDF のある記事は、さらに 1 日たっても、開いたときにも仕事でも取りにいかない
    t.advance(FIXED_VALUES.pageContentRetryDays.value * 24 * 60 * 60 * 1000 + 60_000);
    const stored = await requestApp(t.platform, t.contentPath, { token: t.user.token });
    expect(await stored.json()).toEqual({ html: "", source: "page", hasPdf: true });
    await t.runExtractJobs();
    expect(t.pdfFetches()).toHaveLength(3);
  });

  it.each([
    ["HTML", "text/html", 1, false],
    ["PDF", "application/pdf", 2, true],
  ])(
    "開いたときの抜き取りが取りにいっている間に抜く仕事が動くと、その結果を待ってから決める（%s）",
    async (_, type, fetches, stored) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const t = await setUp();
      let first = true;
      t.setRespond(async () => {
        if (first) {
          first = false;
          await gate;
        }
        return new Response(type === "text/html" ? "<html></html>" : t.bytes, {
          headers: { "content-type": type },
        });
      });
      const opening = requestApp(t.platform, t.contentPath, { token: t.user.token });
      await vi.waitFor(() => expect(t.pdfFetches()).toHaveLength(1));
      // 開いたときの取得が終わる前に、取り込んだときの抜く仕事が動き始める
      const job = extractJob(t);
      release();
      expect((await opening).status).toBe(404);
      await job;
      // HTML なら、仕事は開いたときの結果（抜けなかった記録）を使い、取りにいかない。PDF なら、仕事が取りにいって保管する
      expect(t.pdfFetches()).toHaveLength(fetches);
      expect((await getArticlePdfKey(t.platform.db, t.article.id)) !== undefined).toBe(stored);
    },
  );

  it("application/x-pdf も PDF として保管する", async () => {
    const bytes = pdfBytes();
    const t = await setUp({
      pdf: () => new Response(bytes, { headers: { "content-type": "application/x-pdf" } }),
    });
    await extractJob(t);
    expect(
      await t.platform.content.getBytes(
        (await getArticlePdfKey(t.platform.db, t.article.id)) ?? "",
      ),
    ).toEqual(bytes);
  });

  it("PDF のない記事は、全文の API に hasPdf を付けず、PDF の API は 404（no_pdf）", async () => {
    const t = await setUp({
      pdf: () => new Response("<html></html>", { headers: { "content-type": "text/html" } }),
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const content = await requestApp(t.platform, t.contentPath, { token: t.user.token });
    expect(content.status).toBe(404);
    const pdf = await requestApp(t.platform, t.pdfPath, { token: t.user.token });
    expect(pdf.status).toBe(404);
    expect(await pdf.json()).toMatchObject({ error: { code: "no_pdf" } });
  });

  it("ほかの人の記事の PDF は、その記事が受信箱にない人には返さない", async () => {
    const t = await setUp();
    await extractJob(t);
    const other = await createUser();
    const res = await requestApp(t.platform, t.pdfPath, { token: other.token });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
    // 認証がなければ 401
    expect((await requestApp(t.platform, t.pdfPath, { token: null })).status).toBe(401);
  });
});

describe("大きさの上限（PDF_MAX_MIB）", () => {
  it.each([
    ["Content-Length あり", true],
    ["Content-Length なし", false],
  ])(
    "20MiB ちょうどは保管し、1 バイト超えると保管せず抜けなかったと記録する（%s）",
    async (_, withLength) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const respondWith = (size: number) => () => {
        const bytes = pdfBytes(size);
        return new Response(bytes, {
          headers: {
            "content-type": "application/pdf",
            ...(withLength && { "content-length": String(size) }),
          },
        });
      };
      const exact = await setUp({ pdf: respondWith(DEFAULT_PDF_MAX_BYTES) });
      await extractJob(exact);
      const key = await getArticlePdfKey(exact.platform.db, exact.article.id);
      expect((await exact.platform.content.getBytes(key ?? ""))?.byteLength).toBe(
        DEFAULT_PDF_MAX_BYTES,
      );

      const over = await setUp({ pdf: respondWith(DEFAULT_PDF_MAX_BYTES + 1) });
      await extractJob(over);
      expect(await getArticlePdfKey(over.platform.db, over.article.id)).toBeUndefined();
      expect(await getPageContent(over.platform.db, over.article.id)).toMatchObject({
        status: "failed",
      });
      const content = await requestApp(over.platform, over.contentPath, { token: over.user.token });
      expect(content.status).toBe(404);
      expect(await content.json()).toMatchObject({ error: { code: "page_content_unavailable" } });
    },
  );

  it("設定した上限に従う", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await setUp({
      pdf: () =>
        new Response(pdfBytes(MIB + 1), { headers: { "content-type": "application/pdf" } }),
    });
    const platform = { ...t.platform, configValues: { ...t.platform.configValues, pdfMaxMib: 1 } };
    await extractJob(t, platform);
    expect(await getArticlePdfKey(t.platform.db, t.article.id)).toBeUndefined();
  });
});

describe("形の確かめ", () => {
  it.each([
    ["先頭が %PDF- でない", "application/pdf", new TextEncoder().encode("<html>%PDF-</html>")],
    ["先頭に空白がある", "application/pdf", new TextEncoder().encode(" %PDF-1.7")],
    ["%PDF- より短い", "application/pdf", new TextEncoder().encode("%PDF")],
    ["Content-Type が PDF でない", "application/octet-stream", pdfBytes()],
    ["Content-Type がない", null, pdfBytes()],
  ])("%s応答は保管せず、抜けなかったと記録する", async (_, type, body) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await setUp({
      pdf: () => {
        const response = new Response(body);
        if (type === null) response.headers.delete("content-type");
        else response.headers.set("content-type", type);
        return response;
      },
    });
    await extractJob(t);
    expect(await getArticlePdfKey(t.platform.db, t.article.id)).toBeUndefined();
    expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({ status: "failed" });
    // 置き場にも何も置かない（書き留めもない）
    expect(
      (await testDb.prepare("SELECT key FROM content_notes WHERE key LIKE 'pdf/%'").all()).results,
    ).toEqual([]);
  });
});

describe("取りにいくときの守り", () => {
  it("robots.txt で許されていなければ、取りにいかない", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await setUp({ robots: "User-agent: *\nDisallow: /ja/ir/\n" });
    await extractJob(t);
    expect(t.pdfFetches()).toHaveLength(0);
    expect(await getArticlePdfKey(t.platform.db, t.article.id)).toBeUndefined();
    expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({ status: "failed" });
  });

  it("取りにいけない URL（toFetchableUrl で弾く）は取りにいかない", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await setUp({ link: "http://127.0.0.1/report.pdf" });
    await extractJob(t);
    expect(t.pdfFetches()).toHaveLength(0);
    expect(await getArticlePdfKey(t.platform.db, t.article.id)).toBeUndefined();
  });

  it("リダイレクトの行き先も確かめる（内向きの行き先には行かない）", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await setUp({
      pdf: () =>
        new Response(null, { status: 302, headers: { location: "http://10.0.0.1/report.pdf" } }),
    });
    await extractJob(t);
    expect(await getArticlePdfKey(t.platform.db, t.article.id)).toBeUndefined();
  });
});

describe("保存容量", () => {
  it("PDF のバイト数と管理行を数え、記事が消えると片付けが PDF を消して容量を戻す", async () => {
    const t = await setUp();
    const before = (await readStorageUsage(t.platform.db)).bytes;
    await extractJob(t);
    const key = await expectStoredOnce(t);
    expect(await reservedBytes(key)).toBe(t.bytes.length);
    const page = await getPageContent(t.platform.db, t.article.id);
    // 抜けなかった記録（行の見積もり）の分を除くと、PDF と管理行の分だけ増えている
    expect(page?.html).toBeNull();
    const after = (await readStorageUsage(t.platform.db)).bytes;
    expect(after - before).toBe(
      t.bytes.length + FIXED_VALUES.contentRowBytes.value + FIXED_VALUES.extractionRowBytes.value,
    );

    // 記事が消えると、トリガーが名前を書き留める。消す処理は置き場に触らない
    await t.platform.db.delete(articles).where(eq(articles.id, t.article.id)).run();
    expect(await notes([key])).toHaveLength(1);
    expect(await t.platform.content.getBytes(key)).not.toBeNull();

    t.advance(CONTENT_NOTE_GRACE_MS + 60_000);
    await runCleanUp(t.platform);
    expect(await t.platform.content.getBytes(key)).toBeNull();
    expect(await reservedBytes(key)).toBeUndefined();
    expect(await notes([key])).toEqual([]);
  });

  it("書き留めにあっても、PDF の行に入っている名前の PDF は消さない", async () => {
    const t = await setUp();
    await extractJob(t);
    const key = await expectStoredOnce(t);
    await noteContentKeys(t.platform.db, [key]);
    t.advance(CONTENT_NOTE_GRACE_MS + 60_000);
    await runCleanUp(t.platform);
    expect(await t.platform.content.getBytes(key)).toEqual(t.bytes);
    expect(await reservedBytes(key)).toBe(t.bytes.length);
    expect(await notes([key])).toEqual([]);
  });

  it("容量の上限を超えるなら置かず、抜けなかったと記録する", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await setUp();
    // 今の使用量に、PDF の半分だけの空きを残す
    const usage = await readStorageUsage(t.platform.db);
    const limit = Math.ceil((usage.bytes + t.bytes.length / 2) / MIB) * MIB;
    await testDb.exec(
      `UPDATE storage_usage SET bytes = ${limit - t.bytes.length / 2} WHERE id = 1`,
    );
    setStorageLimitBytes(t.platform, limit);
    try {
      await extractJob(t);
      expect(await getArticlePdfKey(t.platform.db, t.article.id)).toBeUndefined();
      expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({ status: "failed" });
    } finally {
      await testDb.exec(`UPDATE storage_usage SET bytes = ${usage.bytes} WHERE id = 1`);
    }
  });
});

describe("保管の途中で落ちたとき", () => {
  it("置いている途中で落ちても、やり直すと PDF が 1 つだけ残る（残った分は片付けが消す）", async () => {
    const puts: string[] = [];
    let failing = true;
    const t = await setUp({
      content: (store) => ({
        ...store,
        async put(key, data) {
          puts.push(key);
          // 置いたあとで落ちる（置き場にはあるが、PDF の行はない）
          await store.put(key, data);
          if (failing && key.startsWith("pdf/")) throw new Error("crashed after put");
        },
      }),
    });
    await expect(extractJob(t)).rejects.toThrow("crashed after put");
    const [orphan = ""] = puts;
    expect(await getArticlePdfKey(t.platform.db, t.article.id)).toBeUndefined();
    expect(await notes([orphan])).toHaveLength(1);
    expect(await getPageContent(t.platform.db, t.article.id)).toBeUndefined();

    // やり直すと、新しい名前で置き直して行が入る
    failing = false;
    await extractJob(t);
    const key = await expectStoredOnce(t);
    expect(key).not.toBe(orphan);

    // 1 時間たったら、行のない PDF と容量の確保を消し、行に入った PDF だけが残る
    t.advance(CONTENT_NOTE_GRACE_MS + 60_000);
    await runCleanUp(t.platform);
    expect(await t.platform.content.getBytes(orphan)).toBeNull();
    expect(await reservedBytes(orphan)).toBeUndefined();
    expect(await t.platform.content.getBytes(key)).toEqual(t.bytes);
    expect(await notes([orphan, key])).toEqual([]);
  });

  it("PDF の行を入れたあとで落ちても、やり直すと取りにいかずに記録し、PDF は 1 つだけ残る", async () => {
    const t = await setUp();
    // 書き留めを消す文の直前で落ちる（PDF の行は入っている）
    const hooked = statementHook(
      (statement) => /delete from content_notes/i.test(statement) && /article_pdfs/.test(statement),
      async () => {
        throw new Error("crashed before clearing the note");
      },
    );
    await expect(extractJob(t, { ...t.platform, db: hooked.db })).rejects.toMatchObject({
      cause: { message: "crashed before clearing the note" },
    });
    const key = await expectStoredOnce(t);
    expect(await notes([key])).toHaveLength(1);
    expect(await getPageContent(t.platform.db, t.article.id)).toBeUndefined();

    await extractJob(t);
    // 取りにいき直さない
    expect(t.pdfFetches()).toHaveLength(1);
    expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({ status: "failed" });

    t.advance(CONTENT_NOTE_GRACE_MS + 60_000);
    await runCleanUp(t.platform);
    expect(await t.platform.content.getBytes(key)).toEqual(t.bytes);
    expect(await notes([key])).toEqual([]);
  });

  it("置いている間に記事が消えたら、PDF の行を入れず、片付けが PDF を消す", async () => {
    let t: Setup | undefined;
    const puts: string[] = [];
    t = await setUp({
      content: (store) => ({
        ...store,
        async put(key, data) {
          puts.push(key);
          if (t && key.startsWith("pdf/")) {
            await t.platform.db.delete(articles).where(eq(articles.id, t.article.id)).run();
          }
          await store.put(key, data);
        },
      }),
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await extractJob(t);
    const key = puts.find((p) => p.startsWith("pdf/")) ?? "";
    expect(await getArticlePdfKey(t.platform.db, t.article.id)).toBeUndefined();
    t.advance(CONTENT_NOTE_GRACE_MS + 60_000);
    await runCleanUp(t.platform);
    expect(await t.platform.content.getBytes(key)).toBeNull();
    expect(await reservedBytes(key)).toBeUndefined();
  });
});

describe("抜く仕事と開いたときの抜き取りが重なったとき", () => {
  it("先に PDF の行を書いたほうが残り、あとの PDF は片付けが消す", async () => {
    const puts: string[] = [];
    let t: Setup | undefined;
    let raced = false;
    t = await setUp({
      content: (store) => ({
        ...store,
        async put(key, data) {
          puts.push(key);
          await store.put(key, data);
          // 1 つめの PDF を置いたあとで、別のプロセスが先に PDF の行を書く
          if (t && !raced && key.startsWith("pdf/")) {
            raced = true;
            await testDb
              .prepare(
                "INSERT INTO article_pdfs (article_id, key, created_at) VALUES (?, 'pdf/winner', 0)",
              )
              .bind(t.article.id)
              .run();
          }
        },
      }),
    });
    await extractJob(t);
    expect(await getArticlePdfKey(t.platform.db, t.article.id)).toBe("pdf/winner");
    const [loser = ""] = puts;
    expect(await notes([loser])).toHaveLength(1);
    t.advance(CONTENT_NOTE_GRACE_MS + 60_000);
    await runCleanUp(t.platform);
    expect(await t.platform.content.getBytes(loser)).toBeNull();
  });
});

describe("容量が圧迫したときの片付け", () => {
  const PDF_SIZE = 256 * 1024;
  const largePdf = () => () =>
    new Response(pdfBytes(PDF_SIZE), { headers: { "content-type": "application/pdf" } });
  /** フィードから外れた記事にする（容量による片付けの候補になる） */
  const dropFromFeed = (articleId: string) =>
    testDb.prepare("UPDATE articles SET in_current_feed = 0 WHERE id = ?").bind(articleId).run();

  it("PDF のある記事は、PDF の大きさの分だけ大きい候補として数える", async () => {
    const withPdf = await setUp({ pdf: largePdf() });
    await extractJob(withPdf);
    expect(await getArticlePdfKey(withPdf.platform.db, withPdf.article.id)).toBeDefined();
    const without = await setUp({
      pdf: () => new Response("<html></html>", { headers: { "content-type": "text/html" } }),
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await extractJob(without);
    await dropFromFeed(withPdf.article.id);
    await dropFromFeed(without.article.id);
    try {
      // PDF の分を数えれば、古い PDF の記事 1 件で足りる
      expect(await readEvictionCandidates(withPdf.platform.db, 100, PDF_SIZE / 2)).toEqual([
        withPdf.article.id,
      ]);
    } finally {
      await withPdf.platform.db.delete(articles).where(eq(articles.id, withPdf.article.id)).run();
      await without.platform.db.delete(articles).where(eq(articles.id, without.article.id)).run();
    }
  });

  it("定期の片付けが PDF のある記事を消し、行に入った PDF の書き留めは回収待ちに数えない。PDF も片付けが消す", async () => {
    const t = await setUp({ pdf: largePdf() });
    await extractJob(t);
    const key = (await getArticlePdfKey(t.platform.db, t.article.id)) ?? "";
    // ほかのテストが残した、行のない書き留め（回収待ち）を先に片付けておく
    t.advance(CONTENT_NOTE_GRACE_MS + 60_000);
    await runCleanUp(t.platform);
    // 行に入っている名前の書き留め（行を入れたあと、書き留めを消す前に落ちた分）。回収待ちに数えると、消す量を
    // 少なく見積もって、片付けを始めない
    await noteContentKeys(t.platform.db, [key]);
    await dropFromFeed(t.article.id);

    // 使用量を、片付けを始める 90% より少し上にする。目標の 80% までに消す量は、PDF の大きさより小さい
    const limit = 2 * MIB;
    const original = (await readStorageUsage(t.platform.db)).bytes;
    const fake = Math.ceil(limit * FIXED_VALUES.storageReclaimStartRatio.value) + 10 * 1024;
    await testDb.exec(
      `UPDATE storage_usage SET bytes = ${fake}, reclaiming = 0, eviction_batches = 0, eviction_day = -1, reclaim_token = null, reclaim_until = 0 WHERE id = 1`,
    );
    setStorageLimitBytes(t.platform, limit);
    try {
      const outcome = await runCleanUp(t.platform);
      expect(outcome.articles).toBe(1);
      expect(
        await t.platform.db.select().from(articles).where(eq(articles.id, t.article.id)).get(),
      ).toBeUndefined();
      // PDF の行は連鎖で消え、トリガーが書き留めた名前を、同じ片付けの回収が見て PDF と容量の確保を消す
      // （時計は書き留めの猶予より先に進めてある）
      expect(await t.platform.content.getBytes(key)).toBeNull();
      expect(await reservedBytes(key)).toBeUndefined();
      expect(await notes([key])).toEqual([]);
    } finally {
      await testDb.exec(`UPDATE storage_usage SET bytes = bytes - ${fake - original} WHERE id = 1`);
      setStorageLimitBytes(t.platform, 10240 * MIB);
    }
  });
});

describe("保管する PDF の合計の上限（PDF_STORAGE_PERCENT）", () => {
  /** 今ある PDF の確保の合計 */
  const reservedPdfBytes = async () =>
    (
      await testDb
        .prepare(
          "SELECT coalesce(sum(bytes), 0) AS total FROM content_sizes WHERE key >= 'pdf/' AND key < 'pdf0'",
        )
        .all<{ total: number }>()
    ).results[0]?.total ?? 0;

  it.each([
    ["ちょうど上限に収まる", 0, true],
    ["1 バイト超える", 1, false],
  ])("PDF の合計が保存容量の上限の割合に%sなら、%s", async (_, over, stored) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await setUp();
    // 合計の上限（保存容量の上限の 1%）を、今の PDF の合計（ほかのテストの分を含む）より十分大きく作る
    const existing = await reservedPdfBytes();
    const limitBytes = Math.ceil(((existing + 4 * MIB) * 100) / MIB) * MIB;
    const platform = withStorageLimitBytes(
      { ...t.platform, configValues: { ...t.platform.configValues, pdfStoragePercent: 1 } },
      limitBytes,
    );
    const room = pdfTotalLimitBytes(platform) - existing;
    // 空きを、この PDF の大きさ（＋over）だけ残すように、ほかの PDF の確保を足す（片付けまで数える）
    const filler = room - t.bytes.length + over;
    expect(filler).toBeGreaterThanOrEqual(0);
    await testDb
      .prepare("INSERT INTO content_sizes (key, bytes) VALUES (?, ?)")
      .bind(`pdf/filler${crypto.randomUUID().replaceAll("-", "")}`, filler)
      .run();
    try {
      await extractJob(t, platform);
      expect((await getArticlePdfKey(t.platform.db, t.article.id)) !== undefined).toBe(stored);
      if (!stored) {
        expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({
          status: "failed",
        });
      }
    } finally {
      await testDb.exec("DELETE FROM content_sizes WHERE key LIKE 'pdf/filler%'");
    }
  });
});

describe("フィードごとに PDF を読みにいく試みの上限（PDF_FETCHES_PER_FEED_PER_DAY_COUNT）", () => {
  /** PDF の応答。本文を読み始めた回数を数える。fail なら、本文を読み始めたところで失敗させる */
  function countingPdf(options: { fail?: () => boolean } = {}) {
    const counter = { bodyReads: 0 };
    const respond: Respond = () => {
      const fail = options.fail?.() ?? false;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            counter.bodyReads++;
            if (fail) {
              controller.error(new Error("connection reset"));
              return;
            }
            controller.enqueue(pdfBytes());
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { headers: { "content-type": "application/pdf" } });
    };
    return { counter, respond };
  }

  const attemptsOf = async (feedId: string) =>
    (
      await testDb
        .prepare("SELECT count(*) AS n FROM pdf_fetch_attempts WHERE feed_id = ?")
        .bind(feedId)
        .all<{ n: number }>()
    ).results[0]?.n ?? 0;

  it("1 つのフィードが 24 時間に読みにいけるのは 20 回までで、21 回目は本文を読まずにリンクだけにする", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const pdf = countingPdf();
    const t = await setUp({ count: 21, pdf: pdf.respond });
    expect(t.platform.configValues.pdfFetchesPerFeedPerDayCount).toBe(20);
    for (const article of t.feedArticles) {
      await runJob(t.platform, { type: "extract-page", articleId: article.id });
    }
    const stored = await Promise.all(
      t.feedArticles.map((article) => getArticlePdfKey(t.platform.db, article.id)),
    );
    // 20 回目（数が 19 のとき）までは読んで保管し、21 回目は応答のヘッダーまでで、本文を読まない
    expect(stored.slice(0, 20).every((key) => key !== undefined)).toBe(true);
    expect(stored[20]).toBeUndefined();
    expect(t.allPdfFetches()).toHaveLength(21);
    expect(pdf.counter.bodyReads).toBe(20);
    expect(await attemptsOf(t.article.feedId)).toBe(20);
    const last = t.feedArticles[20]?.id ?? "";
    expect(await getPageContent(t.platform.db, last)).toMatchObject({ status: "failed" });
  });

  it("確保した回は、本文を読み終えられなかったときも数える", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    // 最初の 2 回は、本文の途中で切れる
    const pdf = countingPdf({ fail: () => ++calls <= 2 });
    const t = await setUp({
      count: 3,
      pdf: pdf.respond,
      configValues: { pdfFetchesPerFeedPerDayCount: 2 },
    });
    for (const article of t.feedArticles) {
      await runJob(t.platform, { type: "extract-page", articleId: article.id });
    }
    // 2 回とも保管できなかったが数え、3 回目は本文を読まない
    expect(await attemptsOf(t.article.feedId)).toBe(2);
    expect(pdf.counter.bodyReads).toBe(2);
    for (const article of t.feedArticles) {
      expect(await getArticlePdfKey(t.platform.db, article.id)).toBeUndefined();
    }
  });

  it.each([
    ["24 時間より前の試みは数えない", 24 * 60 * 60 * 1000 + 1000, true],
    ["24 時間に入る試みは数える", 24 * 60 * 60 * 1000 - 60_000, false],
  ])("%s", async (_, ageMs, stored) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await setUp({ configValues: { pdfFetchesPerFeedPerDayCount: 1 } });
    // 時刻は DB の時計で数える
    await testDb
      .prepare(
        "INSERT INTO pdf_fetch_attempts (id, feed_id, attempted_at) VALUES (?, ?, cast(unixepoch('subsec') * 1000 as integer) - ?)",
      )
      .bind(crypto.randomUUID(), t.article.feedId, ageMs)
      .run();
    await extractJob(t);
    expect((await getArticlePdfKey(t.platform.db, t.article.id)) !== undefined).toBe(stored);
  });

  it("開いたときの抜き取りが PDF と分かってやめた回は数えない", async () => {
    const t = await setUp({ queue: true, configValues: { pdfFetchesPerFeedPerDayCount: 1 } });
    const res = await requestApp(t.platform, t.contentPath, { token: t.user.token });
    expect(res.status).toBe(404);
    expect(await attemptsOf(t.article.feedId)).toBe(0);
    await t.runExtractJobs();
    await expectStoredOnce(t);
    expect(await attemptsOf(t.article.feedId)).toBe(1);
  });

  it("同じフィードの PDF を扱う仕事が並んでも、確かめてから確保するまでに上限を越えない", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const pdf = countingPdf();
    const t = await setUp({
      count: 3,
      pdf: pdf.respond,
      configValues: { pdfFetchesPerFeedPerDayCount: 1 },
    });
    await Promise.all(
      t.feedArticles.map((article) =>
        runJob(t.platform, { type: "extract-page", articleId: article.id }),
      ),
    );
    expect(await attemptsOf(t.article.feedId)).toBe(1);
    expect(pdf.counter.bodyReads).toBe(1);
  });

  it("同じ記事の PDF を読みにいった回は、仕事ごとに数える", async () => {
    const t = await setUp({ queue: true });
    // 取り込んだときの仕事が、PDF の本文の途中で切れる（確保した回は数える）
    t.setRespond(() => {
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            controller.error(new Error("connection reset"));
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { headers: { "content-type": "application/pdf" } });
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await extractJob(t);
    expect(await attemptsOf(t.article.feedId)).toBe(1);
    // 1 日たって開くと、開いたときの仕事がもう一度読みにいき、もう 1 回数える
    t.setRespond(() => new Response(t.bytes, { headers: { "content-type": "application/pdf" } }));
    t.advance(FIXED_VALUES.pageContentRetryDays.value * 24 * 60 * 60 * 1000 + 60_000);
    await requestApp(t.platform, t.contentPath, { token: t.user.token });
    await t.runExtractJobs();
    await expectStoredOnce(t);
    expect(await attemptsOf(t.article.feedId)).toBe(2);
  });

  it("消しきれないほど古い試みの記録があれば、片付けは続きの仕事を積み、続きの仕事が消す", async () => {
    const t = await setUp();
    const platform = {
      ...t.platform,
      configValues: { ...t.platform.configValues, cleanUpRowsPerStatementCount: 100 },
    };
    const feedId = `feed-${crypto.randomUUID()}`;
    // 1 回で消せる 400 行（4 回 × 100 行）を超える古い記録
    await testDb
      .prepare(
        "INSERT INTO pdf_fetch_attempts (id, feed_id, attempted_at) SELECT lower(hex(randomblob(16))), ?, cast(unixepoch('subsec') * 1000 as integer) - 90000000 FROM json_each(?)",
      )
      .bind(feedId, JSON.stringify(Array.from({ length: 450 }, (_, i) => i)))
      .run();
    t.enqueued.length = 0;
    expect((await runCleanUp(platform)).pdfFetchAttempts).toBe(400);
    expect(t.enqueued).toContainEqual({ type: "clean-up-pdf-fetch-attempts" });
    // 続きの仕事は、残りを消して満杯にならなければ、もう積まない
    t.enqueued.length = 0;
    await runJob(platform, { type: "clean-up-pdf-fetch-attempts" });
    expect(await attemptsOf(feedId)).toBe(0);
    expect(t.enqueued).toEqual([]);
  });

  it("1 日 1 回の片付けが、24 時間より古い試みの記録を消す", async () => {
    const t = await setUp();
    await extractJob(t);
    expect(await attemptsOf(t.article.feedId)).toBe(1);
    const old = crypto.randomUUID();
    await testDb
      .prepare(
        "INSERT INTO pdf_fetch_attempts (id, feed_id, attempted_at) VALUES (?, ?, cast(unixepoch('subsec') * 1000 as integer) - ?)",
      )
      .bind(old, t.article.feedId, 24 * 60 * 60 * 1000 + 60_000)
      .run();
    expect((await runCleanUp(t.platform)).pdfFetchAttempts).toBeGreaterThanOrEqual(1);
    expect(
      (await testDb.prepare("SELECT id FROM pdf_fetch_attempts WHERE id = ?").bind(old).all())
        .results,
    ).toEqual([]);
    expect(await attemptsOf(t.article.feedId)).toBe(1);
  });
});

describe("PDF を配る応答の同時の数と期限（決定の 29）", () => {
  /** PDF を保管し、置き場のファイルを開いた回数と閉じた回数を数える。failOpen なら、開くときに 1 回だけ失敗させる */
  async function storedPdf() {
    const opens = { count: 0, closed: 0, failOpen: false };
    const t = await setUp({
      content: (store) => ({
        ...store,
        async openBytes(key) {
          opens.count++;
          if (opens.failOpen) {
            opens.failOpen = false;
            throw new Error("EMFILE: too many open files");
          }
          const opened = await store.openBytes(key);
          if (opened === null) return null;
          const reader = opened.body.getReader();
          const body = new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                const { done, value } = await reader.read();
                if (done) {
                  opens.closed++;
                  controller.close();
                } else controller.enqueue(value);
              },
              async cancel(reason) {
                opens.closed++;
                await reader.cancel(reason);
              },
            },
            { highWaterMark: 0 },
          );
          return { body, size: opened.size };
        },
      }),
    });
    await extractJob(t);
    await expectStoredOnce(t);
    /** 受信箱に記事のある利用者を足す */
    const addReader = async () => {
      const user = await createUser();
      await addToInbox(t.platform, [
        {
          articleId: t.article.id,
          feedId: t.article.feedId,
          publishedAt: new Date(),
          receivedAt: new Date(),
          userId: user.id,
        },
      ]);
      return user;
    };
    const open = (token: string) => requestApp(t.platform, t.pdfPath, { token });
    return { t, opens, addReader, open };
  }

  it("同じ利用者は 4 本ちょうどまで送り、5 本目はファイルを開かずに 429 と Retry-After を返す。切断すると枠が戻る", async () => {
    const { t, opens, open } = await storedPdf();
    const held: Response[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await open(t.user.token);
      expect(res.status).toBe(200);
      held.push(res);
    }
    expect(opens.count).toBe(4);
    const fifth = await open(t.user.token);
    expect(fifth.status).toBe(429);
    expect(fifth.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(await fifth.json()).toMatchObject({ error: { code: "too_many_pdf_responses" } });
    expect(opens.count).toBe(4);

    // 相手が切断すると枠が戻る
    await held[0]?.body?.cancel();
    const again = await open(t.user.token);
    expect(again.status).toBe(200);
    // 送り終えても枠が戻る
    expect(new Uint8Array(await again.arrayBuffer())).toEqual(t.bytes);
    const more = await open(t.user.token);
    expect(more.status).toBe(200);
    for (const res of [...held.slice(1), more]) await res.body?.cancel();
  });

  it("全体では 32 本ちょうどまで送り、33 本目はほかの利用者でも 429 にする", async () => {
    const { opens, addReader, open } = await storedPdf();
    const held: Response[] = [];
    for (let u = 0; u < 8; u++) {
      const user = await addReader();
      for (let i = 0; i < 4; i++) {
        const res = await open(user.token);
        expect(res.status).toBe(200);
        held.push(res);
      }
    }
    expect(held).toHaveLength(32);
    const other = await addReader();
    const over = await open(other.token);
    expect(over.status).toBe(429);
    expect(opens.count).toBe(32);
    // 1 本切断すれば、ほかの利用者も送れる
    await held[0]?.body?.cancel();
    const ok = await open(other.token);
    expect(ok.status).toBe(200);
    for (const res of [...held.slice(1), ok]) await res.body?.cancel();
  });

  it("送り始めてから 5 分で送り終わらなければ打ち切り、ファイルを閉じて枠を返す", async () => {
    const { t, opens, open } = await storedPdf();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const held: Response[] = [];
      for (let i = 0; i < 4; i++) held.push(await open(t.user.token));
      expect((await open(t.user.token)).status).toBe(429);
      // 期限の手前では打ち切らない
      vi.advanceTimersByTime(FIXED_VALUES.pdfResponseMinutes.value * 60 * 1000 - 1);
      expect((await open(t.user.token)).status).toBe(429);
      // 期限で打ち切ると（4 本とも同じ時刻に送り始めた）、ファイルを閉じ、読もうとしても失敗し、枠が戻る
      vi.advanceTimersByTime(1);
      for (const res of held) await expect(res.arrayBuffer()).rejects.toThrow();
      expect(opens.closed).toBe(4);
      const next = await open(t.user.token);
      expect(next.status).toBe(200);
      await next.body?.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ファイルを開く前に終わったとき（PDF がない、受信箱にない）は、枠を取らない・返す", async () => {
    const { t, opens, open } = await storedPdf();
    const other = await createUser();
    for (let i = 0; i < 5; i++) {
      expect((await open(other.token)).status).toBe(404);
    }
    expect(opens.count).toBe(0);
    // 置き場にファイルがない（片付けられた）ときは、開いてみて 404 にし、枠を返す
    const key = (await getArticlePdfKey(t.platform.db, t.article.id)) ?? "";
    await t.platform.content.delete([key]);
    for (let i = 0; i < 5; i++) {
      expect((await open(t.user.token)).status).toBe(404);
    }
    expect(opens.count).toBe(5);
  });

  it("HEAD は本文を送らず、GET と同じヘッダーを返し、開いたファイルをすぐ閉じて枠を返す", async () => {
    const { t, opens } = await storedPdf();
    const get = await requestApp(t.platform, t.pdfPath, { token: t.user.token });
    expect(get.status).toBe(200);
    await get.body?.cancel();
    for (let i = 0; i < 5; i++) {
      const res = await requestApp(t.platform, t.pdfPath, { token: t.user.token, method: "HEAD" });
      expect(res.status).toBe(200);
      expect(Object.fromEntries(res.headers)).toEqual(Object.fromEntries(get.headers));
    }
    expect(opens.closed).toBe(opens.count);
    const after = await requestApp(t.platform, t.pdfPath, { token: t.user.token });
    expect(after.status).toBe(200);
    await after.body?.cancel();
  });

  it("応答を書き始める前に相手が切断しても（要求の中断の合図）、ファイルを閉じて枠を返す", async () => {
    const { t, opens } = await storedPdf();
    // 中断済みの要求（ハンドラーが応答を返す前に切断した）
    for (let i = 0; i < 4; i++) {
      const controller = new AbortController();
      controller.abort();
      const res = await requestApp(t.platform, t.pdfPath, {
        token: t.user.token,
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
    }
    // 応答を受けたあと、本文を読む前に中断した要求
    const held: AbortController[] = [];
    for (let i = 0; i < 4; i++) {
      const controller = new AbortController();
      const res = await requestApp(t.platform, t.pdfPath, {
        token: t.user.token,
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      held.push(controller);
    }
    expect((await requestApp(t.platform, t.pdfPath, { token: t.user.token })).status).toBe(429);
    for (const controller of held) controller.abort();
    expect(opens.closed).toBe(8);
    const next = await requestApp(t.platform, t.pdfPath, { token: t.user.token });
    expect(next.status).toBe(200);
    await next.body?.cancel();
  });

  it("置き場のファイルを開けなければ（例外）、枠を返してからエラーにする", async () => {
    const { t, opens, open } = await storedPdf();
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < 4; i++) {
      opens.failOpen = true;
      expect((await open(t.user.token)).status).toBe(500);
    }
    const res = await open(t.user.token);
    expect(res.status).toBe(200);
    await res.body?.cancel();
  });
});

describe("保管した PDF から文字を抜き、全文にする（決定の 31）", () => {
  const realPdfText = () => createPdfTextExtractor({ command: PDF_TEXT_EXECUTABLE });
  const detector = createLanguageDetector(loadNativeModule(NATIVE_MODULE));

  /** 積まれた仕事のうち、type のものを順に（続きも含めて）動かす */
  async function runEnqueued(t: Setup, type: Job["type"]) {
    for (let job = t.enqueued.find((j) => j.type === type); job; ) {
      t.enqueued.splice(t.enqueued.indexOf(job), 1);
      await runJob(t.platform, job);
      job = t.enqueued.find((j) => j.type === type);
    }
  }

  async function searchByMcp(t: Setup, keyword: string) {
    const { token } = await createAccessToken(t.platform.db, {
      userId: t.user.id,
      name: "search test",
      now: new Date(),
      purpose: "mcp",
      scopes: ["read"],
    });
    const client = new Client({ name: "search test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("https://sendo.example.com/mcp"), {
        fetch: async (input, init) =>
          createApp(t.platform).request(input instanceof Request ? input : String(input), init),
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const result = await client.callTool({ name: "search_articles", arguments: { keyword } });
    await client.close();
    return (result.structuredContent as { articles: { id: string }[] }).articles.map((a) => a.id);
  }

  /** PDF の文字を抜く処理の差し替え。決めた HTML を返す */
  const fixedPdfText = (html: string): PdfTextExtractor => ({
    async extract() {
      return { status: "ok", html, title: "" };
    },
  });

  const content = async (t: Setup) => {
    const res = await requestApp(t.platform, t.contentPath, { token: t.user.token });
    expect(res.status).toBe(200);
    return (await res.json()) as { html: string; hasPdf?: boolean };
  };

  it("日本語の IR の資料の形の PDF から抜いた文字が全文になり、HTML の全文と同じ仕事が走って、search_articles で見つかる", async () => {
    const analysis = fakeArticleAnalysis();
    const t = await setUp({
      bytes: irPdf(),
      pdfText: realPdfText(),
      languageDetection: detector,
      articleAnalysis: analysis,
    });
    // 訳す設定のあるデプロイ（訳すかを決める仕事は、API キーがあるときだけ積む）。Claude API は呼ばない
    t.platform.translator = createClaudeTranslator({
      ...(readTranslationConfig(
        { ANTHROPIC_API_KEY: "sk-test-secret" },
        defaultConfigValues().translationLongThresholdChars,
      ) as TranslationConfig),
      fetch: async () => new Response(null, { status: 503 }),
      now: () => new Date(),
    });
    t.enqueued.length = 0;
    await extractJob(t);

    // 抜いた文字が全文（ページの本文）になり、全文の API は本文と PDF があることを返す
    const row = await getPageContent(t.platform.db, t.article.id);
    expect(row).toMatchObject({ status: "extracted" });
    expect(row?.html).toContain(IR_PDF_WORD);
    expect(row?.html).toMatch(/^<p>2026年12月3日伊藤忠商事株式会社<\/p>.*<hr>/);
    expect(await content(t)).toEqual({ html: row?.html, source: "page", hasPdf: true });

    // HTML の全文を抜いたときと同じ仕事を積む（docs/decisions/jobs.md の 13）
    expect(t.enqueued.map((job) => job.type).sort()).toEqual([
      "analyze-articles",
      "detect-article-languages",
      "index-article-search",
    ]);
    // 言語の判定は、抜いた全文を page として判定し、訳すかを決める仕事を積む
    await runEnqueued(t, "detect-article-languages");
    expect(
      (
        await testDb
          .prepare(
            "SELECT language FROM article_languages WHERE article_id = ? AND source = 'page'",
          )
          .bind(t.article.id)
          .all()
      ).results,
    ).toEqual([{ language: "ja" }]);
    expect(t.enqueued).toContainEqual(
      expect.objectContaining({ type: "decide-translations", articleIds: [t.article.id] }),
    );
    // 解析は、抜いた全文を使う
    await runEnqueued(t, "analyze-articles");
    expect(JSON.stringify(analysis.analyze.mock.calls)).toContain(IR_PDF_WORD);
    // 検索の索引に入り、MCP の search_articles で見つかる
    await runEnqueued(t, "index-article-search");
    expect(await searchByMcp(t, IR_PDF_WORD)).toEqual([t.article.id]);
  });

  it("文字のない PDF（画像だけ）は、PDF を配ったまま、全文は抜けなかったと記録する", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bytes = imageOnlyPdf();
    const t = await setUp({ bytes, pdfText: realPdfText() });
    await extractJob(t);
    expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({ status: "failed" });
    expect(await content(t)).toEqual({ html: "", source: "page", hasPdf: true });
    const pdf = await requestApp(t.platform, t.pdfPath, { token: t.user.token });
    expect(new Uint8Array(await pdf.arrayBuffer())).toEqual(bytes);
  });

  it.each([
    ["伸ばすと子のプロセスの上限を超える", objectStreamBomb],
    ["xref の /W に大きな値を書いた", async () => hugeXrefWidthPdf()],
  ])(
    "%s PDF でも、sendo のプロセスは落ちず、抜けなかったと記録して PDF を配る",
    async (_, make) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const bytes = await make();
      const t = await setUp({ bytes, pdfText: realPdfText() });
      await extractJob(t);
      expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({ status: "failed" });
      expect(await content(t)).toEqual({ html: "", source: "page", hasPdf: true });
      expect(rustWorkArea.inUse).toBe(0);
      // 仕事としてはやり直さない（抜けなかった記録があれば、取り込んだときの仕事は何もしない）
      await extractJob(t);
      expect(t.pdfFetches()).toHaveLength(1);
    },
  );

  timingTest(
    "抜くのに時間のかかる PDF は、子のプロセスを止めて抜けなかったと記録し、仕事は止まらない。作業の領域は子が終わってから返す",
    async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const slow = createPdfTextExtractor({
        command: "/bin/sh",
        prefixArgs: ["-c", "exec sleep 30", "sh"],
        killMs: 300,
      });
      let heldWhileRunning = false;
      const t = await setUp({
        bytes: irPdf(),
        pdfText: {
          async extract(bytes) {
            heldWhileRunning = rustWorkArea.inUse === 1;
            return slow.extract(bytes);
          },
        },
      });
      const started = Date.now();
      await extractJob(t);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(heldWhileRunning).toBe(true);
      expect(rustWorkArea.inUse).toBe(0);
      expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({ status: "failed" });
      expect(JSON.stringify(warn.mock.calls)).toContain("killed after the time limit");
    },
  );

  it("子のプロセスを起こせなければ、抜けなかったとは記録せず、仕事をやり直す。やり直しは取りにいかずに保管した PDF から抜く", async () => {
    const t = await setUp({
      bytes: irPdf(),
      pdfText: createPdfTextExtractor({ command: "/nonexistent/sendo-pdf-text" }),
    });
    await expect(extractJob(t)).rejects.toBeInstanceOf(PdfTextUnavailableError);
    expect(rustWorkArea.inUse).toBe(0);
    expect(await getPageContent(t.platform.db, t.article.id)).toBeUndefined();
    await expectStoredOnce(t);

    await extractJob(t, { ...t.platform, pdfText: realPdfText() });
    expect(t.pdfFetches()).toHaveLength(1);
    expect((await getPageContent(t.platform.db, t.article.id))?.html).toContain(IR_PDF_WORD);
  });

  it("抜けなかった記録から 1 日たって開くと、開いたときの仕事が、取りにいかずに保管した PDF から抜き直す", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let pdfText: PdfTextExtractor = {
      async extract() {
        return { status: "failed", reason: "killed" };
      },
    };
    const t = await setUp({
      queue: true,
      bytes: irPdf(),
      pdfText: { extract: (bytes) => pdfText.extract(bytes) },
    });
    await t.runExtractJobs();
    expect(await getPageContent(t.platform.db, t.article.id)).toMatchObject({ status: "failed" });

    pdfText = realPdfText();
    t.advance(FIXED_VALUES.pageContentRetryDays.value * 24 * 60 * 60 * 1000 + 60_000);
    // 開いたときは抜かず、抜く仕事を積むだけ（決定の 14）
    expect(await content(t)).toEqual({ html: "", source: "page", hasPdf: true });
    await t.runExtractJobs();
    expect(t.pdfFetches()).toHaveLength(1);
    expect((await content(t)).html).toContain(IR_PDF_WORD);
  });

  it("抜いた全文は、保存する前と返すときにサニタイズする", async () => {
    const text = "決算の説明".repeat(30);
    const t = await setUp({
      pdfText: fixedPdfText(
        `<p onclick="alert(1)">${text}</p><script>alert(1)</script><hr><p><a href="javascript:alert(1)">リンク</a></p>`,
      ),
    });
    await extractJob(t);
    const { html } = await content(t);
    expect(html).toContain(text);
    expect(html).not.toMatch(/script|onclick|javascript:/);
    expect((await getPageContent(t.platform.db, t.article.id))?.html).not.toMatch(
      /script|onclick|javascript:/,
    );
  });

  it("サニタイズしたあとの全文が 256KB ちょうどなら残し、超えるならページの切れ目まで戻す", async () => {
    // `<p>` と `</p>` の 7 バイトと、区切りの `<hr>` の 4 バイトを除いて、2 ページでちょうど 262,144 バイト
    const first = `<p>${"あ".repeat(40000)}</p>`;
    const second = `<p>${"a".repeat(262144 - new TextEncoder().encode(first).byteLength - 4 - 7)}</p>`;
    const exact = await setUp({ pdfText: fixedPdfText(`${first}<hr>${second}`) });
    await extractJob(exact);
    const kept = (await getPageContent(exact.platform.db, exact.article.id))?.html ?? "";
    expect(new TextEncoder().encode(kept).byteLength).toBe(262144);

    const over = await setUp({ pdfText: fixedPdfText(`${first}<hr><p>a${second.slice(3)}`) });
    await extractJob(over);
    expect((await getPageContent(over.platform.db, over.article.id))?.html).toBe(first);
  });

  it("抜いた文字が 100 文字に満たなければ、抜けなかったと記録する（ちょうど 100 文字なら全文にする）", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const short = await setUp({ pdfText: fixedPdfText(`<p>${"あ".repeat(99)}</p>`) });
    await extractJob(short);
    expect(await getPageContent(short.platform.db, short.article.id)).toMatchObject({
      status: "failed",
    });
    const exact = await setUp({ pdfText: fixedPdfText(`<p>${"あ".repeat(100)}</p>`) });
    await extractJob(exact);
    expect(await getPageContent(exact.platform.db, exact.article.id)).toMatchObject({
      status: "extracted",
    });
  });
});
