import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insertArticles } from "../../src/db/articles";
import { insertFeed } from "../../src/db/feeds";
import { type HealthEventRow, markHealthAlerts } from "../../src/db/health-events";
import { createSession } from "../../src/db/sessions";
import { runJob } from "../../src/jobs";
import { runScheduled } from "../../src/jobs/schedule";
import type { Platform } from "../../src/platform";
import { createSqliteJobQueue } from "../../src/platform/node/job-queue";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import type { HealthJudgement, HealthMetric } from "../../src/system-status/health";
import { createSystemSampler, takeSystemSample } from "../../src/system-status/sampler";
import { testDb } from "../db";
import { createTestPlatform, createUser, fakeFetch, requestApp } from "../helpers";
import { createDevice, createPushService, type PushService } from "../push-service";

/*
 * 管理者への健全性の知らせ（docs/decisions/system-status.md の 11、web-push.md の 7）。
 *
 * 標本は本番と同じく 10 分の区切りの定期実行（runScheduled と sampler）で取り、判定はテスト用の指標で
 * 決める。端末の登録は REST API で作り、送る仕事は仕事の表（本番と同じ SQLite の表）から動かす。プッシュ
 * サービスは偽物で、受けた本体を端末の秘密鍵で復号して中身を確かめる。
 */

const SUBJECT = "mailto:admin@example.com";
const READER = "https://reader.example.com";
const MINUTE = 60 * 1000;
const SLOT_MS = 10 * MINUTE;

type HealthPayload = {
  web_push: number;
  notification: {
    title: string;
    body: string;
    navigate: string;
    tag: string;
    data: Record<string, unknown>;
  };
  app_badge: number;
  mutable: boolean;
};

