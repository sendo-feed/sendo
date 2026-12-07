import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HEALTH_EVENT_PAGE_MAX } from "../../src/api/admin";
import { insertArticles } from "../../src/db/articles";
import { insertFeed } from "../../src/db/feeds";
import { recordHealthJudgements } from "../../src/db/health-events";
import { readStorageUsage } from "../../src/db/storage";
import { runJob } from "../../src/jobs";
import { runCleanUp } from "../../src/jobs/clean-up";
import { runScheduled } from "../../src/jobs/schedule";
import type { Platform } from "../../src/platform";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import type { HealthJudgement, HealthMetric } from "../../src/system-status/health";
import {
  createSystemSampler,
  type SamplerOptions,
  takeSystemSample,
} from "../../src/system-status/sampler";
import { timeIdCursor } from "../cursor-formats";
import { testDb } from "../db";
import { TEST_USER } from "../fixtures/user";
import { createTestPlatform, requestApp, statementHook } from "../helpers";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const SLOT_MS = 10 * MINUTE;

/** 記事を取り込む今の時刻のすぐあとの、10 分の区切り。i 番目の区切りの時刻を返す */
function slots() {
  const base = Math.ceil(Date.now() / SLOT_MS) * SLOT_MS;
  return (i: number) => new Date(base + i * SLOT_MS);
}

/** 管理者として使う Platform。時計は clock.now で進める */
function admin(overrides: Partial<Platform> = {}) {
  const clock = { now: new Date() };
  const base = createTestPlatform().platform;
  const { platform } = createTestPlatform({
    now: () => clock.now,
    ...overrides,
    auth: { ...base.auth, adminEmails: new Set([TEST_USER.email]) },
  });
  return { platform, clock };
}

/** 本番と同じく、10 分の区切りの定期実行で標本を取り、終わるまで待つ */
async function sample(
  platform: Platform,
  clock: { now: Date },
  at: Date,
  options: SamplerOptions = {},
) {
  clock.now = at;
  const sampler = createSystemSampler(platform, options);
  await runScheduled(platform, at, { sampler });
  await sampler.stop();
}

