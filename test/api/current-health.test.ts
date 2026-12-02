import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runScheduled } from "../../src/jobs/schedule";
import type { Platform } from "../../src/platform";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import { createHealthRegistry } from "../../src/system-status/current-health";
import { HEALTH_METRICS, type HealthMetric } from "../../src/system-status/health";
import { createSystemSampler, type SystemSampler } from "../../src/system-status/sampler";
import { watchSampling } from "../../src/system-status/watchdog";
import { testDb } from "../db";
import { TEST_USER } from "../fixtures/user";
import { createTestPlatform, requestApp, statementHook } from "../helpers";

/*
 * 今の状態の API が返す、健全性の指標ごとの今の判定（docs/decisions/system-status.md の 6、8）。本番と同じく、
 * 標本は 10 分の区切りの定期実行で、見張りは区切りの時刻の watchSampling で動かし、今の判定は今の状態の API で
 * 読む。保存容量の使用量と、積み残しの待ちは、作るのに量や時間が要るので、表を直接決める。
 */

const MINUTE = 60 * 1000;
const MIB = 1024 * 1024;
const SLOT_MS = 10 * MINUTE;
/** 保存容量の上限（STORAGE_LIMIT_MIB を 250 にする。80% と 90% がちょうど整数のバイトになる） */
const LIMIT_BYTES = 250 * MIB;

/** 決定の 12 に挙げた順 */
const METRIC_ORDER = [
  "backlog-delay",
  "storage-usage",
  "job-queue-delay",
  "job-gave-up",
  "job-lease-expired",
  "memory",
  "article-intake",
  "feed-fetch-failure",
  "external-service",
  "sampling-stall",
];

type TargetJson = {
  target: string;
  state: string;
  value: number | null;
  unit: string | null;
  description: string | null;
};
type HealthJson = {
  metric: string;
  state: string;
  value: number | null;
  unit: string | null;
  judgedAt: string | null;
  description: string | null;
  targets: TargetJson[];
};
type StatusJson = {
  collectedAt: string;
  backlogs: { name: string; state: string }[];
  health: HealthJson[];
};

function slots() {
  const base = Math.ceil(Date.now() / SLOT_MS) * SLOT_MS + SLOT_MS;
  return (i: number) => new Date(base + i * SLOT_MS);
}

/** 管理者として使う Platform。時計は clock.now で決める */
function admin(overrides: Partial<Platform> = {}) {
  const clock = { now: new Date() };
  const base = createTestPlatform().platform;
  const { platform } = createTestPlatform({
    now: () => clock.now,
    configValues: defaultConfigValues({ storageLimitMib: 250 }),
    ...overrides,
    auth: { ...base.auth, adminEmails: new Set([TEST_USER.email]) },
  });
  return { platform, clock };
}

/** 本番と同じく、10 分の区切りの定期実行で標本を取り、終わるまで待つ */
async function sample(platform: Platform, clock: { now: Date }, sampler: SystemSampler, at: Date) {
  clock.now = at;
  await runScheduled(platform, at, { sampler });
  await vi.waitFor(() => expect(sampler.lastTakenBefore(new Date(at.getTime() + 1))).toEqual(at));
  // 判定をメモリに置くまで待つ（置くのは記録の前。stop は新しく取るのをやめるので、標本ごとに作り直す使い方でだけ使う）
  await vi.waitFor(async () => {
    const latest = platform.health.latest("external-service");
    expect(latest?.judgedAt).toEqual(at);
  });
}

async function status(platform: Platform): Promise<StatusJson> {
  const response = await requestApp(platform, "/api/v1/admin/status");
  expect(response.status).toBe(200);
  return (await response.json()) as StatusJson;
}

async function health(platform: Platform): Promise<Record<string, HealthJson>> {
  const body = await status(platform);
  return Object.fromEntries(body.health.map((row) => [row.metric, row]));
}

const setUsedBytes = (bytes: number) =>
  testDb.exec(
    `UPDATE storage_usage SET bytes = ${bytes}, limit_bytes = ${LIMIT_BYTES} WHERE id = 1`,
  );