beforeEach(async () => {
  await testDb.exec("DELETE FROM job_queue");
  await testDb.exec("DELETE FROM health_events");
  await testDb.exec("DELETE FROM system_samples");
  await testDb.exec("DELETE FROM bell_notifications");
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** 判定を外から決めるテスト用の指標 */
function fakeMetric() {
  const current: { judgements: HealthJudgement[] } = { judgements: [] };
  // 呼び名と値の書き方は、知らせの中身を作るときに一覧（HEALTH_METRICS）から引く。一覧の外のこの指標は、
  // 指標を外したあとの記録と同じく、名前と、数と単位をそのまま書く（一覧の指標の書き方は「知らせの中身」で）
  const metric: HealthMetric = {
    name: "fake",
    currentJudgement: "on_request",
    label: "unused",
    judge: () => current.judgements,
    describeWorst: () => "unused",
  };
  const set = (state: HealthJudgement["state"], value: number | null = 1) => {
    current.judgements = [{ metric: "fake", target: "t", state, value, unit: "items" }];
  };
  return { metric, set };
}

/**
 * 管理者と、その端末を登録する REST API、標本、送る仕事をそろえる。
 *
 * @param options.adminEmails 省くと、作った管理者のメールだけ
 */
async function createWorld(
  options: {
    adminEmails?: (adminEmail: string) => string[];
    overrides?: Partial<Platform>;
    /** 判定する指標。省くとテスト用の指標だけ */
    metrics?: readonly HealthMetric[];
    /** テスト用の指標に足して判定する指標 */
    extraMetrics?: readonly HealthMetric[];
  } = {},
) {
  const clock = { now: new Date(Math.ceil(Date.now() / SLOT_MS) * SLOT_MS) };
  const service = createPushService();
  const fake = fakeFetch((url, init) => service.receive(url, init));
  const now = () => clock.now;
  const admin = await createUser();
  const base = createTestPlatform().platform;
  const { platform } = createTestPlatform({
    now,
    fetch: fake.fetch,
    push: { subject: SUBJECT, readerOrigin: READER },
    ...options.overrides,
    auth: {
      ...base.auth,
      adminEmails: new Set(options.adminEmails?.(admin.email) ?? [admin.email]),
    },
  });
  const jobs = createSqliteJobQueue(platform.db, { now });
  platform.jobs = jobs;
  const fake2 = fakeMetric();
  const start = clock.now.getTime();

  return {
    platform,
    service,
    metric: fake2,
    admin,
    slot: (i: number) => new Date(start + i * SLOT_MS),
    /** 本番と同じく、10 分の区切りの定期実行で標本を取り、終わるまで待つ */
    async sample(i: number) {
      clock.now = new Date(start + i * SLOT_MS);
      const sampler = createSystemSampler(platform, {
        metrics: options.metrics ?? [fake2.metric, ...(options.extraMetrics ?? [])],
      });
      await runScheduled(platform, clock.now, { sampler });
      await sampler.stop();
    },
    /** 積んだ送る仕事を動かす（ほかの種類の仕事は動かさずに消す） */
    async drain() {
      for (let round = 0; round < 20; round++) {
        const ran = await jobs.runDue(
          (job) => (job.type === "send-health-alert" ? runJob(platform, job) : Promise.resolve()),
          50,
        );
        if (ran === 0) return;
      }
      throw new Error("jobs kept coming");
    },
    /** 新しいブラウザのセッションで、端末を登録する */
    async register(userId = admin.id) {
      const device = await createDevice();
      const { token: session } = await createSession(platform.db, { userId, now: new Date() });
      const endpoint = service.endpoint(device);
      const res = await requestApp(platform, "/api/v1/push/registration", {
        method: "PUT",
        token: null,
        headers: { cookie: `__Host-sendo_session=${session}`, "sec-fetch-site": "same-origin" },
        json: { endpoint, expirationTime: null, keys: device.keys },
      });
      expect(res.status).toBe(204);
      return endpoint;
    },
    async queued() {
      const rows = await testDb.prepare("SELECT job FROM job_queue").all<{ job: string }>();
      return rows.results
        .map((row) => JSON.parse(row.job) as { type: string })
        .filter((job) => job.type === "send-health-alert");
    },
  };
}

type World = Awaited<ReturnType<typeof createWorld>>;

const payloads = (service: PushService, endpoint?: string) =>
  service.delivered(endpoint).map((request) => request.payload as unknown as HealthPayload);

async function eventRow() {
  return testDb.prepare("SELECT id, alerted_at, ended_at, last_state FROM health_events").first<{
    id: string;
    alerted_at: number | null;
    ended_at: number | null;
    last_state: string;
  }>();
}

/** critical の標本を i 番目から count 回取る */
async function critical(world: World, from: number, count: number) {
  world.metric.set("critical", 5);
  for (let i = from; i < from + count; i++) await world.sample(i);
}

describe("管理者への健全性の知らせ（docs/decisions/system-status.md の 11）", () => {
  it("critical が 2 回では送らず、3 回目の標本で、管理者の端末ごとに 1 通送る", async () => {
    const world = await createWorld();
    const phone = await world.register();
    const laptop = await world.register();
    // 管理者でない人の端末には送らない
    const other = await createUser();
    const stranger = await world.register(other.id);

    await critical(world, 0, 2);
    expect(await world.queued()).toEqual([]);
    expect((await eventRow())?.alerted_at).toBeNull();

    await critical(world, 2, 1);
    const row = await eventRow();
    expect(row?.alerted_at).toBe(world.slot(2).getTime());
    expect(await world.queued()).toHaveLength(2);
    await world.drain();
    expect(world.service.delivered(stranger)).toEqual([]);
    expect(payloads(world.service, phone)).toHaveLength(1);
    expect(payloads(world.service, laptop)).toHaveLength(1);
    expect(payloads(world.service, phone)[0]).toEqual({
      web_push: 8030,
      notification: {
        title: "fake · t",
        body: "悪い状態が 20 分続き、危険です（値は最大 5 items）",
        navigate: `${READER}/system`,
        tag: `health:${row?.id}`,
        data: { healthEventId: row?.id },
      },
      app_badge: 0,
      mutable: true,
    });
    // 送り方はベルの通知と同じ（web-push.md の 5）
    const [request] = world.service.delivered(phone);
    expect(request?.headers.get("urgency")).toBe("high");
    expect(request?.headers.get("ttl")).toBe(String(12 * 60 * 60));
    expect(request?.redirect).toBe("manual");
    // ベルの通知の窓と上限には数えない
    const bells = await testDb.prepare("SELECT count(*) AS n FROM bell_notifications").first();
    expect(bells?.n).toBe(0);
  });

  it("続いている間は、知らせ直す間隔がたつまで送らず、たった標本で 1 通送る。同じ時刻を当て直しても二重に積まない", async () => {
    const world = await createWorld({
      overrides: { configValues: defaultConfigValues({ healthAlertRepeatMinutes: 60 }) },
    });
    const phone = await world.register();
    await critical(world, 0, 3);
    await world.drain();
    expect(payloads(world.service, phone)).toHaveLength(1);

    // 同じ区切りの標本をもう一度取っても（落ちてやり直したとき）、積まない
    await takeSystemSample(world.platform, world.slot(2), { metrics: [world.metric.metric] });
    expect(await world.queued()).toEqual([]);
    // 記録の関数を同じ時刻で当て直しても、印は付け直さない
    expect(
      await markHealthAlerts(world.platform.db, {
        takenAt: world.slot(2),
        samplesCount: 3,
        repeatMs: 60 * MINUTE,
        adminEmails: [world.admin.email],
        scope: { except: [] },
      }),
    ).toEqual([]);

    // 60 分たつまでは送らない
    await critical(world, 3, 5);
    expect(await world.queued()).toEqual([]);
    // 60 分ちょうどの標本で、もう 1 通
    await critical(world, 8, 1);
    await world.drain();
    const sent = payloads(world.service, phone);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.notification.tag).toBe(sent[0]?.notification.tag);
    expect(sent[1]?.notification.body).toBe(
      "悪い状態が 1 時間 20 分続き、危険です（値は最大 5 items）",
    );
  });

  it("既定では 6 時間たつまで知らせ直さない", async () => {
    const world = await createWorld();
    await world.register();
    await critical(world, 0, 3);
    await world.drain();
    // 5 時間 50 分後の標本まで
    await critical(world, 3, 35);
    expect(await world.queued()).toEqual([]);
    await critical(world, 38, 1);
    expect(await world.queued()).toHaveLength(1);
  });

  it("warning だけの記録、warning に下がった標本では送らない", async () => {
    const world = await createWorld();
    await world.register();
    world.metric.set("warning", 1);
    for (let i = 0; i < 4; i++) await world.sample(i);
    expect(await world.queued()).toEqual([]);

    // critical 2 回のあと warning に下がると、数えは 0 に戻る
    await critical(world, 4, 2);
    world.metric.set("warning", 1);
    await world.sample(6);
    await critical(world, 7, 2);
    expect(await world.queued()).toEqual([]);
    await critical(world, 9, 1);
    expect(await world.queued()).toHaveLength(1);
  });

  it("知らせた行を終えたら、同じ tag で解けたことを 1 通送る。知らせる前に解けた行では送らない", async () => {
    const world = await createWorld();
    const phone = await world.register();
    // 知らせる前に解ける
    await critical(world, 0, 2);
    world.metric.set("ok");
    await world.sample(2);
    expect(await world.queued()).toEqual([]);

    await critical(world, 3, 3);
    await world.drain();
    world.metric.set("ok");
    await world.sample(6);
    await world.drain();
    const sent = payloads(world.service, phone);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.notification.tag).toBe(sent[0]?.notification.tag);
    expect(sent[1]?.notification.body).toBe(
      "解けました（悪い状態は 30 分続きました。値は最大 5 items）",
    );
    // 解けた知らせは 1 通だけ
    await world.sample(7);
    expect(await world.queued()).toEqual([]);
  });

  it("送り先がなければ印を付けず、送り先ができた次の標本で知らせる", async () => {
    const world = await createWorld();
    await critical(world, 0, 3);
    expect((await eventRow())?.alerted_at).toBeNull();
    expect(await world.queued()).toEqual([]);

    const phone = await world.register();
    await critical(world, 3, 1);
    expect((await eventRow())?.alerted_at).toBe(world.slot(3).getTime());
    await world.drain();
    expect(payloads(world.service, phone)).toHaveLength(1);
  });

  it("ADMIN_EMAILS がなければ、誰にも送らず印も付けない", async () => {
    const world = await createWorld({ adminEmails: () => [] });
    const phone = await world.register();
    await critical(world, 0, 4);
    expect((await eventRow())?.alerted_at).toBeNull();
    expect(world.service.delivered(phone)).toEqual([]);
    expect(await world.queued()).toEqual([]);
  });

  it("Web Push が使えない設定では、印を付けず、解けた知らせも積まない", async () => {
    const world = await createWorld();
    await world.register();
    // 登録したあとで、Web Push の設定を外して起動し直した
    delete world.platform.push;
    await critical(world, 0, 3);
    expect((await eventRow())?.alerted_at).toBeNull();
    world.metric.set("ok");
    await world.sample(3);
    expect(await world.queued()).toEqual([]);
  });

  it("送るときに、今の記録の行から中身を組み立てる。注意に下がっていれば今は注意と書く", async () => {
    const world = await createWorld();
    const phone = await world.register();
    await critical(world, 0, 3);
    // 送る前に、次の標本で注意に下がる
    world.metric.set("warning", 9);
    await world.sample(3);
    await world.drain();
    expect(payloads(world.service, phone)[0]?.notification.body).toBe(
      "悪い状態が 30 分続き、注意です（値は最大 9 items）",
    );
  });

  it("送るときに、管理者でなくなった人、消えた記録、消えた登録には送らない", async () => {
    const world = await createWorld();
    const phone = await world.register();
    await critical(world, 0, 3);
    expect(await world.queued()).toHaveLength(1);
    // 管理者の指定を変えて起動し直した
    world.platform.auth = { ...world.platform.auth, adminEmails: new Set() };
    await world.drain();
    expect(world.service.delivered(phone)).toEqual([]);

    world.platform.auth = { ...world.platform.auth, adminEmails: new Set([world.admin.email]) };
    world.metric.set("ok");
    await world.sample(3);
    expect(await world.queued()).toHaveLength(1);
    await testDb.exec("DELETE FROM health_events");
    await world.drain();
    expect(world.service.delivered(phone)).toEqual([]);

    await critical(world, 4, 3);
    expect(await world.queued()).toHaveLength(1);
    await testDb.exec("DELETE FROM push_registrations");
    await world.drain();
    expect(world.service.delivered(phone)).toEqual([]);
  });

  it("印を付けてから積む前に失敗したら、その知らせは出ず、記録と印は残り、知らせ直す間隔がたった標本でまた知らせる", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const world = await createWorld({
      overrides: { configValues: defaultConfigValues({ healthAlertRepeatMinutes: 60 }) },
    });
    const phone = await world.register();
    const enqueue = world.platform.jobs.enqueue.bind(world.platform.jobs);
    let fail = true;
    world.platform.jobs = {
      ...world.platform.jobs,
      enqueue: async (jobs) => {
        if (fail && jobs.some((job) => job.type === "send-health-alert")) {
          throw new Error("disk I/O error");
        }
        return enqueue(jobs);
      },
    };
    await critical(world, 0, 3);
    expect(warnings).toHaveBeenCalledWith("could not alert administrators", expect.anything());
    const row = await eventRow();
    expect(row).toMatchObject({ alerted_at: world.slot(2).getTime(), ended_at: null });
    expect(await world.queued()).toEqual([]);

    fail = false;
    await critical(world, 3, 5);
    expect(await world.queued()).toEqual([]);
    await critical(world, 8, 1);
    await world.drain();
    expect(payloads(world.service, phone)).toHaveLength(1);
  });

  it("プッシュサービスが 410 を返したら、登録を消してやり直さない（ベルの通知と同じ）", async () => {
    const world = await createWorld();
    const phone = await world.register();
    world.service.respondWith(() => new Response(null, { status: 410 }));
    await critical(world, 0, 3);
    await world.drain();
    expect(world.service.requests).toHaveLength(1);
    const left = await testDb
      .prepare("SELECT count(*) AS n FROM push_registrations WHERE endpoint = ?")
      .bind(phone)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);
    expect(await world.queued()).toEqual([]);
  });
});

