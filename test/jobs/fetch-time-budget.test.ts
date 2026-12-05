import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { articles, jobQueue } from "../../src/db/schema";
import {
  FETCH_SOURCE_BUDGET_MS,
  FETCH_SOURCE_WINDOW_MS,
  FetchTimeBudget,
} from "../../src/fetcher/fetch-time-budget";
import { runJob } from "../../src/jobs";
import type { Job } from "../../src/jobs/job";
import type { PageContentExtractor } from "../../src/platform";
import { createSqliteJobQueue } from "../../src/platform/node/job-queue";
import { testDb } from "../db";
import {
  createTestPlatform,
  fakeFetch,
  requestApp,
  subscribeFeed,
  uniqueUrl,
  unusedReadArticlePage,
} from "../helpers";

/*
 * 外への取得の時間の予算と、使い切ったもとの仕事の後回し（docs/decisions/fetch.md の 3、4）。
 * 本番と同じく、フィードの取得の仕事（runJob）が記事を取り込んで積んだ抜く仕事を、ジョブの表から取り出して runJob で
 * 動かす。相手の応答を待った時間は、取得の間に時計を進める fetch で作る（予算の時計とジョブの表の時計は同じ）
 */

const MINUTE = 60 * 1000;
const START = Date.parse("2026-12-01T00:00:00.000Z");
const ARTICLE_TEXT = "抜いた本文には、記事の内容が段落ごとに書かれています。".repeat(6);

const rss = (links: string[]) =>
  `<rss version="2.0"><channel><title>Blog</title><link>https://blog.example/</link>
    ${links.map((link, i) => `<item><title>記事 ${i}</title><link>${link}</link><guid>${link}</guid></item>`).join("")}
  </channel></rss>`;

const FETCH_TYPES = new Set<Job["type"]>(["fetch-feed", "extract-page", "fetch-page-articles"]);

beforeEach(async () => {
  await testDb.exec("DELETE FROM job_queue");
  await testDb.exec("DELETE FROM job_runs");
  await testDb.exec(
    "UPDATE storage_usage SET limit_bytes = 268435456, feed_limit_bytes = 268435456 WHERE id = 1",
  );
});

/**
 * フィードを購読した世界。フィードの取得は feedMs、記事のページの取得は pageMs だけ時計を進めてから返す。ジョブの表の
 * 取り出しは、テストが runDue で 1 本ずつ進める
 */
async function createWorld() {
  let clock = START;
  const budget = new FetchTimeBudget({ now: () => clock });
  const now = () => new Date(clock);
  const feedResponses = new Map<string, { links: string[]; ms: number }>();
  const pageMs = new Map<string, number>();
  const fetched = fakeFetch((url) => {
    const feed = feedResponses.get(url.href);
    if (feed) {
      clock += feed.ms;
      return new Response(rss(feed.links));
    }
    const ms = pageMs.get(url.href);
    if (ms !== undefined) {
      clock += ms;
      return new Response("<html><body><p>本文</p></body></html>", {
        headers: { "content-type": "text/html" },
      });
    }
    return new Response("not found", { status: 404 });
  });
  const base = createTestPlatform();
  const { db } = base.platform;
  const queue = createSqliteJobQueue(db, { now, fetchTimeBudget: budget });
  const extractor: PageContentExtractor = {
    async extract() {
      return { title: "記事", html: `<p>${ARTICLE_TEXT}</p>`, textLength: ARTICLE_TEXT.length };
    },
    readArticlePage: unusedReadArticlePage,
  };
  const { platform } = createTestPlatform({
    db,
    jobs: queue,
    fetch: fetched.fetch,
    now,
    pageContent: extractor,
  });
  /** 動かした外の仕事 */
  const ran: Job[] = [];
  const run = async (job: Job) => {
    // 外の仕事だけを本番の runJob で動かし、ほかの内の仕事（言語の判定や解析など）は何もしない
    if (!FETCH_TYPES.has(job.type)) return;
    ran.push(job);
    await runJob(platform, job, { fetchTimeBudget: budget });
  };

  return {
    platform,
    queue,
    budget,
    ran,
    fetched,
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    /** 記事のページの取得にかかる長さを決める */
    pageTakes: (url: string, ms: number) => pageMs.set(url, ms),
    /** フィードを購読し、取得の仕事を本番と同じく runJob で動かして、記事と抜く仕事を積む */
    async subscribe(links: string[], options: { feedMs?: number } = {}) {
      const url = uniqueUrl();
      feedResponses.set(url, { links, ms: options.feedMs ?? 0 });
      for (const link of links) if (!pageMs.has(link)) pageMs.set(link, 0);
      const feed = await subscribeFeed(platform, { url, now: now() });
      await runJob(platform, { type: "fetch-feed", feedId: feed.id }, { fetchTimeBudget: budget });
      // 次に積む仕事の時期を、この仕事のあとにする
      clock += 1;
      return feed;
    },
    /** 外の仕事を 1 本だけ取り出して動かし、動かした仕事を返す */
    async runOne(): Promise<Job | undefined> {
      const before = ran.length;
      await queue.runDue(run, 1);
      return ran.length > before ? ran.at(-1) : undefined;
    },
  };
}