type EventRow = {
  id: string;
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

const eventRows = async (metric?: string) =>
  (
    await testDb
      .prepare(
        metric === undefined
          ? "SELECT * FROM health_events ORDER BY started_at, id"
          : "SELECT * FROM health_events WHERE metric = ? ORDER BY started_at, id",
      )
      .bind(...(metric === undefined ? [] : [metric]))
      .all<EventRow>()
  ).results;

const byTarget = async () => (await eventRows()).sort((a, b) => a.target.localeCompare(b.target));

/** 取り込んだばかりの記事を count 件作る（検索の索引と解析の待ちになる。いちばん古い待ちは、今の時刻） */
async function articleBacklog(platform: Platform, count: number) {
  await insertFeed(platform.db, {
    id: "feed",
    url: "https://example.com/feed",
    now: new Date(),
  }).catch(() => {});
  const now = new Date();
  await insertArticles(
    platform.db,
    Array.from({ length: count }, () => {
      const id = crypto.randomUUID();
      return {
        id,
        feedId: "feed",
        guid: id,
        title: "タイトル",
        summary: "要約です。",
        url: null,
        author: null,
        publishedAt: now,
        createdAt: now,
        inCurrentFeed: false,
      };
    }),
  );
}

/** 判定を外から決めるテスト用の指標（一覧に足すだけで載ることを確かめる） */
function fakeMetric() {
  const current: { judgements: HealthJudgement[] } = { judgements: [] };
  const metric: HealthMetric = {
    name: "fake",
    currentJudgement: "on_request",
    label: "Fake",
    judge: () => current.judgements,
    describeWorst: (value) => `値は ${value}`,
  };
  const set = (state: HealthJudgement["state"], value: number | null = null) => {
    current.judgements = [
      { metric: "fake", target: "t", state, value, unit: value === null ? null : "items" },
    ];
  };
  return { metric, set, current };
}

beforeEach(async () => {
  await testDb.exec("DELETE FROM health_events");
  await testDb.exec("DELETE FROM system_samples");
  await testDb.exec("DELETE FROM job_queue");
  await testDb.exec("DELETE FROM feeds");
  await testDb.exec("DELETE FROM content_sizes");
  await testDb.exec("DELETE FROM article_search_pending");
  await testDb.exec("DELETE FROM backlog_progress");
  await testDb.exec("DELETE FROM tag_judge_queue");
  await testDb.exec("DELETE FROM tag_judging");
  await testDb.exec("UPDATE article_search_state SET backfill_done = 1 WHERE id = 1");
  await testDb.exec(
    "UPDATE storage_usage SET limit_bytes = 268435456, feed_limit_bytes = 268435456 WHERE id = 1",
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("健全性の記録：積み残しの遅れ（docs/decisions/system-status.md の 8、9）", () => {
  it("delay_expected で始まり、delayed が続くと同じ行のまま critical になり、ok で終える。また delayed になれば新しい行", async () => {
    // 1 回に拾える数のある仕組み（記事の解析の拾い直し）で確かめる。検索の索引は連鎖で流し、1 回に拾える数が
    // ないので delay_expected にならない
    const { platform, clock } = admin({
      configValues: defaultConfigValues({
        analysisRepickPerScheduleCount: 10,
        articleAnalysisBacklogDelayMinutes: 20,
      }),
    });
    const slot = slots();
    // 1 回に拾える数（10）を超える待ち（解析を待つ、取り込んだばかりの記事）
    await articleBacklog(platform, 11);

    // 待ち始めて 20 分以内：delay_expected → warning
    await sample(platform, clock, slot(0));
    let rows = (await eventRows()).filter((row) => row.target === "article-analysis");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      metric: "backlog-delay",
      state: "warning",
      last_state: "warning",
      started_at: slot(0).getTime(),
      ended_at: null,
      unit: "minutes",
      critical_streak: 0,
    });

    // 20 分を超える：delayed → critical。3 回続けて、行は 1 つのまま
    for (const i of [3, 4, 5]) await sample(platform, clock, slot(i));
    rows = (await eventRows()).filter((row) => row.target === "article-analysis");
    expect(rows).toHaveLength(1);
    const oldest = Number(
      (await testDb.prepare("SELECT min(created_at) AS at FROM articles").first<{ at: number }>())
        ?.at,
    );
    expect(rows[0]).toMatchObject({
      state: "critical",
      last_state: "critical",
      started_at: slot(0).getTime(),
      last_bad_at: slot(5).getTime(),
      ended_at: null,
      worst_value: Math.floor((slot(5).getTime() - oldest) / MINUTE),
      critical_streak: 3,
    });

    // 待ちがなくなる（idle → ok）と、その標本の時刻で終える
    await testDb.exec("DELETE FROM articles");
    await sample(platform, clock, slot(6));
    rows = (await eventRows()).filter((row) => row.target === "article-analysis");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ended_at: slot(6).getTime(), last_bad_at: slot(5).getTime() });

    // また待ちが遅れれば、新しい行を作る
    await articleBacklog(platform, 1);
    await sample(platform, clock, slot(10));
    rows = (await eventRows()).filter((row) => row.target === "article-analysis");
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      state: "critical",
      started_at: slot(10).getTime(),
      ended_at: null,
      critical_streak: 1,
    });
    // 待ちのない仕組み（購読のない取得）には、行を作らない
    expect((await eventRows()).some((row) => row.target === "feed-fetch")).toBe(false);
  });

  it("起点を起動した時刻にした仕組みは、起動し直した直後は分からないとして、続いている行を変えない", async () => {
    const slot = slots();
    // 大きさを測っていない本文（storage-measure の待ち）。一度も進んでいない
    await testDb.exec("INSERT INTO content_sizes (key, bytes) VALUES ('feed/unmeasured', NULL)");
    // 起動から 2 時間：遅れとみなす長さ（60 分）を超えて delayed
    const before = admin({ startedAt: new Date(slot(0).getTime() - 2 * 60 * MINUTE) });
    await sample(before.platform, before.clock, slot(0));
    let [row] = await eventRows();
    expect(row).toMatchObject({ target: "storage-measure", state: "critical", ended_at: null });

    // 起動し直した直後：on_schedule に見えるが、分からないとして、終えず、数えも変えない
    const after = admin({ startedAt: new Date(slot(1).getTime() - MINUTE) });
    await sample(after.platform, after.clock, slot(1));
    await sample(after.platform, after.clock, slot(2));
    [row] = await eventRows();
    expect(row).toMatchObject({
      state: "critical",
      last_bad_at: slot(0).getTime(),
      ended_at: null,
      critical_streak: 1,
    });

    // 起動してから遅れとみなす長さを超えれば、また critical として数える
    await sample(after.platform, after.clock, slot(8));
    [row] = await eventRows();
    expect(row).toMatchObject({ last_bad_at: slot(8).getTime(), critical_streak: 2 });

    // 待ちがなくなれば（idle）終える
    await testDb.exec("DELETE FROM content_sizes");
    await sample(after.platform, after.clock, slot(9));
    expect(await eventRows()).toEqual([expect.objectContaining({ ended_at: slot(9).getTime() })]);
  });
});

