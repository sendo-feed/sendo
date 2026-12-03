import { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core";
import { beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../../src/db/sessions";
import { healthBellsQuery } from "../../src/db/user-health";
import { runJob } from "../../src/jobs";
import { runCleanUp } from "../../src/jobs/clean-up";
import type { Job } from "../../src/jobs/job";
import { createSqliteJobQueue } from "../../src/platform/node/job-queue";
import { testDb } from "../db";
import { clockedDatabase, createTestPlatform, createUser, fakeFetch, requestApp } from "../helpers";
import { createDevice, createPushService } from "../push-service";

/*
 * 利用者の健全性の指標の bell-limited（docs/decisions/user-health.md の 4、6、7、9）。購読、ベル、ワークスペース、
 * 端末の登録は REST API で作り、記事は取得の仕事で取り込む。通知の行は、本番と同じく取得の仕事が配ったあとの判定
 * （jobs/bell-notifications.ts）と、まとめの仕事で作る。1 時間 20 通の上限に当てるため、ほかのベルで先に 20 通を
 * 送る。DB の時計は止めて、テストが進める
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

/** 通知に関わる仕事。ほかの仕事（言語の判定など）は、動かさずに消す */
const NOTIFICATION_JOBS = new Set<Job["type"]>([
  "fetch-feed",
  "send-bell-notification",
  "bundle-bell-notifications",
]);

type Item = { guid: string; title: string; publishedAt: Date };
type Source = { url: string; items: Item[] };

interface Target {
  target: string;
  state: string;
  value: number | null;
  unit: string | null;
  description: string | null;
}
interface Metric {
  metric: string;
  state: string;
  value: number | null;
  unit: string | null;
  judgedAt: string;
  description: string | null;
  targets: Target[];
}
interface Body {
  health: Metric[];
  workspaces: { id: string; name: string }[] | null;
}

const rss = (items: readonly Item[]) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>Blog</title><link>https://blog.example/</link>${items
    .map(
      (item) =>
        `<item><title>${item.title}</title><guid isPermaLink="false">${item.guid}</guid><pubDate>${item.publishedAt.toUTCString()}</pubDate></item>`,
    )
    .join("")}</channel></rss>`;

beforeEach(async () => {
  // 仕事の表はテストファイルの中で共有される。前のテストの仕事を動かさない
  await testDb.prepare("DELETE FROM job_queue").run();
});

function createWorld() {
  // 秒の区切りに合わせる（RSS の日付は秒まで）
  const clock = { ms: Math.floor(Date.now() / SECOND) * SECOND };
  const db = clockedDatabase(clock);
  const now = () => new Date(clock.ms);
  const service = createPushService();
  const sources = new Map<string, Item[]>();
  const fake = fakeFetch((url, init) => {
    const items = sources.get(url.host);
    return items ? new Response(rss(items)) : service.receive(url, init);
  });
  const jobs = createSqliteJobQueue(db, { now });
  const { platform } = createTestPlatform({
    db,
    jobs,
    fetch: fake.fetch,
    now,
    push: { subject: "mailto:admin@example.com", readerOrigin: "https://reader.example.com" },
  });
  const run = (job: Job) =>
    NOTIFICATION_JOBS.has(job.type) ? runJob(platform, job) : Promise.resolve();
  const drain = async () => {
    for (let round = 0; round < 50; round++) {
      if ((await jobs.runDue(run, 10)) === 0) return;
    }
    throw new Error("jobs kept coming");
  };
  return {
    clock,
    platform,
    service,
    drain,
    advance(ms: number) {
      clock.ms += ms;
    },
    source(): Source {
      const host = `${crypto.randomUUID()}.example.com`;
      const items: Item[] = [];
      sources.set(host, items);
      return { url: `https://${host}/feed.xml`, items };
    },
    /** 記事を出して、取得の仕事を積み、送る仕事まで動かす */
    async publish(feed: { source: Source; feedId: string }, ...titles: string[]) {
      for (const title of titles) {
        feed.source.items.push({
          guid: crypto.randomUUID(),
          title,
          publishedAt: new Date(clock.ms - MINUTE),
        });
      }
      await jobs.enqueue([{ type: "fetch-feed", feedId: feed.feedId }]);
      await drain();
    },
  };
}

type World = ReturnType<typeof createWorld>;

