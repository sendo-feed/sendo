/**
 * テストの DB。テストファイルごとに、一時ディレクトリの SQLite を開き、本番と同じマイグレーションを
 * 当て、テスト用のユーザーとトークンを入れる（test/setup.ts が、ファイルの最後に閉じて消す）。
 *
 * testDb は、SQL をそのまま書いて読み書きするための小さな入口。アプリの処理を通さずに、行を
 * 作ったり確かめたりするのに使う。
 *
 * saveTestDatabase で今の DB をファイルに写し、restoreTestDatabase でその写しに入れ替えられる（同じ準備を
 * 何度も作るテストが、本番の道で 1 回だけ作って使い回すため）。入れ替えても、testDatabase の client と db は
 * そのまま使える（今の接続に回す）。
 */
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Client, InValue } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import * as schema from "../src/db/schema";
import { hashToken } from "../src/db/tokens";
import { type OpenedDatabase, openDatabase } from "../src/platform/node/database";
import { TEST_TOKEN, TEST_USER } from "./fixtures/user";

export const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations", import.meta.url));

/** pnpm build:native が作るモジュール（pnpm check はテストの前に作る） */
export const NATIVE_MODULE = fileURLToPath(new URL("../native/sendo.node", import.meta.url));

/** pnpm build:native が作る、PDF の文字を抜く実行ファイル（docs/decisions/content.md の 31） */
export const PDF_TEXT_EXECUTABLE = fileURLToPath(
  new URL("../native/sendo-pdf-text", import.meta.url),
);

export type TestDatabase = OpenedDatabase & {
  client: Client;
  directory: string;
  cleanup(): Promise<void>;
};

/** drizzle の libsql の DB は、$client にクライアントを持つ */
const clientOf = (database: OpenedDatabase) =>
  (database.db as unknown as { $client: Client }).$client;

/**
 * 一時ディレクトリの SQLite を開き、本番と同じマイグレーションを当てる。cleanup で閉じて消す
 */
