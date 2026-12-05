import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_SAMPLES_PER_RESPONSE } from "../../src/api/admin";
import { BACKLOG_NAMES } from "../../src/db/backlogs";
import { runJob } from "../../src/jobs";
import { runCleanUp } from "../../src/jobs/clean-up";
import { runScheduled } from "../../src/jobs/schedule";
import type { Platform } from "../../src/platform";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import { createSystemSampler } from "../../src/system-status/sampler";
import { testDb } from "../db";
import { TEST_USER } from "../fixtures/user";
import { createTestPlatform, requestApp, subscribeFeed } from "../helpers";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
/** 10 分の区切りの時刻 */
const SLOT = new Date("2026-11-29T03:10:00Z");

function admin(overrides: Partial<Platform> = {}) {
  const { platform, enqueued } = createTestPlatform({ now: () => SLOT, ...overrides });
  platform.auth = { ...platform.auth, adminEmails: new Set([TEST_USER.email]) };
  return { platform, enqueued };
}

const sampleRows = async () =>
  (await testDb.prepare("SELECT * FROM system_samples ORDER BY taken_at").all()).results;

/** 標本を 1 行、直接入れる（10 分おきに数百行を作るのは、定期実行を回すには多すぎるため） */
async function insertSample(takenAt: number) {
  await testDb
    .prepare(
      `INSERT INTO system_samples (taken_at, backlogs, job_queue, storage_used_bytes, storage_limit_bytes,
        database_bytes, rss_bytes, heap_used_bytes) VALUES (?, '[]', '[]', 1, 2, 3, 4, 5)`,
    )
    .bind(takenAt)
    .run();
}