/** 記事の URL の、抜く仕事の行 */
async function extractRowOf(link: string) {
  const article = await testDb
    .prepare("SELECT id FROM articles WHERE url = ?")
    .bind(link)
    .first<{ id: string }>();
  if (!article) throw new Error(`no article for ${link}`);
  const row = await testDb
    .prepare(
      "SELECT id, attempts, run_at AS runAt FROM job_queue WHERE json_extract(job, '$.type') = 'extract-page' AND json_extract(job, '$.articleId') = ?",
    )
    .bind(article.id)
    .first<{ id: string; attempts: number; runAt: number }>();
  return { articleId: article.id, row };
}

/** 抜く仕事が抜いた記事の URL */
async function urlOfExtract(job: Job | undefined): Promise<string | null> {
  if (job?.type !== "extract-page") return null;
  const row = await testDb
    .prepare("SELECT url FROM articles WHERE id = ?")
    .bind(job.articleId)
    .first<{ url: string }>();
  return row?.url ?? null;
}

const linkOn = (host: string, path: string) => `https://${host}/${path}`;

describe("使い切ったもとの仕事の後回し", () => {
  it("予算をちょうど使い切ったもとの抜く仕事は、ほかの外の仕事（同じホストへの別のもとの仕事を含む）がある間は後ろに回り、なくなれば動く。取り出した回数と実行の記録は増えない", async () => {
    const world = await createWorld();
    const host = `${crypto.randomUUID()}.example.com`;
    const exhaustedLink = linkOn(host, "a");
    const justUnderLink = linkOn(`${crypto.randomUUID()}.example.com`, "c");
    const sameHostLink = linkOn(host, "b");
    // フィードの取得そのものも、もとの予算に数える
    const exhausted = await world.subscribe([exhaustedLink], { feedMs: FETCH_SOURCE_BUDGET_MS });
    const justUnder = await world.subscribe([justUnderLink], {
      feedMs: FETCH_SOURCE_BUDGET_MS - 1,
    });
    const other = await world.subscribe([sameHostLink]);
    expect(world.budget.exhausted(exhausted.id, world.now())).toBe(true);
    expect(world.budget.exhausted(justUnder.id, world.now())).toBe(false);
    const before = await extractRowOf(exhaustedLink);
    expect(before.row?.attempts).toBe(0);

    // 積んだ順は、使い切ったもと、1 ミリ秒足りないもと、ほかのもと。使い切ったもとの仕事だけが後ろに回る
    expect(await urlOfExtract(await world.runOne())).toBe(justUnderLink);
    expect(await urlOfExtract(await world.runOne())).toBe(sameHostLink);
    // 後回しの間、行は変えない（取り出した回数、時期）。実行の記録もない
    const deferred = await extractRowOf(exhaustedLink);
    expect(deferred.row).toEqual(before.row);
    const runs = await testDb
      .prepare("SELECT count(*) AS n FROM job_runs WHERE job_id = ?")
      .bind(before.row?.id)
      .first<{ n: number }>();
    expect(runs?.n).toBe(0);
    // 同じホストへの別のもとの取得は、そのもとに数え、使い切ったもとの合計は変えない
    expect(world.budget.total(exhausted.id, world.now())).toBe(FETCH_SOURCE_BUDGET_MS);
    expect(world.budget.exhausted(other.id, world.now())).toBe(false);

    // ほかに待っている外の仕事がなくなれば、使い切ったもとの仕事も動く（1 回目の取り出しで動く）
    expect(await urlOfExtract(await world.runOne())).toBe(exhaustedLink);
    const done = await world.platform.db
      .select()
      .from(jobQueue)
      .where(eq(jobQueue.id, before.row?.id ?? ""))
      .all();
    expect(done).toEqual([]);
    const ran = await testDb
      .prepare("SELECT attempt FROM job_runs WHERE job_id = ?")
      .bind(before.row?.id)
      .all<{ attempt: number }>();
    expect(ran.results).toEqual([{ attempt: 1 }]);
  });

  it("記事の URL を多くのホストに分けたフィードも、ホストを問わない合計で使い切り、残りの記事が後ろに回る", async () => {
    const world = await createWorld();
    const links = Array.from({ length: 4 }, (_, i) =>
      linkOn(`${crypto.randomUUID()}.example.com`, `posts/${i}`),
    );
    for (const link of links) world.pageTakes(link, 5 * MINUTE);
    const spread = await world.subscribe(links);
    const otherLink = linkOn(`${crypto.randomUUID()}.example.com`, "other");
    await world.subscribe([otherLink]);

    // 3 件で 15 分（ホストごとには 5 分ずつ）。使い切るまでは、ほかのもとより先に積んだこのフィードの記事が動く（同じ
    // 回に積んだ記事どうしの順は決まらない）
    const done: (string | null)[] = [];
    for (let i = 0; i < 3; i++) {
      expect(world.budget.exhausted(spread.id, world.now())).toBe(false);
      done.push(await urlOfExtract(await world.runOne()));
    }
    expect(links).toEqual(expect.arrayContaining(done));
    expect(world.budget.total(spread.id, world.now())).toBe(FETCH_SOURCE_BUDGET_MS);
    expect(await urlOfExtract(await world.runOne())).toBe(otherLink);
    const last = links.find((link) => !done.includes(link));
    expect(await urlOfExtract(await world.runOne())).toBe(last);
  });

  it("時間の窓が過ぎると元の順に戻る（ちょうど 60 分前の記録は数えない）", async () => {
    const world = await createWorld();
    const exhaustedLink = linkOn(`${crypto.randomUUID()}.example.com`, "a");
    const exhausted = await world.subscribe([exhaustedLink], { feedMs: FETCH_SOURCE_BUDGET_MS });
    // 記録は取得を終えた時刻（このあとの 1 ミリ秒を戻す）
    const recordedAt = world.now() - 1;
    const otherLinks = [1, 2].map((i) => linkOn(`${crypto.randomUUID()}.example.com`, `${i}`));
    await world.subscribe(otherLinks);

    // 60 分たつ 1 ミリ秒前は、まだ使い切ったまま
    world.advance(recordedAt + FETCH_SOURCE_WINDOW_MS - 1 - world.now());
    expect(world.budget.exhausted(exhausted.id, world.now())).toBe(true);
    const first = await urlOfExtract(await world.runOne());
    expect(otherLinks).toContain(first);
    // ちょうど 60 分たつと、記録は窓の外になり、積んだ順（使い切ったもとが先）に戻る
    world.advance(1);
    expect(world.budget.exhausted(exhausted.id, world.now())).toBe(false);
    expect(await urlOfExtract(await world.runOne())).toBe(exhaustedLink);
    expect(await urlOfExtract(await world.runOne())).toBe(
      otherLinks.find((link) => link !== first),
    );
  });

  it("フィードの取得そのものは、もとが予算を使い切っていても後回しにならない", async () => {
    const world = await createWorld();
    const exhausted = await world.subscribe([], { feedMs: FETCH_SOURCE_BUDGET_MS });
    const other = await world.subscribe([]);
    expect(world.budget.exhausted(exhausted.id, world.now())).toBe(true);
    await world.queue.enqueue([{ type: "fetch-feed", feedId: exhausted.id }]);
    world.advance(1);
    await world.queue.enqueue([{ type: "fetch-feed", feedId: other.id }]);

    expect(await world.runOne()).toEqual({ type: "fetch-feed", feedId: exhausted.id });
    expect(await world.runOne()).toEqual({ type: "fetch-feed", feedId: other.id });
  });
});

