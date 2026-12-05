/**
 * あとから付く行（言語判定、索引、解析）を、記事のフィードの予算で断って後回しにする（docs/decisions/retention.md の 8、
 * article-language.md の 5、article-search.md の 3、article-analysis.md の 4、system-status.md の 2。sendo-feed/sendo#743）。
 * 本番と同じく、定期実行（runScheduled）が積んだ仕事を runJob で動かす。取り込みの時刻と順を決めるため、記事の行は
 * 直接入れる（取り込みの連鎖の仕事は積めなかったことにし、定期実行が両方のフィードの記事を同じ仕事で拾う）
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { analysisRowBytes, recordAnalysis } from "../../src/db/article-analyses";
import { readBackfill } from "../../src/db/article-analysis-backfill";
import { recordArticleLanguage } from "../../src/db/article-languages";
import { insertArticles } from "../../src/db/articles";
import { deliverNewArticles, setArticleState } from "../../src/db/inbox";
import { configureStorage, readFeedStorageUsage } from "../../src/db/storage";
import { runJob } from "../../src/jobs";
import type { Job } from "../../src/jobs/job";
import { runScheduled } from "../../src/jobs/schedule";
import type { LanguageDetectionResult, Platform } from "../../src/platform";
import { storageLimits } from "../../src/platform/resolve-config-values";
import { testDb } from "../db";
import { TEST_USER } from "../fixtures/user";
import {
  createTestPlatform,
  fakeArticleAnalysis,
  requestApp,
  setFeedStorageBudgetBytes,
  setStorageLimitBytes,
  subscribeFeed,
} from "../helpers";

const HOUR_MS = 60 * 60 * 1000;
/** 10 分の区切りの定期実行（裏の仕事を積む） */
const SLOT = new Date("2026-12-05T12:10:00Z");
/** 1 日 1 回の片付けを積む定期実行（日本時間 3:00） */
const DAILY = new Date("2026-12-05T18:00:00Z");
/** 定期実行が積む仕事のうち、ここで動かすもの */
const BACKGROUND: readonly Job["type"][] = [
  "detect-article-languages",
  "index-article-search",
  "analyze-articles",
  "backfill-article-analyses",
];

const detected: LanguageDetectionResult = {
  language: "ja",
  status: "detected",
  score: 1,
  margin: 1,
  inputHash: "a".repeat(64),
};

function world() {
  const detect = vi.fn(async (_html: string): Promise<LanguageDetectionResult> => detected);
  const analysis = fakeArticleAnalysis();
  const { platform, enqueued } = createTestPlatform({
    languageDetection: { detector: "test", pipelineRevision: 1, detect },
    articleAnalysis: analysis,
  });
  // 全体の上限は十分に大きくし、フィードの予算だけを効かせる
  setStorageLimitBytes(platform, 64 * 1024 * 1024, 5);
  return { platform, enqueued, detect, analysis };
}

/**
 * 購読したフィードに、古い順の記事を入れて受信箱に配る（フィードにはもう載っていない記事。URL がないので、すぐ解析を
 * 待つ記事になる）。ageMs だけ前に取り込んだことにする
 */
async function seed(
  platform: Platform,
  count: number,
  ageMs = HOUR_MS,
  /** 記事の行だけを大きくする（あとから付く行の大きさは変わらない） */
  thumbnailBytes = 0,
) {
  // 予算は、本番と同じく設定から DB に書いてから取り込む
  await configureStorage(platform.db, storageLimits(platform.configValues));
  const feed = await subscribeFeed(platform, {});
  const ids = Array.from({ length: count }, (_, i) => `${feed.id}-${String(i).padStart(2, "0")}`);
  const now = Date.now();
  await insertArticles(
    platform.db,
    ids.map((id, i) => ({
      id,
      feedId: feed.id,
      guid: id,
      url: null,
      title: `タイトル ${i}`,
      summary: `要約 ${i}`,
      author: null,
      ...(thumbnailBytes > 0 && {
        thumbnailUrl: `https://example.com/${"t".repeat(thumbnailBytes)}`,
      }),
      publishedAt: new Date(0),
      createdAt: new Date(now - ageMs + i),
      inCurrentFeed: false,
    })),
  );
  await deliverNewArticles(platform.db, { feedId: feed.id }, platform.syncUpdates.notify);
  return { feed, ids };
}

