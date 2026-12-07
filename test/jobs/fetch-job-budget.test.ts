import { and, eq, like } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insertFeed } from "../../src/db/feeds";
import { articles, feeds, jobQueue, jobRuns } from "../../src/db/schema";
import { countJobQueue } from "../../src/db/system-status";
import { hostGate } from "../../src/fetcher/polite-fetch";
import { rustWorkArea } from "../../src/fetcher/rust-work-area";
import { runJob } from "../../src/jobs";
import { createSameHostCheck } from "../../src/jobs/fetch-host";
import type { Job } from "../../src/jobs/job";
import type { PageContentExtractor, PageImageProcessor, Platform } from "../../src/platform";
import { FIXED_VALUES } from "../../src/platform/config-values";
import { FETCH_JOB_BYTES } from "../../src/platform/node/fetch-job-budget";
import { readConfigValues } from "../../src/platform/node/index";
import {
  createSqliteJobQueue,
  LEASE_MS,
  type SqliteJobQueue,
} from "../../src/platform/node/job-queue";
import { testDb } from "../db";
import {
  createTestPlatform,
  createUser,
  fakeFetch,
  subscribeFeed,
  unusedReadArticlePage,
} from "../helpers";
import { timeoutAfterWaiting } from "../timeouts";

/*
 * 裏の仕事を内と外に分け、外へ取りにいく仕事をメモリの予算で動かす（docs/decisions/jobs.md の 2）。
 * 本番と同じく、フィードの取得の仕事が記事を取り込んで積んだ抜く仕事を、ジョブの表（取り出しのループ）と runJob で
 * 動かす。応答を返さないサーバーは、手で返すまで待たせる fetch で作る
 */

const MIB = 1024 * 1024;
const ARTICLE_TEXT = "抜いた本文には、記事の内容が段落ごとに書かれています。".repeat(6);
const START = new Date("2026-12-01T00:00:00.000Z");

const rss = (links: string[]) =>
  `<rss version="2.0"><channel><title>Blog</title><link>https://blog.example/</link>
    ${links.map((link, i) => `<item><title>記事 ${i}</title><link>${link}</link><guid>${link}</guid></item>`).join("")}
  </channel></rss>`;

/** 外の仕事の種類 */
const FETCH_TYPES = new Set<Job["type"]>([
  "fetch-feed",
  "fetch-discord",
  "extract-page",
  "fetch-page-articles",
]);

/** このテストが見る仕事だけを本番の runJob で動かし、ほかの内の仕事（言語の判定や解析など）は何もしない */
const HANDLED = new Set<Job["type"]>([
  ...FETCH_TYPES,
  "clean-up-job-runs",
  "clean-up-bell-notifications",
]);

type World = {
  platform: Platform;
  queue: SqliteJobQueue;
  /** 返していない応答の数 */
  hanging: () => number;
  /** 待たせている応答を、すべて 404 で返す */
  releaseAll: () => void;
  /** 待たせている応答のうち、いちばん古いものを 404 で返す */
  releaseOne: () => void;
  /** 待たせている応答を返し、これからの取得も待たせない */
  close: () => void;
  /** 時計を進める */
  advance: (ms: number) => void;
  /** 動かした仕事の種類 */
  ran: Job["type"][];
};

/**
 * 記事のページが応答を返さないフィードを購読した世界。記事のページ（respond が返すものを除く）と遅いフィード
 * （slow.xml）の取得は、releaseOne か releaseAll まで待たせる。
 * フィードの取得の仕事を積んでから、取り出しのループを動かす
 */
