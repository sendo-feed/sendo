/**
 * すべてのマイグレーションを当てたあとの DB のスキーマを spec/db-schema.sql に書き出す。
 *
 *   pnpm db:schema
 *
 * トリガーの今の定義は、マイグレーションの中にしかなく、どれが今も生きているかは順に読まないと分からない。
 * 当てたあとの sqlite_master（表、索引、トリガー、ビュー）を書き出しておき、スキーマの変更を PR の差分で
 * 見えるようにする。正本はマイグレーションのままで、このファイルからマイグレーションは作らない。
 *
 * 当てるのは本番の起動と同じ道（src/platform/node/database.ts の openDatabase）で、一時ディレクトリの
 * 空の SQLite に当てる。並べ方は種類と名前の順。sqlite_ で始まるもの（SQLite が作る表と索引）と、
 * 当てたものの記録（__drizzle_migrations）は除く。CI は、書き出したものとコミットしたものが一致するかを
 * 確かめる（マイグレーションを足したら、書き出してコミットする）。FTS5 の影の表のように SQLite が作るものも
 * 載るので、@libsql/client を上げたときも書き出し直す。
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Client } from "@libsql/client";
import { openDatabase } from "../src/platform/node/database";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const output = path.join(root, "spec", "db-schema.sql");

const directory = await mkdtemp(path.join(tmpdir(), "sendo-db-schema-"));
try {
  const database = await openDatabase(`file:${path.join(directory, "sendo.db")}`, {
    migrationsFolder: path.join(root, "migrations"),
  });
  try {
    // drizzle の libsql の DB は、$client にクライアントを持つ
    const client = (database.db as unknown as { $client: Client }).$client;
    // 名前の比べ方は BINARY にそろえる（大文字小文字や照合の設定で並びが変わらないように）
    const result = await client.execute(
      `SELECT type, name, sql FROM sqlite_master
       WHERE sql IS NOT NULL
         AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
         AND name <> '__drizzle_migrations'
       ORDER BY type COLLATE BINARY, name COLLATE BINARY`,
    );
    const statements = result.rows.map((row) => `${String(row.sql).trim()};`);
    const header = [
      "-- マイグレーション（migrations/）をすべて当てたあとのスキーマ。pnpm db:schema で書き出す。手で直さない",
      "-- 並べ方は種類と名前の順。正本はマイグレーションで、このファイルからマイグレーションは作らない",
    ].join("\n");
    await writeFile(output, `${header}\n\n${statements.join("\n\n")}\n`);
    console.log(`wrote ${path.relative(root, output)} (${statements.length} objects)`);
  } finally {
    database.close();
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