const used = async (platform: Platform, feedId: string) =>
  (await readFeedStorageUsage(platform.db, feedId))?.bytes ?? 0;

/** フィードの予算を、そのフィードの今の使用量ちょうどにする（あとから付く行は、どれも書けない） */
async function fillBudget(platform: Platform, feedId: string) {
  setFeedStorageBudgetBytes(platform, await used(platform, feedId));
  await configureStorage(platform.db, storageLimits(platform.configValues));
}

/** 積まれた仕事のうち、裏の仕事を、続きの仕事も含めてなくなるまで動かす。ほかの仕事は捨てる */
async function drain(platform: Platform, enqueued: Job[]) {
  for (let round = 0; round < 50; round++) {
    const job = enqueued.shift();
    if (!job) return;
    if (BACKGROUND.includes(job.type)) await runJob(platform, job);
  }
  throw new Error("jobs did not settle");
}

/** 本番と同じく、裏の区切りの定期実行が積んだ仕事を動かす */
async function schedule(platform: Platform, enqueued: Job[]) {
  enqueued.splice(0);
  await runScheduled(platform, SLOT);
  await drain(platform, enqueued);
}

/** 記事ごとの、あとから付く行のある種類 */
async function attached(ids: readonly string[]) {
  const has = async (table: string, id: string) =>
    (await testDb.prepare(`SELECT 1 AS x FROM ${table} WHERE article_id = ?`).bind(id).first()) !==
    null;
  return Promise.all(
    ids.map(async (id) => ({
      language: await has("article_languages", id),
      search: await has("article_search_documents", id),
      analysis: await has("article_analyses", id),
    })),
  );
}

const none = { language: false, search: false, analysis: false };
const all = { language: true, search: true, analysis: true };

/** 後回しの印（記事、種類、次に拾う時刻） */
async function deferrals(ids: readonly string[]) {
  const rows = await testDb
    .prepare(
      `SELECT article_id AS articleId, kind, retry_at AS retryAt FROM feed_budget_deferrals
      WHERE article_id IN (SELECT value FROM json_each(?)) ORDER BY article_id, kind`,
    )
    .bind(JSON.stringify(ids))
    .all<{ articleId: string; kind: string; retryAt: number }>();
  return rows.results;
}

/** 時間がたって、後回しにした記事の次に拾う時刻が来たことにする */
async function passRetryTime() {
  await testDb.exec("UPDATE feed_budget_deferrals SET retry_at = retry_at - 2 * 3600 * 1000");
  await testDb.exec("UPDATE article_search_pending SET retry_at = retry_at - 2 * 3600");
}

/** 今の状態の API（本番の読み方）で、積み残しを名前ごとに読む */
async function backlogs(platform: Platform) {
  const admin = createTestPlatform({
    articleAnalysis: platform.articleAnalysis,
    languageDetection: platform.languageDetection,
  }).platform;
  admin.auth = { ...admin.auth, adminEmails: new Set([TEST_USER.email]) };
  const response = await requestApp(admin, "/api/v1/admin/status");
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    backlogs: { name: string; pending: number; oldestPendingAt: string | null }[];
  };
  return Object.fromEntries(body.backlogs.map((row) => [row.name, row]));
}

beforeEach(async () => {
  await testDb.exec("DELETE FROM job_queue");
  await testDb.exec("DELETE FROM feeds");
  await testDb.exec("DELETE FROM content_notes");
  await testDb.exec("DELETE FROM content_sizes");
  await testDb.exec("DELETE FROM article_search_pending");
  await testDb.exec("DELETE FROM article_analysis_backfill");
  // 検索の索引の遡及は、ここでは進めない（待ちは記事を入れたトリガーが積む）
  await testDb.exec("UPDATE article_search_state SET backfill_done = 1 WHERE id = 1");
});

