import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOB_RUN_PAGE_MAX, MAX_SUMMARY_BUCKETS, STATUS_CACHE_MS } from "../../src/api/admin";
import { BACKLOG_NAMES } from "../../src/db/backlogs";
import { jobQueue } from "../../src/db/schema";
import { createAccessToken } from "../../src/db/tokens";
import type { Job } from "../../src/jobs/job";
import type { Platform } from "../../src/platform";
import {
  createSqliteJobQueue,
  MAX_ATTEMPTS,
  RETRY_DELAY_MS,
  type SqliteJobQueue,
} from "../../src/platform/node/job-queue";
import { testDb } from "../db";
import { TEST_USER } from "../fixtures/user";
import { createSessionHeaders, createTestPlatform, createUser, requestApp } from "../helpers";

const START = new Date("2026-11-20T00:00:00Z");
/**
 * 今の状態を 1 回集めるときの重い読み取りの数（積み残しの口ごとに 1 つ、ジョブの表、DB ファイルの大きさ、
 * 直近に諦めた仕事の数、最後に記事を取り込んだ時刻、フィードの取得の結果）
 */
const READS_PER_COLLECT = BACKLOG_NAMES.length + 5;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

type JobRunJson = {
  id: string;
  jobId: string;
  type: string;
  attempt: number;
  result: string;
  errorKind: string | null;
  startedAt: string;
  finishedAt: string;
};

/**
 * 管理者の API を試す Platform。ジョブの表は本物（同じテストの DB）にし、時計を進められるようにする。
 * TEST_USER を管理者にする（adminEmails で変えられる）
 */
function setup(options: { adminEmails?: string[] } = {}) {
  let clock = START;
  const base = createTestPlatform().platform;
  const queue: SqliteJobQueue = createSqliteJobQueue(base.db, { now: () => clock });
  const { platform } = createTestPlatform({
    now: () => clock,
    jobs: queue,
    auth: {
      ...base.auth,
      adminEmails: new Set(options.adminEmails ?? [TEST_USER.email]),
    },
  });
  return {
    platform,
    queue,
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    },
    now: () => clock,
  };
}

/** ジョブの表で仕事を 1 つ動かす（本番と同じ道で記録を残す） */
async function run(queue: SqliteJobQueue, job: Job, runner: (job: Job) => Promise<void>) {
  await queue.enqueue([job]);
  expect(await queue.runDue(runner)).toBe(1);
}

const get = async <T>(platform: Platform, path: string) => {
  const response = await requestApp(platform, path);
  return { status: response.status, body: (await response.json()) as T };
};