async function createWorld(options: {
  links: string[];
  fetchJobsMemoryMib?: number;
  /** PDF_MAX_MIB。省くと既定 */
  pdfMaxMib?: number;
  images?: PageImageProcessor;
  /** 待たせずに返すページの URL */
  respond?: (url: URL) => Response | undefined;
}): Promise<World & { feedId: string }> {
  let clock = START;
  const now = () => clock;
  const waiting = new Set<() => void>();
  let closed = false;
  const feedUrl = `https://${crypto.randomUUID()}.example.com/feed.xml`;
  const fetched = fakeFetch((url, init) => {
    if (url.href === feedUrl) return new Response(rss(options.links));
    if (url.pathname === "/robots.txt") return new Response(null, { status: 404 });
    const answer = options.respond?.(url);
    if (answer) return answer;
    // 記事のページと、遅いフィード（slow.xml）だけを待たせる。アイコンなどほかの取得と、止めたあとの取得は、すぐに
    // 404 を返す
    if (closed || (!options.links.includes(url.href) && url.pathname !== "/slow.xml")) {
      return new Response("not found", { status: 404 });
    }
    return new Promise<Response>((resolve, reject) => {
      const done = () => {
        waiting.delete(done);
        resolve(new Response("gone", { status: 404 }));
      };
      waiting.add(done);
      init?.signal?.addEventListener("abort", () => {
        waiting.delete(done);
        reject(init.signal?.reason);
      });
    });
  });
  const base = createTestPlatform();
  const { db } = base.platform;
  const queue = createSqliteJobQueue(db, {
    now,
    // 本番の起動（main.ts）と同じく、設定の値と同じホストの順番を渡す
    fetchJobsMemoryMib: options.fetchJobsMemoryMib ?? readConfigValues({}).fetchJobsMemoryMib,
    pdfMaxMib: options.pdfMaxMib ?? readConfigValues({}).pdfMaxMib,
    sameHostCheck: createSameHostCheck(db, hostGate),
  });
  const extractor: PageContentExtractor = {
    async extract() {
      return { title: "記事", html: `<p>${ARTICLE_TEXT}</p>`, textLength: ARTICLE_TEXT.length };
    },
    readArticlePage: unusedReadArticlePage,
    ...(options.images && { images: options.images }),
  };
  const { platform } = createTestPlatform({
    db,
    jobs: queue,
    fetch: fetched.fetch,
    now,
    pageContent: extractor,
  });
  const user = await createUser();
  const feed = await subscribeFeed(platform, { userId: user.id, url: feedUrl, now: START });
  const ran: Job["type"][] = [];
  await queue.enqueue([{ type: "fetch-feed", feedId: feed.id }]);
  queue.start(async (job) => {
    ran.push(job.type);
    if (HANDLED.has(job.type)) await runJob(platform, job);
  });
  const releaseAll = () => {
    for (const done of [...waiting]) done();
  };
  const close = () => {
    closed = true;
    releaseAll();
  };
  worlds.push({ queue, releaseAll: close });
  return {
    platform,
    queue,
    feedId: feed.id,
    hanging: () => waiting.size,
    releaseAll,
    close,
    releaseOne: () => {
      const [first] = waiting;
      first?.();
    },
    advance: (ms) => {
      clock = new Date(clock.getTime() + ms);
    },
    ran,
  };
}

/** 後片付けのために覚えておく世界 */
const worlds: { queue: SqliteJobQueue; releaseAll: () => void }[] = [];

/** 世界を止める前に呼ぶもの */
const cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const world of worlds.splice(0)) {
    world.releaseAll();
    await world.queue.stop();
  }
});

beforeEach(async () => {
  await testDb.exec("DELETE FROM job_queue");
  await testDb.exec("DELETE FROM job_runs");
  await testDb.exec("DELETE FROM feeds");
  await testDb.exec(
    "UPDATE storage_usage SET limit_bytes = 268435456, feed_limit_bytes = 268435456 WHERE id = 1",
  );
});

/** 記事ごとにホストを分けた記事の URL（同じホストの順番に並ばないように） */
const distinctLinks = (count: number) =>
  Array.from({ length: count }, (_, i) => `https://${crypto.randomUUID()}.example.com/posts/${i}`);

/** 待っている（取り出したことのない）抜く仕事の数 */
async function waitingExtracts(): Promise<number> {
  const row = await testDb
    .prepare(
      "SELECT count(*) AS n FROM job_queue WHERE attempts = 0 AND json_extract(job, '$.type') = 'extract-page'",
    )
    .first<{ n: number }>();
  return row?.n ?? 0;
}