describe("予算を使い切ったフィードの記事だけを後回しにする", () => {
  it("言語判定・索引・解析を書かずに後回しにし、ほかのフィードの記事は同じ仕事で進む。後回しにした待ちは遅れに数えない", async () => {
    const { platform, enqueued } = world();
    const full = await seed(platform, 4);
    const other = await seed(platform, 1);
    await fillBudget(platform, full.feed.id);
    const budget = await used(platform, full.feed.id);

    await schedule(platform, enqueued);

    expect(await attached(full.ids)).toEqual(full.ids.map(() => none));
    expect(await attached(other.ids)).toEqual([all]);
    expect(await used(platform, full.feed.id)).toBe(budget);
    expect((await deferrals(full.ids)).map(({ kind }) => kind)).toEqual(
      full.ids.flatMap(() => ["analysis", "language:metadata", "search"]),
    );
    expect(await deferrals(other.ids)).toEqual([]);

    // 後回しにした待ちは、待っている数にも、いちばん古い待ちの時刻にも数えない
    const status = await backlogs(platform);
    for (const name of ["article-language", "article-search", "article-analysis"]) {
      expect(status[name]).toMatchObject({ pending: 0, oldestPendingAt: null });
    }
  });

  it("後回しにした記事は、次に拾う時刻まで、定期実行のたびに拾い直されない", async () => {
    const { platform, enqueued, detect, analysis } = world();
    const full = await seed(platform, 3);
    await fillBudget(platform, full.feed.id);
    await schedule(platform, enqueued);
    const before = await deferrals(full.ids);
    expect(before).toHaveLength(9);
    detect.mockClear();
    analysis.analyze.mockClear();

    await schedule(platform, enqueued);

    expect(detect).not.toHaveBeenCalled();
    expect(analysis.analyze).not.toHaveBeenCalled();
    // 索引も拾い直さない（拾えば、次に拾う時刻が後へ動く）
    expect(await deferrals(full.ids)).toEqual(before);
  });

  it("書く前の確かめを通ったあとに予算が埋まっても、書く文で断って後回しにする", async () => {
    const { platform, enqueued, analysis } = world();
    const full = await seed(platform, 2);
    // 推論の間に、同じフィードのほかの書き込みが予算を埋める
    analysis.analyze.mockImplementationOnce(async () => {
      await fillBudget(platform, full.feed.id);
      return { candidates: [], embedding: Float32Array.from({ length: 256 }, () => 0.5) };
    });
    setFeedStorageBudgetBytes(platform, (await used(platform, full.feed.id)) + 64 * 1024);
    await configureStorage(platform.db, storageLimits(platform.configValues));

    enqueued.splice(0);
    await runJob(platform, { type: "analyze-articles", articleIds: full.ids, background: true });

    expect((await attached(full.ids)).map(({ analysis }) => analysis)).toEqual([false, false]);
    expect((await deferrals(full.ids)).map(({ kind }) => kind)).toEqual(["analysis", "analysis"]);
  });
});

describe("片付けで予算が空くと、後回しにした記事が進む", () => {
  it("フィードの片付けのあと、次に拾う時刻が来たら、言語判定・索引・解析を書き、印を消す", async () => {
    const { platform, enqueued } = world();
    // 記事の行を大きくして、片付けで空いた分（予算の 20%）に、残った記事のあとから付く行が収まるようにする
    const full = await seed(platform, 10, HOUR_MS, 20 * 1024);
    await fillBudget(platform, full.feed.id);
    await schedule(platform, enqueued);
    expect(await attached(full.ids)).toEqual(full.ids.map(() => none));

    // 1 日 1 回の片付けが、予算の 90% 以上のフィードの片付けを積む
    enqueued.splice(0);
    await runScheduled(platform, DAILY);
    await runJob(platform, { type: "clean-up" });
    const reclaims = enqueued.filter((job) => job.type === "reclaim-feed-storage");
    expect(reclaims).toHaveLength(1);
    for (const job of reclaims) await runJob(platform, job);
    const left = await testDb
      .prepare("SELECT id FROM articles WHERE feed_id = ? ORDER BY created_at")
      .bind(full.feed.id)
      .all<{ id: string }>();
    const kept = left.results.map(({ id }) => id);
    expect(kept.length).toBeGreaterThan(1);
    expect(kept.length).toBeLessThan(full.ids.length);

    await passRetryTime();
    await schedule(platform, enqueued);

    expect(await attached(kept)).toEqual(kept.map(() => all));
    expect(await deferrals(kept)).toEqual([]);
    expect(await used(platform, full.feed.id)).toBeLessThanOrEqual(
      (await readFeedStorageUsage(platform.db, full.feed.id))?.limitBytes ?? 0,
    );
  });
});

