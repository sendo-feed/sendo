import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insertArticles } from "../../src/db/articles";
import { subscribeMany } from "../../src/db/subscriptions";
import { runScheduled } from "../../src/jobs/schedule";
import type { Platform } from "../../src/platform";
import {
  createSqliteJobQueue,
  MAX_ATTEMPTS,
  RETRY_DELAY_MS,
} from "../../src/platform/node/job-queue";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import { createSystemSampler } from "../../src/system-status/sampler";
import { testDb } from "../db";
import { TEST_USER } from "../fixtures/user";
import { createTestPlatform, requestApp, subscribeFeed } from "../helpers";

/*
 * 健全性の指標（docs/decisions/system-status.md の 12）のうち、標本にある値から決めるもの（storage-usage、
 * memory、job-queue-delay）、実行の記録から決めるもの（job-gave-up、job-lease-expired）、記事とフィードから決める
 * もの（article-intake、feed-fetch-failure）、外のサービスの数から決めるもの（external-service。数え方は
 * test/system-status/external-calls.test.ts、discord-rest.test.ts、health-alerts.test.ts）。標本は本番と同じく
 * 10 分の区切りの定期実行で取り、記録の行で確かめる。保存容量の使用量、RSS、ジョブの表の待った長さ、窓の端の
 * 実行の記録、フィードの最後の取得の結果は、作るのに時間や量が要るので、表とメモリを直接決める。諦めることと、落ち続けた仕事を消すことは、
 * 本番と同じくジョブの表で起こす。
 */

const MINUTE = 60 * 1000;
const MIB = 1024 * 1024;
const SLOT_MS = 10 * MINUTE;
/** 保存容量の上限（STORAGE_LIMIT_MIB を 250 にする。80% と 90% がちょうど整数のバイトになる） */
const LIMIT_BYTES = 250 * MIB;

function slots() {
  const base = Math.ceil(Date.now() / SLOT_MS) * SLOT_MS;
  return (i: number) => new Date(base + i * SLOT_MS);
}

/** 管理者として使う Platform。時計は clock.now、RSS は memory.rssBytes で決める */
function admin(overrides: Partial<Platform> = {}) {
  const clock = { now: new Date() };
  const memory = { rssBytes: 100 * MIB };
  const base = createTestPlatform().platform;
  const { platform } = createTestPlatform({
    now: () => clock.now,
    memory: () => ({ rssBytes: memory.rssBytes, heapUsedBytes: 40 * MIB }),
    configValues: defaultConfigValues({ storageLimitMib: 250 }),
    ...overrides,
    auth: { ...base.auth, adminEmails: new Set([TEST_USER.email]) },
  });
  return { platform, clock, memory };
}

/** 本番と同じく、10 分の区切りの定期実行で標本を取り、終わるまで待つ */
async function sample(platform: Platform, clock: { now: Date }, at: Date) {
  clock.now = at;
  const sampler = createSystemSampler(platform);
  await runScheduled(platform, at, { sampler });
  await sampler.stop();
}

type EventRow = {
  metric: string;
  target: string;
  state: string;
  last_state: string;
  started_at: number;
  last_bad_at: number;
  ended_at: number | null;
  worst_value: number | null;
  unit: string | null;
  critical_streak: number;
};

const events = async (metric: string) =>
  (
    await testDb
      .prepare("SELECT * FROM health_events WHERE metric = ? ORDER BY started_at, target")
      .bind(metric)
      .all<EventRow>()
  ).results;

const setUsedBytes = (bytes: number) =>
  testDb.exec(
    `UPDATE storage_usage SET bytes = ${bytes}, limit_bytes = ${LIMIT_BYTES} WHERE id = 1`,
  );