const runningOf = (queue: SqliteJobQueue, type: Job["type"]) =>
  queue.running().filter((job) => job.type === type).length;

describe("内の仕事と外の仕事を分ける", () => {
  it.each([
    { label: "予算が埋まっても", mib: undefined, extract: 9 },
    { label: "本数が埋まっても", mib: 4096, extract: FIXED_VALUES.fetchJobConcurrencyCount.value },
  ])(
    "応答を返さないページを抜く仕事で外の仕事の$labelい、内の仕事（片付け）は取り出されて動く",
    async ({ mib, extract }) => {
      const world = await createWorld({
        links: distinctLinks(40),
        ...(mib !== undefined && { fetchJobsMemoryMib: mib }),
      });
      // 既定の 256MiB には、記事の中身の仕事（28MiB）が 9 本入る。本数の上限は 32
      await vi.waitFor(() => expect(runningOf(world.queue, "extract-page")).toBe(extract));
      await vi.waitFor(() => expect(world.hanging()).toBe(extract));

      await world.queue.enqueue([
        { type: "clean-up-job-runs" },
        { type: "clean-up-bell-notifications" },
      ]);
      await vi.waitFor(() =>
        expect(world.ran.filter((type) => type.startsWith("clean-up"))).toHaveLength(2),
      );
      // 片付けは終わって消え、抜く仕事は応答を待ったまま、残りは待っている
      const left = await testDb
        .prepare("SELECT job FROM job_queue WHERE job LIKE '%clean-up%'")
        .all<{ job: string }>();
      expect(left.results).toEqual([]);
      expect(runningOf(world.queue, "extract-page")).toBe(extract);
      const waitingRows = await testDb
        .prepare(
          "SELECT count(*) AS n FROM job_queue WHERE attempts = 0 AND job LIKE '%extract-page%'",
        )
        .first<{ n: number }>();
      expect(waitingRows?.n).toBe(40 - extract);
    },
  );
});

describe("外の仕事のメモリの予算（ちょうどまでは入り、超える分は待つ）", () => {
  it.each([
    // 28MiB の 5 本ちょうどの 140MiB なら 5 本、1MiB 足りなければ 4 本
    { mib: 140, extract: 5 },
    { mib: 139, extract: 4 },
  ])(
    "予算 $mib MiB では、記事の中身の仕事が $extract 本動き、残りは待つ",
    async ({ mib, extract }) => {
      expect(FETCH_JOB_BYTES.content).toBe(28 * MIB);
      const world = await createWorld({ links: distinctLinks(8), fetchJobsMemoryMib: mib });
      await vi.waitFor(() => expect(runningOf(world.queue, "extract-page")).toBe(extract));
      // 取り出しのループがもう一回りしても増えない
      world.advance(1);
      await world.queue.enqueue([{ type: "clean-up-job-runs" }]);
      await vi.waitFor(() => expect(world.ran).toContain("clean-up-job-runs"));
      expect(runningOf(world.queue, "extract-page")).toBe(extract);

      // 1 本終わると、待っていた 1 本だけが入る
      world.releaseOne();
      await vi.waitFor(async () => expect(await waitingExtracts()).toBe(8 - extract - 1));
      await vi.waitFor(() => expect(world.hanging()).toBe(extract));
      expect(runningOf(world.queue, "extract-page")).toBe(extract);
    },
  );

  it.each([
    // PDF_MAX_MIB が 28MiB 以下なら 28MiB（ちょうどの 28 でも同じ）。超えたら PDF_MAX_MIB を確保する
    { pdf: 28, mib: 140, extract: 5 },
    { pdf: 35, mib: 140, extract: 4 },
    { pdf: 35, mib: 139, extract: 3 },
  ])(
    "PDF_MAX_MIB が $pdf MiB なら、記事の中身の仕事は 28MiB と PDF_MAX_MIB の大きいほうを確保し、予算 $mib MiB で $extract 本動く",
    async ({ pdf, mib, extract }) => {
      const pdfMaxMib = readConfigValues({ PDF_MAX_MIB: String(pdf) }).pdfMaxMib;
      const world = await createWorld({
        links: distinctLinks(8),
        fetchJobsMemoryMib: mib,
        pdfMaxMib,
      });
      await vi.waitFor(() => expect(runningOf(world.queue, "extract-page")).toBe(extract));
      world.advance(1);
      await world.queue.enqueue([{ type: "clean-up-job-runs" }]);
      await vi.waitFor(() => expect(world.ran).toContain("clean-up-job-runs"));
      expect(runningOf(world.queue, "extract-page")).toBe(extract);
    },
  );

  it("環境変数で予算を変えると、並んで動く外の仕事の本数が変わる", async () => {
    const small = readConfigValues({ FETCH_JOBS_MEMORY_MIB: "140" }).fetchJobsMemoryMib;
    const large = readConfigValues({ FETCH_JOBS_MEMORY_MIB: "560" }).fetchJobsMemoryMib;
    const a = await createWorld({ links: distinctLinks(30), fetchJobsMemoryMib: small });
    await vi.waitFor(() => expect(runningOf(a.queue, "extract-page")).toBe(5));
    // 同じ DB の仕事を取り合わないように、前の世界を止めて片付けてから動かす
    a.close();
    await a.queue.stop();
    await testDb.exec("DELETE FROM job_queue");
    const b = await createWorld({ links: distinctLinks(30), fetchJobsMemoryMib: large });
    await vi.waitFor(() => expect(runningOf(b.queue, "extract-page")).toBe(20));
  });
});

