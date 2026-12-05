import { beforeEach, describe, expect, it, vi } from "vitest";
import { insertArticles } from "../../src/db/articles";
import { BACKLOG_NAMES } from "../../src/db/backlogs";
import { insertFeed } from "../../src/db/feeds";
import * as schema from "../../src/db/schema";
import { runJob } from "../../src/jobs";
import { REPICK_WINDOW_MS } from "../../src/jobs/article-analyses";
import { enqueueDueFeeds } from "../../src/jobs/schedule";
import { measureExistingContents } from "../../src/jobs/storage";
import type { Platform } from "../../src/platform";
import { defaultConfigValues } from "../../src/platform/resolve-config-values";
import { testDb } from "../db";
import { TEST_USER } from "../fixtures/user";
import {
  createTestPlatform,
  fakeArticleAnalysis,
  fakeFetch,
  requestApp,
  statementHook,
  subscribeFeed,
} from "../helpers";

type BacklogJson = {
  name: string;
  pending: number;
  oldestPendingAt: string | null;
  lastProgressAt: string | null;
  perRunCount: number | null;
  waitedSince: string | null;
  delayAfterMinutes: number;
  state: string;
};

const MINUTE = 60 * 1000;

/** 決定の 2 の表の既定 */
const DEFAULT_LIMITS: Record<string, { perRunCount: number | null; delayAfterMinutes: number }> = {
  "feed-fetch": { perRunCount: 1800, delayAfterMinutes: 10 },
  "discord-fetch": { perRunCount: 1800, delayAfterMinutes: 10 },
  "article-language": { perRunCount: null, delayAfterMinutes: 20 },
  "article-search": { perRunCount: null, delayAfterMinutes: 20 },
  "article-analysis": { perRunCount: 1000, delayAfterMinutes: 80 },
  "article-analysis-backfill": { perRunCount: null, delayAfterMinutes: 60 },
  translation: { perRunCount: null, delayAfterMinutes: 120 },
  "tag-judge": { perRunCount: null, delayAfterMinutes: 20 },
  "tag-rejudge": { perRunCount: null, delayAfterMinutes: 30 },
  "storage-measure": { perRunCount: null, delayAfterMinutes: 60 },
  "page-article": { perRunCount: null, delayAfterMinutes: 30 },
};

const DAY = 24 * 60 * 60 * 1000;

const detector = () => ({
  detector: "test",
  pipelineRevision: 1,
  detect: vi.fn(async () => ({
    language: "ja",
    status: "detected" as const,
    score: 1,
    margin: 1,
    inputHash: "a".repeat(64),
  })),
});

/** 管理者として使う Platform。今の状態は 15 秒使い回すので、読むたびに新しく作る */
function admin(overrides: Partial<Platform> = {}) {
  const base = createTestPlatform().platform;
  return createTestPlatform({
    articleAnalysis: fakeArticleAnalysis(),
    languageDetection: detector(),
    ...overrides,
    auth: { ...base.auth, adminEmails: new Set([TEST_USER.email]) },
  }).platform;
}

/** 今の状態の API（本番の読み方）で、積み残しを名前ごとに読む */
async function backlogs(overrides: Partial<Platform> = {}) {
  const response = await requestApp(admin(overrides), "/api/v1/admin/status");
  expect(response.status).toBe(200);
  const body = (await response.json()) as { backlogs: BacklogJson[] };
  return Object.fromEntries(body.backlogs.map((row) => [row.name, row]));
}

async function seedArticle(
  platform: Platform,
  input: { id?: string; feedId: string; createdAt?: Date; url?: string | null },
) {
  const id = input.id ?? crypto.randomUUID();
  const createdAt = input.createdAt ?? new Date();
  await insertArticles(platform.db, [
    {
      id,
      feedId: input.feedId,
      guid: id,
      title: "タイトル",
      summary: "要約です。",
      url: input.url ?? null,
      author: null,
      publishedAt: createdAt,
      createdAt,
      inCurrentFeed: false,
    },
  ]);
  return { id, createdAt };
}

