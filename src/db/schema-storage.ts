/**
 * 保存容量の表（docs/decisions/retention.md の 1〜4、8）。フィードごとの使用量（feed_storage_usage）もここに置く。
 * src/db/schema.ts が読み出し直すので、ほかからは schema.ts を読む。分け方の理由は schema.ts の先頭のコメント
 */
import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { articles } from "./schema-articles";
import { feeds } from "./schema-subscriptions";

/** 本文を置く前の容量の確保。実際に消し終えるまで残す。null は既存本文の未集計 */
export const contentSizes = sqliteTable(
  "content_sizes",
  {
    key: text("key").primaryKey(),
    bytes: integer("bytes"),
    /** 本文と一緒に確保する記事情報と受信箱の分。記事を入れる同じ文で引き渡す */
    articleBytes: integer("article_bytes").notNull().default(0),
    /**
     * 本文と一緒に確保する記事情報だけの分（受信箱は含まない）。フィードの予算（retention.md の 8）の確かめで、記事の行を
     * まだ入れていない確保の分として使う。記事の行を入れたら 0 にする
     */
    feedArticleBytes: integer("feed_article_bytes").notNull().default(0),
    /**
     * 本文・PDF を置く記事のフィード。フィードの予算（docs/decisions/retention.md の 8）に、確保した時点から数える。
     * 書き留めだけが残った古い名前などは null（フィードの予算に数えない）
     */
    feedId: text("feed_id"),
    /** 本文・PDF を置く記事（まだ行がないこともある）。スター付きの記事の分をフィードの予算から外すのに使う */
    articleId: text("article_id"),
  },
  (t) => [
    index("content_sizes_unmeasured_idx").on(t.bytes).where(sql`bytes is null`),
    index("content_sizes_article_id_idx").on(t.articleId),
    // 記事の行をまだ入れていない確保（フィードの予算の確かめで、記事の行の見積もりを足す。retention.md の 8）
    index("content_sizes_pending_idx").on(t.feedId).where(sql`feed_article_bytes > 0`),
  ],
);

/**
 * フィードごとに PDF を読みにいった試みの記録（docs/decisions/content.md の 27）。応答が PDF と分かった時点で、本文を
 * 読む前に 1 行足し、同じ文の中で直前 24 時間の数が上限に満たないことを確かめる。結果によらず数え、取り消さない。
 * 記事の行とは結ばない（記事が消えても 24 時間は数える）。保存容量には数えない。24 時間より古い行は、1 日 1 回の片付けが
 * 消す
 */