let savedUsage: { bytes: number; limit_bytes: number } | null = null;

beforeEach(async () => {
  await testDb.exec("DELETE FROM health_events");
  await testDb.exec("DELETE FROM system_samples");
  await testDb.exec("DELETE FROM job_queue");
  await testDb.exec("DELETE FROM job_runs");
  await testDb.exec("DELETE FROM content_sizes");
  await testDb.exec("DELETE FROM backlog_progress");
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

describe("指標の一覧", () => {
  it("まだ標本がなくても、すべての指標を決定の順に返す。求めのたびに判定する指標は集めた時刻で判定し、標本と見張りの指標は unknown", async () => {
    const { platform } = admin();
    const body = await status(platform);
    expect(body.health.map((row) => row.metric)).toEqual(METRIC_ORDER);
    const rows = Object.fromEntries(body.health.map((row) => [row.metric, row]));

    for (const metric of METRIC_ORDER.slice(0, 8)) {
      expect(rows[metric]?.judgedAt).toBe(body.collectedAt);
    }
    expect(rows["storage-usage"]).toMatchObject({
      state: "ok",
      value: 0,
      unit: "percent",
      targets: [],
    });
    expect(rows.memory).toMatchObject({ state: "ok", value: 100, unit: "mebibytes", targets: [] });
    for (const metric of ["external-service", "sampling-stall"]) {
      expect(rows[metric]).toEqual({
        metric,
        state: "unknown",
        value: null,
        unit: null,
        judgedAt: null,
        description: null,
        targets: [],
      });
    }
  });

  it("判定に出てくる対象が 1 つもない指標は ok で、値と単位は null", async () => {
    const { platform } = admin();
    const rows = await health(platform);
    for (const metric of ["job-queue-delay", "job-gave-up", "job-lease-expired"]) {
      expect(rows[metric]).toMatchObject({ state: "ok", value: null, unit: null, targets: [] });
    }
  });

  it("判定の処理を 1 つ足すと、その指標も一覧の順で返る", async () => {
    const extra: HealthMetric = {
      name: "extra-metric",
      label: "Extra",
      currentJudgement: "on_request",
      describeWorst: (value) => `${value}`,
      judge: () => [
        { metric: "extra-metric", target: "a", state: "warning", value: 3, unit: "things" },
        { metric: "extra-metric", target: "b", state: "ok", value: 9, unit: "things" },
      ],
    };
    const { platform } = admin({ health: createHealthRegistry([...HEALTH_METRICS, extra]) });
    const body = await status(platform);
    expect(body.health.map((row) => row.metric)).toEqual([...METRIC_ORDER, "extra-metric"]);
    expect(body.health.at(-1)).toEqual({
      metric: "extra-metric",
      state: "warning",
      value: 3,
      unit: "things",
      judgedAt: body.collectedAt,
      // 言葉のない指標は、説明の文を null にする
      description: null,
      targets: [{ target: "a", state: "warning", value: 3, unit: "things", description: null }],
    });
  });

  it("管理者でなければ 403 で、今の判定を返さない", async () => {
    const base = createTestPlatform().platform;
    const { platform } = createTestPlatform({ auth: { ...base.auth, adminEmails: new Set() } });
    const response = await requestApp(platform, "/api/v1/admin/status");
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "admin_required" } });
  });
});

