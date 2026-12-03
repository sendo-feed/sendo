import { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { insertArticles } from "../../src/db/articles";
import { deliverNewArticles } from "../../src/db/inbox";
import { healthSubscriptionsQuery } from "../../src/db/user-health";
import type { Platform } from "../../src/platform";
import { readConfigValues } from "../../src/platform/node";
import { testDb } from "../db";
import { createTestPlatform, createUser, requestApp, subscribeFeed, uniqueUrl } from "../helpers";

/*
 * 利用者の健全性の指標（docs/decisions/user-health.md の 1〜3、6、7、9）。GET /api/v1/health を、テスト用の
 * ユーザーで呼んで確かめる。購読は本番と同じ購読の処理で作り、取得の失敗の状態（取得の仕事を何度も失敗させないと
 * 作れない）だけを、フィードの行に直接書く
 */

type TestUser = Awaited<ReturnType<typeof createUser>>;

const NOW = new Date("2026-12-01T03:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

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

function setup(overrides: Partial<Platform> = {}) {
  return createTestPlatform({ now: () => NOW, ...overrides }).platform;
}

async function api(
  platform: Platform,
  user: TestUser,
  path: string,
  method = "GET",
  json?: unknown,
) {
  return requestApp(platform, `/api/v1${path}`, {
    token: user.token,
    method,
    ...(json === undefined ? {} : { json }),
  });
}

async function health(platform: Platform, user: TestUser, query = ""): Promise<Body> {
  const response = await api(platform, user, `/health${query}`);
  expect(response.status).toBe(200);
  return (await response.json()) as Body;
}

const metricOf = (body: Body, name: string) => {
  const metric = body.health.find((item) => item.metric === name);
  if (metric === undefined) throw new Error(`${name} missing`);
  return metric;
};

/** 購読を作る（作った時刻を決める）。url を渡すと、同じ共有のフィードを購読する */
async function subscribe(
  platform: Platform,
  user: TestUser,
  input: { at: Date; url?: string },
): Promise<string> {
  const feed = await subscribeFeed(platform, {
    userId: user.id,
    url: input.url ?? uniqueUrl(),
    now: input.at,
  });
  return feed.id;
}

/** フィードの取得状態を作る（docs/decisions/jobs.md の 9、10） */
async function setFetchState(
  feedId: string,
  state: { errorCount: number; failureStartedAt: Date | null; stalled?: boolean },
) {
  await testDb
    .prepare(
      "UPDATE feeds SET error_count = ?, failure_started_at = ?, fetch_stalled = ?, last_error_code = ? WHERE id = ?",
    )
    .bind(
      state.errorCount,
      state.failureStartedAt?.getTime() ?? null,
      state.stalled ? 1 : 0,
      state.errorCount > 0 ? "http_error" : null,
      feedId,
    )
    .run();
}

/** 1 回の取得で記事を取り込み、取得の仕事と同じ処理で購読している人の受信箱に配る */
async function deliver(platform: Platform, feedId: string, ...publishedAts: Date[]) {
  await insertArticles(
    platform.db,
    publishedAts.map((publishedAt) => {
      const id = crypto.randomUUID();
      return {
        id,
        guid: id,
        feedId,
        title: "記事",
        url: `https://example.com/${id}`,
        summary: null,
        author: null,
        publishedAt,
        // 取り込んだ時刻は DB の時計より前にする（配る処理は DB の時計までの記事を配る）
        createdAt: new Date(Date.now() - 1000),
      };
    }),
  );
  await deliverNewArticles(platform.db, { feedId });
}

describe("GET /api/v1/health：subscription-fetch-failure", () => {
  it("stalled は critical で、値は失敗の開始時刻と購読を作った時刻の遅いほうからの分", async () => {
    const platform = setup();
    const user = await createUser();
    const early = await subscribe(platform, user, { at: ago(60 * DAY) });
    await setFetchState(early, { errorCount: 20, failureStartedAt: ago(31 * DAY), stalled: true });
    // 失敗の開始時刻より後に購読を作った
    const late = await subscribe(platform, user, { at: ago(2 * DAY) });
    await setFetchState(late, { errorCount: 20, failureStartedAt: ago(40 * DAY), stalled: true });

    const metric = metricOf(await health(platform, user), "subscription-fetch-failure");
    expect(metric).toMatchObject({
      state: "critical",
      value: (31 * DAY) / MINUTE,
      unit: "minutes",
      judgedAt: NOW.toISOString(),
    });
    expect(metric.targets).toEqual([
      expect.objectContaining({
        target: early,
        state: "critical",
        value: (31 * DAY) / MINUTE,
        unit: "minutes",
      }),
      expect.objectContaining({ target: late, state: "critical", value: (2 * DAY) / MINUTE }),
    ]);
  });

  it("stalled で失敗の開始時刻がなければ、値と単位が null でも critical", async () => {
    const platform = setup();
    const user = await createUser();
    const feedId = await subscribe(platform, user, { at: ago(60 * DAY) });
    await setFetchState(feedId, { errorCount: 30, failureStartedAt: null, stalled: true });

    const metric = metricOf(await health(platform, user), "subscription-fetch-failure");
    expect(metric).toMatchObject({ state: "critical", value: null, unit: null });
    expect(metric.targets).toEqual([
      expect.objectContaining({ target: feedId, state: "critical", value: null, unit: null }),
    ]);
  });

  it("failing はちょうど 24 時間で warning、23 時間 59 分なら ok、開始時刻がなければ unknown、active は ok", async () => {
    const platform = setup();
    const user = await createUser();
    const exactly = await subscribe(platform, user, { at: ago(10 * DAY) });
    await setFetchState(exactly, { errorCount: 3, failureStartedAt: ago(24 * HOUR) });
    const before = await subscribe(platform, user, { at: ago(10 * DAY) });
    await setFetchState(before, { errorCount: 3, failureStartedAt: ago(24 * HOUR - MINUTE) });
    const unknown = await subscribe(platform, user, { at: ago(10 * DAY) });
    await setFetchState(unknown, { errorCount: 3, failureStartedAt: null });
    const active = await subscribe(platform, user, { at: ago(10 * DAY) });
    // 429 だけ（rate_limited）は数えた失敗がなく active
    await testDb
      .prepare("UPDATE feeds SET last_error_code = 'rate_limited' WHERE id = ?")
      .bind(active)
      .run();
    await deliver(platform, active, ago(DAY));

    const metric = metricOf(await health(platform, user), "subscription-fetch-failure");
    expect(metric).toMatchObject({
      state: "warning",
      value: (24 * HOUR) / MINUTE,
      unit: "minutes",
    });
    expect(metric.targets.map(({ target, state, value }) => ({ target, state, value }))).toEqual([
      { target: exactly, state: "warning", value: (24 * HOUR) / MINUTE },
      { target: unknown, state: "unknown", value: null },
    ]);
  });

  it("SUBSCRIPTION_FAILING_WARNING_HOURS=1 で起動すると、1 時間で warning", async () => {
    const platform = setup({
      configValues: readConfigValues({ SUBSCRIPTION_FAILING_WARNING_HOURS: "1" }),
    });
    const user = await createUser();
    const hour = await subscribe(platform, user, { at: ago(DAY) });
    await setFetchState(hour, { errorCount: 1, failureStartedAt: ago(HOUR) });
    const shorter = await subscribe(platform, user, { at: ago(DAY) });
    await setFetchState(shorter, { errorCount: 1, failureStartedAt: ago(HOUR - MINUTE) });

    const metric = metricOf(await health(platform, user), "subscription-fetch-failure");
    expect(metric.targets).toEqual([
      expect.objectContaining({ target: hour, state: "warning", value: 60 }),
    ]);
  });

  it("ほかの人が購読していた共有のフィードの失敗は、今日購読した人には購読してからの長さになる", async () => {
    const platform = setup();
    const url = uniqueUrl();
    const first = await createUser();
    const feedId = await subscribe(platform, first, { at: ago(60 * DAY), url });
    await setFetchState(feedId, { errorCount: 5, failureStartedAt: ago(30 * DAY - HOUR) });
    const second = await createUser();
    expect(await subscribe(platform, second, { at: ago(2 * HOUR), url })).toBe(feedId);

    const mine = metricOf(await health(platform, second), "subscription-fetch-failure");
    // 2 時間で、24 時間に届かないので ok（30 日にならない）
    expect(mine).toMatchObject({ state: "ok", value: 120, unit: "minutes", targets: [] });
    const theirs = metricOf(await health(platform, first), "subscription-fetch-failure");
    expect(theirs).toMatchObject({ state: "warning", value: (30 * DAY - HOUR) / MINUTE });
  });
});

describe("GET /api/v1/health：subscription-quiet", () => {
  it("最後の記事から 90 日と 1 分で warning、ちょうど 90 日なら ok。値は最後の記事からの分", async () => {
    const platform = setup();
    const user = await createUser();
    const quiet = await subscribe(platform, user, { at: ago(200 * DAY) });
    await deliver(platform, quiet, ago(100 * DAY), ago(90 * DAY + MINUTE));
    const exactly = await subscribe(platform, user, { at: ago(200 * DAY) });
    await deliver(platform, exactly, ago(90 * DAY));

    const metric = metricOf(await health(platform, user), "subscription-quiet");
    expect(metric).toMatchObject({
      state: "warning",
      value: (90 * DAY) / MINUTE + 1,
      unit: "minutes",
    });
    expect(metric.targets).toEqual([
      expect.objectContaining({ target: quiet, state: "warning", value: (90 * DAY) / MINUTE + 1 }),
    ]);
  });

  it("判定した時刻より先の記事しかない購読は、値が 0 で ok", async () => {
    const platform = setup();
    const user = await createUser();
    const future = await subscribe(platform, user, { at: ago(200 * DAY) });
    await deliver(platform, future, new Date(NOW.getTime() + DAY));

    expect(metricOf(await health(platform, user), "subscription-quiet")).toMatchObject({
      state: "ok",
      value: 0,
      unit: "minutes",
      targets: [],
    });
  });

  it("記事が 1 件もない購読は、購読してちょうど 30 日なら unknown、30 日と 1 分なら warning", async () => {
    const platform = setup();
    const user = await createUser();
    const exactly = await subscribe(platform, user, { at: ago(30 * DAY) });
    let metric = metricOf(await health(platform, user), "subscription-quiet");
    expect(metric).toMatchObject({ state: "unknown", value: (30 * DAY) / MINUTE, unit: "minutes" });
    expect(metric.targets).toEqual([
      {
        target: exactly,
        state: "unknown",
        value: (30 * DAY) / MINUTE,
        unit: "minutes",
        description: null,
      },
    ]);

    const over = await subscribe(platform, user, { at: ago(30 * DAY + MINUTE) });
    metric = metricOf(await health(platform, user), "subscription-quiet");
    expect(metric).toMatchObject({ state: "warning", value: (30 * DAY) / MINUTE + 1 });
    expect(metric.targets.map(({ target, state }) => ({ target, state }))).toEqual([
      { target: over, state: "warning" },
      { target: exactly, state: "unknown" },
    ]);
  });

  it("SUBSCRIPTION_QUIET_DAYS を変えても、記事のない購読の 30 日は変わらない", async () => {
    const platform = setup({ configValues: readConfigValues({ SUBSCRIPTION_QUIET_DAYS: "7" }) });
    const user = await createUser();
    const empty = await subscribe(platform, user, { at: ago(30 * DAY) });
    const quiet = await subscribe(platform, user, { at: ago(30 * DAY) });
    await deliver(platform, quiet, ago(7 * DAY + MINUTE));

    const metric = metricOf(await health(platform, user), "subscription-quiet");
    expect(metric.targets.map(({ target, state }) => ({ target, state }))).toEqual([
      { target: quiet, state: "warning" },
      { target: empty, state: "unknown" },
    ]);
  });

  it("failing と stalled の購読は対象に入らない", async () => {
    const platform = setup();
    const user = await createUser();
    const failing = await subscribe(platform, user, { at: ago(200 * DAY) });
    await setFetchState(failing, { errorCount: 1, failureStartedAt: ago(HOUR) });
    const stalled = await subscribe(platform, user, { at: ago(200 * DAY) });
    await setFetchState(stalled, {
      errorCount: 30,
      failureStartedAt: ago(40 * DAY),
      stalled: true,
    });

    expect(metricOf(await health(platform, user), "subscription-quiet")).toMatchObject({
      state: "ok",
      value: null,
      unit: null,
      targets: [],
    });
  });
});

describe("GET /api/v1/health：まとめ方", () => {
  it("指標は決まった順に ok と unknown も含めて返り、判定した時刻は同じ。対象は悪い順・値の大きい順・名前の順", async () => {
    const platform = setup();
    const user = await createUser();
    const ids: string[] = [];
    // 名前の順を確かめるため、値と状態の同じ購読を 2 つ作る
    for (let i = 0; i < 2; i++) {
      const id = await subscribe(platform, user, { at: ago(40 * DAY) });
      ids.push(id);
    }
    const stalled = await subscribe(platform, user, { at: ago(40 * DAY) });
    await setFetchState(stalled, {
      errorCount: 30,
      failureStartedAt: ago(35 * DAY),
      stalled: true,
    });
    const failingLong = await subscribe(platform, user, { at: ago(40 * DAY) });
    await setFetchState(failingLong, { errorCount: 3, failureStartedAt: ago(3 * DAY) });
    const failingShort = await subscribe(platform, user, { at: ago(40 * DAY) });
    await setFetchState(failingShort, { errorCount: 3, failureStartedAt: ago(2 * DAY) });
    const failingUnknown = await subscribe(platform, user, { at: ago(40 * DAY) });
    await setFetchState(failingUnknown, { errorCount: 3, failureStartedAt: null });

    const body = await health(platform, user);
    expect(body.workspaces).toBeNull();
    expect(body.health.map((metric) => metric.metric)).toEqual([
      "subscription-fetch-failure",
      "subscription-quiet",
      "bell-limited",
    ]);
    expect(new Set(body.health.map((metric) => metric.judgedAt))).toEqual(
      new Set([NOW.toISOString()]),
    );

    const failure = metricOf(body, "subscription-fetch-failure");
    expect(failure.targets.map(({ target, state }) => ({ target, state }))).toEqual([
      { target: stalled, state: "critical" },
      { target: failingLong, state: "warning" },
      { target: failingShort, state: "warning" },
      { target: failingUnknown, state: "unknown" },
    ]);
    expect(failure).toMatchObject({ state: "critical", value: (35 * DAY) / MINUTE });
    // 説明の文は warning と critical にだけ入り、指標の文は対象の一覧の先頭と同じ
    expect(failure.description).toBe(
      "フィードの取得が失敗し続けています。新しい記事が届いていません。取得は週 1 回に減らしています。",
    );
    expect(failure.targets.map((target) => target.description)).toEqual([
      "フィードの取得が失敗し続けています。新しい記事が届いていません。取得は週 1 回に減らしています。",
      "フィードの取得が失敗し続けています。新しい記事が届いていません。",
      "フィードの取得が失敗し続けています。新しい記事が届いていません。",
      null,
    ]);

    const quiet = metricOf(body, "subscription-quiet");
    // 記事のない 2 つの購読は値と状態が同じなので、名前の順
    expect(quiet.targets.map(({ target }) => target)).toEqual([...ids].sort());
    expect(quiet).toMatchObject({
      state: "warning",
      description:
        "フィードに新しい記事が長く出ていません。配信が止まったか、移転したおそれがあります。",
    });
    expect(quiet.targets.every((target) => target.description === quiet.description)).toBe(true);
  });

  it("unknown の対象だけなら unknown で、説明の文は null", async () => {
    const platform = setup();
    const user = await createUser();
    const feedId = await subscribe(platform, user, { at: ago(DAY) });
    await setFetchState(feedId, { errorCount: 1, failureStartedAt: null });

    const metric = metricOf(await health(platform, user), "subscription-fetch-failure");
    expect(metric).toMatchObject({ state: "unknown", value: null, unit: null, description: null });
    expect(metric.targets).toEqual([
      { target: feedId, state: "unknown", value: null, unit: null, description: null },
    ]);
  });

  it("購読もベルもないユーザーでは、すべての指標が ok で、値と単位が null、対象が空", async () => {
    const platform = setup();
    const user = await createUser();
    const body = await health(platform, user);
    expect(body.health).toEqual(
      ["subscription-fetch-failure", "subscription-quiet", "bell-limited"].map((metric) => ({
        metric,
        state: "ok",
        value: null,
        unit: null,
        judgedAt: NOW.toISOString(),
        description: null,
        targets: [],
      })),
    );
  });
});

describe("GET /api/v1/health：人ごとに絞る", () => {
  it("ほかのユーザーの購読と、やめた購読は出ない", async () => {
    const platform = setup();
    const user = await createUser();
    const other = await createUser();
    const others = await subscribe(platform, other, { at: ago(DAY) });
    await setFetchState(others, { errorCount: 30, failureStartedAt: ago(40 * DAY), stalled: true });
    const stopped = await subscribe(platform, user, { at: ago(60 * DAY) });
    await setFetchState(stopped, {
      errorCount: 30,
      failureStartedAt: ago(40 * DAY),
      stalled: true,
    });
    const quiet = await subscribe(platform, user, { at: ago(60 * DAY) });
    expect((await api(platform, user, `/feeds/${stopped}`, "DELETE")).status).toBe(204);
    expect((await api(platform, user, `/feeds/${quiet}`, "DELETE")).status).toBe(204);

    const body = await health(platform, user);
    for (const metric of body.health) {
      expect(metric).toMatchObject({ state: "ok", value: null, targets: [] });
    }
    // ほかの人には出る
    expect(metricOf(await health(platform, other), "subscription-fetch-failure").state).toBe(
      "critical",
    );
  });

  it("認証のないリクエストは 401", async () => {
    const platform = setup();
    const response = await requestApp(platform, "/api/v1/health", { token: null });
    expect(response.status).toBe(401);
  });
});

describe("GET /api/v1/health：ワークスペース", () => {
  /** Work に stalled の購読、未割り当てに記事のない古い購読を置く */
  async function seeded() {
    const platform = setup();
    const user = await createUser();
    const created = await api(platform, user, "/workspaces", "POST", { name: "Work" });
    const work = ((await created.json()) as { workspace: { id: string } }).workspace.id;
    const inWork = await subscribe(platform, user, { at: ago(60 * DAY) });
    await setFetchState(inWork, { errorCount: 30, failureStartedAt: ago(40 * DAY), stalled: true });
    const listed = (await (await api(platform, user, "/feeds")).json()) as {
      items: { id: string; subscriptionId: string }[];
    };
    const moved = await api(platform, user, `/feeds/${inWork}`, "PATCH", {
      subscriptionId: listed.items.find((item) => item.id === inWork)?.subscriptionId,
      workspaceId: work,
    });
    expect(moved.status).toBe(200);
    const unassigned = await subscribe(platform, user, { at: ago(60 * DAY) });
    return { platform, user, work, inWork, unassigned };
  }

  it("省くと未割り当てを含むすべての購読を数え、workspaces は null", async () => {
    const { platform, user, inWork, unassigned } = await seeded();
    const body = await health(platform, user);
    expect(body.workspaces).toBeNull();
    expect(metricOf(body, "subscription-fetch-failure").targets.map((t) => t.target)).toEqual([
      inWork,
    ]);
    expect(metricOf(body, "subscription-quiet").targets.map((t) => t.target)).toEqual([unassigned]);
  });

  it("W の ID を渡すと W の購読だけを数え、workspaces に W が入る。重なった ID は 1 つ", async () => {
    const { platform, user, work, inWork } = await seeded();
    const body = await health(platform, user, `?workspaceIds=${work},${work}`);
    expect(body.workspaces).toEqual([{ id: work, name: "Work" }]);
    expect(metricOf(body, "subscription-fetch-failure").targets.map((t) => t.target)).toEqual([
      inWork,
    ]);
    expect(metricOf(body, "subscription-quiet")).toMatchObject({ state: "ok", targets: [] });
  });

  it("本人のものでない ID と、消したワークスペースの ID は、400 にならず何にも当たらない", async () => {
    const { platform, user } = await seeded();
    const other = await createUser();
    const created = await api(platform, other, "/workspaces", "POST", { name: "Secret" });
    const secret = ((await created.json()) as { workspace: { id: string } }).workspace.id;
    let body = await health(platform, user, `?workspaceIds=${secret}`);
    expect(body.workspaces).toEqual([]);
    for (const metric of body.health) expect(metric).toMatchObject({ state: "ok", targets: [] });

    const made = await api(platform, user, "/workspaces", "POST", { name: "Empty" });
    const empty = ((await made.json()) as { workspace: { id: string } }).workspace.id;
    expect((await api(platform, user, `/workspaces/${empty}`, "DELETE")).status).toBe(204);
    body = await health(platform, user, `?workspaceIds=${empty}`);
    expect(body.workspaces).toEqual([]);
    for (const metric of body.health) expect(metric).toMatchObject({ state: "ok", targets: [] });
  });

  it("ID はちょうど 100 個なら受け、101 個なら 400。100 個は重なりを除く前に数える", async () => {
    const { platform, user } = await seeded();
    const status = async (ids: string[]) =>
      (await api(platform, user, `/health?workspaceIds=${ids.join(",")}`)).status;
    const ids = (count: number) => Array.from({ length: count }, (_, i) => `ws-${i}`);
    expect(await status(ids(100))).toBe(200);
    expect(await status(ids(101))).toBe(400);
    expect(await status(Array.from({ length: 101 }, () => "ws-0"))).toBe(400);
  });

  it("空の値、空の要素、2 回渡したときは 400", async () => {
    const { platform, user } = await seeded();
    for (const query of [
      "?workspaceIds=",
      "?workspaceIds=a,,b",
      "?workspaceIds=a,",
      "?workspaceIds=a&workspaceIds=b",
    ]) {
      expect((await api(platform, user, `/health${query}`)).status, query).toBe(400);
    }
    // 知らない問い合わせの値は無視する
    expect((await api(platform, user, "/health?unknown=1")).status).toBe(200);
  });
});

describe("購読ごとの最後の記事を引く速さ（docs/decisions/user-health.md の 8）", () => {
  it("受信箱を (user_id, feed_id, published_at) の索引で購読ごとに引く", async () => {
    const { sql: text, params } = new SQLiteAsyncDialect().sqlToQuery(
      healthSubscriptionsQuery({ userId: "user", workspaceIds: ["w"] }),
    );
    const plan = await testDb
      .prepare(`EXPLAIN QUERY PLAN ${text}`)
      .bind(...params)
      .all<{ detail: string }>();
    expect(plan.results.map((row) => row.detail).join("\n")).toMatch(
      /USING COVERING INDEX user_articles_user_id_feed_id_published_at_idx/,
    );
  });
});
