/**
 * Sendo の入口（docs/decisions/container.md）。設定から実装を組み立てて渡すだけにし、処理の中身は
 * 書かない。
 *
 *   node dist/node/sendo.mjs                     サーバーを動かす（既定）
 *   node dist/node/sendo.mjs token:create ...    アクセストークンを発行する
 *
 * 設定は環境変数で受ける（ALLOWED_EMAILS、PUBLIC_URL など。.env.example）。動かし方の設定は、
 * PORT（既定 8787）、HOST（既定 0.0.0.0）、DATA_DIR（既定 /data）、MIGRATIONS_DIR、NATIVE_MODULE、
 * EMBEDDING_MODEL_DIR（埋め込みのモデルの置き場。既定はイメージの models/potion-multilingual-128m）。
 *
 * 埋め込みのモデルのファイルはここで読み、バイト列を Rust に渡す。モデルの版を上げるときは、固定ファイル
 * （models/potion-multilingual-128m.json）の SHA-256 と、変換したファイルの SHA-256 を両方直す。
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createApp } from "../../app";
import { fetchTimeBudget } from "../../fetcher/fetch-time-budget";
import { hostGate } from "../../fetcher/polite-fetch";
import { runJob } from "../../jobs";
import { createSameHostCheck } from "../../jobs/fetch-host";
import { enqueueLanguageDetection, runScheduled } from "../../jobs/schedule";
import { prepareTagJudging } from "../../jobs/tag-judging";
import { createSystemSampler } from "../../system-status/sampler";
import { watchSampling } from "../../system-status/watchdog";
import { parseOrigin } from "..";
import { FIXED_VALUES } from "../config-values";
import { openDatabase } from "./database";
import { startDiscordIngestion } from "./discord-ingestion";
import { createWorkerHeavyRead } from "./heavy-read";
import {
  createNodePlatform,
  dataDirectory,
  type NodeEnv,
  readConfigValues,
  readNodeAuthConfig,
  withPublicOrigin,
} from "./index";
import { createSqliteJobQueue } from "./job-queue";
import {
  createArticleAnalyzer,
  createLanguageDetector,
  createPageContentExtractor,
  createPageFeedReader,
  loadNativeModule,
  readEmbeddingModelFiles,
} from "./native";
import { createPdfTextExtractor, verifyPdfTextExtractor } from "./pdf-text";
import { startScheduler } from "./scheduler";
import { createNodeServer, createNodeWebSocketServer } from "./server";
import { createNodeStatusUpdates } from "./status-updates";
import { createNodeSyncUpdates } from "./sync-updates";
import { createTokenForEmail } from "./token";

/** 止めるときに、動いている仕事を待つ上限 */
const SHUTDOWN_TIMEOUT_MS = 30 * 1000;

/** ネイティブのモジュール（Rust）の置き場。既定は、バンドル（dist/node/sendo.mjs）から見た ../../native */
function nativeModulePath(env: NodeEnv): string {
  return (
    env.NATIVE_MODULE?.trim() || fileURLToPath(new URL("../../native/sendo.node", import.meta.url))
  );
}

/**
 * 埋め込みのモデル（pnpm model:prepare で用意する。イメージでは /app/models/...）の置き場。既定は、
 * バンドル（dist/node/sendo.mjs）から見た ../../models/potion-multilingual-128m
 */
function embeddingModelDirectory(env: NodeEnv): string {
  return (
    env.EMBEDDING_MODEL_DIR?.trim() ||
    fileURLToPath(new URL("../../models/potion-multilingual-128m", import.meta.url))
  );
}

/**
 * Rust の処理を読み込み、記事のページから本文を抜く実装、PDF から文字を抜く実装、言語を調べる実装、記事を
 * 解析する実装を作る。イメージには必ず入っているので、読み込めなければ起動を止める（docs/decisions/container.md の 2）
 */