describe("健全性の記録の決まり（docs/decisions/system-status.md の 9）", () => {
  it("一覧に足した指標も同じ形で記録する。上がっても同じ行で、状態は下げず、最後の状態と数えは標本ごとに変わる", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    const fake = fakeMetric();
    const options = { metrics: [fake.metric] };
    const row = async () => (await eventRows("fake"))[0];

    fake.set("warning", 5);
    await sample(platform, clock, slot(0), options);
    expect(await row()).toMatchObject({
      target: "t",
      state: "warning",
      last_state: "warning",
      worst_value: 5,
      unit: "items",
      critical_streak: 0,
    });

    // 値が空でも、いちばん悪かった値は残る
    fake.set("critical", null);
    await sample(platform, clock, slot(1), options);
    expect(await row()).toMatchObject({
      state: "critical",
      last_state: "critical",
      worst_value: 5,
      unit: "items",
      critical_streak: 1,
    });

    fake.set("critical", 8);
    await sample(platform, clock, slot(2), options);
    expect(await row()).toMatchObject({ worst_value: 8, critical_streak: 2 });

    // 注意に下がっても状態は critical のまま。最後の状態は warning、数えは 0 に戻る。値は大きいほう
    fake.set("warning", 3);
    await sample(platform, clock, slot(3), options);
    expect(await row()).toMatchObject({
      state: "critical",
      last_state: "warning",
      worst_value: 8,
      critical_streak: 0,
      last_bad_at: slot(3).getTime(),
    });

    // 分からない標本は、数えず、途切れにもせず、終えない
    fake.set("unknown");
    await sample(platform, clock, slot(4), options);
    expect(await row()).toMatchObject({ last_bad_at: slot(3).getTime(), ended_at: null });

    fake.set("critical", 1);
    await sample(platform, clock, slot(5), options);
    expect(await row()).toMatchObject({ critical_streak: 1, last_bad_at: slot(5).getTime() });

    fake.set("ok");
    await sample(platform, clock, slot(6), options);
    expect(await eventRows("fake")).toEqual([
      expect.objectContaining({ ended_at: slot(6).getTime(), started_at: slot(0).getTime() }),
    ]);
  });

  it("分からない対象には、行を作らない", async () => {
    const { platform, clock } = admin();
    const fake = fakeMetric();
    fake.set("unknown", 3);
    await sample(platform, clock, slots()(0), { metrics: [fake.metric] });
    expect(await eventRows()).toEqual([]);
  });

  it("判定に出てこなくなった対象の続いている行は、その標本で終える", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    const fake = fakeMetric();
    fake.set("critical", 1);
    await sample(platform, clock, slot(0), { metrics: [fake.metric] });
    fake.current.judgements = [];
    await sample(platform, clock, slot(1), { metrics: [fake.metric] });
    expect(await eventRows()).toEqual([expect.objectContaining({ ended_at: slot(1).getTime() })]);
  });

  it("同じ時刻の標本を 2 回当てても、行も数えも変わらない", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    const fake = fakeMetric();
    const options = { metrics: [fake.metric] };
    fake.set("critical", 2);
    clock.now = slot(0);
    await takeSystemSample(platform, slot(0), options);
    await takeSystemSample(platform, slot(0), options);
    clock.now = slot(1);
    await takeSystemSample(platform, slot(1), options);
    await takeSystemSample(platform, slot(1), options);
    expect(await eventRows()).toEqual([
      expect.objectContaining({ critical_streak: 2, last_bad_at: slot(1).getTime() }),
    ]);

    // 終えた標本の時刻をもう一度取っても、集め直した値（critical）では記録しない
    fake.set("ok");
    clock.now = slot(2);
    await takeSystemSample(platform, slot(2), options);
    fake.set("critical", 5);
    await takeSystemSample(platform, slot(2), options);
    expect(await eventRows()).toEqual([expect.objectContaining({ ended_at: slot(2).getTime() })]);
  });

  it("記録の関数に同じ時刻の同じ判定を 2 回当てても、変わらない（文の中の守り）", async () => {
    const { platform } = admin();
    const slot = slots();
    const bad = (state: "warning" | "critical", value: number) => [
      { metric: "fake", target: "a", state, value, unit: "items" },
      { metric: "fake", target: "b", state, value, unit: "items" },
    ];
    await recordHealthJudgements(platform.db, slot(0), bad("critical", 2), { except: [] });
    await recordHealthJudgements(platform.db, slot(0), bad("critical", 2), { except: [] });
    expect(await byTarget()).toEqual([
      expect.objectContaining({ target: "a", critical_streak: 1, worst_value: 2 }),
      expect.objectContaining({ target: "b", critical_streak: 1, worst_value: 2 }),
    ]);
    await recordHealthJudgements(platform.db, slot(1), [], { except: [] });
    await recordHealthJudgements(platform.db, slot(1), [], { except: [] });
    expect(await byTarget()).toEqual([
      expect.objectContaining({ target: "a", ended_at: slot(1).getTime() }),
      expect.objectContaining({ target: "b", ended_at: slot(1).getTime() }),
    ]);
  });

  it("1 つの対象の記録に失敗しても、残りの対象は記録し、次の標本で続ける", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const slot = slots();
    const hook = statementHook(
      (sql) => sql.includes("insert into health_events"),
      async () => {
        throw new Error("disk I/O error");
      },
    );
    const { platform, clock } = admin({ db: hook.db });
    const metric: HealthMetric = {
      name: "fake",
      currentJudgement: "on_request",
      label: "Fake",
      describeWorst: (value) => `値は ${value}`,
      judge: () => [
        { metric: "fake", target: "a", state: "critical", value: 1, unit: "items" },
        { metric: "fake", target: "b", state: "critical", value: 1, unit: "items" },
      ],
    };
    await sample(platform, clock, slot(0), { metrics: [metric] });
    expect((await eventRows()).map((row) => row.target)).toEqual(["b"]);
    await sample(platform, clock, slot(1), { metrics: [metric] });
    expect(await byTarget()).toEqual([
      expect.objectContaining({ target: "a", started_at: slot(1).getTime(), critical_streak: 1 }),
      expect.objectContaining({ target: "b", started_at: slot(0).getTime(), critical_streak: 2 }),
    ]);
  });

  it("取れなかった標本をはさんでも、数えず、途切れにもしない", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { platform, clock } = admin();
    const slot = slots();
    const fake = fakeMetric();
    const options = { metrics: [fake.metric] };
    fake.set("critical", 1);
    await sample(platform, clock, slot(0), options);

    // 集めるのに失敗した回
    const original = platform.heavyRead.all.bind(platform.heavyRead);
    platform.heavyRead = {
      all: async () => {
        throw new Error("worker crashed");
      },
    };
    fake.set("ok");
    await sample(platform, clock, slot(1), options);
    platform.heavyRead = { all: original };

    fake.set("critical", 1);
    await sample(platform, clock, slot(2), options);
    expect(await eventRows()).toEqual([
      expect.objectContaining({
        ended_at: null,
        critical_streak: 2,
        started_at: slot(0).getTime(),
      }),
    ]);
  });

  it("判定と記録は標本の 1 回に含まれ、終わるまで次の標本は取らず、止めるときは記録の終わりを待つ", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const slot = slots();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hook = statementHook(/health_events/, () => gate);
    const { platform, clock } = admin({ db: hook.db });
    const fake = fakeMetric();
    fake.set("critical", 1);
    const sampler = createSystemSampler(platform, { metrics: [fake.metric] });
    clock.now = slot(0);
    await runScheduled(platform, slot(0), { sampler });
    await vi.waitFor(() => expect(hook.fired()).toBe(true));

    // 記録の途中なので、次の区切りでは取らない
    clock.now = slot(1);
    await runScheduled(platform, slot(1), { sampler });
    expect(warnings).toHaveBeenCalledWith(
      "skipping a system sample; the previous one is still running",
      { scheduledTime: slot(1).toISOString() },
    );

    let stopped = false;
    const stopping = sampler.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(await eventRows()).toEqual([
      expect.objectContaining({ last_bad_at: slot(0).getTime() }),
    ]);
  });

  it("記録に失敗しても、標本の行は残し、ログに出す", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const hook = statementHook(/health_events/, async () => {
      throw new Error("disk I/O error");
    });
    const { platform, clock } = admin({ db: hook.db });
    const fake = fakeMetric();
    fake.set("critical", 1);
    const at = slots()(0);
    await sample(platform, clock, at, { metrics: [fake.metric] });
    expect(warnings).toHaveBeenCalledWith("could not record health events", expect.anything());
    const samples = await testDb.prepare("SELECT taken_at FROM system_samples").all();
    expect(samples.results).toEqual([{ taken_at: at.getTime() }]);
    expect(await eventRows()).toEqual([]);
  });

  it("記録は保存容量に数えない", async () => {
    const { platform, clock } = admin();
    const fake = fakeMetric();
    fake.set("critical", 1);
    const before = await readStorageUsage(platform.db);
    await sample(platform, clock, slots()(0), { metrics: [fake.metric] });
    expect(await eventRows()).toHaveLength(1);
    expect((await readStorageUsage(platform.db)).bytes).toBe(before.bytes);
  });
});

