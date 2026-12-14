/**
 * テストの道具。テストは test/ に置き、*.test.ts とする。緩衝層の実装（src/platform/node/）のテストは
 * test/platform/node/ に置く。
 *
 * 外部への通信はせず、fetch は fakeFetch で差し替える。文の直前に割り込むときは statementHook を使う。
 *
 * テストは、本番と同じ道と順で呼ぶ（AGENTS.md の「テスト」）。確かめたい処理は、本番の呼び出し元（REST API、MCP の
 * ツール、ジョブなど）と同じ入口から、本番と同じ順と状態で呼ぶ（本番で別の操作のあとに呼ばれる処理は、その操作の
 * あとに呼ぶ）。前提の状態は、本番でその処理が呼ばれるときと同じにする。本番の操作で手軽に作れるものはその操作で
 * 作り、作るのに手間のかかる状態や、失敗・割り込みを起こすときだけ、直接の書き込みや差し替えを使う。本番と違う道や
 * 順を通ると、本番でだけ起きる不具合をテストが通してしまうため
 */
import path from "node:path";
import type { Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { afterAll, beforeAll, onTestFinished, vi } from "vitest";
import { createApp } from "../src/app";
import type { Database } from "../src/db";
import { DB_NOW_MS } from "../src/db/clock";
import { insertFeed } from "../src/db/feeds";
import * as schema from "../src/db/schema";
import { nextSeq } from "../src/db/seq";
import { createSession } from "../src/db/sessions";
import { subscribeMany } from "../src/db/subscriptions";
import { createAccessToken } from "../src/db/tokens";
import { hostGate, SAME_HOST_INTERVAL_MS } from "../src/fetcher/polite-fetch";
import type { Job } from "../src/jobs/job";
import type {
  ArticleAnalysisInput,
  ArticleAnalysisResult,
  ArticleAnalyzer,
  HeavyRead,
  LanguageDetector,
  PageContentExtractor,
  PageFeedReader,
  PdfTextExtractor,
  Platform,
  StatusUpdates,
  SyncUpdates,
} from "../src/platform";
import { createFileObjectStore } from "../src/platform/node/file-store";
import {
  defaultConfigValues,
  feedStorageLimitBytes,
  storageLimitBytes,
} from "../src/platform/resolve-config-values";
import { createSqliteArticleSearch } from "../src/platform/sqlite/article-search";
import { createHealthRegistry } from "../src/system-status/current-health";
import { createExternalCallCounter } from "../src/system-status/external-calls";
import { testDatabase } from "./db";
import { TEST_TOKEN as API_TOKEN, TEST_USER } from "./fixtures/user";

export { API_TOKEN, TEST_USER };

/** libsql のクライアントが SQL を実行する入口。drizzle はこれらを通して文を投げる */
const EXECUTE_METHODS = new Set(["execute", "batch", "executeMultiple", "migrate"]);

/**
 * libsql のクライアントを包み、SQL を実行する直前に onExecute を呼ぶ。onExecute には実行する SQL を
 * 渡す（batch などは、まとめて 1 回）
 */
function wrapClient(client: Client, onExecute: (sql: string) => void | Promise<void>): Client {
  return new Proxy(client, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (typeof prop === "string" && EXECUTE_METHODS.has(prop)) {
        return async (...args: unknown[]) => {
          const [statement] = args;
          const sql =
            typeof statement === "string"
              ? statement
              : typeof statement === "object" && statement !== null && "sql" in statement
                ? String(statement.sql)
                : "";
          await onExecute(sql);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value.bind(target);
    },
  });
}

/**
 * libsql のクライアントを包み、実行する SQL の中の DB の時計（db/clock.ts の DB_NOW_MS）を、
 * clock.ms の値に置き換える。drizzle は文を execute と batch で投げる
 */
function withClock(client: Client, clock: { ms: number }): Client {
  const now = new SQLiteSyncDialect().sqlToQuery(DB_NOW_MS).sql;
  const rewrite = (statement: unknown) => {
    if (typeof statement === "string") return statement.replaceAll(now, String(clock.ms));
    if (typeof statement === "object" && statement !== null && "sql" in statement) {
      return { ...statement, sql: String(statement.sql).replaceAll(now, String(clock.ms)) };
    }
    return statement;
  };
  return new Proxy(client, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      const call = value as (...a: unknown[]) => unknown;
      if (prop === "execute") {
        return (statement: unknown, ...rest: unknown[]) =>
          call.apply(target, [rewrite(statement), ...rest]);
      }
      if (prop === "batch") {
        return (statements: unknown[], ...rest: unknown[]) =>
          call.apply(target, [statements.map(rewrite), ...rest]);
      }
      return value.bind(target);
    },
  });
}