describe("読者が開いたときの取得", () => {
  it("開いたときの抜き取りと、開いたときに積んだ抜く仕事は、予算に数えず、使い切ったもとでも後回しにならない", async () => {
    const world = await createWorld();
    const links = [1, 2].map((i) => linkOn(`${crypto.randomUUID()}.example.com`, `${i}`));
    const exhausted = await world.subscribe(links, { feedMs: FETCH_SOURCE_BUDGET_MS });
    const otherLink = linkOn(`${crypto.randomUUID()}.example.com`, "other");
    await world.subscribe([otherLink]);
    for (const link of links) world.pageTakes(link, 20 * MINUTE);
    const counted = world.budget.total(exhausted.id, world.now());

    // 読者が開いた記事の本文を、その場で抜く（20 分かかっても数えない）
    const opened = await extractRowOf(links[0] ?? "");
    const res = await requestApp(
      world.platform,
      `/api/v1/articles/${opened.articleId}/content?source=page`,
    );
    expect(res.status).toBe(200);
    expect(world.budget.total(exhausted.id, world.now())).toBe(counted);

    // 開いたときに積んだ抜く仕事（印の付いた仕事）は、ほかの外の仕事より前に積まれていれば先に動き、数えない
    const second = await extractRowOf(links[1] ?? "");
    await world.queue.enqueue([
      { type: "extract-page", articleId: second.articleId, interactive: true },
    ]);
    // 積んだ時期を、ほかのもとの抜く仕事より前にする（開いたときに積んだ仕事が、先に積まれていた）
    await testDb
      .prepare(
        "UPDATE job_queue SET run_at = ? WHERE json_extract(job, '$.articleId') = ? AND json_extract(job, '$.interactive') = 1",
      )
      .bind(START, second.articleId)
      .run();
    expect(await world.runOne()).toEqual({
      type: "extract-page",
      articleId: second.articleId,
      interactive: true,
    });
    expect(world.budget.total(exhausted.id, world.now())).toBe(counted);
    const stored = await world.platform.db
      .select({ id: articles.id })
      .from(articles)
      .where(eq(articles.url, otherLink))
      .all();
    expect(stored).toHaveLength(1);
  });
});