/** REST API で操作する利用者。端末を 1 つ登録しておく */
async function createReader(world: World) {
  const { id, token } = await createUser();
  const { platform } = world;
  const api = (path: string, method = "GET", json?: unknown) =>
    requestApp(platform, `/api/v1${path}`, { method, json, token });
  const { token: session } = await createSession(platform.db, { userId: id, now: platform.now() });
  const device = await createDevice();
  const registered = await requestApp(platform, "/api/v1/push/registration", {
    method: "PUT",
    token: null,
    headers: { cookie: `__Host-sendo_session=${session}`, "sec-fetch-site": "same-origin" },
    json: { endpoint: world.service.endpoint(device), expirationTime: null, keys: device.keys },
  });
  expect(registered.status).toBe(204);

  const reader = {
    id,
    api,
    async workspace(name: string) {
      const res = await api("/workspaces", "POST", { name });
      expect(res.status).toBe(201);
      return ((await res.json()) as { workspace: { id: string } }).workspace.id;
    },
    /** フィードを購読して初回の取得を終える。bell なら購読のベルも付ける */
    async feed(options: { workspaceId?: string; bell?: boolean } = {}) {
      const source = world.source();
      const res = await api("/feeds", "POST", {
        url: source.url,
        ...(options.workspaceId && { workspaceId: options.workspaceId }),
      });
      expect(res.status).toBe(201);
      const feedId = ((await res.json()) as { feed: { id: string } }).feed.id;
      await world.drain();
      world.advance(SECOND);
      const bellId = options.bell === false ? null : await reader.bell({ feedId });
      return { source, feedId, bellId };
    },
    async bell(body: { feedId?: string; words?: string }) {
      const res = await api("/bells", "POST", body);
      expect(res.status).toBe(201);
      return ((await res.json()) as { bell: { id: string } }).bell.id;
    },
    async health(query = ""): Promise<Body> {
      const res = await api(`/health${query}`);
      expect(res.status).toBe(200);
      return (await res.json()) as Body;
    },
    async bellLimited(query = "") {
      const metric = (await reader.health(query)).health.find(
        (item) => item.metric === "bell-limited",
      );
      if (metric === undefined) throw new Error("bell-limited missing");
      return metric;
    },
    /** 1 時間 20 通の上限まで、未割り当ての 7 つのベルで送る */
    async fillHourlyLimit() {
      const fillers = [];
      for (let i = 0; i < 7; i++) fillers.push(await reader.feed());
      world.advance(SECOND);
      let left = 20;
      for (const filler of fillers) {
        const count = Math.min(3, left);
        await world.publish(filler, ...Array.from({ length: count }, (_, n) => `filler ${n}`));
        left -= count;
      }
      expect(world.service.delivered()).toHaveLength(20);
    },
  };
  return reader;
}

/** そのベルの、状態ごとの通知の行の数 */
async function notificationStates(bellId: string) {
  const rows = await testDb
    .prepare(
      "SELECT state, article_id IS NULL AS bundle, count(*) AS n FROM bell_notifications WHERE bell_id = ? GROUP BY 1, 2",
    )
    .bind(bellId)
    .all<{ state: string; bundle: number; n: number }>();
  return Object.fromEntries(
    rows.results.map((row) => [`${row.state}${row.bundle ? ":bundle" : ""}`, row.n]),
  );
}

/** そのベルの limited の行を作った時刻（どれも同じ取得の仕事で作る） */
async function limitedCreatedAt(bellId: string) {
  const row = await testDb
    .prepare(
      "SELECT min(created_at) AS low, max(created_at) AS high FROM bell_notifications WHERE bell_id = ? AND state = 'limited'",
    )
    .bind(bellId)
    .first<{ low: number; high: number }>();
  if (!row || row.low !== row.high) throw new Error("limited rows are not created at once");
  return row.low;
}

const DESCRIPTION =
  "ベルの通知の一部を、上限のため送っていません。通知は 1 時間に 20 通までで、アカウントのすべてのベルを合わせて数えます。送らなかった記事も受信箱に未読で入っています。";