describe("解析の遡及（docs/decisions/article-analysis.md の 4）", () => {
  it("予算で飛ばした記事を越えて進み、ほかが終われば終わったと記録する。1 日 1 回先頭に戻したら拾い直す", async () => {
    const { platform, enqueued, analysis } = world();
    // 遡及の位置の行を、今の埋め込みの版で作ってから、版を上げる
    await schedule(platform, enqueued);
    analysis.embeddingRevision = 2;
    // 拾い直しの 1 日より前の記事（遡及だけが拾う）
    const full = await seed(platform, 5, 2 * 24 * HOUR_MS);
    const other = await seed(platform, 1, 2 * 24 * HOUR_MS);
    await fillBudget(platform, full.feed.id);

    await schedule(platform, enqueued);

    expect((await attached(full.ids)).map(({ analysis }) => analysis)).toEqual(
      full.ids.map(() => false),
    );
    expect((await attached(other.ids)).map(({ analysis }) => analysis)).toEqual([true]);
    expect(await readBackfill(platform.db)).toMatchObject({
      finished: true,
      completedEmbeddingRevision: 2,
    });
    expect((await backlogs(platform))["article-analysis-backfill"]).toMatchObject({ pending: 0 });

    // 予算が空いて、1 日 1 回先頭に戻したら拾い直す
    setFeedStorageBudgetBytes(platform, 64 * 1024 * 1024);
    await passRetryTime();
    enqueued.splice(0);
    await runScheduled(platform, DAILY);
    await drain(platform, enqueued);
    expect((await attached(full.ids)).map(({ analysis }) => analysis)).toEqual(
      full.ids.map(() => true),
    );
    expect(await deferrals(full.ids)).toEqual([]);
  });
});

describe("スター付きの記事", () => {
  it("予算を使い切ったフィードでも、スター付きの記事は後回しにしない", async () => {
    const { platform, enqueued } = world();
    const full = await seed(platform, 3);
    const starred = full.ids[0] ?? "";
    await setArticleState(platform.db, {
      userId: TEST_USER.id,
      articleId: starred,
      starred: true,
      now: new Date(),
    });
    await fillBudget(platform, full.feed.id);
    const budget = await used(platform, full.feed.id);

    await schedule(platform, enqueued);

    expect(await attached(full.ids)).toEqual([all, none, none]);
    expect(await deferrals([starred])).toEqual([]);
    // スター付きの記事に付いた行は、フィードの使用量に数えない
    expect(await used(platform, full.feed.id)).toBe(budget);
  });
});

describe("全体の上限でも書けない待ちは、遅れに数える（docs/decisions/system-status.md の 2）", () => {
  it("予算で後回しにした記事が、次に拾ったときに全体の上限で書けなければ、印を外す", async () => {
    const { platform, enqueued } = world();
    const full = await seed(platform, 2);
    await fillBudget(platform, full.feed.id);
    await schedule(platform, enqueued);
    expect(await deferrals(full.ids)).toHaveLength(6);

    // 全体の使用量を上限にする（予算も上限も足りない）
    const usage = await testDb
      .prepare("SELECT bytes FROM storage_usage WHERE id = 1")
      .first<number>("bytes");
    setStorageLimitBytes(platform, Math.ceil(((usage ?? 0) + 1) / 1024 / 1024) * 1024 * 1024, 5);
    // フィードの予算も使い切ったまま（両方で書けない）
    setFeedStorageBudgetBytes(platform, await used(platform, full.feed.id));
    await testDb
      .prepare("UPDATE storage_usage SET bytes = ? WHERE id = 1")
      .bind(Math.ceil(((usage ?? 0) + 1) / 1024 / 1024) * 1024 * 1024)
      .run();
    await passRetryTime();
    await schedule(platform, enqueued);

    expect(await attached(full.ids)).toEqual(full.ids.map(() => none));
    // 拾った記事の印は外れ、待ちに数える
    const status = await backlogs(platform);
    expect(status["article-language"]?.pending).toBeGreaterThan(0);
    expect(status["article-search"]?.pending).toBe(2);
    expect(status["article-analysis"]?.pending).toBeGreaterThan(0);
    await testDb.exec("UPDATE storage_usage SET bytes = 0 WHERE id = 1");
  });
});