/** ジョブの表に、取り出したことのない行を直接入れる（時期を過去にするため） */
async function queueRow(input: {
  id: string;
  type: string;
  runAt: Date;
  attempts?: number;
  discordFeedId?: string;
  slot?: string;
}) {
  await testDb
    .prepare(
      "INSERT INTO job_queue (id, job, discord_feed_id, slot, attempts, run_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(
      input.id,
      JSON.stringify({ type: input.type, feedId: "f" }),
      input.discordFeedId ?? null,
      input.slot ?? null,
      input.attempts ?? 0,
      input.runAt.getTime(),
    )
    .run();
}

/** Discord の購読のフィード。failedUntil を渡すと、その時刻まで取得を待つ、失敗したフィードにする */
async function discordFeed(id: string, failedUntil: Date | null) {
  await testDb
    .prepare(
      "INSERT OR IGNORE INTO discord_connections (id, user_id, discord_user_id) VALUES ('conn', ?, 'discord-user')",
    )
    .bind(TEST_USER.id)
    .run();
  await testDb
    .prepare(
      `INSERT INTO feeds (id, url, discord_connection_id, discord_cursor, next_fetch_at, last_error_code, created_at)
       VALUES (?, ?, 'conn', '0', ?, ?, 0)`,
    )
    .bind(
      id,
      `https://discord.com/channels/1/${id}`,
      (failedUntil ?? new Date(0)).getTime(),
      failedUntil === null ? null : "http_error",
    )
    .run();
}

let savedUsage: { bytes: number; limit_bytes: number } | null = null;

beforeEach(async () => {
  await testDb.exec("DELETE FROM health_events");
  await testDb.exec("DELETE FROM system_samples");
  await testDb.exec("DELETE FROM job_queue");
  await testDb.exec("DELETE FROM job_runs");
  await testDb.exec("DELETE FROM user_articles");
  await testDb.exec("DELETE FROM articles");
  await testDb.exec("DELETE FROM subscriptions");
  await testDb.exec("DELETE FROM feeds");
  await testDb.exec("DELETE FROM content_sizes");
  await testDb.exec("DELETE FROM discord_connections WHERE id = 'conn'");
  savedUsage = await testDb
    .prepare("SELECT bytes, limit_bytes FROM storage_usage WHERE id = 1")
    .first<{ bytes: number; limit_bytes: number }>();
  await setUsedBytes(0);
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (savedUsage !== null) {
    await testDb.exec(
      `UPDATE storage_usage SET bytes = ${savedUsage.bytes}, limit_bytes = ${savedUsage.limit_bytes} WHERE id = 1`,
    );
  }
});

describe("保存容量（storage-usage）", () => {
  it("ちょうど 80% は ok、80% を 1 バイト超えると warning、ちょうど 90% で critical。値は切り捨てた百分率", async () => {
    const { platform, clock } = admin();
    const slot = slots();

    await setUsedBytes(LIMIT_BYTES * 0.8);
    await sample(platform, clock, slot(0));
    expect(await events("storage-usage")).toEqual([]);

    await setUsedBytes(LIMIT_BYTES * 0.8 + 1);
    await sample(platform, clock, slot(1));
    expect(await events("storage-usage")).toEqual([
      expect.objectContaining({
        target: "",
        state: "warning",
        started_at: slot(1).getTime(),
        worst_value: 80,
        unit: "percent",
      }),
    ]);

    await setUsedBytes(LIMIT_BYTES * 0.9);
    await sample(platform, clock, slot(2));
    expect(await events("storage-usage")).toEqual([
      expect.objectContaining({
        state: "critical",
        last_state: "critical",
        worst_value: 90,
        critical_streak: 1,
        ended_at: null,
      }),
    ]);

    // 片付けで 80% 以下に戻れば終える
    await setUsedBytes(LIMIT_BYTES * 0.5);
    await sample(platform, clock, slot(3));
    expect((await events("storage-usage"))[0]?.ended_at).toBe(slot(3).getTime());
  });

  it("使用量の集計が終わっていない間は分からないとして、行を作らず、続いている行も変えない", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    await setUsedBytes(LIMIT_BYTES * 0.95);
    await sample(platform, clock, slot(0));
    expect(await events("storage-usage")).toHaveLength(1);

    // 大きさを測っていない本文がある（集計の途中）。使用量が小さく見えても終えない
    await testDb.exec("INSERT INTO content_sizes (key, bytes) VALUES ('feed/unmeasured', NULL)");
    await setUsedBytes(0);
    await sample(platform, clock, slot(1));
    expect(await events("storage-usage")).toEqual([
      expect.objectContaining({
        last_bad_at: slot(0).getTime(),
        ended_at: null,
        critical_streak: 1,
      }),
    ]);

    // 集計が終わっていない標本は、標本にもそう残る
    const samples = await testDb
      .prepare("SELECT storage_measured FROM system_samples ORDER BY taken_at")
      .all<{ storage_measured: number }>();
    expect(samples.results.map((row) => row.storage_measured)).toEqual([1, 0]);
  });
});