describe("GET /api/v1/health：bell-limited", () => {
  it("上限で送らなかった通知が 3 件あるベルは warning で値は 3。ほかの指標と同じ時刻で、3 つの順に返る", async () => {
    const world = createWorld();
    const user = await createReader(world);
    await user.fillHourlyLimit();
    const target = await user.feed();
    await world.publish(target, "1", "2", "3");
    if (!target.bellId) throw new Error("no bell");
    expect(await notificationStates(target.bellId)).toEqual({ limited: 3 });

    const body = await user.health();
    expect(body.health.map((metric) => metric.metric)).toEqual([
      "subscription-fetch-failure",
      "subscription-quiet",
      "bell-limited",
    ]);
    expect(new Set(body.health.map((metric) => metric.judgedAt))).toEqual(
      new Set([world.platform.now().toISOString()]),
    );
    expect(body.health[2]).toEqual({
      metric: "bell-limited",
      state: "warning",
      value: 3,
      unit: "notifications",
      judgedAt: world.platform.now().toISOString(),
      description: DESCRIPTION,
      targets: [
        {
          target: target.bellId,
          state: "warning",
          value: 3,
          unit: "notifications",
          description: DESCRIPTION,
        },
      ],
    });
  });

  it("通知のまとめの行の limited は 1 通として数える", async () => {
    const world = createWorld();
    const user = await createReader(world);
    await user.fillHourlyLimit();
    const target = await user.feed();
    if (!target.bellId) throw new Error("no bell");
    const opened = world.clock.ms;
    // 4 件目はまとめ待ちになり、窓が閉じたときに、上限のため送らないまとめの行になる
    await world.publish(target, "1", "2", "3", "4");
    world.clock.ms = opened + 10 * MINUTE;
    await world.drain();
    expect(await notificationStates(target.bellId)).toEqual({
      limited: 3,
      bundled: 1,
      "limited:bundle": 1,
    });

    expect(await user.bellLimited()).toMatchObject({
      state: "warning",
      value: 4,
      targets: [{ target: target.bellId, value: 4 }],
    });
  });

  it("行を作った時刻がちょうど 24 時間前の limited は数えず、23 時間 59 分前なら数える", async () => {
    const world = createWorld();
    const user = await createReader(world);
    await user.fillHourlyLimit();
    const target = await user.feed();
    await world.publish(target, "1", "2", "3");
    if (!target.bellId) throw new Error("no bell");
    const createdAt = await limitedCreatedAt(target.bellId);

    world.clock.ms = createdAt + DAY - MINUTE;
    expect(await user.bellLimited()).toMatchObject({ state: "warning", value: 3 });
    world.clock.ms = createdAt + DAY - 1;
    expect(await user.bellLimited()).toMatchObject({ state: "warning", value: 3 });
    world.clock.ms = createdAt + DAY;
    expect(await user.bellLimited()).toMatchObject({
      state: "ok",
      value: 0,
      unit: "notifications",
      description: null,
      targets: [],
    });
  });

  it("limited がなければ ok。外したベルは対象に入らない", async () => {
    const world = createWorld();
    const user = await createReader(world);
    // 7 つのベルで送ったが、上限には当たっていない
    await user.fillHourlyLimit();
    expect(await user.bellLimited()).toMatchObject({
      state: "ok",
      value: 0,
      unit: "notifications",
      description: null,
      targets: [],
    });

    const target = await user.feed();
    await world.publish(target, "1");
    expect(await user.bellLimited()).toMatchObject({ state: "warning", value: 1 });
    expect((await user.api(`/bells/${target.bellId}`, "DELETE")).status).toBe(204);
    expect(await user.bellLimited()).toMatchObject({ state: "ok", value: 0, targets: [] });
  });

  it("ベルが 1 つもないユーザーは ok で、値と単位が null、対象が空", async () => {
    const world = createWorld();
    const user = await createReader(world);
    await user.feed({ bell: false });
    expect(await user.bellLimited()).toEqual({
      metric: "bell-limited",
      state: "ok",
      value: null,
      unit: null,
      judgedAt: world.platform.now().toISOString(),
      description: null,
      targets: [],
    });
  });

  it("ほかのユーザーの通知の行は数えない", async () => {
    const world = createWorld();
    const user = await createReader(world);
    await user.fillHourlyLimit();
    const target = await user.feed();
    // 同じ共有のフィードを、もう 1 人がベルを付けて購読する
    const other = await createReader(world);
    const subscribed = await other.api("/feeds", "POST", { url: target.source.url });
    expect(subscribed.status).toBe(201);
    const otherBell = await other.bell({ feedId: target.feedId });
    // 購読を作ったあとの取得が 1 度成功してから、もう 1 人にもベルが鳴る
    world.advance(SECOND);
    await world.publish(target);
    world.advance(SECOND);

    await world.publish(target, "1", "2", "3");
    if (!target.bellId) throw new Error("no bell");
    expect(await notificationStates(target.bellId)).toEqual({ limited: 3 });
    expect(await notificationStates(otherBell)).toEqual({ sent: 3 });

    expect(await other.bellLimited()).toMatchObject({ state: "ok", value: 0, targets: [] });
    expect(await user.bellLimited()).toMatchObject({ state: "warning", value: 3 });
  });
});