describe("言葉のファイルで書く知らせ（docs/decisions/system-status.md の 11、14）", () => {
  it("検索の索引が遅れると、影響と、いちばん古い待ちと続いた長さで知らせ、解けたら回復の言い方で知らせる", async () => {
    const { backlogDelayMetric } = await import("../../src/system-status/health");
    const world = await createWorld({ metrics: [backlogDelayMetric] });
    const phone = await world.register();
    try {
      await testDb.exec("UPDATE article_search_state SET backfill_done = 1 WHERE id = 1");
      await insertFeed(world.platform.db, {
        id: "search-feed",
        url: "https://example.com/search-feed",
        now: new Date(),
      });
      const now = new Date();
      const id = crypto.randomUUID();
      await insertArticles(world.platform.db, [
        {
          id,
          feedId: "search-feed",
          guid: id,
          title: "タイトル",
          summary: "要約です。",
          url: null,
          author: null,
          publishedAt: now,
          createdAt: now,
          inCurrentFeed: false,
        },
      ]);
      // 索引の待ちは、最初の標本の 29 分前から（20 分を超えるので、最初の標本から遅れ）
      const queuedAt = Math.floor((world.slot(0).getTime() - 29 * MINUTE) / 1000);
      await testDb.exec(`UPDATE article_search_pending SET queued_at = ${queuedAt}`);
      const searchAlerts = () =>
        payloads(world.service, phone)
          .map((payload) => payload.notification)
          .filter((notification) => notification.title.includes("検索の索引"));

      for (const i of [0, 1, 2]) await world.sample(i);
      await world.drain();
      expect(searchAlerts()).toEqual([
        expect.objectContaining({
          title: "[要対応] 検索の索引が遅れています",
          body: "新しい記事が検索で見つかるまでに時間がかかっています。いちばん古い記事は 49 分待っています。この状態が 20 分続いています。",
        }),
      ]);

      // もう 1 回遅れ（いちばん長い待ちは 59 分）、次の標本で待ちがなくなる（40 分で解けた）
      await world.sample(3);
      await testDb.exec("DELETE FROM article_search_pending");
      await world.sample(4);
      await world.drain();
      expect(searchAlerts().at(-1)).toEqual(
        expect.objectContaining({
          title: "[回復] 検索の索引の遅れが解消しました",
          body: "40 分続いていました。いちばん長く待った記事は 59 分でした。",
        }),
      );
    } finally {
      await testDb.exec("DELETE FROM articles");
      await testDb.exec("DELETE FROM feeds");
    }
  });

  it("保存容量が上限の 92% で 20 分続くと知らせる。送る前に注意に下がっていれば、印と影響を注意にする", async () => {
    const { storageUsageMetric } = await import("../../src/system-status/health");
    const world = await createWorld({ metrics: [storageUsageMetric] });
    const phone = await world.register();
    const limit = 256 * 1024 * 1024;
    const setUsage = (ratio: number) =>
      testDb.exec(
        `UPDATE storage_usage SET bytes = ${Math.floor(limit * ratio)}, limit_bytes = ${limit} WHERE id = 1`,
      );
    try {
      await setUsage(0.925);
      for (const i of [0, 1, 2]) await world.sample(i);
      await world.drain();
      expect(payloads(world.service, phone).map((payload) => payload.notification)).toEqual([
        expect.objectContaining({
          title: "[要対応] 保存容量が上限に近づいています",
          body: "古い記事の自動の片付けが始まり、検索の索引、自動のタグ付け、記事の解析が止まっています。使用量は上限の 92% です。この状態が 20 分続いています。",
        }),
      ]);

      // 知らせ直しを積んだあと、送る前の標本で warning に下がる
      await testDb.exec("UPDATE health_events SET alerted_at = 0");
      await world.sample(3);
      await setUsage(0.85);
      await world.sample(4);
      await world.drain();
      expect(payloads(world.service, phone).at(-1)?.notification).toEqual(
        expect.objectContaining({
          title: "[注意] 保存容量が上限に近づいています",
          // 値は、それまでのいちばん悪かった値
          body: "検索の索引と、記事の解析の拾い直しとさかのぼりが後回しになっています。使用量は上限の 92% です。この状態が 40 分続いています。",
        }),
      );
    } finally {
      await setUsage(0);
    }
  });

  it("メモリが目安を続けて 3 回超えると、言葉と値で知らせる", async () => {
    const { memoryMetric } = await import("../../src/system-status/health");
    const world = await createWorld({
      metrics: [memoryMetric],
      overrides: { memory: () => ({ rssBytes: 2600 * 1024 * 1024, heapUsedBytes: 0 }) },
    });
    const phone = await world.register();
    for (const i of [0, 1]) await world.sample(i);
    expect(await world.queued()).toEqual([]);
    await world.sample(2);
    await world.drain();
    expect(payloads(world.service, phone).map((payload) => payload.notification)).toEqual([
      expect.objectContaining({
        title: "[要対応] sendo のメモリの使用量が多すぎます",
        body: "sendo が落ちるおそれがあります。使用量（RSS）は 2,600 MiB です。この状態が 20 分続いています。",
      }),
    ]);
  });
});