describe("メモリ（memory）", () => {
  it("RSS がちょうど目安なら ok、1 バイト超えると critical。値は MiB の切り捨て。目安は環境変数で変わる", async () => {
    const { platform, clock, memory } = admin();
    const slot = slots();
    memory.rssBytes = 2560 * MIB;
    await sample(platform, clock, slot(0));
    expect(await events("memory")).toEqual([]);

    memory.rssBytes = 2560 * MIB + 1;
    await sample(platform, clock, slot(1));
    expect(await events("memory")).toEqual([
      expect.objectContaining({
        target: "",
        state: "critical",
        worst_value: 2560,
        unit: "mebibytes",
      }),
    ]);

    const raised = admin({ configValues: defaultConfigValues({ memoryRssCriticalMib: 3072 }) });
    raised.memory.rssBytes = 3000 * MIB;
    await sample(raised.platform, raised.clock, slot(2));
    expect((await events("memory"))[0]?.ended_at).toBe(slot(2).getTime());
  });
});

describe("ジョブの表の遅れ（job-queue-delay）", () => {
  it("種類ごとに、時期の来た取り出したことのない行のいちばん古い時期から測り、30 分ちょうどは ok、超えると critical", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    const at = slot(0);
    await queueRow({ id: "a", type: "extract-page", runAt: new Date(at.getTime() - 30 * MINUTE) });
    await queueRow({ id: "b", type: "extract-page", runAt: new Date(at.getTime() - MINUTE) });
    await queueRow({
      id: "c",
      type: "send-bell-notification",
      runAt: new Date(at.getTime() - 30 * MINUTE - 1),
    });
    // 時期の来ていない行と、一度取り出した行は数えない
    await queueRow({ id: "d", type: "clean-up", runAt: new Date(at.getTime() + MINUTE) });
    await queueRow({
      id: "e",
      type: "clean-up",
      runAt: new Date(at.getTime() - 60 * MINUTE),
      attempts: 1,
    });
    // 枠で待つ行は数える
    await queueRow({
      id: "f",
      type: "backfill-article-analyses",
      runAt: new Date(at.getTime() - 45 * MINUTE),
      slot: "article-analysis-backfill",
    });

    await sample(platform, clock, at);
    const rows = await events("job-queue-delay");
    expect(rows.map((row) => [row.target, row.state, row.worst_value, row.unit])).toEqual([
      ["backfill-article-analyses", "critical", 45, "minutes"],
      ["send-bell-notification", "critical", 30, "minutes"],
    ]);

    // 片付けば、判定に出なくなった種類の行は終える
    await testDb.exec("DELETE FROM job_queue");
    await sample(platform, clock, slot(1));
    expect(
      (await events("job-queue-delay")).every((row) => row.ended_at === slot(1).getTime()),
    ).toBe(true);
  });

  it("取得に失敗した Discord の購読の、待機の行は除き、待機の明けた行と、失敗していない購読の行は数える", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    const at = slot(0);
    const old = new Date(at.getTime() - 2 * 60 * MINUTE);
    // 失敗して、次の取得の時刻（stalled なら 7 日先）まで待つフィード
    await discordFeed("waiting", new Date(at.getTime() + 7 * 24 * 60 * MINUTE));
    await queueRow({ id: "w", type: "fetch-discord", runAt: old, discordFeedId: "waiting" });

    await sample(platform, clock, at);
    expect(await events("job-queue-delay")).toEqual([]);
    // 今の状態の API では、待機の行も時期の来た行に数えたまま、除いた時期は null
    const status = await requestApp(platform, "/api/v1/admin/status");
    const body = (await status.json()) as {
      jobQueue: {
        type: string;
        oldestUnclaimedDueAt: string | null;
        oldestRunnableDueAt: string | null;
      }[];
    };
    expect(body.jobQueue).toEqual([
      expect.objectContaining({
        type: "fetch-discord",
        oldestUnclaimedDueAt: old.toISOString(),
        oldestRunnableDueAt: null,
      }),
    ]);

    // 待機の明けたフィードの行は数える
    await discordFeed("resumed", new Date(at.getTime() - MINUTE));
    await queueRow({ id: "r", type: "fetch-discord", runAt: old, discordFeedId: "resumed" });
    await sample(platform, clock, slot(1));
    expect(await events("job-queue-delay")).toEqual([
      expect.objectContaining({ target: "fetch-discord", state: "critical" }),
    ]);
  });
});