describe("後回しと、外の仕事の予算・取り分", () => {
  it("フィードの取得が読む数の上限より多く待っていても、予算の条件で動かせなければ、使い切ったもとの記事のページの仕事が取り分の中で動く。後回しの行は待ちに数え、フィードの取得は記事の中身の取り分を借りない", async () => {
    const { platform } = createTestPlatform();
    const exhausted = await subscribeFeed(platform, { url: uniqueUrl() });
    const queue = createSqliteJobQueue(platform.db, {
      now: () => new Date(START),
      fetchTimeBudget: { exhaustedSources: () => [exhausted.id] },
    });
    // フィードの取得（ふつうのフィードとして 10MiB）を 40 件と、使い切ったもとの記事のページの仕事（28MiB）を 1 件
    await queue.enqueue(
      Array.from({ length: 40 }, () => ({
        type: "fetch-feed" as const,
        feedId: crypto.randomUUID(),
      })),
    );
    await queue.enqueue([{ type: "fetch-page-articles", feedId: exhausted.id }]);
    const ran: Job["type"][] = [];
    await queue.runDue(async (job) => {
      ran.push(job.type);
    }, 32);
    // 既定の 256MiB の予算。記事の中身の待ち（後回しの行）があるので、フィードの取得は記事の中身の取り分（64MiB）を
    // 借りず 19 本まで。残りのフィードの取得は今動かせないので、使い切ったもとの仕事が動く
    expect(ran.filter((type) => type === "fetch-feed")).toHaveLength(19);
    expect(ran.filter((type) => type === "fetch-page-articles")).toHaveLength(1);
  });
});