async function loadNativeFeatures(env: NodeEnv) {
  const file = nativeModulePath(env);
  let native: ReturnType<typeof loadNativeModule>;
  try {
    native = loadNativeModule(file);
  } catch (error) {
    throw new Error(`could not load the native module: ${file}`, { cause: error });
  }
  const files = await readEmbeddingModelFiles(embeddingModelDirectory(env));
  let articleAnalysis: Awaited<ReturnType<typeof createArticleAnalyzer>>;
  try {
    articleAnalysis = await createArticleAnalyzer(native, files);
  } catch (error) {
    throw new Error("could not load the embedding model", { cause: error });
  }
  // PDF の文字を抜く実行ファイルは、ネイティブのモジュールと同じディレクトリに置く。起動するときに、本番と同じ
  // 上限の下で実際に起こして小さな PDF を抜き、抜けなければ起動を止める（docs/decisions/content.md の 31）
  const pdfText = createPdfTextExtractor({
    command: path.join(path.dirname(file), "sendo-pdf-text"),
  });
  await verifyPdfTextExtractor(pdfText);
  return {
    pageContent: createPageContentExtractor(native),
    pdfText,
    pageFeed: createPageFeedReader(native),
    languageDetection: createLanguageDetector(native),
    articleAnalysis,
  };
}

/** マイグレーションの置き場。既定は、バンドル（dist/node/sendo.mjs）から見た ../../migrations */
function migrationsDirectory(env: NodeEnv): string {
  return env.MIGRATIONS_DIR?.trim() || fileURLToPath(new URL("../../migrations", import.meta.url));
}

/** データのディレクトリを作り、DB を開いて、マイグレーションを当てる */
async function prepareDatabase(env: NodeEnv) {
  const directory = dataDirectory(env);
  await mkdir(directory, { recursive: true });
  const url = `file:${path.join(directory, "sendo.db")}`;
  const database = await openDatabase(url, { migrationsFolder: migrationsDirectory(env) });
  return { ...database, url };
}

function readPort(env: NodeEnv): number {
  const text = env.PORT?.trim() || "8787";
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1 || port > 65535)
    throw new RangeError(`invalid PORT: ${text}`);
  return port;
}

/** 未設定は undefined、不正な設定は null。通知接続では不正な値を拒否する。 */
function readPublicOrigin(env: NodeEnv): string | null | undefined {
  try {
    return parseOrigin(env.PUBLIC_URL);
  } catch (error) {
    console.error("PUBLIC_URL is ignored: it must be an https origin", error);
    return null;
  }
}