describe("GET /api/v1/health：bell-limited のワークスペース", () => {
  it("W を渡すと、W の購読のフィードの記事の limited だけを数える。省くとすべて数える", async () => {
    const world = createWorld();
    const user = await createReader(world);
    const work = await user.workspace("Work");
    const home = await user.workspace("Home");
    await user.fillHourlyLimit();
    // 購読のベル
    const inWork = await user.feed({ workspaceId: work });
    const inHome = await user.feed({ workspaceId: home });
    const unassigned = await user.feed();
    // まとめの行を作るベル
    const bundled = await user.feed({ workspaceId: work });
    // 言葉のベル（購読に結ばない）と、それにだけ当たる購読
    const words = await user.bell({ words: "鍵語" });
    const wordsInWork = await user.feed({ workspaceId: work, bell: false });
    const wordsInHome = await user.feed({ workspaceId: home, bell: false });
    const wordsGone = await user.feed({ workspaceId: work, bell: false });
    world.advance(SECOND);

    const opened = world.clock.ms;
    await world.publish(inWork, "1");
    await world.publish(inHome, "1");
    await world.publish(unassigned, "1");
    await world.publish(bundled, "1", "2", "3", "4");
    await world.publish(wordsInWork, "鍵語 1");
    await world.publish(wordsInHome, "鍵語 2");
    await world.publish(wordsGone, "鍵語 3");
    world.clock.ms = opened + 10 * MINUTE;
    await world.drain();
    // もう購読していないフィードの記事の行も残る
    expect((await user.api(`/feeds/${wordsGone.feedId}`, "DELETE")).status).toBe(204);
    expect(await notificationStates(words)).toEqual({ limited: 3 });
    if (!bundled.bellId) throw new Error("no bell");
    expect(await notificationStates(bundled.bellId)).toEqual({
      limited: 3,
      bundled: 1,
      "limited:bundle": 1,
    });

    const values = (metric: Metric) =>
      Object.fromEntries(metric.targets.map((target) => [target.target, target.value]));
    const all = await user.bellLimited();
    expect(values(all)).toEqual({
      [inWork.bellId ?? ""]: 1,
      [inHome.bellId ?? ""]: 1,
      [unassigned.bellId ?? ""]: 1,
      [bundled.bellId]: 4,
      [words]: 3,
    });

    const filtered = await user.health(`?workspaceIds=${work}`);
    expect(filtered.workspaces).toEqual([{ id: work, name: "Work" }]);
    const inWorkOnly = filtered.health.find((metric) => metric.metric === "bell-limited");
    if (!inWorkOnly) throw new Error("bell-limited missing");
    expect(values(inWorkOnly)).toEqual({
      [inWork.bellId ?? ""]: 1,
      [bundled.bellId]: 4,
      [words]: 1,
    });
    // 何にも当たらないワークスペースでは、ベルは残るが送らなかった通知は数えない
    expect(await user.bellLimited("?workspaceIds=unknown")).toMatchObject({
      state: "ok",
      value: 0,
      targets: [],
    });
  });

  it("まとめの行は、bundled の行が片付けで先に消えて見つからなければ、W を渡したときは数えず、省いたときは数える", async () => {
    const world = createWorld();
    const user = await createReader(world);
    const work = await user.workspace("Work");
    await user.fillHourlyLimit();
    const target = await user.feed({ workspaceId: work });
    if (!target.bellId) throw new Error("no bell");
    const opened = world.clock.ms;
    await world.publish(target, "1", "2", "3", "4");
    world.clock.ms = opened + 10 * MINUTE;
    await world.drain();
    expect(await user.bellLimited(`?workspaceIds=${work}`)).toMatchObject({ value: 4 });

    // 通知の記事の行（窓の始まりに作った）は 1 日たって片付けで消え、まとめの行（窓の閉じたときに作った）は残る
    world.clock.ms = opened + DAY + MINUTE;
    await runCleanUp(world.platform);
    expect(await notificationStates(target.bellId)).toEqual({ "limited:bundle": 1 });

    expect(await user.bellLimited()).toMatchObject({
      state: "warning",
      value: 1,
      targets: [{ target: target.bellId, value: 1 }],
    });
    expect(await user.bellLimited(`?workspaceIds=${work}`)).toMatchObject({
      state: "ok",
      value: 0,
      targets: [],
    });
  });
});

describe("通知の行を引く速さ（docs/decisions/user-health.md の 8）", () => {
  it("通知の行を (user_id, created_at) の索引で本人の直近の分だけ引く", async () => {
    const { sql: text, params } = new SQLiteAsyncDialect().sqlToQuery(
      healthBellsQuery({ userId: "user", since: new Date(0), workspaceIds: ["w"] }),
    );
    const plan = await testDb
      .prepare(`EXPLAIN QUERY PLAN ${text}`)
      .bind(...params)
      .all<{ detail: string }>();
    expect(plan.results.map((row) => row.detail).join("\n")).toMatch(
      /bell_notifications_user_id_created_at_idx/,
    );
  });
});