export async function openTestDatabase(): Promise<TestDatabase> {
  const directory = await mkdtemp(path.join(tmpdir(), "sendo-db-"));
  const database = await openDatabase(`file:${path.join(directory, "sendo.db")}`, {
    migrationsFolder: MIGRATIONS_DIR,
  });
  return {
    ...database,
    client: clientOf(database),
    directory,
    async cleanup() {
      database.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** 今開いている、このテストファイルの DB（restoreTestDatabase で入れ替わる） */
let current: { database: OpenedDatabase; client: Client; file: string };
/** 写しの通し番号（写しと、入れ替えた DB のファイルの名前に使う） */
let copies = 0;

/** 呼ぶたびに今の接続に回すクライアント */
function currentClient(): Client {
  return new Proxy({} as Client, {
    get(_, prop) {
      const value = Reflect.get(current.client, prop);
      return typeof value === "function" ? value.bind(current.client) : value;
    },
  });
}

/**
 * 今の DB を、ファイルに写す。WAL を DB のファイルに書き戻してから、ページをそのまま写す（VACUUM と違い、行の
 * rowid も変わらない）。返すのは写しのファイル。写しの間に、ほかの書き込みを走らせない
 */
export async function saveTestDatabase(): Promise<string> {
  const { rows } = await current.client.execute("PRAGMA wal_checkpoint(TRUNCATE)");
  // 書き戻しがほかの接続の読み取りで止まると（busy）、本体のファイルだけでは足りない
  if (Number(rows[0]?.[0]) !== 0) throw new Error("could not checkpoint the test database");
  const snapshot = path.join(testDatabase.directory, `snapshot-${++copies}.db`);
  await copyFile(current.file, snapshot);
  return snapshot;
}

/** 空のマイグレーションの一覧（写しには当ててあるので、開くときに当て直さない） */
let noMigrations: string | undefined;

/**
 * saveTestDatabase で写したファイルに、DB を入れ替える。写しを別のファイルに写して開くので、同じ写しを何度でも
 * 使える。開き方（接続の数、待ち時間、外部キー、WAL）は本番と同じ（openDatabase）。それまでの接続は閉じて消す
 */
export async function restoreTestDatabase(snapshot: string): Promise<void> {
  if (noMigrations === undefined) {
    noMigrations = path.join(testDatabase.directory, "no-migrations");
    await mkdir(path.join(noMigrations, "meta"), { recursive: true });
    await writeFile(
      path.join(noMigrations, "meta", "_journal.json"),
      JSON.stringify({ version: "7", dialect: "sqlite", entries: [] }),
    );
  }
  const file = path.join(testDatabase.directory, `restored-${++copies}.db`);
  await copyFile(snapshot, file);
  const database = await openDatabase(`file:${file}`, { migrationsFolder: noMigrations });
  const previous = current;
  current = { database, client: clientOf(database), file };
  previous.database.close();
  if (previous.file !== mainFile) {
    await Promise.all(
      ["", "-wal", "-shm"].map((suffix) => rm(`${previous.file}${suffix}`, { force: true })),
    );
  }
}

type Row = Record<string, unknown>;

/** 1 つの文。bind で変数を渡し、first ／ all ／ run で実行する */
export class TestStatement {
  constructor(
    private readonly client: Client,
    private readonly query: string,
    private readonly args: readonly unknown[] = [],
  ) {}

  bind(...args: unknown[]): TestStatement {
    return new TestStatement(this.client, this.query, args);
  }

  private async execute() {
    const result = await this.client.execute({ sql: this.query, args: this.args as InValue[] });
    const rows = result.rows.map((row) =>
      Object.fromEntries(result.columns.map((column, index) => [column, row[index]])),
    );
    return { rows, changes: result.rowsAffected };
  }

  /** 最初の行。なければ null。column を渡すと、その列の値 */
  async first<T = Row>(): Promise<T | null>;
  async first<T = unknown>(column: string): Promise<T | null>;
  async first<T>(column?: string): Promise<T | null> {
    const [row] = (await this.execute()).rows;
    if (row === undefined) return null;
    return (column === undefined ? row : (row[column] ?? null)) as T | null;
  }

  async all<T = Row>(): Promise<{ results: T[] }> {
    return { results: (await this.execute()).rows as T[] };
  }

  async run(): Promise<{ changes: number }> {
    return { changes: (await this.execute()).changes };
  }
}

/** SQL をそのまま書いて、テストの DB を読み書きする */
export interface TestDb {
  prepare(query: string): TestStatement;
  /** 文をいくつか（; で区切って）続けて実行する */
  exec(query: string): Promise<void>;
}

function createTestDb(client: Client): TestDb {
  return {
    prepare: (query) => new TestStatement(client, query),
    exec: (query) => client.executeMultiple(query),
  };
}

/** このテストファイルの DB */
const opened = await openTestDatabase();
const mainFile = path.join(opened.directory, "sendo.db");
current = { database: opened, client: opened.client, file: mainFile };
const client = currentClient();
export const testDatabase: TestDatabase = {
  db: drizzle(client, { schema }),
  client,
  directory: opened.directory,
  close: () => current.database.close(),
  async cleanup() {
    current.database.close();
    await rm(opened.directory, { recursive: true, force: true });
  },
};
export const testDb = createTestDb(client);

// API のテストで使うユーザーとアクセストークン
await testDb
  .prepare("INSERT OR IGNORE INTO users (id, email, created_at) VALUES (?, ?, ?)")
  .bind(TEST_USER.id, TEST_USER.email, 0)
  .run();
await testDb
  .prepare(
    "INSERT OR IGNORE INTO access_tokens (id, user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)",
  )
  .bind("test-token", TEST_USER.id, "test", await hashToken(TEST_TOKEN), 0)
  .run();