describe("区分の取り分と借り方", () => {
  it("記事の中身の仕事が予算を借りて使っていても、終わった分から、フィードの取得の仕事が取り分の中で先に動く", async () => {
    const world = await createWorld({ links: distinctLinks(14) });
    // フィードの取得に待ちがないので、記事の中身の仕事は取り分（64MiB）を超えて借り、9 本（252MiB）動く
    await vi.waitFor(() => expect(runningOf(world.queue, "extract-page")).toBe(9));

    // 応答を返さないフィードを 5 つ取得する仕事を積む。予算の残りは 4MiB で、借りて動いている仕事は止めない
    const feeds = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const user = await createUser();
        return subscribeFeed(world.platform, {
          userId: user.id,
          url: `https://${crypto.randomUUID()}.example.com/slow.xml`,
        });
      }),
    );
    await world.queue.enqueue(
      feeds.map((feed) => ({ type: "fetch-feed" as const, feedId: feed.id })),
    );
    world.advance(1);
    await world.queue.enqueue([{ type: "clean-up-job-runs" }]);
    await vi.waitFor(() => expect(world.ran).toContain("clean-up-job-runs"));
    expect(runningOf(world.queue, "fetch-feed")).toBe(0);

    // 抜く仕事が 1 本終わって 28MiB 空く（残り 32MiB）と、取り分に満たないフィードの取得（10MiB）が、時期の早い記事の
    // 中身より先に 3 本入る。記事の中身は待ったまま
    world.releaseOne();
    await vi.waitFor(() => expect(runningOf(world.queue, "fetch-feed")).toBe(3));
    expect(runningOf(world.queue, "extract-page")).toBe(8);
    expect(await waitingExtracts()).toBe(14 - 9);
  });
});