describe("求めのたびに判定する指標", () => {
  it("保存容量はちょうど 80% で ok、80% を超えると warning、ちょうど 90% で critical", async () => {
    // 今の状態は 15 秒使い回すが、保存容量は求めのたびに読み、判定も求めのたびに行う
    const { platform } = admin();
    await setUsedBytes(LIMIT_BYTES * 0.8);
    expect((await health(platform))["storage-usage"]).toMatchObject({
      state: "ok",
      value: 80,
      description: null,
    });
    await setUsedBytes(LIMIT_BYTES * 0.8 + 1);
    expect((await health(platform))["storage-usage"]).toMatchObject({
      state: "warning",
      value: 80,
      // 対象を分けない指標の説明の文は、その状態の影響で作る
      description:
        "保存容量が上限に近づいています。検索の索引と、記事の解析の拾い直しとさかのぼりが後回しになっています。",
    });
    await setUsedBytes(LIMIT_BYTES * 0.9);
    expect((await health(platform))["storage-usage"]).toMatchObject({
      state: "critical",
      value: 90,
      unit: "percent",
      description:
        "保存容量が上限に近づいています。古い記事の自動の片付けが始まり、検索の索引、自動のタグ付け、記事の解析が止まっています。",
      targets: [],
    });
  });

  it("使用量の集計が終わる前の保存容量は unknown", async () => {
    await testDb.exec("INSERT INTO content_sizes (key, bytes) VALUES ('feed/unmeasured', NULL)");
    const { platform } = admin();
    expect((await health(platform))["storage-usage"]).toMatchObject({
      state: "unknown",
      value: null,
      unit: null,
    });
  });

  it("積み残しが delayed なら backlog-delay は critical で、同じ応答の Backlogs と食い違わない", async () => {
    // 一度も進んでいない storage-measure は、起動した時刻から測る（決定の 2）
    await testDb.exec("INSERT INTO content_sizes (key, bytes) VALUES ('feed/unmeasured', NULL)");
    const { platform, clock } = admin({ startedAt: new Date(Date.now() - 61 * MINUTE) });
    clock.now = new Date();
    const body = await status(platform);
    expect(body.backlogs.find((row) => row.name === "storage-measure")?.state).toBe("delayed");
    const row = body.health.find((item) => item.metric === "backlog-delay");
    expect(row).toMatchObject({ state: "critical", unit: "minutes", judgedAt: body.collectedAt });
    expect(row?.value).toBeGreaterThanOrEqual(61);
    const description =
      "保存容量の集計が進んでいません。集計が終わるまで、新しい記事と本文の取り込みと、容量の片付けが止まっています。";
    expect(row?.description).toBe(description);
    expect(row?.targets).toEqual([
      {
        target: "storage-measure",
        state: "critical",
        value: row?.value,
        unit: "minutes",
        description,
      },
    ]);
  });

  it("起動した時刻から測る仕組みで delayed でなければ、unknown の対象として返し、ほかが ok なら指標は ok", async () => {
    await testDb.exec("INSERT INTO content_sizes (key, bytes) VALUES ('feed/unmeasured', NULL)");
    const { platform } = admin({ startedAt: new Date(Date.now() - 5 * MINUTE) });
    const body = await status(platform);
    expect(body.backlogs.find((row) => row.name === "storage-measure")?.state).toBe("on_schedule");
    expect(body.health.find((item) => item.metric === "backlog-delay")).toMatchObject({
      state: "ok",
      description: null,
      targets: [
        {
          target: "storage-measure",
          state: "unknown",
          value: expect.any(Number),
          unit: "minutes",
          description: null,
        },
      ],
    });
  });
});

