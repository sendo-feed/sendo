import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { openDatabase } from "../../src/platform/node/database";
import { MIGRATIONS_DIR } from "../db";

/** tagSuffix で終わるマイグレーションの手前までを当てる、マイグレーションの置き場を作る */
async function migrationsBefore(directory: string, tagSuffix: string) {
  const oldMigrations = path.join(directory, "migrations");
  const oldMeta = path.join(oldMigrations, "meta");
  await mkdir(oldMeta, { recursive: true });
  const journal = JSON.parse(
    await readFile(path.join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
  ) as { entries: { tag: string }[] };
  const index = journal.entries.findIndex(({ tag }) => tag.endsWith(tagSuffix));
  expect(index).toBeGreaterThan(0);
  const entries = journal.entries.slice(0, index);
  await writeFile(path.join(oldMeta, "_journal.json"), JSON.stringify({ ...journal, entries }));
  for (const { tag } of entries) {
    const filename = `${tag}.sql`;
    await symlink(path.join(MIGRATIONS_DIR, filename), path.join(oldMigrations, filename));
  }
  return oldMigrations;
}

const bytes = (text: string) => new TextEncoder().encode(text).length;
/** 記事の行の見積もり（受信箱の確保の分を除く。docs/decisions/retention.md の 2、8） */
const articleRow = (a: { id: string; feedId: string; guid: string; contentKey?: string }) =>
  2048 + bytes(a.id) + bytes(a.feedId) + bytes(a.guid) + (a.contentKey ? bytes(a.contentKey) : 0);

it("起動時のマイグレーションは、今あるデータをフィードごとに数え直し、スター付きの記事と、どの記事にもない本文は数えない", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "sendo-feed-storage-"));
  try {
    const url = `file:${path.join(directory, "sendo.db")}`;
    const old = await openDatabase(url, {
      migrationsFolder: await migrationsBefore(directory, "_eminent_roland_deschain"),
    });
    try {
      const run = (query: string) => old.db.run(sql.raw(query));
      await run("insert into users (id, email, created_at) values ('u', 'u@example.com', 1)");
      await run(`insert into feeds (id, url, created_at, next_fetch_at) values
        ('f1', 'https://example.com/1.xml', 1, 1), ('f2', 'https://example.com/2.xml', 1, 1),
        ('f3', 'https://example.com/3.xml', 1, 1)`);
      // f1：本文と PDF とページの本文と付く行のある記事 a、スター付きの記事 s
      await run(`insert into articles (id, feed_id, guid, published_at, created_at, content_key) values
        ('a', 'f1', 'ga', 1, 1, 'feed/ka'), ('s', 'f1', 'gs', 1, 1, 'feed/ks'), ('b', 'f2', 'gb', 1, 1, null)`);
      await run(`insert into content_sizes (key, bytes) values
        ('feed/ka', 100), ('feed/ks', 300), ('pdf/pa', 1000), ('feed/orphan', 50), ('feed/unmeasured', null)`);
      await run("insert into article_pdfs (article_id, key, created_at) values ('a', 'pdf/pa', 1)");
      await run(
        "insert into page_contents (article_id, status, html, attempted_at) values ('a', 'extracted', '<p>ok</p>', 1), ('s', 'extracted', '<p>star</p>', 1)",
      );
      await run(`insert into article_languages (article_id, source, language, status, score, margin, input_hash, detector, pipeline_revision)
        values ('a', 'page', 'ja', 'detected', 1, 1, 'h', 'd', 1), ('a', 'feed', 'ja', 'detected', 1, 1, 'h', 'd', 1)`);
      await run(
        "insert into article_analyses (article_id, feed_id, analyzed_at, embedding) values ('a', 'f1', 1, x'00112233')",
      );
      await run(`insert into article_candidates (article_id, generation, key, surface, source, created_at)
        values ('a', 'g', 'rust', 'Rust', 'title', 1)`);
      await run(
        "insert into article_categories (article_id, position, name) values ('a', 0, 'tech'), ('b', 0, '技術')",
      );
      await run(
        "insert into user_articles (user_id, article_id, feed_id, published_at, created_at, starred_at, seq) values ('u', 's', 'f1', 1, 1, 5, 1), ('u', 'a', 'f1', 1, 1, null, 2)",
      );
      // f3：記事はなく、待ちの行と見た記録だけ
      await run(`insert into page_article_queue (id, feed_id, guid, url, title, found_at, next_attempt_at)
        values ('q', 'f3', 'https://example.com/q', 'https://example.com/q', '見出し', 1, 1)`);
      await run(
        "insert into sitemap_seen (feed_id, guid) values ('f3', 'https://example.com/old')",
      );
    } finally {
      old.close();
    }

    const expected = {
      f1:
        articleRow({ id: "a", feedId: "f1", guid: "ga", contentKey: "feed/ka" }) +
        (256 + 100) + // フィード本文
        (256 + 1000) + // PDF
        (256 + bytes("<p>ok</p>")) + // ページの本文
        2 * 512 + // 言語判定
        (256 + 4) + // 解析
        (128 + bytes("rust") + bytes("Rust")) + // 候補の語
        (128 + bytes("tech")), // カテゴリ
      f2: articleRow({ id: "b", feedId: "f2", guid: "gb" }) + (128 + bytes("技術")),
      f3:
        256 +
        2 * bytes("https://example.com/q") +
        bytes("見出し") +
        (128 + bytes("https://example.com/old")),
    };
    for (let boot = 0; boot < 2; boot++) {
      const { db, close } = await openDatabase(url, { migrationsFolder: MIGRATIONS_DIR });
      try {
        expect(
          await db.all(sql`select feed_id, bytes from feed_storage_usage order by feed_id`),
        ).toEqual([
          { feed_id: "f1", bytes: expected.f1 },
          { feed_id: "f2", bytes: expected.f2 },
          { feed_id: "f3", bytes: expected.f3 },
        ]);
        // 本文と PDF の確保の行には、記事とフィードを書き入れる。どの記事にもない名前は書かない
        expect(
          await db.all(sql`select key, feed_id, article_id from content_sizes order by key`),
        ).toEqual([
          { key: "feed/ka", feed_id: "f1", article_id: "a" },
          { key: "feed/ks", feed_id: "f1", article_id: "s" },
          { key: "feed/orphan", feed_id: null, article_id: null },
          { key: "feed/unmeasured", feed_id: null, article_id: null },
          { key: "pdf/pa", feed_id: "f1", article_id: "a" },
        ]);
      } finally {
        close();
      }
    }

    // 数え直したあとも、トリガーが続きを数える：スターを外すと、記事 s とそれに付くものが戻る
    const { db, close } = await openDatabase(url, { migrationsFolder: MIGRATIONS_DIR });
    try {
      await db.run(sql`update user_articles set starred_at = null where article_id = 's'`);
      const s =
        articleRow({ id: "s", feedId: "f1", guid: "gs", contentKey: "feed/ks" }) +
        (256 + 300) +
        (256 + bytes("<p>star</p>"));
      expect(await db.get(sql`select bytes from feed_storage_usage where feed_id = 'f1'`)).toEqual({
        bytes: expected.f1 + s,
      });
    } finally {
      close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