/** first から stepMs おきに count 行の標本を、1 つの文で入れる */
async function insertSamples(first: number, count: number, stepMs: number) {
  await testDb
    .prepare(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ? - 1)
      INSERT INTO system_samples (taken_at, backlogs, job_queue, storage_used_bytes, storage_limit_bytes,
        database_bytes, rss_bytes, heap_used_bytes)
      SELECT ? + i * ?, '[]', '[]', 1, 2, 3, 4, 5 FROM n`,
    )
    .bind(count, first, stepMs)
    .run();
}

beforeEach(async () => {
  await testDb.exec("DELETE FROM system_samples");
  await testDb.exec("DELETE FROM feeds");
  await testDb.exec(
    "UPDATE storage_usage SET limit_bytes = 268435456, feed_limit_bytes = 268435456 WHERE id = 1",
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("標本（docs/decisions/system-status.md の 3）", () => {
  it("10 分の区切りの定期実行で 1 行取り、5 分の区切りでは取らない", async () => {
    const { platform } = admin();
    const sampler = createSystemSampler(platform);
    await runScheduled(platform, new Date(SLOT.getTime() - 5 * MINUTE), { sampler });
    await runScheduled(platform, SLOT, { sampler });
    await sampler.stop();

    const rows = await sampleRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      taken_at: SLOT.getTime(),
      storage_limit_bytes: 268435456,
      rss_bytes: platform.memory().rssBytes,
      heap_used_bytes: platform.memory().heapUsedBytes,
    });
    const backlogs = JSON.parse(String(rows[0]?.backlogs)) as { name: string }[];
    expect(backlogs.map((row) => row.name)).toEqual([...BACKLOG_NAMES]);
    expect(Number(rows[0]?.database_bytes)).toBeGreaterThan(0);
  });

  it("同じ区切りの時刻の行は 1 つだけ", async () => {
    const { platform } = admin();
    for (let i = 0; i < 2; i++) {
      const sampler = createSystemSampler(platform);
      await runScheduled(platform, SLOT, { sampler });
      await sampler.stop();
    }
    expect(await sampleRows()).toHaveLength(1);
  });

  it("標本が重い読み取りの待ちで長引いても、定期実行は待たずに取得を積む。前の標本が終わるまで次は取らない", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { platform, enqueued } = admin();
    // 取得の時期が、定期実行の時刻（SLOT）より前に来ているフィード
    await subscribeFeed(platform, { now: new Date(SLOT.getTime() - 10 * MINUTE) });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = platform.heavyRead.all.bind(platform.heavyRead);
    platform.heavyRead = {
      all: async (query) => {
        await gate;
        return original(query);
      },
    };
    const sampler = createSystemSampler(platform);

    // 標本が終わっていなくても、定期実行は終わり、取得の仕事を積んでいる
    await runScheduled(platform, SLOT, { sampler });
    expect(enqueued.some((job) => job.type === "fetch-feed")).toBe(true);
    expect(await sampleRows()).toEqual([]);

    // 次の区切りでも、前の標本が走っていれば取らずにログに出す
    const next = new Date(SLOT.getTime() + 10 * MINUTE);
    await runScheduled(platform, next, { sampler });
    expect(warnings).toHaveBeenCalledWith(
      "skipping a system sample; the previous one is still running",
      { scheduledTime: next.toISOString() },
    );

    // 止めるときは、走っている標本の終わりを待つ
    let stopped = false;
    const stopping = sampler.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect((await sampleRows()).map((row) => row.taken_at)).toEqual([SLOT.getTime()]);

    // 止めたあとは取らない
    await runScheduled(platform, new Date(SLOT.getTime() + 20 * MINUTE), { sampler });
    await sampler.stop();
    expect(await sampleRows()).toHaveLength(1);
  });

  it("取れなかった回は行を作らずにログに出し、定期実行は止めない。同じ sampler で次の区切りに取る", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { platform } = admin();
    const original = platform.heavyRead.all.bind(platform.heavyRead);
    let fail = true;
    platform.heavyRead = {
      all: async (query) => {
        if (fail) throw new Error("worker crashed");
        return original(query);
      },
    };
    // 本番と同じく、1 つの sampler を使い続ける
    const sampler = createSystemSampler(platform);
    await expect(runScheduled(platform, SLOT, { sampler })).resolves.toBeUndefined();
    await vi.waitFor(() =>
      expect(warnings).toHaveBeenCalledWith("could not take a system sample", expect.anything()),
    );
    expect(await sampleRows()).toEqual([]);

    fail = false;
    const next = new Date(SLOT.getTime() + 10 * MINUTE);
    await runScheduled(platform, next, { sampler });
    await vi.waitFor(async () =>
      expect((await sampleRows()).map((row) => row.taken_at)).toEqual([next.getTime()]),
    );
    // 成功したあとも、次の区切りで取る
    const third = new Date(SLOT.getTime() + 20 * MINUTE);
    await runScheduled(platform, third, { sampler });
    await sampler.stop();
    expect((await sampleRows()).map((row) => row.taken_at)).toEqual([
      next.getTime(),
      third.getTime(),
    ]);
  });
});

describe("標本の片付け（docs/decisions/system-status.md の 4）", () => {
  it("既定の 30 日より古い標本を 1 日 1 回の片付けで消し、ちょうど 30 日前のものは残す", async () => {
    const { platform } = admin();
    await insertSample(SLOT.getTime() - 30 * DAY - 10 * MINUTE);
    await insertSample(SLOT.getTime() - 30 * DAY);
    await runJob(platform, { type: "clean-up" });
    expect((await sampleRows()).map((row) => row.taken_at)).toEqual([SLOT.getTime() - 30 * DAY]);
  });

  it("残す日数は設定で変えられる", async () => {
    const { platform } = admin({
      configValues: defaultConfigValues({ jobRunRetentionDays: 7, systemSampleRetentionDays: 1 }),
    });
    await insertSample(SLOT.getTime() - DAY - 10 * MINUTE);
    await insertSample(SLOT.getTime() - DAY);
    expect((await runCleanUp(platform)).systemSamples).toBe(1);
    expect((await sampleRows()).map((row) => row.taken_at)).toEqual([SLOT.getTime() - DAY]);
  });
});

describe("標本の API（docs/decisions/system-status.md の 6）", () => {
  type SamplesJson = {
    since: string;
    until: string;
    stepMinutes: number;
    samples: { takenAt: string; storage: { usedBytes: number }; backlogs: unknown[] }[];
  };
  const read = async (platform: Platform, query = "") => {
    const response = await requestApp(platform, `/api/v1/admin/samples${query}`);
    return { status: response.status, body: (await response.json()) as SamplesJson };
  };

  it("管理者でなければ 403", async () => {
    const { platform } = createTestPlatform({ now: () => SLOT });
    expect((await requestApp(platform, "/api/v1/admin/samples")).status).toBe(403);
  });

  it("期間の標本を古い順に返す。since は含み、until は含まない。既定は直近 24 時間", async () => {
    const { platform } = admin();
    for (const offset of [25 * 60, 60, 20, 10, 0])
      await insertSample(SLOT.getTime() - offset * MINUTE);

    const all = await read(platform);
    expect(all.status).toBe(200);
    expect(all.body.stepMinutes).toBe(10);
    expect(all.body.samples.map((s) => s.takenAt)).toEqual(
      [60, 20, 10].map((offset) => new Date(SLOT.getTime() - offset * MINUTE).toISOString()),
    );

    const since = new Date(SLOT.getTime() - 20 * MINUTE).toISOString();
    const until = SLOT.toISOString();
    const range = await read(platform, `?since=${since}&until=${until}`);
    expect(range.body.samples.map((s) => s.takenAt)).toEqual([
      since,
      new Date(SLOT.getTime() - 10 * MINUTE).toISOString(),
    ]);
    expect((await read(platform, `?since=${until}&until=${until}`)).status).toBe(400);
  });

  it("範囲の標本が上限を超えるときは、10 分の倍数の間隔で間引き、上限ちょうどなら間引かない", async () => {
    const { platform } = admin();
    const start = SLOT.getTime() - MAX_SAMPLES_PER_RESPONSE * 10 * MINUTE;
    await insertSamples(start, MAX_SAMPLES_PER_RESPONSE + 1, 10 * MINUTE);

    // 上限ちょうど（[start, SLOT) に 1,000 個）は間引かない
    const exact = await read(
      platform,
      `?since=${new Date(start).toISOString()}&until=${SLOT.toISOString()}`,
    );
    expect(exact.body.stepMinutes).toBe(10);
    expect(exact.body.samples).toHaveLength(MAX_SAMPLES_PER_RESPONSE);

    // 1 つ多い（[start, SLOT + 10 分) に 1,001 個）と、20 分おきに間引く
    const over = await read(
      platform,
      `?since=${new Date(start).toISOString()}&until=${new Date(SLOT.getTime() + 10 * MINUTE).toISOString()}`,
    );
    expect(over.body.stepMinutes).toBe(20);
    // 20 分の区切りごとに 1 つ。範囲は 20 分の区切りの途中から始まるかどうかで、501 か 500 になる
    const buckets =
      Math.floor((SLOT.getTime() + 10 * MINUTE - 1) / (20 * MINUTE)) -
      Math.floor(start / (20 * MINUTE)) +
      1;
    expect(over.body.samples).toHaveLength(buckets);
  });

  it("範囲の始まりが区切りの途中でも、返す数は上限に収まり、いちばん新しい標本を落とさない", async () => {
    const { platform } = admin();
    // 2,000 個の 10 分の区切り。20 分の間隔だと、始まりが区切りの途中なので 1,001 個にかかる
    const start = SLOT.getTime() - 2000 * 10 * MINUTE;
    expect(start % (20 * MINUTE)).not.toBe(0);
    await insertSamples(start, 2000, 10 * MINUTE);
    const { body } = await read(
      platform,
      `?since=${new Date(start).toISOString()}&until=${SLOT.toISOString()}`,
    );
    expect(body.samples.length).toBeLessThanOrEqual(MAX_SAMPLES_PER_RESPONSE);
    expect(body.stepMinutes).toBe(30);
    expect(body.samples.at(-1)?.takenAt).toBe(
      new Date(Math.floor((SLOT.getTime() - 1) / (30 * MINUTE)) * 30 * MINUTE).toISOString(),
    );
  });

  it("間引くとき、区切りの頭の標本が欠けていても、その区切りのほかの標本を返す", async () => {
    const { platform } = admin();
    // 20 分の区切りの頭（:00、:20、:40）が欠け、:10、:30、:50 だけがある
    const base = Math.floor(SLOT.getTime() / (20 * MINUTE)) * 20 * MINUTE - 20 * 1000 * MINUTE;
    await insertSamples(base + 10 * MINUTE, 1000, 20 * MINUTE);
    const since = new Date(base).toISOString();
    const until = new Date(base + 2000 * 10 * MINUTE).toISOString();
    const { body } = await read(platform, `?since=${since}&until=${until}`);
    expect(body.stepMinutes).toBe(20);
    expect(body.samples).toHaveLength(1000);
  });

  it("標本に、1 回に拾える数、遅れとみなす長さ、起点、遅れの状態を残して返し、前の版の行では null を返す", async () => {
    // 保存容量の本文を測っていない待ち（最後に進んだ時刻から測る仕組み）を、起動から 61 分たった時刻に取る
    await testDb.exec("DELETE FROM content_sizes");
    await testDb.exec("DELETE FROM backlog_progress");
    await testDb.exec("INSERT INTO content_sizes (key, bytes) VALUES ('feed/unmeasured', NULL)");
    const startedAt = new Date(SLOT.getTime() - 61 * MINUTE);
    const { platform } = admin({ startedAt });
    const sampler = createSystemSampler(platform);
    await runScheduled(platform, SLOT, { sampler });
    await sampler.stop();
    // 前の版の sendo が取った行（2 つの値と状態を持たない）
    const old = SLOT.getTime() - 10 * MINUTE;
    await testDb
      .prepare(
        `INSERT INTO system_samples (taken_at, backlogs, job_queue, storage_used_bytes, storage_limit_bytes,
          database_bytes, rss_bytes, heap_used_bytes) VALUES (?, ?, '[]', 1, 2, 3, 4, 5)`,
      )
      .bind(
        old,
        JSON.stringify([
          { name: "storage-measure", pending: 1, oldestPendingAt: null, lastProgressAt: null },
        ]),
      )
      .run();

    const { body } = await read(
      platform,
      `?since=${new Date(old).toISOString()}&until=${new Date(SLOT.getTime() + MINUTE).toISOString()}`,
    );
    expect(body.samples).toHaveLength(2);
    const measure = (index: number) =>
      ((body.samples[index]?.backlogs ?? []) as { name: string }[]).find(
        (row) => row.name === "storage-measure",
      );
    expect(measure(0)).toEqual({
      name: "storage-measure",
      pending: 1,
      oldestPendingAt: null,
      lastProgressAt: null,
      perRunCount: null,
      waitedSince: null,
      delayAfterMinutes: null,
      state: null,
    });
    expect(measure(1)).toEqual({
      name: "storage-measure",
      pending: 1,
      oldestPendingAt: null,
      lastProgressAt: null,
      perRunCount: null,
      waitedSince: startedAt.toISOString(),
      delayAfterMinutes: 60,
      state: "delayed",
    });
    // 遅れとみなす長さをあとで変えても、取ったときの値と状態を返す（今の値で決め直さない）
    const { platform: changed } = admin({
      startedAt,
      configValues: { ...defaultConfigValues(), storageMeasureBacklogDelayMinutes: 120 },
    });
    const again = await read(
      changed,
      `?since=${new Date(old).toISOString()}&until=${new Date(SLOT.getTime() + MINUTE).toISOString()}`,
    );
    expect(
      ((again.body.samples[1]?.backlogs ?? []) as { name: string }[]).find(
        (row) => row.name === "storage-measure",
      ),
    ).toMatchObject({ delayAfterMinutes: 60, state: "delayed" });
    await testDb.exec("DELETE FROM content_sizes");
  });

  it("今の状態に、最後に取った標本の時刻を返す", async () => {
    const { platform } = admin();
    const before = await requestApp(platform, "/api/v1/admin/status");
    expect(((await before.json()) as { lastSampleAt: string | null }).lastSampleAt).toBeNull();
    await insertSample(SLOT.getTime() - 10 * MINUTE);
    await insertSample(SLOT.getTime());
    const after = await requestApp(admin().platform, "/api/v1/admin/status");
    expect(((await after.json()) as { lastSampleAt: string | null }).lastSampleAt).toBe(
      SLOT.toISOString(),
    );
  });
});