describe("標本の止まり（sampling-stall）の知らせ", () => {
  it("見張りが続けて 3 回 critical と判定すると、言葉と最後の標本からの長さで知らせる", async () => {
    const { watchSampling } = await import("../../src/system-status/watchdog");
    const world = await createWorld();
    const phone = await world.register();
    // 起動してから一度も標本が取れない
    const sampler = createSystemSampler(world.platform);
    for (const i of [3, 4]) await watchSampling(world.platform, sampler, world.slot(i));
    expect(await world.queued()).toEqual([]);
    await watchSampling(world.platform, sampler, world.slot(5));
    await world.drain();
    const [payload] = payloads(world.service, phone);
    expect(payload?.notification.title).toBe("[要対応] sendo の定期の処理が止まっています");
    expect(payload?.notification.body).toMatch(
      /^ほかの健全性の指標の判定が止まっています。フィードの取得も止まっているおそれがあります。最後に状態を記録してから \d+ 分たっています。この状態が 20 分続いています。$/,
    );
  });
});

describe("標本と見張りの知らせの印", () => {
  it("同じ区切りで、標本と見張りは互いの指標の行に知らせの印を付けない", async () => {
    const { watchSampling } = await import("../../src/system-status/watchdog");
    const world = await createWorld();
    await world.register();
    const at = world.slot(3);
    // 同じ区切りで、どちらも知らせる条件を満たした行（ほかの指標と、標本の止まり）
    for (const [id, metric] of [
      ["mem", "memory"],
      ["stall", "sampling-stall"],
    ]) {
      await testDb
        .prepare(
          `INSERT INTO health_events (id, metric, target, state, last_state, started_at, last_bad_at,
            worst_value, unit, critical_streak) VALUES (?, ?, '', 'critical', 'critical', ?, ?, 1, 'minutes', 3)`,
        )
        .bind(id, metric, world.slot(1).getTime(), at.getTime())
        .run();
    }
    const alerted = async (id: string) =>
      (await testDb.prepare("SELECT alerted_at FROM health_events WHERE id = ?").bind(id).first())
        ?.alerted_at ?? null;

    // 標本は、sampling-stall の行に印を付けない（memory の行は自分の範囲なので、印を付けてよい）
    world.metric.set("ok");
    await takeSystemSample(world.platform, at, { metrics: [world.metric.metric] });
    expect(await alerted("stall")).toBeNull();

    // 見張りは、memory の行に印を付けない（sampling-stall の行は自分の範囲なので、印を付けてよい）
    await testDb.exec("UPDATE health_events SET alerted_at = NULL");
    await watchSampling(world.platform, { lastTakenBefore: () => world.slot(1) }, at);
    expect(await alerted("mem")).toBeNull();
    expect(await alerted("stall")).toBe(at.getTime());
  });

  it("定期実行の 1 回が返らなくなっても、別のタイマーの見張りは動き続け、続けて 3 回で知らせる", async () => {
    const { watchSampling } = await import("../../src/system-status/watchdog");
    const { startScheduler } = await import("../../src/platform/node/scheduler");
    const world = await createWorld({
      overrides: { startedAt: new Date(Date.now() - 60 * MINUTE) },
    });
    await world.register();
    const sampler = createSystemSampler(world.platform);
    // 定期実行：最初の 1 回が返らない（標本も取らない）
    const scheduled = startScheduler(() => new Promise<void>(() => {}), { intervalMs: 20 });
    // 見張り：別のタイマー（区切りの時刻を、標本の時刻として使う）
    const watchdog = startScheduler(
      (boundary) => watchSampling(world.platform, sampler, boundary),
      {
        intervalMs: 20,
      },
    );
    try {
      await vi.waitFor(async () => expect(await world.queued()).not.toEqual([]), { timeout: 3000 });
    } finally {
      await watchdog.stop();
      void scheduled.stop();
    }
    const row = await testDb
      .prepare("SELECT state, critical_streak FROM health_events WHERE metric = 'sampling-stall'")
      .first<{ state: string; critical_streak: number }>();
    expect(row?.state).toBe("critical");
    expect(row?.critical_streak).toBeGreaterThanOrEqual(3);
  });
});