describe("健全性の記録の片付け（docs/decisions/system-status.md の 4）", () => {
  async function insertEvent(input: { id: string; startedAt: number; endedAt: number | null }) {
    await testDb
      .prepare(
        `INSERT INTO health_events (id, metric, target, state, last_state, started_at, last_bad_at,
          ended_at, worst_value, unit, critical_streak)
        VALUES (?, 'backlog-delay', ?, 'critical', 'critical', ?, ?, ?, 1, 'minutes', 0)`,
      )
      .bind(input.id, input.id, input.startedAt, input.startedAt, input.endedAt)
      .run();
  }

  it("終えてから既定の 30 日より古い行を消し、ちょうど 30 日の行と続いている行は残す", async () => {
    const { platform } = admin();
    const now = platform.now().getTime();
    await insertEvent({ id: "old", startedAt: now - 40 * DAY, endedAt: now - 30 * DAY - 1 });
    await insertEvent({ id: "edge", startedAt: now - 40 * DAY, endedAt: now - 30 * DAY });
    await insertEvent({ id: "ongoing", startedAt: now - 60 * DAY, endedAt: null });
    expect((await runCleanUp(platform)).healthEvents).toBe(1);
    expect((await eventRows()).map((row) => row.id).sort()).toEqual(["edge", "ongoing"]);
  });

  it("残す日数は設定で変えられる", async () => {
    const { platform } = admin({
      configValues: defaultConfigValues({ healthEventRetentionDays: 1 }),
    });
    const now = platform.now().getTime();
    await insertEvent({ id: "old", startedAt: now - 2 * DAY, endedAt: now - DAY - 1 });
    await insertEvent({ id: "edge", startedAt: now - 2 * DAY, endedAt: now - DAY });
    await runJob(platform, { type: "clean-up" });
    expect((await eventRows()).map((row) => row.id)).toEqual(["edge"]);
  });
});

