/**
 * 受信箱と同期の表（user_articles から saved_page_horizons まで。docs/decisions/sync.md）。
 * src/db/schema.ts が読み出し直すので、ほかからは schema.ts を読む。分け方の理由は schema.ts の先頭のコメント
 */
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { users } from "./schema-accounts";
import { articles } from "./schema-articles";
import { seq } from "./schema-columns";

/**
 * ユーザーの受信箱。購読しているフィードの記事が、人ごとに 1 行ずつ入る。既読とスターはここに持つ。
 *
 * 一覧と未読の数を、ユーザーの行だけを読んで返せるようにするため、記事の feed_id と
 * published_at を写して持つ（記事の表を全部なめない）。
 */
export const userArticles = sqliteTable(
  "user_articles",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    articleId: text("article_id")
      .notNull()
      .references(() => articles.id, { onDelete: "cascade" }),
    feedId: text("feed_id").notNull(),
    publishedAt: integer("published_at", { mode: "timestamp_ms" }).notNull(),
    /** 受信箱に入った時刻（DB の時計）。「一覧に出ていた記事だけを既読にする」の境界に使う */
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    /** 既読にした時刻。未読なら null */
    readAt: integer("read_at", { mode: "timestamp_ms" }),
    /** スターを付けた時刻。付いていなければ null */
    starredAt: integer("starred_at", { mode: "timestamp_ms" }),
    seq: seq(),
    /**
     * 既読・未読が最後に変わったときの変更番号（受信箱に入ったときを含む）。seq と違って、
     * スターを変えても変わらない。「同期で手元に届いた記事だけを既読にする」の境界に使う
     * （docs/decisions/sync.md の 6）。送り切った位置までにこの番号があり、今も未読の記事は、
     * 未読の状態で手元に届いている
     */
    readSeq: integer("read_seq").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.articleId] }),
    index("user_articles_user_id_published_at_idx").on(t.userId, t.publishedAt, t.articleId),
    // 利用者の健全性の指標で、購読ごとの最後の記事（いちばん新しい公開日時）を引く（docs/decisions/user-health.md の 3、8）
    index("user_articles_user_id_feed_id_published_at_idx").on(t.userId, t.feedId, t.publishedAt),
    // 自動のタグ付けの判定し直しと統計で、受信箱を入った時刻の新しい順にたどる（docs/decisions/auto-tagging.md の 2、6）
    index("user_articles_user_id_created_at_idx").on(t.userId, t.createdAt, t.articleId),
    index("user_articles_user_id_seq_idx").on(t.userId, t.seq),
    index("user_articles_seq_idx").on(t.seq),
    // 未読の数はその都度数える（docs/decisions/tech-stack.md）。未読の行だけを載せる
    index("user_articles_unread_idx").on(t.userId, t.feedId).where(sql`${t.readAt} is null`),
    index("user_articles_user_id_read_at_idx")
      .on(t.userId, t.readAt, t.articleId)
      .where(sql`${t.readAt} is not null`),
    index("user_articles_starred_idx")
      .on(t.userId, t.starredAt)
      .where(sql`${t.starredAt} is not null`),
    // 記事を消すとき、外部キーの確かめで、その記事を指す行を探す。これがないと、記事を 1 件
    // 消すたびに受信箱の表を全部読む（docs/decisions/retention.md の 6）
    index("user_articles_article_id_idx").on(t.articleId),
  ],
);

/**
 * 受信箱から消えた記事の記録（docs/decisions/sync.md の 3）。同期で、クライアントに記事ごとに
 * 「消えた」と伝えるために使う。
 *
 * 受信箱の行が物理的に消えると、表に付けたトリガーが削除と同じ文の中でここに書く。番号（seq）は
 * 受信箱の表の続きから振り、下限（seq_floors）もその番号まで引き上げるので、受信箱の行と番号が
 * 重ならない。同じ記事がまた消えたら、番号を振り直す。トリガーは
 * migrations/0005_user_article_removals_trigger.sql にある。
 *
 * 記事（共有）が消えても記録は残すので、記事への外部キーは付けない。
 */
export const userArticleRemovals = sqliteTable(
  "user_article_removals",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    articleId: text("article_id").notNull(),
    seq: integer("seq").notNull(),
    /** 消えた時刻（DB の時計）。記録の回収に使う */
    removedAt: integer("removed_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.articleId] }),
    index("user_article_removals_user_id_seq_idx").on(t.userId, t.seq),
  ],
);

/**
 * 変更番号の下限（docs/decisions/sync.md）。人ごとの表から行が物理的に消えると、表に付けた
 * トリガーが、消した行の番号でここを引き上げる。削除と同じ文の中で起きるので、間にほかの書き込みが
 * 入らず、番号が二度と使われない。トリガーは migrations/0001_seq_floor_triggers.sql にある
 * （drizzle-kit はトリガーを扱わないので、手で書いたマイグレーションにしている）。受信箱の
 * トリガーは、0005_user_article_removals_trigger.sql で消した記録も残す形に置き換えた
 */
export const seqFloors = sqliteTable("seq_floors", {
  tableName: text("table_name").primaryKey(),
  floor: integer("floor").notNull(),
});