describe("同じホストの順番を待つ外の仕事", () => {
  it("枠も予算も持たずに積み直し、取り出した回数・実行の記録に数えず、遅れには最初の時期で数える", async () => {
    const host = `${crypto.randomUUID()}.example.com`;
    const sameHost = [0, 1, 2].map((i) => `https://${host}/posts/${i}`);
    // 予算は記事の中身の仕事 6 本分（28MiB × 6）
    const world = await createWorld({
      links: [...sameHost, ...distinctLinks(4)],
      fetchJobsMemoryMib: 168,
    });
    // 同じホストの 1 本目が応答を待つ間、2 本目と 3 本目は積み直され、枠も予算も持たない（予算は 1 本分空いたまま）
    await vi.waitFor(() => expect(runningOf(world.queue, "extract-page")).toBe(5));
    const rows = await world.platform.db
      .select({
        id: jobQueue.id,
        job: jobQueue.job,
        attempts: jobQueue.attempts,
        runAt: jobQueue.runAt,
        firstRunAt: jobQueue.firstRunAt,
      })
      .from(jobQueue)
      .where(and(eq(jobQueue.attempts, 0), like(jobQueue.job, '%"extract-page"%')))
      .all();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      // 前の取得の記録がないので、同じホストの間隔の 1 秒だけ先へ送る。最初の時期は積んだ時刻
      expect(row.attempts).toBe(0);
      expect(row.firstRunAt).toEqual(START);
      expect(row.runAt.getTime()).toBe(START.getTime() + 1000);
    }
    expect(
      await world.platform.db.select().from(jobRuns).where(eq(jobRuns.type, "extract-page")).all(),
    ).toEqual([]);

    // 遅れの見張りでは、積み直す前の時期の、取り出したことのない時期の来た行として数える
    const { counts } = await countJobQueue(world.platform.heavyRead, START);
    expect(counts.find((count) => count.type === "extract-page")).toMatchObject({
      unclaimedDue: 2,
      oldestUnclaimedDueAt: START,
      unclaimedScheduled: 0,
    });

    // 時期が来ても、まだ 1 本目が取得中なら、もう一度積み直す（最初の時期は上書きしない）
    world.advance(1000);
    await world.queue.enqueue([{ type: "clean-up-job-runs" }]);
    await vi.waitFor(() => expect(world.ran).toContain("clean-up-job-runs"));
    await vi.waitFor(async () => {
      const again = await world.platform.db
        .select({
          runAt: jobQueue.runAt,
          firstRunAt: jobQueue.firstRunAt,
          attempts: jobQueue.attempts,
        })
        .from(jobQueue)
        .where(and(eq(jobQueue.attempts, 0), like(jobQueue.job, '%"extract-page"%')))
        .all();
      expect(again).toEqual([
        { runAt: new Date(START.getTime() + 2000), firstRunAt: START, attempts: 0 },
        { runAt: new Date(START.getTime() + 2000), firstRunAt: START, attempts: 0 },
      ]);
    });

    // 1 本目が終わり、同じホストの間隔（1 秒）が空けば、積み直した行の 1 本が取り出した回数 1 で動き、最初の時期を消す
    world.releaseAll();
    await vi.waitFor(() => expect(world.hanging()).toBe(0));
    await new Promise((resolve) => setTimeout(resolve, 1100));
    world.advance(1000);
    await world.queue.enqueue([{ type: "clean-up-bell-notifications" }]);
    await vi.waitFor(async () => {
      const claimed = await world.platform.db
        .select({ attempts: jobQueue.attempts, firstRunAt: jobQueue.firstRunAt })
        .from(jobQueue)
        .where(eq(jobQueue.attempts, 1))
        .all();
      expect(claimed.some((row) => row.firstRunAt === null)).toBe(true);
    });
    world.releaseAll();
  });
});

describe("途中でプロセスが落ちたとき", () => {
  it("借りの期限までは別のプロセスも取り出さず（二重に動かない）、過ぎたらまた取り出して終える（失われない）", async () => {
    const world = await createWorld({ links: distinctLinks(3) });
    await vi.waitFor(() => expect(runningOf(world.queue, "extract-page")).toBe(3));
    // 落ちたプロセスの代わりに、同じ DB で新しく動かす（予算は空から）
    let clock = new Date(START.getTime() + 1);
    const restarted = createSqliteJobQueue(world.platform.db, { now: () => clock });
    const ran: Job["type"][] = [];
    await restarted.runDue(async (job) => void ran.push(job.type));
    expect(ran.filter((type) => type === "extract-page")).toEqual([]);

    clock = new Date(START.getTime() + LEASE_MS);
    await restarted.runDue(async (job) => void ran.push(job.type));
    expect(ran.filter((type) => type === "extract-page")).toEqual([
      "extract-page",
      "extract-page",
      "extract-page",
    ]);
    expect(await waitingExtracts()).toBe(0);
    const left = await testDb
      .prepare(
        "SELECT count(*) AS n FROM job_queue WHERE json_extract(job, '$.type') = 'extract-page'",
      )
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
  });
});

