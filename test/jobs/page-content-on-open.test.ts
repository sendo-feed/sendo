import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { getPageContent } from "../../src/db/page-contents";
import { type Article, articles } from "../../src/db/schema";
import { runJob } from "../../src/jobs";
import { runFetchFeed } from "../../src/jobs/fetch-feed";
import type { PageContentExtractor } from "../../src/platform";
import { FIXED_VALUES } from "../../src/platform/config-values";
import { createSqliteJobQueue } from "../../src/platform/node/job-queue";
import {
  addToInbox,
  createTestPlatform,
  createUser,
  fakeFetch,
  requestApp,
  subscribeFeed,
  unusedReadArticlePage,
} from "../helpers";

/*
 * 読者が開いたときの全文の抜き取りの同時の数（docs/decisions/long-responses.md の 4、content.md の 10、14）。そのリクエストの
 * 中で抜くのは全体で同時に 1 つまでにし、埋まっていれば、開いたときの印の付いた抜く仕事を積む（利用者ごとに、まだ
 * 終わっていないものを 8 件まで）。ジョブの表は本物（SQLite）を使う
 */

const ARTICLE_TEXT = "抜いた本文には、記事の内容が段落ごとに書かれています。".repeat(6);
const LIMIT = FIXED_VALUES.pageContentOnOpenJobsPerUserCount.value;