async function runServer(env: NodeEnv): Promise<void> {
  const port = readPort(env);
  // 設定できる数の値は、マイグレーションを当てる前に 1 回だけ求め、誤りがあれば止める（決定の 11）
  const configValues = readConfigValues(env);
  const native = await loadNativeFeatures(env);
  const database = await prepareDatabase(env);
  const publicOrigin = readPublicOrigin(env);
  const auth = readNodeAuthConfig(env);
  // 同期の通知と今の状態の知らせは、WebSocket のサーバーを共有し、接続の数は別に数える
  const webSocketServer = createNodeWebSocketServer();
  const sync = createNodeSyncUpdates(database.db, {
    webSocketServer,
    invalidPublicOrigin: publicOrigin === null,
  });
  const status = createNodeStatusUpdates(database.db, {
    webSocketServer,
    adminEmails: auth.adminEmails,
    invalidPublicOrigin: publicOrigin === null,
  });
  // ジョブの表が変わったら、今の状態が変わったことを知らせる（docs/decisions/system-status.md の 15）
  // 外の仕事は、メモリの予算の中で動かし、取り出す前に同じホストの順番を確かめる（docs/decisions/jobs.md の 2）
  const jobs = createSqliteJobQueue(database.db, {
    fetchJobsMemoryMib: configValues.fetchJobsMemoryMib,
    pdfMaxMib: configValues.pdfMaxMib,
    sameHostCheck: createSameHostCheck(database.db, hostGate),
    // 外への取得の時間の予算を使い切ったもとの仕事を後回しにする（docs/decisions/fetch.md の 4）
    fetchTimeBudget,
    onChange: () => status.updates.notify(),
  });
  // 重い読み取りは、別のスレッドで同じファイルを開いて流す（決定の 5）
  const heavyRead = createWorkerHeavyRead(database.url);
  const platform = createNodePlatform({
    env,
    db: database.db,
    heavyRead,
    jobs,
    syncUpdates: sync.updates,
    statusUpdates: status.updates,
    configValues,
    auth,
    ...native,
  });
  const app = createApp(platform);

  // 仕事を動かし始める前に、今の判定の版と埋め込みの版を書き、版の変わった人の版を上げて判定し直しを積む
  // （docs/decisions/auto-tagging.md の 4、5）
  await prepareTagJudging(platform);
  jobs.start((job) => runJob(platform, job));
  const discord = startDiscordIngestion(platform);
  await enqueueLanguageDetection(platform);
  // 裏の仕組みの標本（docs/decisions/system-status.md の 3）。定期実行が走らせ、終わりは待たない
  const sampler = createSystemSampler(platform);
  const scheduler = startScheduler((scheduledTime) =>
    runScheduled(platform, scheduledTime, { sampler }),
  );
  // 標本の止まりの見張り（docs/decisions/system-status.md の 13）。定期実行とは別のタイマーで、標本の区切り
  // ごとに動く。前の回が終わっていなければ、その回は飛ばす
  const watchdog = startScheduler((boundary) => watchSampling(platform, sampler, boundary), {
    intervalMs: FIXED_VALUES.systemSampleIntervalMinutes.value * 60 * 1000,
  });
  const hostname = env.HOST?.trim() || "0.0.0.0";
  const server = createNodeServer(
    withPublicOrigin(app.fetch, publicOrigin ?? undefined),
    sync.webSocketServer,
    hostname,
  );
  server.listen(port, hostname, () => {
    const info = server.address();
    if (info && typeof info !== "string") {
      console.info("sendo is listening", { address: info.address, port: info.port });
    }
  });

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.info("shutting down", { signal });
    const timeout = setTimeout(() => {
      console.error("shutdown timed out; exiting");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    // 新しい接続を受けるのをやめ、処理中のリクエストが終わるのを待つ。待っている間の、使われていない
    // 接続（keep-alive）は閉じる。終わらなければ、上の上限で打ち切る
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    const notificationsClosed = Promise.all([sync.stop(), status.stop()]);
    server.closeIdleConnections();
    await Promise.all([closed, notificationsClosed, discord?.stop()]);
    await scheduler.stop();
    // 走っている見張りと標本の終わりを待ってから、DB を閉じる
    await watchdog.stop();
    await sampler.stop();
    await jobs.stop();
    await heavyRead.close();
    database.close();
    clearTimeout(timeout);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

const TOKEN_USAGE = `使い方: node dist/node/sendo.mjs token:create --email <メールアドレス> [--name <用途の名前>] [--mcp [--write]]

  --email   トークンを持つユーザーのメールアドレス。いなければ作る
  --name    トークンの用途の名前（例：CLI、Claude Code）。既定は CLI
  --mcp     MCP 用（/mcp でだけ使える）にする。付けなければREST API 用
  --write   MCP 用のトークンに、状態を変えるツール（購読、既読、スターなど）も許す。付けなければ読むだけ`;

async function runTokenCreate(env: NodeEnv, args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      email: { type: "string" },
      name: { type: "string", default: "CLI" },
      mcp: { type: "boolean", default: false },
      write: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help || values.email === undefined) {
    console.log(TOKEN_USAGE);
    process.exitCode = values.help ? 0 : 1;
    return;
  }
  // 数の値は使わないが、serve と同じく、誤りがあればマイグレーションを当てる前に止める（決定の 11）
  readConfigValues(env);
  const database = await prepareDatabase(env);
  try {
    const token = await createTokenForEmail(
      database.db,
      { email: values.email, name: values.name, mcp: values.mcp, write: values.write },
      new Date(),
    );
    console.log(token);
  } finally {
    database.close();
  }
}

async function main(argv: string[]): Promise<void> {
  const [command = "serve", ...args] = argv;
  switch (command) {
    case "serve":
      return runServer(process.env);
    case "token:create":
      return runTokenCreate(process.env, args);
    default:
      console.error(`unknown command: ${command}（serve か token:create）`);
      process.exitCode = 1;
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  if (error instanceof Error && error.cause !== undefined) console.error(error.cause);
  process.exit(1);
});