describe("書く文の中の確かめ", () => {
  it("予算ちょうどまでは書け、1 バイトでも超える行は断る。並んで書いても予算を超えない", async () => {
    const { platform } = world();
    const { feed, ids } = await seed(platform, 3);
    const write = (articleId: string) =>
      recordArticleLanguage(platform.db, {
        ...detected,
        articleId,
        source: "metadata",
        detector: "test",
        pipelineRevision: 1,
      });
    const base = await used(platform, feed.id);

    // 1 行（512 バイト）ちょうど
    setFeedStorageBudgetBytes(platform, base + 512);
    await configureStorage(platform.db, storageLimits(platform.configValues));
    const [a, b, c] = ids;
    const results = await Promise.all([write(a ?? ""), write(b ?? "")]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await used(platform, feed.id)).toBe(base + 512);

    // 1 バイト足りない
    setFeedStorageBudgetBytes(platform, base + 2 * 512 - 1);
    await configureStorage(platform.db, storageLimits(platform.configValues));
    expect(await write(c ?? "")).toBe(false);
    expect(await used(platform, feed.id)).toBe(base + 512);

    // 版を上げて同じ大きさで書き直すのは、予算に空きがなくても書ける
    expect(
      await recordArticleLanguage(platform.db, {
        ...detected,
        articleId: results[0] ? (a ?? "") : (b ?? ""),
        source: "metadata",
        detector: "test",
        pipelineRevision: 2,
      }),
    ).toBe(true);
  });
});

describe("索引の待ちが積み直されたら、印を消す", () => {
  it("待ちの再試行の時刻を 0 にした（本文が変わった）ら印を消して数え、待ちが消えたら印も消える", async () => {
    const { platform, enqueued } = world();
    const full = await seed(platform, 2);
    await fillBudget(platform, full.feed.id);
    await schedule(platform, enqueued);
    const [first, second] = full.ids;
    const searchMarks = async () =>
      (await deferrals(full.ids)).filter(({ kind }) => kind === "search").map((d) => d.articleId);
    expect(await searchMarks()).toEqual([first, second]);
    expect((await backlogs(platform))["article-search"]).toMatchObject({ pending: 0 });

    // 本文が変わったときのトリガー（0034）と同じく、再試行の時刻を 0 にする（積み直し）
    await testDb
      .prepare("UPDATE article_search_pending SET retry_at = 0 WHERE article_id = ?")
      .bind(first ?? "")
      .run();
    expect(await searchMarks()).toEqual([second]);
    expect((await backlogs(platform))["article-search"]).toMatchObject({ pending: 1 });

    await testDb
      .prepare("DELETE FROM article_search_pending WHERE article_id = ?")
      .bind(second ?? "")
      .run();
    expect(await searchMarks()).toEqual([]);
  });
});