/**
 * DB の時計を止めた DB。文の中の「今」（db/clock.ts の DB_NOW_MS）は clock.ms になり、テストが
 * 進める（本物の DB の時計は止められず、窓や上限のちょうどの時刻を作れないため）。onExecute は、
 * 文を実行する直前に、置き換える前の SQL を渡して呼ぶ（statementHook と同じ）
 */
export function clockedDatabase(
  clock: { ms: number },
  onExecute: (sql: string) => void | Promise<void> = () => {},
): Database {
  return databaseOf(wrapClient(withClock(testDatabase.client, clock), onExecute));
}

/** 包んだクライアントで、アプリが使うのと同じ形の DB を作る */
function databaseOf(client: Client): Database {
  return drizzle(client, { schema });
}

/** テストで呼ばれたら失敗させる、記事のページの読み取り。抜き取りだけを差し替えるテストが使う */
export async function unusedReadArticlePage(): Promise<never> {
  throw new Error("reading article pages is not set up in this test; pass pageContent");
}

/** テストで呼ばれたら失敗させる、ページの本文の抜き取り。使うテストは差し替える */
const unusedPageContent: PageContentExtractor = {
  async extract() {
    throw new Error("page content extraction is not set up in this test; pass pageContent");
  },
  readArticlePage: unusedReadArticlePage,
};

/** テストで呼ばれたら失敗させる、PDF の文字の抜き出し。使うテストは差し替える */
const unusedPdfText: PdfTextExtractor = {
  async extract() {
    throw new Error("pdf text extraction is not set up in this test; pass pdfText");
  },
};

/** テストで呼ばれたら失敗させる、一覧のページのカードの読み取り。使うテストは差し替える */
const unusedPageFeed: PageFeedReader = {
  async findCards() {
    throw new Error("finding page cards is not set up in this test; pass pageFeed");
  },
  async readSitemap() {
    throw new Error("reading sitemaps is not set up in this test; pass pageFeed");
  },
};

/** テストで呼ばれたら失敗させる、言語の判定。使うテストは差し替える */
const unusedLanguageDetection: LanguageDetector = {
  detector: "unused",
  pipelineRevision: 1,
  async detect() {
    throw new Error("language detection is not set up in this test; pass languageDetection");
  },
};

/** テストで呼ばれたら失敗させる、記事の解析。使うテストは差し替える */
const unusedArticleAnalysis: ArticleAnalyzer = {
  candidateRevision: 1,
  embeddingRevision: 1,
  dimension: 256,
  async analyze() {
    throw new Error("article analysis is not set up in this test; pass articleAnalysis");
  },
  async embedText() {
    throw new Error("article analysis is not set up in this test; pass articleAnalysis");
  },
};

/**
 * 記事の解析の差し替え。候補は Rust の 1 つ、埋め込みは 1 つ目の次元だけが 1 のベクトルを返す。
 * 渡された入力は analyze.mock.calls で見る
 */
export function fakeArticleAnalysis() {
  return {
    candidateRevision: 1,
    embeddingRevision: 1,
    dimension: 256,
    analyze: vi.fn(
      async (input: ArticleAnalysisInput): Promise<ArticleAnalysisResult> => ({
        ...(input.candidates && {
          candidates: [{ surface: "Rust", key: "rust", source: "text" as const }],
        }),
        ...(input.embedding && {
          embedding: Float32Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0)),
        }),
      }),
    ),
    embedText: vi.fn(async (_text: string): Promise<Float32Array | null> => null),
  };
}

/** Rust の処理を使わないテストで、Platform に渡すもの（呼ばれたら失敗する） */
export const unusedNative = {
  pageContent: unusedPageContent,
  pdfText: unusedPdfText,
  pageFeed: unusedPageFeed,
  languageDetection: unusedLanguageDetection,
  articleAnalysis: unusedArticleAnalysis,
};

/** 実際の HTTP 接続を使わないテストの通知。 */
export const unusedSyncUpdates: SyncUpdates = {
  async connect() {
    throw new Error("WebSocket server is not set up in this test");
  },
  async notify() {},
};

export const unusedStatusUpdates: StatusUpdates = {
  async connect() {
    throw new Error("WebSocket server is not set up in this test");
  },
  notify() {},
};