describe("Rust の作業の領域", () => {
  it("画像の照合は外の仕事の全体で同時に 1 つだけ動き、2 つ目は 1 つ目が終わるまで待つ", async () => {
    const started: string[] = [];
    const gates = new Map<string, PromiseWithResolvers<{ eligible: boolean; matches: boolean }>>();
    // 途中で失敗しても、照合を終わらせて仕事を止められるようにする
    cleanups.push(() => {
      for (const gate of gates.values()) gate.resolve({ eligible: true, matches: false });
    });
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    const images: PageImageProcessor = {
      // 画像のリンクを 1 つ返す。同じホストの順番（1 秒の間隔）を待たないように、画像ごとにホストを分ける
      links: async () => [
        {
          thumbnail: `https://${crypto.randomUUID()}.example.com/thumb.png`,
          target: `https://${crypto.randomUUID()}.example.com/full.png`,
        },
      ],
      candidates: async () => [],
      compare: (_thumbnail, full) => {
        if (full === null) return Promise.resolve({ eligible: true, matches: false });
        const key = `${started.length}`;
        started.push(key);
        const gate = Promise.withResolvers<{ eligible: boolean; matches: boolean }>();
        gates.set(key, gate);
        return gate.promise;
      },
      replace: async (html) => html,
      leadImages: async () => ({ lead: [], later: [] }),
      samePicture: async () => false,
      removeImage: async (html) => html,
    };
    const links = distinctLinks(2);
    const world = await createWorld({
      links,
      images,
      respond: (url) =>
        url.pathname.endsWith(".png")
          ? new Response(png, { headers: { "content-type": "image/png" } })
          : links.includes(url.href)
            ? new Response("<html><body><p>ok</p></body></html>", {
                headers: { "content-type": "text/html" },
              })
            : undefined,
    });
    // 2 本の抜く仕事が動いても、照合（デコード）は 1 つだけ。もう 1 つは領域を待つ
    await vi.waitFor(() => expect(started).toHaveLength(1));
    await vi.waitFor(() => expect(rustWorkArea.waiting).toBe(1));
    expect(rustWorkArea.inUse).toBe(1);
    expect(runningOf(world.queue, "extract-page")).toBe(2);

    // 1 つ目の照合が終わると、2 つ目が始まる
    gates.get("0")?.resolve({ eligible: true, matches: false });
    await vi.waitFor(() => expect(started).toHaveLength(2));
    gates.get("1")?.resolve({ eligible: true, matches: false });
    await vi.waitFor(() => expect(runningOf(world.queue, "extract-page")).toBe(0));
    expect(rustWorkArea.inUse).toBe(0);
    const extracted = await world.platform.db
      .select({ id: articles.id })
      .from(articles)
      .where(eq(articles.feedId, world.feedId))
      .all();
    expect(extracted).toHaveLength(2);
  });
});

describe("取り出しの途中で失敗したとき", () => {
  it("同じ回に取り出した仕事は動かし、予算と予約を返す。次の回で残りを取り出す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { platform } = createTestPlatform();
    const clock = START;
    let calls = 0;
    const released: number[] = [];
    const queue = createSqliteJobQueue(platform.db, {
      now: () => clock,
      fetchJobsMemoryMib: 140,
      // 2 本目の確かめで文が失敗する
      sameHostCheck: async () => {
        calls++;
        if (calls === 2) throw new Error("database is locked");
        const index = calls;
        return { release: () => void released.push(index) };
      },
    });
    await queue.enqueue(
      Array.from({ length: 3 }, () => ({ type: "extract-page" as const, articleId: "a" })),
    );
    const ran: Job["type"][] = [];
    expect(await queue.runDue(async (job) => void ran.push(job.type))).toBe(1);
    expect(released).toEqual([1]);
    // 予算は返っていて、残りの 2 本を次の回で取り出せる
    expect(await queue.runDue(async (job) => void ran.push(job.type))).toBe(2);
    expect(ran).toEqual(["extract-page", "extract-page", "extract-page"]);
    expect(released).toEqual([1, 3, 4]);
  });
});