/**
 * 受信箱の消した記録を、人ごとにどこまで回収したか（docs/decisions/sync.md の 3、retention.md の 5）。
 * 回収するとき、回収する記録の番号の最大まで、先にここを引き上げる。その人のカーソルの位置が
 * これより前なら、その先の消した記録が回収されているかもしれないので、最初から同期し直してもらう。
 *
 * 人ごとに持つのは、番号が受信箱の表全体で 1 つの並びだから。全員で 1 つにすると、受信箱の変わらない
 * 人のカーソルが、ほかの人の回収で古くなり、同期し直しを繰り返す
 */
export const removalHorizons = sqliteTable("removal_horizons", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  seq: integer("seq").notNull(),
});

/**
 * クライアントの設定（docs/decisions/settings.md）。ユーザー × 端末の種類ごとに、項目（名前）
 * ごとの行で持つ。値は JSON の文字列で、sendo は中身を解釈しない。
 *
 * 消すときは行を残し、消した印と新しい変更番号を付けて、値を捨てる。同じ名前でもう一度置くと、
 * 同じ行の印が外れる。印の行は 30 日たったら物理的に消す（db/settings.ts）。行が消えると、
 * トリガーが番号の下限を引き上げる（migrations/0018_client_settings_seq_floor_trigger.sql）
 */
export const clientSettings = sqliteTable(
  "client_settings",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** 端末の種類（mobile ／ desktop）。種類を足すときに表を変えずに済むよう、列は文字列にする */
    deviceType: text("device_type").notNull(),
    /** `<クライアント>.<残り>`。公式リーダーは reader. で始める */
    name: text("name").notNull(),
    /** JSON の文字列。消した印の行では null */
    value: text("value"),
    /** 名前と値のバイト数（UTF-8）。種類ごとの合計の上限に使う。消した印の行では 0 */
    size: integer("size").notNull(),
    seq: integer("seq").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("client_settings_user_id_device_type_name_idx").on(t.userId, t.deviceType, t.name),
    index("client_settings_user_id_seq_idx").on(t.userId, t.seq),
    index("client_settings_seq_idx").on(t.seq),
  ],
);

/**
 * 設定の消した印の行を、人ごとにどこまで回収したか（docs/decisions/settings.md の 3）。
 * 回収する行の番号の最大まで、先にここを引き上げる。その人のカーソルの位置がこれより前なら、
 * 最初から同期し直してもらう。人ごとに持つ理由は removal_horizons と同じ
 */
export const settingHorizons = sqliteTable("setting_horizons", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  seq: integer("seq").notNull(),
});

/**
 * 記事の閲覧の記録（docs/decisions/activity.md）。行を作ったときに受信箱にあった記事の名前を写し、
 * 記事の片付け後も期限までは表示できる。読んでいた時間を持たない行は、前の決めごとで記録したもの
 */
export const articleActivity = sqliteTable(
  "article_activity",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    articleId: text("article_id").notNull(),
    articleTitle: text("article_title"),
    articleUrl: text("article_url"),
    /** 行を作ったときのフィード。前の決めごとの行は null */
    feedId: text("feed_id"),
    /** 行を作ったときのフィードの名前（購読の表示名、なければ配信元の名前） */
    feedTitle: text("feed_title"),
    /** 読んでいた時間（秒）。前の決めごとの行は null */
    activeSeconds: integer("active_seconds"),
    /** どこまで読んだか（0〜100）。前の決めごとの行は null */
    depth: integer("depth"),
    /** リンクを開いた行の、リンクの種類と開いた先の URL。閲覧の行は null */
    linkKind: text("link_kind", { enum: ["original", "body"] }),
    linkUrl: text("link_url"),
    occurredAt: integer("occurred_at", { mode: "timestamp_ms" }).notNull(),
    type: text("type", { enum: ["article_opened", "link_opened"] }).notNull(),
    source: text("source", { enum: ["reader"] }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.id] }),
    index("article_activity_user_time_idx").on(t.userId, t.occurredAt, t.id),
    index("article_activity_time_idx").on(t.occurredAt),
  ],
);

/** URL で保存したページ。解除するとメタデータは捨て、同期に必要な行だけを残す。 */
export const savedPages = sqliteTable(
  "saved_pages",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    url: text("url"),
    title: text("title"),
    savedAt: integer("saved_at", { mode: "timestamp_ms" }),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    seq: seq(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.id] }),
    index("saved_pages_seq_idx").on(t.seq),
    index("saved_pages_user_seq_idx").on(t.userId, t.seq, t.id),
    index("saved_pages_user_saved_at_idx")
      .on(t.userId, t.savedAt, t.id)
      .where(sql`${t.deletedAt} is null`),
    index("saved_pages_deleted_at_idx").on(t.deletedAt).where(sql`${t.deletedAt} is not null`),
    check(
      "saved_pages_state_check",
      sql`(${t.deletedAt} is null and ${t.url} is not null and ${t.savedAt} is not null)
        or (${t.deletedAt} is not null and ${t.url} is null and ${t.title} is null and ${t.savedAt} is null)`,
    ),
  ],
);

export const savedPageHorizons = sqliteTable("saved_page_horizons", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  seq: integer("seq").notNull(),
});

export type UserArticle = typeof userArticles.$inferSelect;