beforeEach(async () => {
  await testDb.exec("DELETE FROM job_queue");
  await testDb.exec("DELETE FROM tags");
  await testDb.exec("DELETE FROM tag_judge_queue");
  await testDb.exec("DELETE FROM tag_judging");
  await testDb.exec("DELETE FROM feeds");
  await testDb.exec("DELETE FROM discord_connections");
  await testDb.exec("DELETE FROM content_sizes");
  await testDb.exec("DELETE FROM article_search_pending");
  await testDb.exec("DELETE FROM backlog_progress");
  await testDb.exec("UPDATE article_search_state SET backfill_done = 1 WHERE id = 1");
  await testDb.exec(
    "UPDATE storage_usage SET limit_bytes = 268435456, feed_limit_bytes = 268435456 WHERE id = 1",
  );
});

describe("積み残しを報告する口（docs/decisions/system-status.md の 2）", () => {
  it("すべての仕組みを同じ形で返し、待ちがなければ 0 と空", async () => {
    const rows = await backlogs();
    expect(Object.keys(rows)).toEqual([...BACKLOG_NAMES]);
    for (const name of BACKLOG_NAMES) {
      expect(rows[name], name).toEqual({
        name,
        pending: 0,
        oldestPendingAt: null,
        lastProgressAt: null,
        ...DEFAULT_LIMITS[name],
        waitedSince: null,
        state: "idle",
      });
    }
  });

  it("フィードの取得：時期が来て積んでいない購読中の公開フィードを数え、積むと外れる", async () => {
    const platform = admin();
    const feed = await subscribeFeed(platform, {});
    // 購読していないフィードは数えない
    await insertFeed(platform.db, {
      id: crypto.randomUUID(),
      url: "https://example.com/u",
      now: new Date(),
    });
    const [row] = await testDb
      .prepare("SELECT next_fetch_at FROM feeds WHERE id = ?")
      .bind(feed.id)
      .all<{ next_fetch_at: number }>()
      .then((r) => r.results);
    let rows = await backlogs();
    expect(rows["feed-fetch"]).toMatchObject({
      pending: 1,
      oldestPendingAt: new Date(row?.next_fetch_at ?? 0).toISOString(),
      lastProgressAt: null,
    });

    // 定期実行が積むと（借りると）待ちから外れる
    expect(await enqueueDueFeeds(platform)).toBe(1);
    rows = await backlogs();
    expect(rows["feed-fetch"]?.pending).toBe(0);

    // 取得を試すと、最後に進んだ時刻が入る
    const { fetch } = fakeFetch(() => new Response(null, { status: 304 }));
    await runJob(admin({ fetch }), { type: "fetch-feed", feedId: feed.id });
    rows = await backlogs();
    expect(rows["feed-fetch"]?.lastProgressAt).not.toBeNull();
  });

  it("Discord の取得：時期が来て仕事のない購読を数え、仕事があれば外れる", async () => {
    const platform = admin();
    await platform.db
      .insert(schema.discordConnections)
      .values({ id: "conn", userId: TEST_USER.id, discordUserId: "discord-user" } as never)
      .run();
    const feed = await subscribeFeed(platform, {});
    await testDb
      .prepare(
        "UPDATE feeds SET discord_connection_id = 'conn', discord_cursor = '0', next_fetch_at = ? WHERE id = ?",
      )
      .bind(Date.now() - 60_000, feed.id)
      .run();
    let rows = await backlogs();
    expect(rows["discord-fetch"]?.pending).toBe(1);
    expect(rows["feed-fetch"]?.pending).toBe(0);

    // 取得の仕事を積むと（ジョブの表に行があれば）待ちから外れる
    await testDb
      .prepare(
        "INSERT INTO job_queue (id, job, discord_feed_id, attempts, run_at) VALUES ('d', '{}', ?, 0, 0)",
      )
      .bind(feed.id)
      .run();
    rows = await backlogs();
    expect(rows["discord-fetch"]?.pending).toBe(0);
  });

  it("言語判定：未処理の入力元を数え、判定を保存すると進む。何も保存しない仕事では変わらない", async () => {
    const platform = admin();
    await insertFeed(platform.db, { id: "feed", url: "https://example.com/feed", now: new Date() });
    const article = await seedArticle(platform, { feedId: "feed" });
    let rows = await backlogs();
    expect(rows["article-language"]).toMatchObject({
      pending: 1,
      oldestPendingAt: article.createdAt.toISOString(),
      lastProgressAt: null,
    });

    await runJob(platform, { type: "detect-article-languages" });
    rows = await backlogs();
    expect(rows["article-language"]?.pending).toBe(0);
    const progressed = rows["article-language"]?.lastProgressAt;
    expect(progressed).not.toBeNull();

    // 待ちがない仕事は、最後に進んだ時刻を変えない
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runJob(platform, { type: "detect-article-languages" });
    rows = await backlogs();
    expect(rows["article-language"]?.lastProgressAt).toBe(progressed);
  });

  it("検索の索引：待ちの表の行を数え、索引に入れると進む。遡及が残っていれば、索引のない記事も数える", async () => {
    const platform = admin();
    await insertFeed(platform.db, { id: "feed", url: "https://example.com/feed", now: new Date() });
    const before = Math.floor(Date.now() / 1000) * 1000;
    await seedArticle(platform, { feedId: "feed" });
    let rows = await backlogs();
    expect(rows["article-search"]?.pending).toBe(1);
    // 積んだ時刻（秒）をミリ秒にして返す
    expect(Date.parse(rows["article-search"]?.oldestPendingAt ?? "")).toBeGreaterThanOrEqual(
      before,
    );

    await runJob(platform, { type: "index-article-search" });
    rows = await backlogs();
    expect(rows["article-search"]?.pending).toBe(0);
    expect(rows["article-search"]?.lastProgressAt).not.toBeNull();

    // 遡及がまだなら、索引も待ちの行もない記事を数える
    await testDb.exec("DELETE FROM article_search_documents");
    await testDb.exec(
      "UPDATE article_search_state SET backfill_done = 0, backfill_after = NULL WHERE id = 1",
    );
    rows = await backlogs();
    expect(rows["article-search"]?.pending).toBe(1);
  });

  it("検索の索引：1 件入れたあとの記事で失敗しても、入れた分は進んだと記録し、失敗した記事は待ちに残る", async () => {
    const platform = admin();
    await insertFeed(platform.db, { id: "feed", url: "https://example.com/feed", now: new Date() });
    await seedArticle(platform, { feedId: "feed" });
    await seedArticle(platform, { feedId: "feed" });
    let calls = 0;
    const failing = admin({
      articleSearch: {
        ...platform.articleSearch,
        async store(input) {
          calls++;
          if (calls === 2) throw new Error("disk I/O error");
          return platform.articleSearch.store(input);
        },
      },
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await runJob(failing, { type: "index-article-search" });
    const rows = await backlogs();
    expect(rows["article-search"]?.pending).toBe(1);
    expect(rows["article-search"]?.lastProgressAt).not.toBeNull();
  });

  it("記事の解析：窓の中の待ちは新しい記事、窓より古い待ちは遡及に数え、解析を書くとそれぞれ進む", async () => {
    const platform = admin();
    await insertFeed(platform.db, { id: "feed", url: "https://example.com/feed", now: new Date() });
    const fresh = await seedArticle(platform, { feedId: "feed" });
    const old = await seedArticle(platform, {
      feedId: "feed",
      createdAt: new Date(Date.now() - REPICK_WINDOW_MS - DAY),
    });
    let rows = await backlogs();
    expect(rows["article-analysis"]).toMatchObject({
      pending: 1,
      oldestPendingAt: fresh.createdAt.toISOString(),
    });
    expect(rows["article-analysis-backfill"]).toMatchObject({
      pending: 1,
      oldestPendingAt: old.createdAt.toISOString(),
    });

    await runJob(platform, { type: "analyze-articles", articleIds: [fresh.id] });
    rows = await backlogs();
    expect(rows["article-analysis"]).toMatchObject({ pending: 0 });
    expect(rows["article-analysis"]?.lastProgressAt).not.toBeNull();
    expect(rows["article-analysis-backfill"]?.lastProgressAt).toBeNull();

    await runJob(platform, { type: "backfill-article-analyses" });
    rows = await backlogs();
    expect(rows["article-analysis-backfill"]).toMatchObject({ pending: 0 });
    expect(rows["article-analysis-backfill"]?.lastProgressAt).not.toBeNull();
  });

  it("記事の解析：最後に進んだ時刻は、解析したときにどちらの待ちだったかで分け、時間がたっても動かない", async () => {
    const platform = admin();
    await insertFeed(platform.db, { id: "feed", url: "https://example.com/feed", now: new Date() });
    // 取り込んで 1 時間後に解析された、今は窓より古い記事（新しい記事として解析された）
    const createdAt = new Date(Date.now() - REPICK_WINDOW_MS - DAY);
    const old = await seedArticle(platform, { feedId: "feed", createdAt });
    await runJob(platform, { type: "analyze-articles", articleIds: [old.id] });
    const analyzedAt = createdAt.getTime() + 60 * 60 * 1000;
    await testDb
      .prepare("UPDATE article_analyses SET analyzed_at = ? WHERE article_id = ?")
      .bind(analyzedAt, old.id)
      .run();

    const rows = await backlogs();
    expect(rows["article-analysis"]?.lastProgressAt).toBe(new Date(analyzedAt).toISOString());
    expect(rows["article-analysis-backfill"]?.lastProgressAt).toBeNull();
  });

  it("翻訳：訳すと決めてまだ訳文のない記事を数え、決めた時刻をいちばん古い待ちにする", async () => {
    const platform = admin();
    await insertFeed(platform.db, { id: "feed", url: "https://example.com/feed", now: new Date() });
    const queued = await seedArticle(platform, { feedId: "feed" });
    const done = await seedArticle(platform, { feedId: "feed" });
    const decidedAt = Date.now() - 60_000;
    await testDb
      .prepare(
        "INSERT INTO article_translations (article_id, status, language, decided_at) VALUES (?, 'queued', 'en', ?), (?, 'translated', 'en', ?)",
      )
      .bind(queued.id, decidedAt, done.id, decidedAt - 1000)
      .run();
    const rows = await backlogs();
    expect(rows.translation).toMatchObject({
      pending: 1,
      oldestPendingAt: new Date(decidedAt).toISOString(),
    });
  });

  it("自動のタグ付け：有効なタグのある人の判定待ちと、判定し直しを終えていない人を数える", async () => {
    const platform = admin();
    const created = await requestApp(platform, "/api/v1/tags", {
      method: "POST",
      json: { name: "Rust" },
    });
    expect(created.status).toBe(201);
    const feed = await subscribeFeed(platform, {});
    const article = await seedArticle(platform, { feedId: feed.id });
    await testDb
      .prepare("INSERT INTO tag_judge_queue (user_id, article_id) VALUES (?, ?)")
      .bind(TEST_USER.id, article.id)
      .run();
    let rows = await backlogs();
    expect(rows["tag-judge"]?.pending).toBe(1);
    // タグを作ると版が上がり、判定し直しの待ちになる
    expect(rows["tag-rejudge"]?.pending).toBe(1);
    expect(rows["tag-rejudge"]?.oldestPendingAt).not.toBeNull();

    // 有効なタグがなくなれば、どちらも数えない
    await testDb.exec("UPDATE tags SET deleted_at = 1");
    rows = await backlogs();
    expect(rows["tag-judge"]?.pending).toBe(0);
    expect(rows["tag-rejudge"]?.pending).toBe(0);
  });

  it("翻訳：最後に進んだ時刻は、訳した時刻", async () => {
    const platform = admin();
    await insertFeed(platform.db, { id: "feed", url: "https://example.com/feed", now: new Date() });
    const done = await seedArticle(platform, { feedId: "feed" });
    const translatedAt = Date.now() - 30_000;
    await testDb
      .prepare(
        "INSERT INTO article_translations (article_id, status, language, decided_at, translated_at) VALUES (?, 'translated', 'en', ?, ?)",
      )
      .bind(done.id, translatedAt - 1000, translatedAt)
      .run();
    const rows = await backlogs();
    expect(rows.translation).toMatchObject({
      pending: 0,
      oldestPendingAt: null,
      lastProgressAt: new Date(translatedAt).toISOString(),
    });
  });

  it("自動のタグ付け：判定し直しを終えると判定し直しが、判定待ちの行を減らすと判定が進む", async () => {
    const platform = admin();
    expect(
      (await requestApp(platform, "/api/v1/tags", { method: "POST", json: { name: "Rust" } }))
        .status,
    ).toBe(201);
    const feed = await subscribeFeed(platform, {});
    const article = await seedArticle(platform, { feedId: feed.id });
    // 判定し直しは、版を上げてから 1 分たってから動く
    await testDb.exec(`UPDATE tag_judging SET revised_at = ${Date.now() - 2 * 60_000}`);
    await runJob(platform, { type: "rejudge-tags", userId: TEST_USER.id });
    let rows = await backlogs();
    expect(rows["tag-rejudge"]?.pending).toBe(0);
    expect(rows["tag-rejudge"]?.lastProgressAt).not.toBeNull();

    // ベクトルが今の版になってから、判定待ちの行を判定の仕事が減らす
    await testDb
      .prepare("INSERT INTO tag_judge_queue (user_id, article_id) VALUES (?, ?)")
      .bind(TEST_USER.id, article.id)
      .run();
    expect((await backlogs())["tag-judge"]?.pending).toBe(1);
    await runJob(platform, { type: "judge-tags", userId: TEST_USER.id });
    rows = await backlogs();
    expect(rows["tag-judge"]?.pending).toBe(0);
    expect(rows["tag-judge"]?.lastProgressAt).not.toBeNull();
  });

  it("最後に進んだ時刻を書けなくても、仕事は進める", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    await testDb.exec("INSERT INTO content_sizes (key, bytes) VALUES ('feed/unmeasured-3', NULL)");
    const hook = statementHook(/insert into backlog_progress/i, async () => {
      throw new Error("disk is full");
    });
    await measureExistingContents(admin({ db: hook.db }));
    expect(hook.fired()).toBe(true);
    const rows = await backlogs();
    expect(rows["storage-measure"]).toMatchObject({ pending: 0, lastProgressAt: null });
    expect(warnings).toHaveBeenCalledWith("could not record backlog progress", expect.anything());
    warnings.mockRestore();
  });

  it("保存容量の集計：大きさを測っていない本文を数え、測ると進む", async () => {
    const platform = admin();
    await testDb.exec("INSERT INTO content_sizes (key, bytes) VALUES ('feed/unmeasured', NULL)");
    let rows = await backlogs();
    expect(rows["storage-measure"]).toMatchObject({
      name: "storage-measure",
      pending: 1,
      oldestPendingAt: null,
      lastProgressAt: null,
    });

    await measureExistingContents(platform);
    rows = await backlogs();
    expect(rows["storage-measure"]?.pending).toBe(0);
    expect(rows["storage-measure"]?.lastProgressAt).not.toBeNull();
  });

  it("最後に進んだ時刻は、古い時刻で上書きしない", async () => {
    await testDb.exec(
      `INSERT INTO backlog_progress (name, progressed_at) VALUES ('storage-measure', ${Date.now() + DAY})`,
    );
    const platform = admin();
    await testDb.exec("INSERT INTO content_sizes (key, bytes) VALUES ('feed/unmeasured-2', NULL)");
    await measureExistingContents(platform);
    const rows = await backlogs();
    expect(Date.parse(rows["storage-measure"]?.lastProgressAt ?? "")).toBeGreaterThan(Date.now());
  });
});

describe("積み残しの遅れの状態（docs/decisions/system-status.md の 2）", () => {
  /** 言語判定の待ちを 1 件作る（いちばん古い待ちは、記事を取り込んだ時刻） */
  async function languageBacklog() {
    const platform = admin();
    await insertFeed(platform.db, { id: "feed", url: "https://example.com/feed", now: new Date() });
    return seedArticle(platform, { feedId: "feed" });
  }

  it("1 回に拾える数と遅れとみなす長さは、設定できる値から求める", async () => {
    const configValues = {
      ...defaultConfigValues(),
      feedLeaseRoundsPerScheduleCount: 3,
      // 検索の索引は連鎖と続きの仕事で流すので、1 つの仕事の数によらず 1 回の上限はない
      searchIndexPerJobCount: 7,
      analysisRepickPerScheduleCount: 50,
      feedFetchBacklogDelayMinutes: 15,
      storageMeasureBacklogDelayMinutes: 90,
    };
    const rows = await backlogs({ configValues });
    expect(rows["feed-fetch"]).toMatchObject({ perRunCount: 90 * 3, delayAfterMinutes: 15 });
    expect(rows["discord-fetch"]).toMatchObject({ perRunCount: 90 * 3, delayAfterMinutes: 10 });
    expect(rows["article-search"]).toMatchObject({ perRunCount: null });
    expect(rows["article-analysis"]).toMatchObject({ perRunCount: 50 });
    expect(rows["storage-measure"]).toMatchObject({ perRunCount: null, delayAfterMinutes: 90 });
  });

  it("待ちが 1 回に拾える数と同じなら on_schedule、超えれば delay_expected", async () => {
    const platform = admin();
    await insertFeed(platform.db, { id: "feed", url: "https://example.com/feed", now: new Date() });
    const configValues = { ...defaultConfigValues(), analysisRepickPerScheduleCount: 10 };
    for (let i = 0; i < 10; i++) await seedArticle(platform, { feedId: "feed" });
    let rows = await backlogs({ configValues });
    expect(rows["article-analysis"]).toMatchObject({ pending: 10, state: "on_schedule" });

    await seedArticle(platform, { feedId: "feed" });
    rows = await backlogs({ configValues });
    expect(rows["article-analysis"]).toMatchObject({ pending: 11, state: "delay_expected" });
    // 1 回の上限のない仕組み（連鎖で流す言語の判定と検索の索引）は、数では delay_expected にならない
    expect(rows["article-language"]).toMatchObject({ pending: 11, state: "on_schedule" });
    expect(rows["article-search"]).toMatchObject({ pending: 11, state: "on_schedule" });
  });

  it("待った長さが遅れとみなす長さと同じなら遅れにせず、1 ミリ秒超えれば delayed", async () => {
    const article = await languageBacklog();
    const at = (ms: number) => () => new Date(article.createdAt.getTime() + ms);
    let rows = await backlogs({ now: at(20 * MINUTE) });
    expect(rows["article-language"]).toMatchObject({
      waitedSince: article.createdAt.toISOString(),
      state: "on_schedule",
    });
    rows = await backlogs({ now: at(20 * MINUTE + 1) });
    expect(rows["article-language"]?.state).toBe("delayed");

    // 遅れとみなす長さを変えると、その値で決まる
    rows = await backlogs({
      now: at(20 * MINUTE + 1),
      configValues: { ...defaultConfigValues(), articleLanguageBacklogDelayMinutes: 30 },
    });
    expect(rows["article-language"]?.state).toBe("on_schedule");
  });

  it("待ちが 1 回に拾える数を超え、待った長さも超えていれば delayed", async () => {
    const platform = admin();
    await insertFeed(platform.db, { id: "feed", url: "https://example.com/feed", now: new Date() });
    for (let i = 0; i < 11; i++) await seedArticle(platform, { feedId: "feed" });
    const rows = await backlogs({ now: () => new Date(Date.now() + 21 * MINUTE) });
    expect(rows["article-search"]).toMatchObject({ pending: 11, state: "delayed" });
  });

  it("最後に進んだ時刻から測る仕組みは、最後に進んだ時刻と起動した時刻の新しいほうを起点にする", async () => {
    await testDb.exec("INSERT INTO content_sizes (key, bytes) VALUES ('feed/unmeasured', NULL)");
    const now = Date.now();
    // 一度も進んでいなければ、起動した時刻から測る
    let rows = await backlogs({ startedAt: new Date(now - 30 * MINUTE) });
    expect(rows["storage-measure"]).toMatchObject({
      waitedSince: new Date(now - 30 * MINUTE).toISOString(),
      state: "on_schedule",
    });
    rows = await backlogs({ startedAt: new Date(now - 61 * MINUTE) });
    expect(rows["storage-measure"]?.state).toBe("delayed");

    // 最後に進んだ時刻が起動した時刻より新しければ、そこから測る
    await testDb.exec(
      `INSERT INTO backlog_progress (name, progressed_at) VALUES ('storage-measure', ${now - 10 * MINUTE})`,
    );
    rows = await backlogs({ startedAt: new Date(now - DAY) });
    expect(rows["storage-measure"]).toMatchObject({
      waitedSince: new Date(now - 10 * MINUTE).toISOString(),
      state: "on_schedule",
    });

    // 最後に進んだ時刻が古くても、起動してから遅れとみなす長さがたっていなければ遅れにしない
    await testDb.exec(`UPDATE backlog_progress SET progressed_at = ${now - 2 * DAY}`);
    rows = await backlogs({ startedAt: new Date(now - 5 * MINUTE) });
    expect(rows["storage-measure"]).toMatchObject({
      lastProgressAt: new Date(now - 2 * DAY).toISOString(),
      waitedSince: new Date(now - 5 * MINUTE).toISOString(),
      state: "on_schedule",
    });
    rows = await backlogs({ startedAt: new Date(now - DAY) });
    expect(rows["storage-measure"]?.state).toBe("delayed");
  });

  it("自動のタグ付けの判定は、最後に進んだ時刻と起動した時刻の新しいほうから測る", async () => {
    const platform = admin();
    expect(
      (await requestApp(platform, "/api/v1/tags", { method: "POST", json: { name: "Rust" } }))
        .status,
    ).toBe(201);
    const feed = await subscribeFeed(platform, {});
    const article = await seedArticle(platform, { feedId: feed.id });
    await testDb
      .prepare("INSERT INTO tag_judge_queue (user_id, article_id) VALUES (?, ?)")
      .bind(TEST_USER.id, article.id)
      .run();
    const now = Date.now();
    let rows = await backlogs({ startedAt: new Date(now - 19 * MINUTE) });
    expect(rows["tag-judge"]).toMatchObject({
      pending: 1,
      oldestPendingAt: null,
      waitedSince: new Date(now - 19 * MINUTE).toISOString(),
      state: "on_schedule",
    });
    rows = await backlogs({ startedAt: new Date(now - 21 * MINUTE) });
    expect(rows["tag-judge"]?.state).toBe("delayed");
  });

  it("遡及は、記事の時刻が古くても、最後に進んだ時刻から測る", async () => {
    const platform = admin();
    await insertFeed(platform.db, { id: "feed", url: "https://example.com/feed", now: new Date() });
    const old = await seedArticle(platform, {
      feedId: "feed",
      createdAt: new Date(Date.now() - REPICK_WINDOW_MS - DAY),
    });
    const rows = await backlogs({ startedAt: new Date(Date.now() - 5 * MINUTE) });
    expect(rows["article-analysis-backfill"]).toMatchObject({
      oldestPendingAt: old.createdAt.toISOString(),
      state: "on_schedule",
    });
  });

  it("翻訳は、API キーがなければ遅れとみなす長さを超えても delayed にしない", async () => {
    const platform = admin();
    await insertFeed(platform.db, { id: "feed", url: "https://example.com/feed", now: new Date() });
    const queued = await seedArticle(platform, { feedId: "feed" });
    await testDb
      .prepare(
        "INSERT INTO article_translations (article_id, status, language, decided_at) VALUES (?, 'queued', 'en', ?)",
      )
      .bind(queued.id, Date.now() - 121 * MINUTE)
      .run();
    expect((await backlogs())["translation"]?.state).toBe("on_schedule");
    const translator = {} as NonNullable<Platform["translator"]>;
    expect((await backlogs({ translator }))["translation"]?.state).toBe("delayed");
  });

  it("15 秒の使い回しの間は、集め始めた時刻で決めた状態を返す", async () => {
    const article = await languageBacklog();
    let now = article.createdAt.getTime() + 20 * MINUTE - 5_000;
    const platform = admin({ now: () => new Date(now) });
    const read = async () => {
      const response = await requestApp(platform, "/api/v1/admin/status");
      const body = (await response.json()) as { collectedAt: string; backlogs: BacklogJson[] };
      return {
        collectedAt: body.collectedAt,
        state: body.backlogs.find((row) => row.name === "article-language")?.state,
      };
    };
    const first = await read();
    expect(first.state).toBe("on_schedule");
    now += 10_000;
    expect(await read()).toEqual(first);
  });
});