describe("標本の API", () => {
  it("使用量の集計が終わったかと、Discord の待機の行を除いた時期を返す。前の版の行は null", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    await queueRow({ id: "a", type: "extract-page", runAt: new Date(slot(0).getTime() - MINUTE) });
    await sample(platform, clock, slot(0));
    // 前の版の sendo が取った行（列も JSON の項目もない）
    await testDb
      .prepare(
        `INSERT INTO system_samples (taken_at, backlogs, job_queue, storage_used_bytes, storage_limit_bytes,
          database_bytes, rss_bytes, heap_used_bytes)
         VALUES (?, '[]', ?, 0, 0, 0, 0, 0)`,
      )
      .bind(
        slot(1).getTime(),
        JSON.stringify([
          {
            type: "extract-page",
            unclaimedDue: 1,
            oldestUnclaimedDueAt: slot(0).getTime(),
            unclaimedScheduled: 0,
            claimedPending: 0,
            claimedDue: 0,
          },
        ]),
      )
      .run();
    const response = await requestApp(
      platform,
      `/api/v1/admin/samples?since=${slot(0).toISOString()}&until=${slot(2).toISOString()}`,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      samples: {
        storage: { measured: boolean | null };
        gaveUpRuns: unknown;
        feedActivity: unknown;
        externalCalls: unknown;
        jobQueue: { oldestRunnableDueAt: string | null }[];
      }[];
    };
    expect(body.samples.map((row) => row.storage.measured)).toEqual([true, null]);
    expect(body.samples.map((row) => row.gaveUpRuns)).toEqual([[], null]);
    expect(body.samples.map((row) => row.externalCalls === null)).toEqual([false, true]);
    expect(body.samples.map((row) => row.feedActivity)).toEqual([
      { lastArticleAt: null, subscribedFeeds: 0, fetchAttempted: 0, fetchFailed: 0 },
      null,
    ]);
    expect(body.samples.map((row) => row.jobQueue[0]?.oldestRunnableDueAt)).toEqual([
      new Date(slot(0).getTime() - MINUTE).toISOString(),
      null,
    ]);
  });
});