beforeEach(async () => {
  await testDb.exec("DELETE FROM job_runs");
  await testDb.exec("DELETE FROM job_queue");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("管理者の判定（docs/decisions/system-status.md の 5）", () => {
  const paths = [
    "/api/v1/admin/status",
    "/api/v1/admin/job-runs",
    "/api/v1/admin/job-runs/summary",
    "/api/v1/admin/samples",
    "/api/v1/admin/health-events",
  ];

  it("管理者でないユーザーには、どの管理者の API も 403（admin_required）を返す", async () => {
    const { platform } = setup({ adminEmails: ["someone-else@example.com"] });
    for (const path of paths) {
      const { status, body } = await get<{ error: { code: string } }>(platform, path);
      expect(status, path).toBe(403);
      expect(body.error.code, path).toBe("admin_required");
    }
  });

  it("管理者でなければ、入力が正しくなくても 403（入力を確かめる前に断る）", async () => {
    const { platform } = setup({ adminEmails: [] });
    for (const path of [
      "/api/v1/admin/job-runs?limit=0",
      "/api/v1/admin/job-runs?cursor=x",
      "/api/v1/admin/job-runs/summary?bucket=5m",
      "/api/v1/admin/health-events?limit=0",
      "/api/v1/admin/health-events?cursor=x",
    ]) {
      expect((await requestApp(platform, path)).status, path).toBe(403);
    }
  });

  it("ADMIN_EMAILS がなければ、管理者はいない（誰にも 403）", async () => {
    const { platform } = setup({ adminEmails: [] });
    for (const path of paths) {
      expect((await requestApp(platform, path)).status, path).toBe(403);
    }
  });

  it("認証のないリクエストは 401", async () => {
    const { platform } = setup();
    for (const path of paths) {
      expect((await requestApp(platform, path, { token: null })).status, path).toBe(401);
    }
  });

  it("MCP 用のトークンは、管理者のものでも REST の管理者の API には使えない（401）", async () => {
    const { platform } = setup();
    const { token } = await createAccessToken(platform.db, {
      userId: TEST_USER.id,
      name: "admin mcp test",
      now: new Date(),
      purpose: "mcp",
      scopes: ["read", "write"],
    });
    for (const path of paths) {
      expect((await requestApp(platform, path, { token })).status, path).toBe(401);
    }
  });

  it("ブラウザのセッションでも、管理者なら読める", async () => {
    const admin = await createUser();
    const { platform } = setup({ adminEmails: [admin.email] });
    const headers = await createSessionHeaders(admin.id);
    const response = await requestApp(platform, "/api/v1/admin/status", { token: null, headers });
    expect(response.status).toBe(200);
  });

  it("/me の isAdmin は、管理者なら true、そうでなければ false", async () => {
    const { platform: admin } = setup();
    expect(await get(admin, "/api/v1/me")).toEqual({
      status: 200,
      body: { user: TEST_USER, isAdmin: true },
    });
    const { platform: notAdmin } = setup({ adminEmails: [] });
    expect((await get<{ isAdmin: boolean }>(notAdmin, "/api/v1/me")).body.isAdmin).toBe(false);
  });
});

describe("実行の記録の一覧（docs/decisions/system-status.md の 6）", () => {
  it("新しい順に返し、対象やメッセージは出さない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { platform, queue, advance } = setup();
    const secret = `secret-${crypto.randomUUID()}`;
    await run(queue, { type: "fetch-feed", feedId: "feed-secret" }, async () => {});
    advance(MINUTE);
    await run(queue, { type: "judge-tags", userId: "other-user-id" }, async () => {
      throw Object.assign(new Error(`failed for ${secret}`), { code: "SQLITE_BUSY" });
    });

    const response = await requestApp(platform, "/api/v1/admin/job-runs");
    const text = await response.text();
    const body = JSON.parse(text) as { runs: JobRunJson[]; nextCursor: string | null };
    expect(body.runs.map((r) => [r.type, r.result, r.errorKind, r.attempt])).toEqual([
      ["judge-tags", "retrying", "SQLITE_BUSY", 1],
      ["fetch-feed", "succeeded", null, 1],
    ]);
    expect(body.nextCursor).toBeNull();
    for (const hidden of ["feed-secret", "other-user-id", secret]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("種類・結果・仕事の行の ID・期間で絞れる", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { platform, queue, advance } = setup();
    const failing = async () => {
      throw new Error("boom");
    };
    await run(queue, { type: "clean-up" }, async () => {}); // START
    advance(HOUR);
    await run(queue, { type: "index-article-search" }, failing); // START + 1h
    advance(RETRY_DELAY_MS);
    // やり直しを上限まで回して、同じ仕事の行の ID に 3 回の記録を残す
    for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) {
      expect(await queue.runDue(failing)).toBe(1);
      advance(RETRY_DELAY_MS);
    }

    const list = async (query: string) =>
      (await get<{ runs: JobRunJson[] }>(platform, `/api/v1/admin/job-runs?${query}`)).body.runs;

    expect((await list("type=clean-up")).map((r) => r.type)).toEqual(["clean-up"]);
    expect(await list("type=clean-up&result=retrying")).toEqual([]);
    expect((await list("type=index-article-search&result=retrying")).map((r) => r.attempt)).toEqual(
      [2, 1],
    );
    expect((await list("result=gave_up")).map((r) => r.attempt)).toEqual([MAX_ATTEMPTS]);
    const [failed] = await list("type=index-article-search&result=retrying");
    expect((await list(`jobId=${failed?.jobId}`)).map((r) => [r.attempt, r.result])).toEqual([
      [3, "gave_up"],
      [2, "retrying"],
      [1, "retrying"],
    ]);
    // since はその時刻を含み、until は含まない
    const hourLater = new Date(START.getTime() + HOUR).toISOString();
    expect((await list(`since=${hourLater}`)).map((r) => r.type)).toEqual([
      "index-article-search",
      "index-article-search",
      "index-article-search",
    ]);
    expect((await list(`until=${hourLater}`)).map((r) => r.type)).toEqual(["clean-up"]);
    expect(await list(`until=${START.toISOString()}`)).toEqual([]);
  });

  it("ページで送り、最後のページでは nextCursor を返さない", async () => {
    const { platform, queue, advance } = setup();
    for (let i = 0; i < 5; i++) {
      await run(queue, { type: "clean-up" }, async () => {});
      advance(i < 2 ? 0 : MINUTE); // 同じ時刻の記録も、ID の順で重ならず送る
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor === null ? "limit=2" : `limit=2&cursor=${cursor}`;
      const { body } = await get<{ runs: JobRunJson[]; nextCursor: string | null }>(
        platform,
        `/api/v1/admin/job-runs?${query}`,
      );
      seen.push(...body.runs.map((r) => r.id));
      cursor = body.nextCursor;
      pages++;
    } while (cursor !== null);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(5);
    const all = (await get<{ runs: JobRunJson[] }>(platform, "/api/v1/admin/job-runs")).body.runs;
    expect(seen).toEqual(all.map((r) => r.id));
  });

  it("件数の上限ちょうどは受け、超えるか、読めない位置は 400", async () => {
    const { platform } = setup();
    expect(
      (await requestApp(platform, `/api/v1/admin/job-runs?limit=${JOB_RUN_PAGE_MAX}`)).status,
    ).toBe(200);
    expect(
      (await requestApp(platform, `/api/v1/admin/job-runs?limit=${JOB_RUN_PAGE_MAX + 1}`)).status,
    ).toBe(400);
    expect((await requestApp(platform, "/api/v1/admin/job-runs?limit=0")).status).toBe(400);
    const bad = await get<{ error: { code: string } }>(platform, "/api/v1/admin/job-runs?cursor=x");
    expect(bad).toEqual({
      status: 400,
      body: { error: expect.objectContaining({ code: "invalid_cursor" }) },
    });
  });
});

describe("実行の記録の集計（docs/decisions/system-status.md の 6）", () => {
  it("区切り × 種類ごとに、結果ごとの数とかかった時間の合計と最大を返す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { platform, queue, advance } = setup();
    const taking = (ms: number) => async () => advance(ms);
    await run(queue, { type: "clean-up" }, taking(1000));
    await run(queue, { type: "clean-up" }, taking(3000));
    await run(queue, { type: "index-article-search" }, async () => {
      throw new Error("boom");
    });
    // やり直しを待つ行は、この集計では使わないので片付けておく
    await testDb.exec("DELETE FROM job_queue");
    advance(HOUR);
    await run(queue, { type: "clean-up" }, taking(500));

    const since = START.toISOString();
    const until = new Date(START.getTime() + 2 * HOUR).toISOString();
    const { status, body } = await get<{ buckets: unknown[]; bucket: string }>(
      platform,
      `/api/v1/admin/job-runs/summary?since=${since}&until=${until}&bucket=1h`,
    );
    expect(status).toBe(200);
    expect(body.bucket).toBe("1h");
    expect(body.buckets).toEqual([
      {
        start: START.toISOString(),
        type: "clean-up",
        succeeded: 2,
        retrying: 0,
        gaveUp: 0,
        totalDurationMs: 4000,
        maxDurationMs: 3000,
      },
      {
        start: START.toISOString(),
        type: "index-article-search",
        succeeded: 0,
        retrying: 1,
        gaveUp: 0,
        totalDurationMs: 0,
        maxDurationMs: 0,
      },
      {
        start: new Date(START.getTime() + HOUR).toISOString(),
        type: "clean-up",
        succeeded: 1,
        retrying: 0,
        gaveUp: 0,
        totalDurationMs: 500,
        maxDurationMs: 500,
      },
    ]);
  });

  it("既定は直近 24 時間を 1 時間ごと。since が until より前でないか、区切りが多すぎれば 400", async () => {
    const { platform, now } = setup();
    const { body } = await get<{ since: string; until: string; bucket: string }>(
      platform,
      "/api/v1/admin/job-runs/summary",
    );
    expect(body).toMatchObject({
      since: new Date(now().getTime() - 24 * HOUR).toISOString(),
      until: now().toISOString(),
      bucket: "1h",
    });

    const at = (ms: number) => new Date(START.getTime() + ms).toISOString();
    const summary = async (query: string) =>
      (await requestApp(platform, `/api/v1/admin/job-runs/summary?${query}`)).status;
    expect(await summary(`since=${at(0)}&until=${at(0)}`)).toBe(400);
    // 10 分の区切りで、ちょうど上限の数は受け、1 つ多ければ断る
    expect(
      await summary(`since=${at(0)}&until=${at(MAX_SUMMARY_BUCKETS * 10 * MINUTE)}&bucket=10m`),
    ).toBe(200);
    expect(
      await summary(
        `since=${at(0)}&until=${at((MAX_SUMMARY_BUCKETS + 1) * 10 * MINUTE)}&bucket=10m`,
      ),
    ).toBe(400);
    expect(await summary("bucket=5m")).toBe(400);
    // 範囲の両端が区切りの途中なら、両端の区切りも数える（範囲の長さは上限ちょうどでも、区切りは 1 つ多い）
    expect(
      await summary(
        `since=${at(MINUTE)}&until=${at(MINUTE + MAX_SUMMARY_BUCKETS * 10 * MINUTE)}&bucket=10m`,
      ),
    ).toBe(400);
    // since だけを指定すれば、until は今
    const sinceOnly = await get<{ until: string }>(
      platform,
      `/api/v1/admin/job-runs/summary?since=${new Date(now().getTime() - HOUR).toISOString()}`,
    );
    expect(sinceOnly).toEqual({
      status: 200,
      body: expect.objectContaining({ until: now().toISOString() }),
    });
  });
});

describe("今の状態（docs/decisions/system-status.md の 3、6）", () => {
  type StatusJson = {
    collectedAt: string;
    jobQueue: {
      type: string;
      unclaimedDue: number;
      oldestUnclaimedDueAt: string | null;
      oldestRunnableDueAt: string | null;
      unclaimedScheduled: number;
      claimedPending: number;
      claimedDue: number;
    }[];
    running: { type: string; attempt: number; startedAt: string }[];
  };

  it("ジョブの表を種類ごとに 4 つの区分で数え、今動いている仕事を返す。対象は出さない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { platform, queue, now } = setup();
    const at = (ms: number) => new Date(now().getTime() + ms);
    await queue.enqueue([{ type: "fetch-feed", feedId: "feed-secret" }], {
      runAt: at(-2 * MINUTE),
    });
    await queue.enqueue([{ type: "fetch-feed", feedId: "feed-2" }], { runAt: at(-MINUTE) });
    await queue.enqueue([{ type: "fetch-feed", feedId: "feed-3" }], { runAt: at(HOUR) });
    await platform.db
      .insert(jobQueue)
      .values([
        // 一度取り出し、借りの途中かやり直しを待つ行と、時期の来た行
        {
          id: "pending",
          job: JSON.stringify({ type: "judge-tags", userId: "other-user-id" }),
          slot: "tag-judge:other-user-id",
          attempts: 1,
          runAt: at(MINUTE),
        },
        {
          id: "due",
          job: JSON.stringify({ type: "clean-up" }),
          attempts: 2,
          runAt: at(-MINUTE),
        },
        { id: "broken", job: "{", attempts: 0, runAt: at(HOUR) },
      ])
      .run();

    // 時期の来た仕事を 1 つ動かしている間に読む（取り出すのは時期の古いものから）
    let release: () => void = () => {};
    const running = queue.runDue(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      1,
    );
    await vi.waitFor(() => expect(queue.running()).toHaveLength(1));

    const response = await requestApp(platform, "/api/v1/admin/status");
    const text = await response.text();
    const body = JSON.parse(text) as StatusJson;
    expect(body.collectedAt).toBe(now().toISOString());
    expect(body.running).toEqual([
      { type: "fetch-feed", attempt: 1, startedAt: now().toISOString() },
    ]);
    expect(body.jobQueue).toEqual([
      {
        type: "clean-up",
        unclaimedDue: 0,
        oldestUnclaimedDueAt: null,
        oldestRunnableDueAt: null,
        unclaimedScheduled: 0,
        claimedPending: 0,
        claimedDue: 1,
      },
      {
        // 動いている 1 つは、借りの途中として数える
        type: "fetch-feed",
        unclaimedDue: 1,
        oldestUnclaimedDueAt: at(-MINUTE).toISOString(),
        oldestRunnableDueAt: at(-MINUTE).toISOString(),
        unclaimedScheduled: 1,
        claimedPending: 1,
        claimedDue: 0,
      },
      {
        type: "invalid",
        unclaimedDue: 0,
        oldestUnclaimedDueAt: null,
        oldestRunnableDueAt: null,
        unclaimedScheduled: 1,
        claimedPending: 0,
        claimedDue: 0,
      },
      {
        type: "judge-tags",
        unclaimedDue: 0,
        oldestUnclaimedDueAt: null,
        oldestRunnableDueAt: null,
        unclaimedScheduled: 0,
        claimedPending: 1,
        claimedDue: 0,
      },
    ]);
    for (const hidden of ["feed-secret", "other-user-id"]) {
      expect(text).not.toContain(hidden);
    }
    release();
    await running;
  });

  it("保存容量（見積もりの使用量と上限、DB ファイルの大きさ）とプロセスのメモリを返す", async () => {
    const { platform } = setup();
    await testDb.exec("UPDATE storage_usage SET limit_bytes = 268435456 WHERE id = 1");
    const usage = await testDb
      .prepare("SELECT bytes FROM storage_usage WHERE id = 1")
      .first<{ bytes: number }>();
    const { body } = await get<{
      storage: { usedBytes: number; limitBytes: number; measured: boolean; databaseBytes: number };
      memory: { rssBytes: number; heapUsedBytes: number };
    }>(platform, "/api/v1/admin/status");
    expect(body.storage).toEqual({
      usedBytes: usage?.bytes,
      limitBytes: 268435456,
      measured: true,
      databaseBytes: expect.any(Number),
    });
    expect(body.storage.databaseBytes).toBeGreaterThan(0);
    expect(body.memory).toEqual(platform.memory());
  });

  it("ジョブの表の数は 15 秒使い回し、15 秒たったら数え直す。今動いている仕事は毎回読む", async () => {
    const { platform, queue, advance } = setup();
    const status = async () => (await get<StatusJson>(platform, "/api/v1/admin/status")).body;
    const first = await status();
    expect(first.jobQueue).toEqual([]);

    await queue.enqueue([{ type: "clean-up" }]);
    advance(STATUS_CACHE_MS - 1);
    const cached = await status();
    expect(cached.collectedAt).toBe(first.collectedAt);
    expect(cached.jobQueue).toEqual([]);

    advance(1);
    const fresh = await status();
    expect(fresh.collectedAt).not.toBe(first.collectedAt);
    expect(fresh.jobQueue.map((row) => [row.type, row.unclaimedDue])).toEqual([["clean-up", 1]]);
  });

  it("集めている途中は、15 秒を過ぎても同じ集計を待ち、15 秒は集め終えた時刻から数える", async () => {
    const { platform, advance } = setup();
    const original = platform.heavyRead.all.bind(platform.heavyRead);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const all = vi.spyOn(platform.heavyRead, "all").mockImplementation(async (query) => {
      await gate;
      return original(query);
    });

    const first = requestApp(platform, "/api/v1/admin/status");
    await vi.waitFor(() => expect(all).toHaveBeenCalledOnce());
    advance(STATUS_CACHE_MS + 1);
    const second = requestApp(platform, "/api/v1/admin/status");
    release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(all).toHaveBeenCalledTimes(READS_PER_COLLECT);

    // 集め終えたのは、時計を進めたあと。そこから 15 秒の手前までは使い回し、ちょうど 15 秒で数え直す
    advance(STATUS_CACHE_MS - 1);
    await requestApp(platform, "/api/v1/admin/status");
    expect(all).toHaveBeenCalledTimes(READS_PER_COLLECT);
    advance(1);
    await requestApp(platform, "/api/v1/admin/status");
    expect(all).toHaveBeenCalledTimes(2 * READS_PER_COLLECT);
  });

  it("集計に失敗したら使い回さず、次の求めで数え直す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { platform } = setup();
    const all = vi
      .spyOn(platform.heavyRead, "all")
      .mockRejectedValueOnce(new Error("worker crashed"));
    expect((await requestApp(platform, "/api/v1/admin/status")).status).toBe(500);
    expect((await requestApp(platform, "/api/v1/admin/status")).status).toBe(200);
    expect(all).toHaveBeenCalledTimes(1 + READS_PER_COLLECT);
  });

  it("同時の求めは 1 回の集計にまとめる", async () => {
    const { platform } = setup();
    const all = vi.spyOn(platform.heavyRead, "all");
    const responses = await Promise.all(
      [1, 2, 3].map(() => requestApp(platform, "/api/v1/admin/status")),
    );
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(all).toHaveBeenCalledTimes(READS_PER_COLLECT);
  });
});