describe("取り出しの順", () => {
  it("同じホストの順番を待つ行が候補の数より多く並んでも、取り出しは区切られ、後ろの別のホストの仕事と内の仕事が動く", async () => {
    const { platform } = createTestPlatform();
    const clock = new Date(START.getTime() + 1);
    let checks = 0;
    const queue = createSqliteJobQueue(platform.db, {
      now: () => clock,
      // 同じホストの行は、いつも取得中で積み直す
      sameHostCheck: async (job) => {
        checks++;
        return job.type === "extract-page" && job.articleId.startsWith("same-")
          ? { requeueMs: 1000 }
          : { release: () => {} };
      },
    });
    await queue.enqueue(
      Array.from({ length: 100 }, (_, i) => ({
        type: "extract-page" as const,
        articleId: `same-${i}`,
      })),
      { runAt: START },
    );
    await queue.enqueue([{ type: "extract-page", articleId: "other" }], { runAt: clock });
    await queue.enqueue([{ type: "clean-up-job-runs" }]);
    const ran: Job[] = [];
    // 1 回の取り出しは、候補を読む回数の上限で区切る（100 件を確かめ終える前に戻る）
    expect(await queue.runDue(async (job) => void ran.push(job))).toBe(1);
    expect(checks).toBeLessThan(100);
    // 取り出しのループは寝ずに続きを読み、後ろの仕事に届く
    queue.start(async (job) => void ran.push(job));
    worlds.push({ queue, releaseAll: () => {} });
    await vi.waitFor(() =>
      expect(ran).toContainEqual({ type: "extract-page", articleId: "other" }),
    );
    expect(ran.filter((job) => job.type === "extract-page")).toHaveLength(1);
    expect(ran).toContainEqual({ type: "clean-up-job-runs" });
  });

  // 実の時間で、積み直した行の時期が来るのを（1 秒ごとに）待つ
  it("1 周が積み直しの長さより長くかかり、先頭の行の時期がまた来ても、読んだ位置の続きから読んで後ろに届く", {
    timeout: timeoutAfterWaiting(15_000),
  }, async () => {
    const { platform } = createTestPlatform();
    let clock = START;
    const queue = createSqliteJobQueue(platform.db, {
      now: () => clock,
      // 同じホストの行はいつも取得中で、1 秒先へ送る。確かめのたびに時計が 50 ミリ秒進み、20 件ごとに先頭の行の
      // 時期がまた来る
      sameHostCheck: async (job) => {
        clock = new Date(clock.getTime() + 50);
        return job.type === "extract-page" && job.articleId.startsWith("same-")
          ? { requeueMs: 1000 }
          : { release: () => {} };
      },
    });
    await queue.enqueue(
      Array.from({ length: 200 }, (_, i) => ({
        type: "extract-page" as const,
        articleId: `same-${i}`,
      })),
    );
    await queue.enqueue([{ type: "extract-page", articleId: "other" }], {
      runAt: new Date(START.getTime() + 1),
    });
    const ran: Job[] = [];
    queue.start(async (job) => void ran.push(job));
    worlds.push({ queue, releaseAll: () => {} });
    // 起きるたび（積み直した行の時期が来て起こすのは、1 秒ごと）に、続きを読む
    await vi.waitFor(
      () => expect(ran).toContainEqual({ type: "extract-page", articleId: "other" }),
      { timeout: timeoutAfterWaiting(15_000) },
    );
    // ループが回っている間に積んだ内の仕事も動く
    await queue.enqueue([{ type: "clean-up-job-runs" }]);
    await vi.waitFor(() => expect(ran).toContainEqual({ type: "clean-up-job-runs" }));
    expect(ran.filter((job) => job.type === "extract-page")).toHaveLength(1);
  });

  it("候補を読む回数で区切ったあとは寝て、フィードを出す側が積ませた行の数だけ確かめを続けない", async () => {
    const { platform } = createTestPlatform();
    const clock = START;
    let checks = 0;
    const queue = createSqliteJobQueue(platform.db, {
      now: () => clock,
      sameHostCheck: async () => {
        checks++;
        return { requeueMs: 1000 };
      },
    });
    await queue.enqueue(
      Array.from({ length: 1000 }, (_, i) => ({
        type: "extract-page" as const,
        articleId: `same-${i}`,
      })),
    );
    queue.start(async () => {});
    worlds.push({ queue, releaseAll: () => {} });
    await vi.waitFor(() => expect(checks).toBeGreaterThan(0));
    // 1 回の取り出しで読むのは 2 回（32 件ずつ）まで。積み直した行の時期（1 秒後）か見回りまで寝る
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(checks).toBe(64);
  });

  it("取り分に満たない区分の先頭が予算の残りに収まらなければ、後ろの収まる仕事も動かさずに待つ", async () => {
    const { platform } = createTestPlatform();
    const { db } = platform;
    let clock = START;
    // 150MiB の予算。取り分は 37.5MiB
    const queue = createSqliteJobQueue(db, { now: () => clock, fetchJobsMemoryMib: 150 });
    const gates: (() => void)[] = [];
    const running: Job[] = [];
    queue.start(async (job) => {
      running.push(job);
      await new Promise<void>((resolve) => gates.push(resolve));
      running.splice(running.indexOf(job), 1);
    });
    worlds.push({
      queue,
      releaseAll: () => {
        for (const resolve of gates.splice(0)) resolve();
      },
    });
    // フィードの取得に待ちがないので、記事の中身の仕事が 5 本（140MiB）借りて動き、残りは 10MiB
    await queue.enqueue(
      Array.from({ length: 5 }, (_, i) => ({ type: "extract-page" as const, articleId: `a${i}` })),
    );
    await vi.waitFor(() => expect(running).toHaveLength(5));

    // サイトマップの方式のフィード（20MiB）のあとに、ふつうのフィード（10MiB）を積む
    const sitemap = crypto.randomUUID();
    await insertFeed(db, { id: sitemap, url: `https://${sitemap}.example.com/`, now: START });
    await db
      .update(feeds)
      .set({ pageKey: sitemap, sitemapPrefixes: ["/blog/"] })
      .where(eq(feeds.id, sitemap))
      .run();
    const plain = crypto.randomUUID();
    await insertFeed(db, { id: plain, url: `https://${plain}.example.com/feed.xml`, now: START });
    clock = new Date(START.getTime() + 1);
    await queue.enqueue([{ type: "fetch-feed", feedId: sitemap }]);
    clock = new Date(START.getTime() + 2);
    await queue.enqueue([{ type: "fetch-feed", feedId: plain }]);
    await queue.enqueue([{ type: "clean-up-job-runs" }]);
    // 内の仕事は動くが、フィードの取得はどちらも動かない（後ろのふつうのフィードは 10MiB に収まるが、先頭を待つ）
    await vi.waitFor(() => expect(running).toContainEqual({ type: "clean-up-job-runs" }));
    expect(running.filter((job) => job.type === "fetch-feed")).toEqual([]);

    // 記事の中身が 1 本終わって 38MiB 空くと、先頭のサイトマップ、続いてふつうのフィードが動く
    const first = running.findIndex((job) => job.type === "extract-page");
    gates.splice(first, 1)[0]?.();
    await vi.waitFor(() =>
      expect(running.filter((job) => job.type === "fetch-feed")).toEqual([
        { type: "fetch-feed", feedId: sitemap },
        { type: "fetch-feed", feedId: plain },
      ]),
    );
  });
});