describe("索引と解析の、書く文とトリガーの予算ちょうど", () => {
  /** 予算を、今の使用量に bytes を足した値にする */
  async function budgetFor(platform: Platform, feedId: string, bytes: number) {
    setFeedStorageBudgetBytes(platform, (await used(platform, feedId)) + bytes);
    await configureStorage(platform.db, storageLimits(platform.configValues));
  }

  it("索引：予算ちょうどまでは書け、1 バイト超えは断る。トリガーは書き直しで増える分だけを断る", async () => {
    const { platform } = world();
    const { feed, ids } = await seed(platform, 2);
    const [a, b] = ids as [string, string];
    const store = (articleId: string, bytes: number) =>
      platform.articleSearch.store({ articleId, revision: "metadata", content: "本文", bytes });

    await budgetFor(platform, feed.id, 1000);
    expect(await store(a, 1001)).toBe("feed-budget");
    expect(await store(a, 1000)).toBe("stored");
    expect(await store(b, 1)).toBe("feed-budget");

    // 書き直し：増えるなら断り（行は変わらない）、増えなければ書ける
    await testDb.exec(
      `UPDATE article_search_documents SET bytes = bytes + 1 WHERE article_id = '${a}'`,
    );
    const bytesOf = () =>
      testDb
        .prepare("SELECT bytes FROM article_search_documents WHERE article_id = ?")
        .bind(a)
        .first<number>("bytes");
    expect(await bytesOf()).toBe(1000);
    await testDb.exec(
      `UPDATE article_search_documents SET bytes = bytes - 10 WHERE article_id = '${a}'`,
    );
    expect(await bytesOf()).toBe(990);
  });

  it("解析：予算ちょうどまでは書け、1 バイト超えは断る。埋め込みの書き直しは増える分だけを断る", async () => {
    const { platform } = world();
    const { feed, ids } = await seed(platform, 2);
    const [a, b] = ids as [string, string];
    const record = (articleId: string, vector: Uint8Array | null, revision = 1) =>
      recordAnalysis(platform.db, {
        articleId,
        summaryHash: null,
        embedding: { revision, status: vector ? "done" : "empty", vector },
        share: { share: 1, inclusive: true },
      });
    const vector = new Uint8Array(1024);
    const row = analysisRowBytes(vector);

    await budgetFor(platform, feed.id, row);
    expect(await record(b, new Uint8Array(1025))).toBe(false);
    expect(await record(a, vector)).toBe(true);
    expect(await used(platform, feed.id)).toBe(
      (await readFeedStorageUsage(platform.db, feed.id))?.limitBytes,
    );
    // 版を上げて同じ大きさで書き直すのは書け、大きくなる書き直しは断る
    expect(await record(a, vector, 2)).toBe(true);
    expect(await record(a, new Uint8Array(1028), 3)).toBe(false);
    await testDb.exec(
      `UPDATE article_analyses SET embedding = zeroblob(2048) WHERE article_id = '${a}'`,
    );
    const size = await testDb
      .prepare("SELECT length(embedding) AS n FROM article_analyses WHERE article_id = ?")
      .bind(a)
      .first<number>("n");
    expect(size).toBe(1024);
  });
});

describe("索引：全体の 80% とフィードの予算の分かれ目", () => {
  it("全体の 80% ちょうどまで書けるなら予算で後回しにして数えず、1 バイト超えるなら全体の容量で書けない待ちとして数える", async () => {
    const { platform, enqueued } = world();
    const full = await seed(platform, 1);
    const limit = 5 * 1024 * 1024;
    setStorageLimitBytes(platform, limit, 5);
    await fillBudget(platform, full.feed.id);
    const marks = async () =>
      (await deferrals(full.ids)).filter(({ kind }) => kind === "search").length;
    const index = async (bytes: number) => {
      await testDb.prepare("UPDATE storage_usage SET bytes = ? WHERE id = 1").bind(bytes).run();
      enqueued.splice(0);
      await runJob(platform, { type: "index-article-search" });
    };
    const row = 512;

    await index(limit * 0.8 - row);
    expect(await marks()).toBe(1);
    expect((await backlogs(platform))["article-search"]).toMatchObject({ pending: 0 });

    await passRetryTime();
    await index(limit * 0.8 - row + 1);
    expect(await marks()).toBe(0);
    expect((await backlogs(platform))["article-search"]).toMatchObject({ pending: 1 });
    // 全体の容量で書けなかった回は、続きの仕事を積まない
    expect(enqueued.filter((job) => job.type === "index-article-search")).toEqual([]);
    await testDb.exec("UPDATE storage_usage SET bytes = 0 WHERE id = 1");
  });
});