describe("健全性の記録の API（docs/decisions/system-status.md の 10）", () => {
  type EventsJson = {
    events: Record<string, unknown>[];
    nextCursor: string | null;
  };

  it("新しい順に返し、ページを送れる。誰のものかが分かる中身を含まない", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    const fake = fakeMetric();
    const options = { metrics: [fake.metric] };
    // 3 回の悪い状態（2 つ終え、最後は続いている）
    for (const [i, state] of [
      [0, "warning"],
      [1, "ok"],
      [2, "critical"],
      [3, "ok"],
      [4, "critical"],
    ] as const) {
      fake.set(state, state === "ok" ? null : i);
      await sample(platform, clock, slot(i), options);
    }

    const response = await requestApp(platform, "/api/v1/admin/health-events?limit=2");
    expect(response.status).toBe(200);
    const first = (await response.json()) as EventsJson;
    expect(first.events).toEqual([
      {
        id: expect.any(String),
        metric: "fake",
        target: "t",
        state: "critical",
        lastState: "critical",
        startedAt: slot(4).toISOString(),
        lastBadAt: slot(4).toISOString(),
        endedAt: null,
        worstValue: 4,
        unit: "items",
        // 言葉のない指標は、説明の文を null にする
        description: null,
      },
      expect.objectContaining({
        startedAt: slot(2).toISOString(),
        endedAt: slot(3).toISOString(),
      }),
    ]);
    expect(first.nextCursor).not.toBeNull();

    const second = (await (
      await requestApp(
        platform,
        `/api/v1/admin/health-events?cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
      )
    ).json()) as EventsJson;
    expect(second.events).toEqual([
      expect.objectContaining({ state: "warning", startedAt: slot(0).toISOString() }),
    ]);
    expect(second.nextCursor).toBeNull();
  });

  it("説明の文は、行の状態（いちばん悪かったもの）の影響で作り、続いている行と終えた行で同じ", async () => {
    const { platform, clock } = admin();
    const slot = slots();
    // 保存容量の割合（上限は beforeEach の 256 MiB）を、標本ごとに変える
    const limit = 268435456;
    const setUsage = (ratio: number) =>
      testDb.exec(
        `UPDATE storage_usage SET bytes = ${Math.floor(limit * ratio)}, limit_bytes = ${limit} WHERE id = 1`,
      );
    const storageEvents = async () =>
      (
        (await (await requestApp(platform, "/api/v1/admin/health-events")).json()) as EventsJson
      ).events.filter((event) => event.metric === "storage-usage");
    const warning =
      "保存容量が上限に近づいています。検索の索引と、記事の解析の拾い直しとさかのぼりが後回しになっています。";
    const critical =
      "保存容量が上限に近づいています。古い記事の自動の片付けが始まり、検索の索引、自動のタグ付け、記事の解析が止まっています。";
    try {
      await setUsage(0.85);
      await sample(platform, clock, slot(0));
      expect(await storageEvents()).toEqual([
        expect.objectContaining({ state: "warning", endedAt: null, description: warning }),
      ]);

      // critical に上がってから warning に下がった：行の状態は critical のままで、critical の影響
      await setUsage(0.92);
      await sample(platform, clock, slot(1));
      await setUsage(0.85);
      await sample(platform, clock, slot(2));
      expect(await storageEvents()).toEqual([
        expect.objectContaining({
          state: "critical",
          lastState: "warning",
          endedAt: null,
          description: critical,
        }),
      ]);

      // 終えた行も同じ文
      await setUsage(0.1);
      await sample(platform, clock, slot(3));
      expect(await storageEvents()).toEqual([
        expect.objectContaining({
          state: "critical",
          endedAt: slot(3).toISOString(),
          description: critical,
        }),
      ]);
    } finally {
      await setUsage(0);
    }
  });

  it("言葉のない対象と、外した指標の古い記録の説明の文は null", async () => {
    const { platform } = admin();
    for (const [metric, target] of [
      ["backlog-delay", "removed-backlog"],
      ["removed-metric", ""],
    ]) {
      await testDb
        .prepare(
          `INSERT INTO health_events (id, metric, target, state, last_state, started_at, last_bad_at,
            ended_at, worst_value, unit, critical_streak)
          VALUES (?, ?, ?, 'critical', 'critical', 0, 0, NULL, 5, 'minutes', 1)`,
        )
        .bind(crypto.randomUUID(), metric, target)
        .run();
    }
    const body = (await (
      await requestApp(platform, "/api/v1/admin/health-events")
    ).json()) as EventsJson;
    expect(body.events.map((event) => [event.metric, event.description])).toEqual(
      expect.arrayContaining([
        ["backlog-delay", null],
        ["removed-metric", null],
      ]),
    );
    expect(body.events).toHaveLength(2);
  });

  it("既定で 20 件を返し、1 ページに上限まで頼める。正しくない引数は 400", async () => {
    const { platform } = admin();
    for (let i = 0; i < 21; i++) {
      await testDb
        .prepare(
          `INSERT INTO health_events (id, metric, target, state, last_state, started_at, last_bad_at,
            ended_at, worst_value, unit, critical_streak)
          VALUES (?, 'backlog-delay', ?, 'warning', 'warning', ?, ?, ?, NULL, NULL, 0)`,
        )
        .bind(crypto.randomUUID(), `t${i}`, i * SLOT_MS, i * SLOT_MS, i * SLOT_MS + SLOT_MS)
        .run();
    }
    const body = (await (
      await requestApp(platform, "/api/v1/admin/health-events")
    ).json()) as EventsJson;
    expect(body.events).toHaveLength(20);
    expect(body.nextCursor).not.toBeNull();
    const all = (await (
      await requestApp(platform, `/api/v1/admin/health-events?limit=${HEALTH_EVENT_PAGE_MAX}`)
    ).json()) as EventsJson;
    expect(all.events).toHaveLength(21);
    expect(all.events[0]).toMatchObject({ worstValue: null, unit: null });

    // 始めた時刻が同じ行（同じ標本でいくつもの対象が悪くなったとき）も、ページの境目で重ならず漏れない
    await testDb.exec("UPDATE health_events SET started_at = 0");
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
      const page = (await (
        await requestApp(platform, `/api/v1/admin/health-events?limit=4${query}`)
      ).json()) as EventsJson;
      seen.push(...page.events.map((event) => String(event.id)));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen).toHaveLength(21);
    expect(new Set(seen).size).toBe(21);
    expect(seen).toEqual([...seen].sort().reverse());

    for (const query of ["limit=0", `limit=${HEALTH_EVENT_PAGE_MAX + 1}`, "cursor=nope"]) {
      expect((await requestApp(platform, `/api/v1/admin/health-events?${query}`)).status).toBe(400);
    }
  });

  it("まとめる前と同じ「時刻.ID」のカーソルを返し、それで続きを返す。読めない位置は 400（#765）", async () => {
    const { platform } = admin();
    const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
    for (const [i, id] of ids.entries()) {
      await testDb
        .prepare(
          `INSERT INTO health_events (id, metric, target, state, last_state, started_at, last_bad_at,
            ended_at, worst_value, unit, critical_streak)
          VALUES (?, 'backlog-delay', ?, 'warning', 'warning', ?, ?, ?, NULL, NULL, 0)`,
        )
        .bind(id, `t${i}`, i * SLOT_MS, i * SLOT_MS, i * SLOT_MS + SLOT_MS)
        .run();
    }
    const first = (await (
      await requestApp(platform, "/api/v1/admin/health-events?limit=1")
    ).json()) as EventsJson;
    expect(first.events.map((event) => event.id)).toEqual([ids[1]]);
    expect(first.nextCursor).toBe(timeIdCursor(SLOT_MS, ids[1] as string));
    const second = (await (
      await requestApp(
        platform,
        `/api/v1/admin/health-events?limit=1&cursor=${timeIdCursor(SLOT_MS, ids[1] as string)}`,
      )
    ).json()) as EventsJson;
    expect(second.events.map((event) => event.id)).toEqual([ids[0]]);
    expect(second.nextCursor).toBeNull();

    for (const cursor of ["", "nope", `${SLOT_MS}.`, `1234567890123456.${ids[0]}`]) {
      const res = await requestApp(
        platform,
        `/api/v1/admin/health-events?cursor=${encodeURIComponent(cursor)}`,
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: "invalid_cursor" } });
    }
  });
});