/** 知らせを受けた利用者を記録する通知。知らせる範囲（docs/decisions/sync.md の 9）を確かめるのに使う */
export function recordingSyncUpdates() {
  const notified: string[] = [];
  const syncUpdates: SyncUpdates = {
    ...unusedSyncUpdates,
    async notify(userIds) {
      notified.push(...userIds);
    },
  };
  return { syncUpdates, notified };
}

/**
 * 主のスレッドで流す重い読み取り。別のスレッドを確かめないテストで使う（別のスレッドで流すものは
 * src/platform/node/heavy-read.ts の createWorkerHeavyRead をテストの DB のファイルで作る）
 */
export function inThreadHeavyRead(db: Database): HeavyRead {
  return { all: (query) => db.all(typeof query === "function" ? query() : query) };
}

/** テスト用の Platform。DB はテストファイルの SQLite（test/db.ts）、キューと fetch は差し替える */
export function createTestPlatform(overrides: Partial<Platform> = {}) {
  const enqueued: Job[] = [];
  const counter = { queries: 0 };
  const db =
    overrides.db ??
    databaseOf(
      wrapClient(testDatabase.client, () => {
        counter.queries++;
      }),
    );
  const platform: Platform = {
    syncUpdates: unusedSyncUpdates,
    statusUpdates: unusedStatusUpdates,
    db,
    heavyRead: inThreadHeavyRead(db),
    articleSearch: createSqliteArticleSearch(db),
    jobs: {
      revision: () => 0,
      running: () => [],
      async enqueueDueDiscordFetches() {
        return 0;
      },
      async enqueue(jobs) {
        enqueued.push(...jobs);
      },
    },
    content: createFileObjectStore(path.join(testDatabase.directory, "content")),
    fetch: async () => {
      throw new Error("network access is not allowed in tests; pass a fake fetch");
    },
    now: () => new Date(),
    auth: { allowedEmails: new Set(), adminEmails: new Set(), google: undefined, oauth: undefined },
    configValues: defaultConfigValues(),
    memory: () => ({ rssBytes: 100 * 1024 * 1024, heapUsedBytes: 40 * 1024 * 1024 }),
    startedAt: new Date(),
    externalCalls: createExternalCallCounter(),
    health: createHealthRegistry(),
    pageContent: unusedPageContent,
    pdfText: unusedPdfText,
    pageFeed: unusedPageFeed,
    languageDetection: unusedLanguageDetection,
    articleAnalysis: unusedArticleAnalysis,
    ...overrides,
  };
  return {
    platform,
    enqueued,
    /** これまでに DB に投げた文の数 */
    queryCount: () => counter.queries,
    resetQueryCount: () => {
      counter.queries = 0;
    },
  };
}