describe("最後の標本と見張りの判定を返す指標", () => {
  it("external-service は最後に取った標本の判定を、その標本の時刻とともに返し、区切りの途中の数では決め直さない", async () => {
    const { platform, clock } = admin();
    const sampler = createSystemSampler(platform);
    const slot = slots();
    platform.externalCalls.record("claude-api", { failed: true, kind: "401" });
    platform.externalCalls.record("claude-api", { failed: true, kind: "401" });
    platform.externalCalls.record("web-push", { failed: false });
    await sample(platform, clock, sampler, slot(0));

    // 標本のあとは要求がなく、区切りの途中で判定すれば unknown になるが、標本の判定を返す
    clock.now = new Date(slot(0).getTime() + 3 * MINUTE);
    const row = (await health(platform))["external-service"];
    expect(row).toEqual({
      metric: "external-service",
      state: "critical",
      value: 2,
      unit: "requests",
      judgedAt: slot(0).toISOString(),
      // 対象を分ける指標は、対象の一覧の先頭の説明の文
      description: "Claude API への要求が失敗しています。翻訳が進んでいません。",
      targets: [
        {
          target: "claude-api",
          state: "critical",
          value: 2,
          unit: "requests",
          description: "Claude API への要求が失敗しています。翻訳が進んでいません。",
        },
        // 要求のなかったサービスは unknown の対象で、説明の文は null
        { target: "discord-api", state: "unknown", value: null, unit: null, description: null },
      ],
    });
    await sampler.stop();
  });

  it("記録に失敗しても、判定した結果を返す", async () => {
    const hook = statementHook(/INSERT INTO\s+"?health_events/i, async () => {
      throw new Error("injected");
    });
    const { platform, clock } = admin({ db: hook.db });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sampler = createSystemSampler(platform);
    const slot = slots();
    platform.externalCalls.record("claude-api", { failed: true, kind: "401" });
    await sample(platform, clock, sampler, slot(0));
    await vi.waitFor(() => expect(hook.fired()).toBe(true));
    expect(await testDb.prepare("SELECT COUNT(*) AS n FROM health_events").first()).toEqual({
      n: 0,
    });
    expect((await health(platform))["external-service"]).toMatchObject({
      state: "critical",
      judgedAt: slot(0).toISOString(),
    });
    await sampler.stop();
  });

  it("標本を集める途中で失敗した回は、前の結果を、その判定した時刻のまま返す", async () => {
    let failHeavyRead = false;
    const base = createTestPlatform().platform;
    const { platform, clock } = admin({
      heavyRead: {
        all(query) {
          if (failHeavyRead) return Promise.reject(new Error("injected"));
          return base.heavyRead.all(query);
        },
      },
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const sampler = createSystemSampler(platform);
    const slot = slots();
    platform.externalCalls.record("claude-api", { failed: true, kind: "401" });
    await sample(platform, clock, sampler, slot(0));

    // 次の区切りの標本は、重い読み取りで失敗して取れない（行も判定もない）
    platform.externalCalls.record("claude-api", { failed: false });
    failHeavyRead = true;
    clock.now = slot(1);
    await runScheduled(platform, slot(1), { sampler }).catch(() => undefined);
    await sampler.stop();
    failHeavyRead = false;
    expect(sampler.lastTakenBefore(new Date(slot(1).getTime() + 1))).toEqual(slot(0));

    expect((await health(platform))["external-service"]).toMatchObject({
      state: "critical",
      value: 1,
      judgedAt: slot(0).toISOString(),
    });
  });

  it("同じ時刻の標本の行がすでにあって入れなかった回は、前の結果のまま", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    let sampler = createSystemSampler(platform);
    platform.externalCalls.record("claude-api", { failed: false });
    await sample(platform, clock, sampler, slot(0));
    await sampler.stop();

    // 同じ区切りの標本をもう一度取る（行はもうあるので入れず、判定しない）
    sampler = createSystemSampler(platform);
    platform.externalCalls.record("claude-api", { failed: true, kind: "500" });
    await runScheduled(platform, slot(0), { sampler });
    await sampler.stop();
    expect((await health(platform))["external-service"]).toMatchObject({
      state: "ok",
      value: 0,
      judgedAt: slot(0).toISOString(),
    });
  });

  it("sampling-stall は、見張りが最後に判定した結果を、区切りの時刻とともに返す", async () => {
    const { platform, clock } = admin({ startedAt: new Date(Date.now() - 60 * MINUTE) });
    const sampler = createSystemSampler(platform);
    const slot = slots();
    await sample(platform, clock, sampler, slot(0));

    clock.now = slot(1);
    await watchSampling(platform, sampler, slot(1));
    expect((await health(platform))["sampling-stall"]).toEqual({
      metric: "sampling-stall",
      state: "ok",
      value: 10,
      unit: "minutes",
      judgedAt: slot(1).toISOString(),
      description: null,
      targets: [],
    });

    // 標本が 2 回取れない
    clock.now = slot(3);
    await watchSampling(platform, sampler, slot(3));
    expect((await health(platform))["sampling-stall"]).toMatchObject({
      state: "critical",
      value: 30,
      judgedAt: slot(3).toISOString(),
    });
    await sampler.stop();
  });
});