export const pdfFetchAttempts = sqliteTable(
  "pdf_fetch_attempts",
  {
    id: text("id").primaryKey(),
    feedId: text("feed_id").notNull(),
    /** 試みを確保した時刻（DB の時計） */
    attemptedAt: integer("attempted_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    index("pdf_fetch_attempts_feed_idx").on(t.feedId, t.attemptedAt),
    index("pdf_fetch_attempts_time_idx").on(t.attemptedAt),
  ],
);

/** トリガーが書き込みと同時に更新する、記事の保管量。id = 1 の 1 行だけ */
export const storageUsage = sqliteTable("storage_usage", {
  id: integer("id").primaryKey(),
  bytes: integer("bytes").notNull().default(0),
  limitBytes: integer("limit_bytes")
    .notNull()
    .default(256 * 1024 * 1024),
  reclaiming: integer("reclaiming", { mode: "boolean" }).notNull().default(false),
  evictionDay: integer("eviction_day").notNull().default(-1),
  evictionBatches: integer("eviction_batches").notNull().default(0),
  /** 回収の所有権。期限切れの実行は、削除する文でもトークンを確かめて止める */
  reclaimToken: text("reclaim_token"),
  reclaimUntil: integer("reclaim_until").notNull().default(0),
  /**
   * 1 つのフィードが使ってよい保存容量（docs/decisions/retention.md の 8。limit_bytes の FEED_STORAGE_PERCENT）。
   * 保存のトリガーが、フィードごとの使用量（feed_storage_usage）と比べる。既定は 256MiB の 5%
   */
  feedLimitBytes: integer("feed_limit_bytes").notNull().default(13421772),
});

/**
 * フィードの予算による片付け（docs/decisions/retention.md の 8）の状態。フィードごとに 1 行で、片付けを初めて起こしたときに
 * 作る（フィードの行は消さないので、参照は持たない）。全体の片付け（storage_usage の同じ名前の列）と同じ形で、片付けの
 * 所有権、90% から 80% までの片付けの途中か、UTC の 1 日の回数を持つ。回数はフィードごとに数え、全体とは別
 */
export const feedStorageReclaims = sqliteTable("feed_storage_reclaims", {
  feedId: text("feed_id").primaryKey(),
  reclaiming: integer("reclaiming", { mode: "boolean" }).notNull().default(false),
  evictionDay: integer("eviction_day").notNull().default(-1),
  evictionBatches: integer("eviction_batches").notNull().default(0),
  /** 片付けの所有権。期限切れの実行は、削除する文でもトークンを確かめて止める */
  reclaimToken: text("reclaim_token"),
  reclaimUntil: integer("reclaim_until").notNull().default(0),
});

/** 後回しにする、あとから付く行の種類（言語判定は入力元ごと） */
export const FEED_BUDGET_DEFERRAL_KINDS = [
  "language:feed",
  "language:metadata",
  "language:page",
  "search",
  "analysis",
] as const;

/**
 * フィードの予算（docs/decisions/retention.md の 8）で書けなかった、あとから付く行（言語判定、索引、解析）の後回しの印と、
 * 次に拾う時刻（DB の時計のミリ秒）。断った記事だけを後回しにし、拾う仕事はその時刻まで拾い直さない。積み残しの口
 * （db/backlogs.ts）は、印のある待ちを遅れに数えない（docs/decisions/system-status.md の 2）。印を付けるのは予算で
 * 断ったときだけで、書けたとき、全体の上限で書けなかったとき、ほかの理由でやり直すときに消す（db/feed-budget.ts）。
 * 索引の待ちが積み直されたとき（再試行の時刻を 0 にした・待ちを消した）も、トリガーが消す
 */
export const feedBudgetDeferrals = sqliteTable(
  "feed_budget_deferrals",
  {
    articleId: text("article_id")
      .notNull()
      .references(() => articles.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: FEED_BUDGET_DEFERRAL_KINDS }).notNull(),
    retryAt: integer("retry_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.articleId, t.kind] })],
);

/**
 * 記事の一覧のページで見つけた URL の待ちの行（page_article_queue）を、フィードの予算（docs/decisions/retention.md の 8）で
 * 後回しにしているフィードの印。フィードごとに 1 行。記事のページの仕事（jobs/page-articles.ts）が、取りにいく前の
 * 予算の確かめ（docs/decisions/page-feeds.md の 5 の 5）か、記事の行を入れる文（同じく 7 の 1）が予算で断られたときに
 * 付け、予算の確かめを通ったとき（取りにいく）と、全体の上限で断られたときに消す。積み残しの口（db/backlogs.ts）は、
 * 印のあるフィードの待ちの行を遅れに数えない（docs/decisions/system-status.md の 2）。裏の区切りの拾い直しは、
 * 印のあるフィードを後に回す。フィードが消えると連鎖で消える
 */
export const pageArticleBudgetDeferrals = sqliteTable("page_article_budget_deferrals", {
  feedId: text("feed_id")
    .primaryKey()
    .references(() => feeds.id, { onDelete: "cascade" }),
});

/**
 * フィードごとの保存容量の使用量（docs/decisions/retention.md の 8）。フィードの記事に付くものを、DB のトリガーが
 * 書き込みと同時に数える。スター付きの記事の分は数えない。行はフィードを作るトリガーが作る
 */
export const feedStorageUsage = sqliteTable("feed_storage_usage", {
  feedId: text("feed_id")
    .primaryKey()
    .references(() => feeds.id, { onDelete: "cascade" }),
  bytes: integer("bytes").notNull().default(0),
});