/** 記事を count 件持つフィードを、利用者 2 人が購読している。最初の記事を抜く処理は、hold を解くまで止まる */
async function setUp(count: number, options: { pdf?: readonly number[] } = {}) {
  const owner = await createUser();
  const links = Array.from({ length: count }, () => `https://${crypto.randomUUID()}.example.com/p`);
  const feedXml = `<rss version="2.0"><channel><title>Blog</title><link>https://blog.example/</link>${links
    .map((link, i) => `<item><title>記事 ${i}</title><link>${link}</link><guid>${i}</guid></item>`)
    .join("")}</channel></rss>`;
  const fetched = fakeFetch((url) => {
    if (url.pathname === "/robots.txt") return new Response("", { status: 404 });
    if (options.pdf?.some((i) => links[i] === url.href)) {
      return new Response("%PDF-1.7\n", { headers: { "content-type": "application/pdf" } });
    }
    if (links.includes(url.href)) {
      return new Response("<html><body><p>本文</p></body></html>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    return new Response(feedXml);
  });
  /** 抜くのを止めておく記事のページと、止めを解く関数 */
  const holds = new Map<string, Promise<void>>();
  const extracting: string[] = [];
  const extractor: PageContentExtractor = {
    async extract({ url }) {
      extracting.push(url);
      await holds.get(url);
      return { title: "記事", html: `<p>${ARTICLE_TEXT}</p>`, textLength: ARTICLE_TEXT.length };
    },
    readArticlePage: unusedReadArticlePage,
  };
  const jobs = createSqliteJobQueue(createTestPlatform().platform.db);
  const { platform } = createTestPlatform({ fetch: fetched.fetch, pageContent: extractor, jobs });
  const feed = await subscribeFeed(platform, { userId: owner.id });
  await runFetchFeed(platform, feed.id);
  const rows = await platform.db.select().from(articles).where(eq(articles.feedId, feed.id));
  const feedArticles = links.map((link) => rows.find((row) => row.url === link) as Article);
  const reader = async () => {
    const user = await createUser();
    await addToInbox(
      platform,
      feedArticles.map((article) => ({
        articleId: article.id,
        feedId: feed.id,
        publishedAt: new Date(),
        receivedAt: new Date(),
        userId: user.id,
      })),
    );
    return user;
  };
  const open = (token: string, article: Article | undefined) =>
    requestApp(platform, `/api/v1/articles/${article?.id}/content?source=page`, { token });
  /** 開いたときに積んだ抜く仕事（記事の ID と積んだ利用者） */
  const interactiveJobs = async () =>
    (
      await platform.db.all<{ job: string }>(
        sql`select job from job_queue where slot like 'extract-page:%' order by job`,
      )
    ).map((row) => JSON.parse(row.job) as { articleId: string; userId?: string });
  const pageFetches = (article: Article | undefined) =>
    fetched.calls.filter((call) => call.url === article?.url).length;
  const runExtractJobs = async () => {
    for (let round = 0; round < 20; round++) {
      const ran = await jobs.runDue(
        // 開いたときに積んだ抜く仕事だけを動かす（取り込んだときに積んだ仕事は、動かさずに終える）
        (job) =>
          job.type === "extract-page" && job.interactive
            ? runJob(platform, job)
            : Promise.resolve(),
        50,
      );
      if (ran === 0) return;
    }
  };
  /**
   * 利用者が記事を開き、そのリクエストの中で抜き始めたところで止める（開いたときの抜き取りの枠を埋める）。戻した関数で
   * 止めを解き、応答を返す
   */
  const holdOpening = async (token: string, article: Article | undefined) => {
    let release!: () => void;
    holds.set(
      article?.url ?? "",
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const opening = open(token, article);
    while (!extracting.includes(article?.url ?? "")) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return async () => {
      release();
      holds.delete(article?.url ?? "");
      return opening;
    };
  };
  return {
    platform,
    feedArticles,
    reader,
    open,
    interactiveJobs,
    pageFetches,
    runExtractJobs,
    holdOpening,
  };
}

describe("開いたときの全文の抜き取りは、全体で同時に 1 つ", () => {
  it("抜いている間に別の記事を開くと、取りにいかずに 404 を返し、開いた利用者の印を付けた抜く仕事を積む", async () => {
    const t = await setUp(2);
    const [a, b] = [await t.reader(), await t.reader()];
    const first = await t.holdOpening(a.token, t.feedArticles[0]);

    const busy = await t.open(b.token, t.feedArticles[1]);
    expect(busy.status).toBe(404);
    expect(await busy.json()).toMatchObject({ error: { code: "page_content_unavailable" } });
    expect(t.pageFetches(t.feedArticles[1])).toBe(0);
    // 抜けなかったとは記録しない
    expect(await getPageContent(t.platform.db, t.feedArticles[1]?.id ?? "")).toBeUndefined();
    expect(await t.interactiveJobs()).toEqual([
      { type: "extract-page", articleId: t.feedArticles[1]?.id, interactive: true, userId: b.id },
    ]);

    expect((await first()).status).toBe(200);
    // 積んだ仕事が終わるまでは、開き直しても取りにいかない（content.md の 14）
    expect((await t.open(b.token, t.feedArticles[1])).status).toBe(404);
    expect(t.pageFetches(t.feedArticles[1])).toBe(0);
    await t.runExtractJobs();
    expect((await t.open(b.token, t.feedArticles[1])).status).toBe(200);
  });

  it("同じ記事をほかの読者が抜いている最中なら、枠を取らずにその結果を待ち、仕事を積まない", async () => {
    const t = await setUp(1);
    const [a, b] = [await t.reader(), await t.reader()];
    const first = await t.holdOpening(a.token, t.feedArticles[0]);
    const second = t.open(b.token, t.feedArticles[0]);

    expect((await first()).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(t.pageFetches(t.feedArticles[0])).toBe(1);
    expect(await t.interactiveJobs()).toEqual([]);
  });

  it("抜き終えたら（抜けなかったときも）枠を返し、次に開いた記事はそのリクエストの中で抜く", async () => {
    const t = await setUp(3);
    const a = await t.reader();
    const first = await t.holdOpening(a.token, t.feedArticles[0]);
    expect((await first()).status).toBe(200);
    expect((await t.open(a.token, t.feedArticles[1])).status).toBe(200);
    expect(t.pageFetches(t.feedArticles[1])).toBe(1);
    expect(await t.interactiveJobs()).toEqual([]);
  });
});

describe("開いたときに積む抜く仕事は、利用者ごとにまだ終わっていないものを 8 件まで", () => {
  it("8 件ちょうどまで積み、9 件目は積まずに 404 を返す。ほかの利用者は積める。仕事が終われば、また積める", async () => {
    const t = await setUp(LIMIT + 4);
    const [holder, a, other] = [await t.reader(), await t.reader(), await t.reader()];
    // ほかの読者が抜いていて、枠が埋まっている
    const holding = await t.holdOpening(holder.token, t.feedArticles[0]);

    for (let i = 1; i <= LIMIT + 1; i++) {
      const res = await t.open(a.token, t.feedArticles[i]);
      expect(res.status).toBe(404);
    }
    const mine = (await t.interactiveJobs()).filter((job) => job.userId === a.id);
    expect(mine).toHaveLength(LIMIT);
    // 9 件目の記事には仕事がない
    const ninth = t.feedArticles[LIMIT + 1]?.id;
    expect(mine.some((job) => job.articleId === ninth)).toBe(false);
    // ほかの利用者は、自分の数で積める
    expect((await t.open(other.token, t.feedArticles[LIMIT + 1])).status).toBe(404);
    expect((await t.interactiveJobs()).filter((job) => job.userId === other.id)).toHaveLength(1);

    // 仕事が終われば、また積める
    expect((await holding()).status).toBe(200);
    await t.runExtractJobs();
    expect((await t.interactiveJobs()).filter((job) => job.userId === a.id)).toEqual([]);
    const again = await t.holdOpening(holder.token, t.feedArticles[LIMIT + 3]);
    expect((await t.open(a.token, t.feedArticles[LIMIT + 2])).status).toBe(404);
    expect((await t.interactiveJobs()).filter((job) => job.userId === a.id)).toHaveLength(1);
    expect((await again()).status).toBe(200);
  });
});

describe("取りにいった応答が PDF だったときに積む仕事も、利用者ごとの 8 件に数える", () => {
  it("8 件あれば積まず、ほかの利用者は積める。積んだ仕事には開いた利用者を持たせる", async () => {
    const pdf = LIMIT + 1;
    const t = await setUp(LIMIT + 2, { pdf: [pdf] });
    const [holder, a, other] = [await t.reader(), await t.reader(), await t.reader()];
    // 枠を埋めて、a の開いたときの仕事を 8 件積む
    const holding = await t.holdOpening(holder.token, t.feedArticles[0]);
    for (let i = 1; i <= LIMIT; i++) await t.open(a.token, t.feedArticles[i]);
    expect((await holding()).status).toBe(200);
    expect((await t.interactiveJobs()).filter((job) => job.userId === a.id)).toHaveLength(LIMIT);

    // 枠は空いている。取りにいくと PDF だった
    expect((await t.open(a.token, t.feedArticles[pdf])).status).toBe(404);
    expect(t.pageFetches(t.feedArticles[pdf])).toBe(1);
    expect((await t.interactiveJobs()).filter((job) => job.userId === a.id)).toHaveLength(LIMIT);
    expect(
      (await t.interactiveJobs()).some((job) => job.articleId === t.feedArticles[pdf]?.id),
    ).toBe(false);

    expect((await t.open(other.token, t.feedArticles[pdf])).status).toBe(404);
    expect(
      (await t.interactiveJobs()).filter((job) => job.articleId === t.feedArticles[pdf]?.id),
    ).toEqual([
      {
        type: "extract-page",
        articleId: t.feedArticles[pdf]?.id,
        interactive: true,
        userId: other.id,
      },
    ]);
  });
});