/** 実行の記録を直接入れる（窓の端を決めるため） */
async function jobRun(input: { type: string; finishedAt: Date; errorKind?: string | null }) {
  await testDb
    .prepare(
      `INSERT INTO job_runs (id, job_id, type, attempt, result, error_kind, started_at, finished_at)
       VALUES (?, ?, ?, 3, 'gave_up', ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      crypto.randomUUID(),
      input.type,
      input.errorKind === undefined ? "Error" : input.errorKind,
      input.finishedAt.getTime(),
      input.finishedAt.getTime(),
    )
    .run();
}

describe("諦めた仕事（job-gave-up）と途中で落ちた仕事（job-lease-expired）", () => {
  it("ジョブの表で 3 回失敗して諦めた仕事を種類ごとに数え、1 件で warning、3 件で critical", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    clock.now = new Date(slot(0).getTime() - 50 * MINUTE);
    const queue = createSqliteJobQueue(platform.db, { now: () => clock.now });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    /** 本番と同じく、ジョブの表で失敗し続けて諦める */
    const giveUp = async (articleId: string) => {
      await queue.enqueue([{ type: "extract-page", articleId }]);
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        expect(
          await queue.runDue(async () => {
            throw new TypeError("boom");
          }),
        ).toBe(1);
        clock.now = new Date(clock.now.getTime() + RETRY_DELAY_MS);
      }
    };
    await giveUp("a1");
    await sample(platform, clock, slot(0));
    expect(await events("job-gave-up")).toEqual([
      expect.objectContaining({
        target: "extract-page",
        state: "warning",
        worst_value: 1,
        unit: "runs",
      }),
    ]);

    clock.now = new Date(slot(0).getTime() + MINUTE);
    await giveUp("a2");
    await giveUp("a3");
    await sample(platform, clock, slot(1));
    expect(await events("job-gave-up")).toEqual([
      expect.objectContaining({ state: "critical", last_state: "critical", worst_value: 3 }),
    ]);
    // 実行の記録の数は、今の状態の API にも出る
    const status = await requestApp(platform, "/api/v1/admin/status");
    const body = (await status.json()) as { gaveUpRuns: unknown };
    expect(body.gaveUpRuns).toEqual([{ type: "extract-page", gaveUp: 3, leaseExpired: 0 }]);
  });

  it("窓は直近 60 分：ちょうど 60 分前は数えず、それより新しいものは数える。数が 0 になれば行を終える", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    const at = slot(0);
    await jobRun({ type: "clean-up", finishedAt: new Date(at.getTime() - 60 * MINUTE) });
    await jobRun({
      type: "index-article-search",
      finishedAt: new Date(at.getTime() - 60 * MINUTE + 1),
    });
    // 中身の読めない仕事も数える
    await jobRun({ type: "invalid", finishedAt: at, errorKind: "invalid_job" });
    await sample(platform, clock, at);
    expect((await events("job-gave-up")).map((row) => [row.target, row.state])).toEqual([
      ["index-article-search", "warning"],
      ["invalid", "warning"],
    ]);

    // 60 分たてば窓から外れ、判定に出なくなった行は終える
    await sample(platform, clock, slot(6));
    expect((await events("job-gave-up")).map((row) => row.ended_at)).toEqual([
      slot(6).getTime(),
      slot(6).getTime(),
    ]);
  });

  it("Web Push を送る仕事の諦めは数えない。JOB_GAVE_UP_CRITICAL_COUNT を 1 にすると 1 件で critical", async () => {
    const { platform, clock } = admin({
      configValues: defaultConfigValues({ storageLimitMib: 250, jobGaveUpCriticalCount: 1 }),
    });
    const slot = slots();
    const at = slot(0);
    for (const type of ["send-bell-notification", "send-health-alert", "send-health-alert"]) {
      await jobRun({ type, finishedAt: at });
    }
    await jobRun({ type: "translate-article", finishedAt: at });
    await sample(platform, clock, at);
    expect((await events("job-gave-up")).map((row) => [row.target, row.state])).toEqual([
      ["translate-article", "critical"],
    ]);
  });

  it("取り出したまま落ちることが続いて消した仕事は、1 件で job-lease-expired が critical。job-gave-up には数えない", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    clock.now = new Date(slot(0).getTime() - 10 * MINUTE);
    const queue = createSqliteJobQueue(platform.db, { now: () => clock.now });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // 3 回取り出して、どれも終える前に落ちた行（借りの期限が切れている）
    await queueRow({
      id: "crashed",
      type: "fetch-feed",
      runAt: new Date(clock.now.getTime() - MINUTE),
      attempts: MAX_ATTEMPTS,
    });
    // 次に取り出したときに、動かさずに消して lease_expired と記録する（本番の道）
    await queue.runDue(async () => {
      throw new Error("must not run");
    });
    expect(await testDb.prepare("SELECT count(*) AS n FROM job_queue").first()).toEqual({ n: 0 });

    await sample(platform, clock, slot(0));
    expect(await events("job-lease-expired")).toEqual([
      expect.objectContaining({
        target: "fetch-feed",
        state: "critical",
        worst_value: 1,
        unit: "runs",
      }),
    ]);
    expect(await events("job-gave-up")).toEqual([]);
  });
});

/** 記事を 1 件、取り込んだ時刻を決めて入れる */
async function article(platform: Platform, feedId: string, createdAt: Date) {
  const id = crypto.randomUUID();
  await insertArticles(platform.db, [
    {
      id,
      feedId,
      guid: id,
      title: "タイトル",
      summary: null,
      url: null,
      author: null,
      publishedAt: createdAt,
      createdAt,
      inCurrentFeed: true,
    },
  ]);
}

/** フィードの最後の取得の結果を決める（取得を何十回も流す代わりに、取得の記録と同じ列を書く） */
async function lastFetch(feedId: string, at: Date, errorCode: string | null) {
  await testDb
    .prepare("UPDATE feeds SET last_fetched_at = ?, last_error_code = ? WHERE id = ?")
    .bind(at.getTime(), errorCode, feedId)
    .run();
}

describe("記事の取り込み（article-intake）", () => {
  it("購読があり、最後の取り込みからちょうど 720 分は ok、超えると critical。値は分", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    const feed = await subscribeFeed(platform, {});
    await article(platform, feed.id, new Date(slot(0).getTime() - 720 * MINUTE));
    await sample(platform, clock, slot(0));
    expect(await events("article-intake")).toEqual([]);

    // 時刻のずれを避けるため、区切りの時刻で比べる。最後の取り込みは 720 分 + 10 分前
    await sample(platform, clock, slot(1));
    expect(await events("article-intake")).toEqual([
      expect.objectContaining({ target: "", state: "critical", worst_value: 730, unit: "minutes" }),
    ]);

    // 新しい記事が入れば終える
    await article(platform, feed.id, slot(2));
    await sample(platform, clock, slot(2));
    expect((await events("article-intake"))[0]?.ended_at).toBe(slot(2).getTime());
  });

  it("購読中のフィードがなければ ok、記事が 1 件もなければ分からない（続いている行を終えない）", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    const feed = await subscribeFeed(platform, {});
    await article(platform, feed.id, new Date(slot(0).getTime() - 2 * 24 * 60 * MINUTE));
    await sample(platform, clock, slot(0));
    expect((await events("article-intake"))[0]).toMatchObject({
      state: "critical",
      ended_at: null,
    });

    // 記事が片付けられて 1 件もない：分からない
    await testDb.exec("DELETE FROM articles");
    await sample(platform, clock, slot(1));
    expect((await events("article-intake"))[0]).toMatchObject({
      last_bad_at: slot(0).getTime(),
      ended_at: null,
    });

    // 購読をやめた（消した印）：入らないのが正しいので ok
    await testDb.exec(`UPDATE subscriptions SET deleted_at = ${slot(1).getTime()}`);
    await sample(platform, clock, slot(2));
    expect((await events("article-intake"))[0]?.ended_at).toBe(slot(2).getTime());
  });

  it("ARTICLE_INTAKE_STALL_MINUTES を変えると、その長さで判定する", async () => {
    const { platform, clock } = admin({
      configValues: defaultConfigValues({ storageLimitMib: 250, articleIntakeStallMinutes: 60 }),
    });
    const slot = slots();
    const feed = await subscribeFeed(platform, {});
    await article(platform, feed.id, new Date(slot(0).getTime() - 61 * MINUTE));
    await sample(platform, clock, slot(0));
    expect((await events("article-intake"))[0]).toMatchObject({
      state: "critical",
      worst_value: 61,
    });
  });
});

describe("取得の失敗の割合（feed-fetch-failure）", () => {
  /** 購読中のフィードを count 個作り、直近に取得を試したことにする。先頭の failed 個は失敗にする */
  async function feedsTried(
    platform: Platform,
    at: Date,
    count: number,
    failed: number,
    errorCode = "dns",
  ) {
    for (let i = 0; i < count; i++) {
      const feed = await subscribeFeed(platform, {});
      await lastFetch(feed.id, new Date(at.getTime() - MINUTE), i < failed ? errorCode : null);
    }
  }

  it("試したのが 9 なら分からない。10 で、失敗が 5 は critical、3 は warning、2 は ok。値は百分率", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    await feedsTried(platform, slot(0), 9, 9);
    await sample(platform, clock, slot(0));
    expect(await events("feed-fetch-failure")).toEqual([]);

    await testDb.exec("DELETE FROM subscriptions");
    await testDb.exec("DELETE FROM feeds");
    await feedsTried(platform, slot(1), 10, 5);
    await sample(platform, clock, slot(1));
    expect(await events("feed-fetch-failure")).toEqual([
      expect.objectContaining({ target: "", state: "critical", worst_value: 50, unit: "percent" }),
    ]);

    await testDb.exec("DELETE FROM subscriptions");
    await testDb.exec("DELETE FROM feeds");
    await feedsTried(platform, slot(2), 10, 3);
    await sample(platform, clock, slot(2));
    expect((await events("feed-fetch-failure"))[0]).toMatchObject({
      state: "critical",
      last_state: "warning",
      ended_at: null,
    });

    await testDb.exec("DELETE FROM subscriptions");
    await testDb.exec("DELETE FROM feeds");
    await feedsTried(platform, slot(3), 10, 2);
    await sample(platform, clock, slot(3));
    expect((await events("feed-fetch-failure"))[0]?.ended_at).toBe(slot(3).getTime());
  });

  it("429 は試した数に入れて失敗に数えない。窓の外と、購読をやめたフィードは数えない。API は数だけを返す", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    const at = slot(0);
    // 試した 10 のうち、失敗 4（40%）と 429 が 3
    await feedsTried(platform, at, 7, 4);
    await feedsTried(platform, at, 3, 3, "rate_limited");
    // ちょうど 60 分前に試した失敗と、購読をやめたフィードの失敗は数えない
    const old = await subscribeFeed(platform, { url: "https://old.example.com/secret-feed.xml" });
    await lastFetch(old.id, new Date(at.getTime() - 60 * MINUTE), "dns");
    const gone = await subscribeFeed(platform, {});
    await lastFetch(gone.id, new Date(at.getTime() - MINUTE), "dns");
    await testDb
      .prepare("UPDATE subscriptions SET deleted_at = ? WHERE feed_id = ?")
      .bind(at.getTime(), gone.id)
      .run();

    await sample(platform, clock, at);
    expect(await events("feed-fetch-failure")).toEqual([
      expect.objectContaining({ state: "warning", worst_value: 40 }),
    ]);

    const response = await requestApp(platform, "/api/v1/admin/status");
    const text = await response.text();
    expect((JSON.parse(text) as { feedActivity: unknown }).feedActivity).toEqual({
      lastArticleAt: null,
      subscribedFeeds: 11,
      fetchAttempted: 10,
      fetchFailed: 4,
    });
    expect(text).not.toContain("secret-feed");
  });

  it("公開フィードと Discord を合わせて見る。25% ちょうどは warning。Discord の記事が入れば取り込みも終える", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    const at = slot(0);
    // 公開フィード 11（失敗 2）と、失敗した Discord の購読 1：12 のうち 3 が失敗で、ちょうど 25%
    await feedsTried(platform, at, 11, 2);
    await discordFeed("discord-feed", new Date(at.getTime() + 60 * MINUTE));
    await subscribeMany(platform.db, {
      userId: TEST_USER.id,
      rows: [{ feedId: "discord-feed", folderId: null }],
      now: at,
    });
    await lastFetch("discord-feed", new Date(at.getTime() - MINUTE), "http_status");
    // どの記事も古い（取り込みが止まっている）
    const [first] = (
      await testDb.prepare("SELECT feed_id FROM subscriptions LIMIT 1").all<{ feed_id: string }>()
    ).results;
    await article(platform, first?.feed_id ?? "", new Date(at.getTime() - 2 * 24 * 60 * MINUTE));

    await sample(platform, clock, at);
    expect(await events("feed-fetch-failure")).toEqual([
      expect.objectContaining({ state: "warning", worst_value: 25 }),
    ]);
    expect((await events("article-intake"))[0]).toMatchObject({
      state: "critical",
      ended_at: null,
    });

    // Discord の投稿が記事として入れば、取り込みの行を終える
    await article(platform, "discord-feed", slot(1));
    await sample(platform, clock, slot(1));
    expect((await events("article-intake"))[0]?.ended_at).toBe(slot(1).getTime());
  });
});

describe("外のサービスの失敗（external-service）", () => {
  it("前の標本のあとに要求がなければ分からない。すべて失敗で critical、一部で warning、なければ ok", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    const calls = platform.externalCalls;
    // 鍵の誤り：要求がすべて 401
    calls.record("claude-api", { failed: true, kind: "401" });
    calls.record("claude-api", { failed: true, kind: "401" });
    await sample(platform, clock, slot(0));
    expect(await events("external-service")).toEqual([
      expect.objectContaining({
        target: "claude-api",
        state: "critical",
        worst_value: 2,
        unit: "requests",
      }),
    ]);

    // 要求のない区切りは分からない：行を終えず、数えも変えない
    await sample(platform, clock, slot(1));
    expect((await events("external-service"))[0]).toMatchObject({
      last_bad_at: slot(0).getTime(),
      ended_at: null,
      critical_streak: 1,
    });

    // 一部が失敗：warning
    calls.record("claude-api", { failed: false });
    calls.record("claude-api", { failed: true, kind: "529" });
    await sample(platform, clock, slot(2));
    expect((await events("external-service"))[0]).toMatchObject({
      last_state: "warning",
      last_bad_at: slot(2).getTime(),
    });

    // 失敗なし：終える
    calls.record("claude-api", { failed: false });
    await sample(platform, clock, slot(3));
    expect((await events("external-service"))[0]?.ended_at).toBe(slot(3).getTime());
  });

  it("標本の行を入れたら、その分を引く。同じ時刻の行がすでにあれば引かず、次の標本に入る。標本と API は数を返す", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    const calls = platform.externalCalls;
    calls.record("discord-api", { failed: true, kind: "401" });
    await sample(platform, clock, slot(0));
    calls.record("discord-api", { failed: true, kind: "401" });
    // 同じ時刻の標本をもう一度（落ちてやり直したとき）：行を入れないので引かない
    await sample(platform, clock, slot(0));
    const status = (await (await requestApp(platform, "/api/v1/admin/status")).json()) as {
      externalCalls: { service: string; requests: number; failures: Record<string, number> }[];
    };
    expect(status.externalCalls.find((row) => row.service === "discord-api")).toMatchObject({
      requests: 1,
      failures: { "401": 1 },
    });
    await sample(platform, clock, slot(1));
    expect(calls.snapshot().every((row) => row.requests === 0)).toBe(true);

    const response = await requestApp(
      platform,
      `/api/v1/admin/samples?since=${slot(0).toISOString()}&until=${slot(2).toISOString()}`,
    );
    const body = (await response.json()) as {
      samples: { externalCalls: { service: string; requests: number }[] | null }[];
    };
    expect(
      body.samples.map(
        (row) => row.externalCalls?.find((c) => c.service === "discord-api")?.requests,
      ),
    ).toEqual([1, 1]);
  });
});