describe("プッシュサービスの失敗（external-service の web-push）", () => {
  it("送るのに失敗した要求を数え、1 台だけなら注意、2 台にわたれば危険。404 ／ 410 は数えない", async () => {
    const { externalServiceMetric } = await import("../../src/system-status/health");
    const world = await createWorld({ extraMetrics: [externalServiceMetric] });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const phone = await world.register();
    const failing = new Set([phone]);
    world.service.respondWith((endpoint) =>
      failing.has(endpoint)
        ? new Response(null, { status: 500 })
        : new Response(null, { status: 201 }),
    );
    const webPush = async () =>
      (
        await testDb
          .prepare(
            "SELECT state, worst_value, ended_at FROM health_events WHERE metric = 'external-service'",
          )
          .all<{ state: string; worst_value: number; ended_at: number | null }>()
      ).results;

    // 要求がない標本では分からない（行を作らない）
    await critical(world, 0, 2);
    expect(await webPush()).toEqual([]);
    // 3 回目の critical で知らせを積み、送ると 500（1 台だけ）
    await critical(world, 2, 1);
    await world.drain();
    await world.sample(3);
    expect(await webPush()).toEqual([{ state: "warning", worst_value: 1, ended_at: null }]);

    // 2 台目も失敗し、知らせ直しで 2 台に送って、どちらも失敗：危険
    const laptop = await world.register();
    failing.add(laptop);
    await testDb.exec("UPDATE health_events SET alerted_at = 0 WHERE metric = 'fake'");
    await critical(world, 4, 1);
    await world.drain();
    await world.sample(5);
    expect((await webPush())[0]).toMatchObject({ state: "critical", ended_at: null });

    // 登録が切れた（410）だけなら、失敗に数えない
    world.service.respondWith(() => new Response(null, { status: 410 }));
    await testDb.exec("UPDATE health_events SET alerted_at = 0 WHERE metric = 'fake'");
    await testDb.exec("DELETE FROM job_queue");
    await critical(world, 6, 1);
    await world.drain();
    await world.sample(7);
    expect((await webPush())[0]?.ended_at).toBe(world.slot(7).getTime());
  });
});