/** アプリにリクエストを送る。既定で認証のヘッダーを付ける */
export function requestApp(
  platform: Platform,
  path: string,
  init: RequestInit & { json?: unknown; token?: string | null } = {},
) {
  const { json, token = API_TOKEN, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (token !== null) headers.set("authorization", `Bearer ${token}`);
  if (json !== undefined) headers.set("content-type", "application/json");
  return createApp(platform).request(path, {
    ...rest,
    headers,
    ...(json !== undefined && { body: JSON.stringify(json) }),
  });
}

/** 決まった応答を返す fetch。呼ばれた URL とヘッダーを記録する */
export function fakeFetch(
  respond: (url: URL, init: RequestInit | undefined) => Response | Promise<Response>,
) {
  const calls: { url: string; headers: Headers }[] = [];
  const fn: typeof fetch = async (input, init) => {
    // 本物の fetch と同じように Request を組み立てる。受け付けない指定は、ここで本番と同じ
    // TypeError になる
    new Request(input, init);
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push({ url: url.href, headers: new Headers(init?.headers) });
    return respond(url, init);
  };
  return { fetch: fn, calls };
}

/** テストごとに重ならない URL を作る（DB はテストファイルの中で共有されるため） */
export function uniqueUrl(path = "feed.xml"): string {
  return `https://${crypto.randomUUID()}.example.com/${path}`;
}

/** テスト用のユーザーをもう 1 人作り、そのアクセストークンを返す */
export async function createUser(email = `${crypto.randomUUID()}@example.com`) {
  const { platform } = createTestPlatform();
  const id = crypto.randomUUID();
  await platform.db.insert(schema.users).values({ id, email, createdAt: new Date() }).run();
  const { token } = await createAccessToken(platform.db, {
    userId: id,
    name: "test",
    now: new Date(),
  });
  return { id, email, token };
}

/** フィード（共有）を作り、ユーザーに購読させる。フィード（共有）がすでにあれば、それを使う */
export async function subscribeFeed(
  platform: Platform,
  input: { url?: string; feedId?: string; userId?: string; folderId?: string | null; now?: Date },
) {
  const now = input.now ?? new Date();
  const { feed } = await insertFeed(platform.db, {
    id: input.feedId ?? crypto.randomUUID(),
    url: input.url ?? uniqueUrl(),
    now,
  });
  await subscribeMany(platform.db, {
    userId: input.userId ?? TEST_USER.id,
    rows: [{ feedId: feed.id, folderId: input.folderId ?? null }],
    now,
  });
  return feed;
}

/** 受信箱に記事を入れる。受信箱に入った時刻（receivedAt）を決めて入れたいときに使う */
export async function addToInbox(
  platform: Platform,
  rows: readonly {
    articleId: string;
    feedId: string;
    publishedAt: Date;
    receivedAt: Date;
    userId?: string;
  }[],
) {
  for (const row of rows) {
    await platform.db
      .insert(schema.userArticles)
      .values({
        userId: row.userId ?? TEST_USER.id,
        articleId: row.articleId,
        feedId: row.feedId,
        publishedAt: row.publishedAt,
        createdAt: row.receivedAt,
        seq: nextSeq(schema.userArticles),
        readSeq: nextSeq(schema.userArticles),
      })
      .run();
  }
}

/**
 * ユーザーのセッションを作り、ブラウザが送るのと同じヘッダー（クッキーと、同じオリジンの印）を返す。
 * Google のログインを通さずに、セッションで認証した API を試すのに使う
 */
export async function createSessionHeaders(userId: string) {
  const { platform } = createTestPlatform();
  const { token } = await createSession(platform.db, { userId, now: new Date() });
  return { cookie: `__Host-sendo_session=${token}`, "sec-fetch-site": "same-origin" };
}

/**
 * 条件に合う文を実行する直前に、一度だけ before を実行する DB。ほかのリクエストが間に入る場合や、
 * 途中で落ちる場合（before で投げる）をまねる。armed を false にすると、arm を呼ぶまで待つ
 */
export function statementHook(
  match: RegExp | ((sql: string) => boolean),
  before: () => Promise<void>,
  options: { armed?: boolean } = {},
) {
  let armed = options.armed ?? true;
  let fired = false;
  const test = typeof match === "function" ? match : (sql: string) => match.test(sql);
  const db = databaseOf(
    wrapClient(testDatabase.client, async (sql) => {
      if (!armed || !test(sql)) return;
      armed = false;
      fired = true;
      await before();
    }),
  );
  return {
    db,
    fired: () => fired,
    arm: () => {
      armed = true;
    },
  };
}

/**
 * 保存容量をバイトで差し替えた Platform を返す。容量の値は MiB の整数で持つが、テストでは境界をバイトで
 * 作りたいので、バイトを MiB にして渡す。本番では持てない小数の MiB になるが、2 の累乗で割るので、
 * storageLimitBytes でバイトに戻すと同じ整数になる。本番のコードは、容量を storageLimitBytes でだけ使う
 */
export function withStorageLimitBytes<P extends Pick<Platform, "configValues">>(
  platform: P,
  bytes: number,
  // 全体の上限を確かめるテストでは、フィードの予算（docs/decisions/retention.md の 8）を全体と同じにして、先に効かせない
  feedStoragePercent = 100,
): P {
  return {
    ...platform,
    configValues: { ...platform.configValues, storageLimitMib: mibOf(bytes), feedStoragePercent },
  };
}

/**
 * フィードの予算（docs/decisions/retention.md の 8）をバイトで差し替える。全体の上限はそのままにし、割合
 * （FEED_STORAGE_PERCENT）を、上限に掛けて切り捨てるとちょうど bytes になる小数にする。本番では整数の割合しか
 * 持てないが、本番のコードは予算を feedStorageLimitBytes でだけ使う
 */
export function setFeedStorageBudgetBytes(
  platform: Pick<Platform, "configValues">,
  bytes: number,
): void {
  const limit = storageLimitBytes(platform.configValues);
  let percent = (bytes * 100) / limit;
  for (let step = 0; step < 8; step++) {
    const got = feedStorageLimitBytes({ ...platform.configValues, feedStoragePercent: percent });
    if (got === bytes) break;
    percent = ((bytes + (got < bytes ? 0.5 : -0.5)) * 100) / limit;
  }
  platform.configValues = { ...platform.configValues, feedStoragePercent: percent };
  if (feedStorageLimitBytes(platform.configValues) !== bytes) {
    throw new RangeError(`feed storage budget cannot be ${bytes} bytes`);
  }
}

/** 保存容量をバイトで差し替える（同じ Platform を使い続けるテスト向け） */
export function setStorageLimitBytes(
  platform: Pick<Platform, "configValues">,
  bytes: number,
  // 全体の上限を確かめるテストでは、フィードの予算（docs/decisions/retention.md の 8）を全体と同じにして、先に効かせない
  feedStoragePercent = 100,
): void {
  platform.configValues = {
    ...platform.configValues,
    storageLimitMib: mibOf(bytes),
    feedStoragePercent,
  };
}

function mibOf(bytes: number): number {
  if (!Number.isSafeInteger(bytes)) {
    throw new RangeError(`storage limit must be integer bytes: ${bytes}`);
  }
  return bytes / (1024 * 1024);
}

/**
 * 同じホストへの取得の間隔（src/fetcher/polite-fetch.ts の hostGate。本番は 1 秒）を、呼んだ場所の範囲（ファイルの
 * 先頭ならファイル、describe の中ならその describe）の間だけ ms にする。間隔を確かめないテストが、本番と同じ間隔を
 * 実際に待たないようにするためのもの。範囲の後片付け（afterAll）で元に戻すので、次のテストのファイルには漏れない。
 * 間隔を確かめるテストでは 0 にしない。同じファイルに混ざるときは、確かめるテストの describe の中で本番の値で呼び直す
 * （test/jobs/page-content.test.ts）
 */
export function useHostGateInterval(ms: number): void {
  let restore: (() => void) | undefined;
  beforeAll(() => {
    restore = hostGate.overrideInterval(ms);
  });
  afterAll(() => {
    restore?.();
    restore = undefined;
  });
}

/**
 * 偽の時計を進めながら job を動かし、終わるのを待つ。取得の期限（順番待ちを含めた打ち切り、1 回の取得の時間切れ）を
 * 確かめるテストだけが使う。期限を確かめないテストは使わず、実の時計で動かす（同じホストの間隔は useHostGateInterval
 * で縮める）。偽の時計を進めながら仕事の終わりを待つループは、ここにだけ置く。
 *
 * - 差し替えるのは setTimeout・clearTimeout・Date と AbortSignal.timeout（Node の AbortSignal.timeout は内部の
 *   タイマーを使い、偽の setTimeout では進まないため）
 * - 同じホストの間隔は、動かしている間だけ本番の値にする。期限までに取れる件数は、間隔で決まるため
 * - 順番（hostGate）が覚えた前の取得の時刻は、始める前と終えたあとに捨てる。始める前は、前のテストの取得との間隔を
 *   期限の中で待たないため。終えたあとは、偽の時計が実の時刻より先へ進むので、覚えたままにすると、あとの実の時計の
 *   テストがその差の分を実際に待つため
 * - 時計は step ミリ秒ずつ進め、その間に本物のイベントループにも番を回す（抜く処理と DB は本物の非同期）。回数では
 *   打ち切らない。打ち切ると、負荷で本物の処理が延びたときに、偽の時計が止まったまま仕事が待ち続ける。本当に止まった
 *   ときは、テストの時間の上限で落ちる
 * - テストが時間の上限で落ちて、ここが戻らなくても、テストの終わり（onTestFinished）で差し替えをすべて戻し、取り
 *   残されたループを止める。止めないと、ループが次のテストの偽の時計まで進める
 */
export async function runWithFakeClock<T>(job: () => Promise<T>, step = 100): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
    return controller.signal;
  });
  const restoreInterval = hostGate.overrideInterval(SAME_HOST_INTERVAL_MS);
  hostGate.forgetHosts();
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    timeout.mockRestore();
    vi.useRealTimers();
    restoreInterval();
    hostGate.forgetHosts();
  };
  onTestFinished(stop);
  try {
    let settled = false;
    const running = job().finally(() => {
      settled = true;
    });
    while (!settled) {
      await new Promise((resolve) => setImmediate(resolve));
      // テストが終わって差し替えを戻したあとは、時計を進めない（次のテストの偽の時計かもしれない）
      if (stopped) throw new Error("the test finished before the job settled");
      await vi.advanceTimersByTimeAsync(step);
    }
    return await running;
  } finally {
    stop();
  }
}