describe("知らせの中身", () => {
  const notification = async (event: Partial<HealthEventRow>) => {
    const { buildHealthAlertPayload } = await import("../../src/notify/health-payload");
    const full: HealthEventRow = {
      id: "e1",
      metric: "memory",
      target: "",
      state: "critical",
      lastState: "critical",
      startedAt: new Date(0),
      lastBadAt: new Date(150 * MINUTE),
      endedAt: null,
      worstValue: 1500,
      unit: "minutes",
      ...event,
    };
    return JSON.parse(buildHealthAlertPayload(full, { unread: 4, readerOrigin: READER }))
      .notification as HealthPayload["notification"];
  };

  it("起点が最後に進んだ時刻の仕組みは「進んでいません」「止まっていたのは最長」の形で書く", async () => {
    expect(await notification({ metric: "backlog-delay", target: "tag-judge" })).toMatchObject({
      title: "[要対応] 自動のタグ付けの判定が進んでいません",
      body: "新しい記事に自動のタグが付くのが遅れています。1 日 1 時間進んでいません。この状態が 2 時間 30 分続いています。",
    });
    expect(
      await notification({
        metric: "backlog-delay",
        target: "tag-judge",
        endedAt: new Date(160 * MINUTE),
      }),
    ).toMatchObject({
      title: "[回復] 自動のタグ付けの判定が進むようになりました",
      body: "2 時間 40 分続いていました。止まっていたのは最長 1 日 1 時間でした。",
    });
  });

  it("仕事の種類ごとの指標は、文の種類に仕事の種類の名前をそのまま入れる。数は千の位で区切る", async () => {
    expect(
      await notification({
        metric: "job-gave-up",
        target: "extract-page",
        state: "warning",
        lastState: "warning",
        worstValue: 1234,
        unit: "runs",
      }),
    ).toMatchObject({
      title: "[注意] 仕事（extract-page）が失敗し、やり直しを諦めました",
      body: "諦めた仕事の分の処理が行われていません。直近 1 時間に 1,234 件を諦めています。この状態が 2 時間 30 分続いています。",
    });
    expect(
      await notification({
        metric: "job-queue-delay",
        target: "fetch-feed",
        endedAt: new Date(160 * MINUTE),
        worstValue: 45,
      }),
    ).toMatchObject({
      title: "[回復] 仕事（fetch-feed）の待ちが解消しました",
      body: "2 時間 40 分続いていました。いちばん長く待った仕事は 45 分でした。",
    });
    expect(
      await notification({ metric: "job-lease-expired", target: "fetch-feed", worstValue: 2 }),
    ).toMatchObject({
      title: "[要対応] 仕事（fetch-feed）が途中で止まり、消されました",
      body: "消した仕事の分の処理が行われていません。sendo がメモリ不足などで落ちているおそれがあります。直近 1 時間に 2 件が途中で止まっています。この状態が 2 時間 30 分続いています。",
    });
  });

  it("影響のない指標は影響の文を書かず、値が空なら値の文を書かない", async () => {
    expect(
      await notification({
        metric: "article-intake",
        worstValue: 750,
        lastBadAt: new Date(20 * MINUTE),
      }),
    ).toMatchObject({
      title: "[要対応] 新しい記事が入っていません",
      body: "最後に記事が入ってから 12 時間 30 分たっています。この状態が 20 分続いています。",
    });
    expect(
      await notification({
        metric: "backlog-delay",
        target: "feed-fetch",
        worstValue: null,
        unit: null,
        endedAt: new Date(0),
      }),
    ).toMatchObject({
      title: "[回復] フィードの取得の遅れが解消しました",
      body: "0 分続いていました。",
    });
  });

  it("外のサービスは、サービスごとの言葉と、状態ごとの影響で書く", async () => {
    expect(
      await notification({
        metric: "external-service",
        target: "web-push",
        state: "critical",
        lastState: "warning",
        worstValue: 3,
        unit: "requests",
      }),
    ).toMatchObject({
      title: "[注意] 通知の送信が失敗しています",
      body: "一部の端末に通知が届いていません。前に状態を記録してから 3 件の要求が失敗しています。この状態が 2 時間 30 分続いています。",
    });
  });

  it("言葉のない指標と対象は、呼び名と値の書き方で書く。外した指標は名前と数と単位をそのまま", async () => {
    // 言葉のない仕組み（足し忘れ）：指標の呼び名と値の書き方（決定の 12 の括弧の中）
    expect(
      await notification({ metric: "backlog-delay", target: "removed-backlog", worstValue: 1500 }),
    ).toMatchObject({
      title: "Backlog delay · removed-backlog",
      body: "悪い状態が 2 時間 30 分続き、危険です（待った長さは最大 1 日 1 時間）",
    });
    expect(
      await notification({
        metric: "backlog-delay",
        target: "removed-backlog",
        worstValue: 1500,
        endedAt: new Date(160 * MINUTE),
      }),
    ).toMatchObject({
      body: "解けました（悪い状態は 2 時間 40 分続きました。待った長さは最大 1 日 1 時間）",
    });
    // 外した指標の古い記録
    expect(
      await notification({ metric: "gone", target: "", worstValue: null, unit: null }),
    ).toMatchObject({ title: "gone", body: "悪い状態が 2 時間 30 分続き、危険です" });
    expect(
      await notification({
        metric: "gone",
        target: "x",
        lastState: "warning",
        worstValue: 7,
        unit: "items",
      }),
    ).toMatchObject({
      title: "gone · x",
      body: "悪い状態が 2 時間 30 分続き、注意です（値は最大 7 items）",
    });
  });
});
