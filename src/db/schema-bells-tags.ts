/**
 * ベルとタグの表（bells から bell_notifications まで。docs/decisions/notifications.md、docs/decisions/tags.md）。
 * src/db/schema.ts が読み出し直すので、ほかからは schema.ts を読む。分け方の理由は schema.ts の先頭のコメント
 */
import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  blob,
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { sessions, users } from "./schema-accounts";
import { articles } from "./schema-articles";
import { seq } from "./schema-columns";
import { subscriptions } from "./schema-subscriptions";

/** null を空文字にそろえる式（coalesce(列, '') と同じ）。カンマを含まない形で書く */
const orEmpty = (column: AnySQLiteColumn) =>
  sql`(case when ${column} is null then '' else ${column} end)`;

/**
 * 通知のベル（docs/decisions/notifications.md の 1〜7）。購読と言葉の組で表す。購読だけ、言葉だけ、
 * 購読 AND 言葉の 3 つの種類は、2 つの列の有無で決まる。購読も言葉もない行は作らない。
 *
 * 外すと、行は残して消した印と新しい変更番号を付ける。付け直すと新しい行を作る。購読に消した印が
 * 付くと、トリガーが同じ文の中でその購読のベルにも印と番号を付ける。印の行は 30 日たったら
 * 物理的に消し、トリガーが人ごとの回収の下限を記録する（migrations/0071_bells-triggers.sql）
 */
export const bells = sqliteTable(
  "bells",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** 鳴らす購読。言葉だけのベルは null */
    subscriptionId: text("subscription_id").references(() => subscriptions.id, {
      onDelete: "cascade",
    }),
    /**
     * 当てる言葉。NFKC にして区切った言葉を、半角の空白 1 つでつないだもの（大文字と小文字は
     * 入れたまま）。言葉のないベルは null
     */
    words: text("words"),
    /**
     * 照合用の言葉。words の言葉を小文字にし、コードポイントの順に並べてつないだもの。言葉の並びに
     * よらず同じになる。言葉のないベルは null
     */
    matchKey: text("match_key"),
    /** 作った時刻。書く文の中の DB の時計（db/clock.ts の DB_NOW_MS）で決める */
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    seq: seq(),
  },
  (t) => [
    // 同じ人で、購読と言葉の組が同じ有効なベルは 1 つ。付ける文はこれにぶつけて止める。SQLite の
    // 一意索引は null どうしを別の値とみなすので、空文字にそろえる。coalesce(列, '') と同じ式を
    // case で書くのは、drizzle-kit が索引の式をカンマで切ってしまい、正しい SQL を作れないため
    uniqueIndex("bells_user_id_subscription_id_match_key_idx")
      .on(t.userId, orEmpty(t.subscriptionId), orEmpty(t.matchKey))
      .where(sql`${t.deletedAt} is null`),
    // 購読をやめたときのトリガーと、外部キーの削除で使う
    index("bells_subscription_id_idx").on(t.subscriptionId),
    index("bells_user_id_seq_idx").on(t.userId, t.seq),
    index("bells_seq_idx").on(t.seq),
    index("bells_deleted_at_idx").on(t.deletedAt).where(sql`${t.deletedAt} is not null`),
  ],
);

/**
 * 人ごとのタグ（docs/decisions/tags.md の 4）。名前と説明で表す。match_key は照合用の名前（まとめの鍵と
 * 同じ作り方。docs/decisions/article-analysis.md の 11）。同じ人で照合用の名前が同じ有効なタグは 1 つ。
 * 消すときは消した印と新しい変更番号を付け、30 日たったら 1 日 1 回の片付けが消す
 */
export const tags = sqliteTable(
  "tags",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** 前後の空白を除いた名前 */
    name: text("name").notNull(),
    matchKey: text("match_key").notNull(),
    /** 前後の空白を除いた説明。なければ空文字 */
    description: text("description").notNull(),
    /** 作った時刻。書く文の中の DB の時計（db/clock.ts の DB_NOW_MS）で決める */
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    seq: seq(),
    /*
     * 自動のタグ付けのベクトル（docs/decisions/auto-tagging.md の 1、2）。API と同期には出さない。消した印が
     * 付いたら、名前と説明の埋め込みとベクトルを空にする
     */
    /** 名前と説明の埋め込みを作った入力（埋め込みの版・判定の版・「名前。説明」の文）。同じなら作り直さない */
    nameEmbeddingInput: text("name_embedding_input"),
    /** 名前と説明の埋め込み（float32 のリトルエンディアン） */
    nameEmbedding: blob("name_embedding", { mode: "buffer" }).$type<Uint8Array>(),
    /** タグのベクトル（float32 のリトルエンディアン）。名前と説明の推論が空なら null */
    vector: blob("vector", { mode: "buffer" }).$type<Uint8Array>(),
    /** ベクトルを作ったときの、その人のタグの版（tag_judging の revision） */
    vectorTagRevision: integer("vector_tag_revision"),
    vectorEmbeddingRevision: integer("vector_embedding_revision"),
    vectorJudgeRevision: integer("vector_judge_revision"),
    /** ベクトルを作り始めた時刻 */
    vectorStartedAt: integer("vector_started_at", { mode: "timestamp_ms" }),
    /** 類似度の平均と標準偏差と、求めたときの記事の数（2） */
    statsMean: real("stats_mean"),
    statsStdDev: real("stats_std_dev"),
    statsCount: integer("stats_count"),
    /**
     * ベクトルの入力のハッシュ（名前と説明、足した手で付けた記事、埋め込みの版、判定の版。手で外した記事は
     * 入れない）。同じなら、統計の求め直しのときを除いて、ベクトルと統計を作り直さない（1、2）
     */
    vectorSourceHash: text("vector_source_hash"),
    /**
     * 判定し直しの対象を決めるハッシュ（入力のハッシュに、受信箱の記事の平均（手で付けた記事を足したとき
     * だけ）と統計を加えたもの。1）
     */
    vectorHash: text("vector_hash"),
    /**
     * 判定し終えたときの値（判定し直しの対象を決めるハッシュに、付けない設定の購読の集まりを合わせたもの。1、6、9）。
     * 今の値と違うタグを判定し直す
     */
    judgedHash: text("judged_hash"),
  },
  (t) => [
    // 同じ人で照合用の名前が同じ有効なタグは 1 つ。作る文と変える文はこれにぶつけて止める
    uniqueIndex("tags_user_id_match_key_idx")
      .on(t.userId, t.matchKey)
      .where(sql`${t.deletedAt} is null`),
    index("tags_user_id_seq_idx").on(t.userId, t.seq),
    index("tags_seq_idx").on(t.seq),
    index("tags_deleted_at_idx").on(t.deletedAt).where(sql`${t.deletedAt} is not null`),
  ],
);

/**
 * 記事のタグ（docs/decisions/tags.md の 5）。タグと記事の組ごとに 1 行。見える状態は、自動で付いた
 * （auto・on）／手で付けた（manual・on）／手で外した（manual・off）の 3 つで、どれでもない組は行がないか
 * 消した印が付いている。記事の行とは外部キーで連鎖させない（消した印を 30 日残すため）。受信箱の行が消える
 * か、タグを消すと、トリガーが同じ文の中で消した印と新しい変更番号を付ける
 */
export const articleTags = sqliteTable(
  "article_tags",
  {
    id: text("id").primaryKey(),
    tagId: text("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    articleId: text("article_id").notNull(),
    kind: text("kind", { enum: ["auto", "manual"] }).notNull(),
    on: integer("on", { mode: "boolean" }).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    seq: seq(),
  },
  (t) => [
    uniqueIndex("article_tags_tag_id_article_id_idx").on(t.tagId, t.articleId),
    // 受信箱の行が消えたときのトリガーと、記事の一覧に記事のタグを付けるときに使う
    index("article_tags_user_id_article_id_idx").on(t.userId, t.articleId),
    index("article_tags_user_id_seq_idx").on(t.userId, t.seq),
    index("article_tags_seq_idx").on(t.seq),
    index("article_tags_deleted_at_idx").on(t.deletedAt).where(sql`${t.deletedAt} is not null`),
  ],
);

/** その人の記事のタグの消した印の行を、どこまで回収したか（差分同期の下限） */
export const articleTagHorizons = sqliteTable("article_tag_horizons", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  seq: integer("seq").notNull(),
});

/**
 * 却下したタグの候補（docs/decisions/tags.md の 3）。人ごとに、まとめの鍵と却下した時刻を持ち、1 人 1,000 語
 * まで。管理画面と MCP で読み書きし、差分同期には載せない（変更番号を振らない）。件数の上限があり小さいので、
 * 保存容量に含めない
 */
export const tagRejections = sqliteTable(
  "tag_rejections",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    /** 却下した時刻。書く文の中の DB の時計で決める */
    rejectedAt: integer("rejected_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.key] }),
    index("tag_rejections_user_id_rejected_at_idx").on(t.userId, t.rejectedAt),
  ],
);

/**
 * 人ごとのタグの版と、判定し直しの位置（docs/decisions/auto-tagging.md の 4、6）。版は、タグの API と手の
 * 付け外しの API で行が実際に変わったときに、表に付けたトリガーが同じ文の中で上げ、位置を先頭に戻す。
 * 一時的な管理の行なので、保存容量に含めない（8）
 */
export const tagJudging = sqliteTable("tag_judging", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull(),
  /** 版を上げた時刻（DB の時計） */
  revisedAt: integer("revised_at", { mode: "timestamp_ms" }).notNull(),
  /** 判定し直しで最後に判定した受信箱の行（受信箱に入った時刻と記事の ID）。null なら先頭から */
  cursorCreatedAt: integer("cursor_created_at", { mode: "timestamp_ms" }),
  cursorArticleId: text("cursor_article_id"),
  /** 判定し直しを終えたか */
  finished: integer("finished", { mode: "boolean" }).notNull(),
  /** 位置を最後に動かした時刻（DB の時計） */
  cursorMovedAt: integer("cursor_moved_at", { mode: "timestamp_ms" }).notNull(),
  /**
   * 統計の求め直しの印（docs/decisions/auto-tagging.md の 2、4）。定期実行が版を上げるときに付け、判定し直しは
   * 印があれば全部のタグの統計を求め直し、たどり終えたら消す
   */
  statsPending: integer("stats_pending", { mode: "boolean" }).notNull().default(false),
});

/**
 * タグと記事の類似度（docs/decisions/auto-tagging.md の 3）。正規化した値が保存の係数以上の組だけ、正規化する
 * 前の類似度を持つ。同期で配らないので、物理的に消してよい。タグに消した印が付いたらそのタグの行を、受信箱の
 * 行が消えたらそのユーザーと記事の行を、トリガーが消す。保存容量に含める（1 行 256 バイト）
 */
export const tagSimilarities = sqliteTable(
  "tag_similarities",
  {
    tagId: text("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    articleId: text("article_id").notNull(),
    similarity: real("similarity").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tagId, t.articleId] }),
    // 受信箱の行が消えたときのトリガーと、判定で記事の行を読むときに使う
    index("tag_similarities_user_id_article_id_idx").on(t.userId, t.articleId),
    // 容量の片付けの見積もりで、記事ごとに数える
    index("tag_similarities_article_id_idx").on(t.articleId),
  ],
);

/**
 * 自動のタグ付けの判定待ち（docs/decisions/auto-tagging.md の 5）。行はユーザー、記事の ID、積んだ番号。積んだ
 * 番号は二度と使わない連番で、積み直すときは行を消して入れ直す。解析の行・受信箱の行・記事のタグの行に付けた
 * トリガーが、同じ文の中で積む。受信箱の行が消えたら、トリガーが消す。保存容量に含めない（8）
 */
export const tagJudgeQueue = sqliteTable(
  "tag_judge_queue",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    articleId: text("article_id").notNull(),
  },
  (t) => [
    uniqueIndex("tag_judge_queue_user_id_article_id_idx").on(t.userId, t.articleId),
    index("tag_judge_queue_user_id_id_idx").on(t.userId, t.id),
    // 判定の仕事を積む側が、記事やフィードで行のある人を引く
    index("tag_judge_queue_article_id_idx").on(t.articleId),
  ],
);

/**
 * 起動したときに書く、今の判定の版と埋め込みの版（docs/decisions/auto-tagging.md の 4）。1 行だけ。受信箱に
 * 入った記事が今の版の埋め込みを持つかを、判定待ちのトリガーがこの行と比べる
 */
export const tagJudgingRevisions = sqliteTable("tag_judging_revisions", {
  id: integer("id").primaryKey(),
  judgeRevision: integer("judge_revision").notNull(),
  embeddingRevision: integer("embedding_revision").notNull(),
});

/** その人のタグの消した印の行を、どこまで回収したか（差分同期の下限） */
export const tagHorizons = sqliteTable("tag_horizons", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  seq: integer("seq").notNull(),
});

/**
 * ベルの消した印の行を、人ごとにどこまで回収したか。行を消すトリガーが、消した行の番号まで
 * 引き上げる。その人のカーソルの位置がこれより前なら、最初から同期し直してもらう
 */
export const bellHorizons = sqliteTable("bell_horizons", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  seq: integer("seq").notNull(),
});

/**
 * 端末の Web Push の登録（docs/decisions/web-push.md の 4）。ブラウザのセッションに結ぶ。
 *
 * 1 つのセッションに 1 つ、1 つのエンドポイントに 1 つ。登録し直して中身が変わると、新しい ID の
 * 行に置き換える（db/push-registrations.ts）。セッションの行が消えると（ログアウト、別の人のログイン）、
 * 同じ文の中でこの行も消える。エンドポイントと鍵は秘密として扱い、ログと応答に出さない
 */
export const pushRegistrations = sqliteTable(
  "push_registrations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    /** プッシュサービスの URL（toFetchableUrl で正規化した https の URL） */
    endpoint: text("endpoint").notNull(),
    /** 端末の公開鍵（P-256 の非圧縮の点 65 バイト）の base64url */
    p256dh: text("p256dh").notNull(),
    /** 認証の秘密（16 バイト）の base64url */
    auth: text("auth").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    uniqueIndex("push_registrations_session_id_idx").on(t.sessionId),
    uniqueIndex("push_registrations_endpoint_idx").on(t.endpoint),
    index("push_registrations_user_id_idx").on(t.userId),
  ],
);

/** 通知の行の状態（docs/decisions/notifications.md の 10） */
export const BELL_NOTIFICATION_STATES = ["sent", "limited", "bundled"] as const;

/**
 * ベルの通知の行（docs/decisions/notifications.md の 10〜13）。10 分の窓と 1 時間の上限を数える
 * ためだけに持ち、同期しない。1 日たった行は、1 日 1 回の片付けで消す。
 *
 * - 通知の記事の行（article_id あり）：当たった記事ごとに 1 つ。ユーザーと記事で一意（1 人 × 1 記事に
 *   1 通）
 * - 通知のまとめの行（article_id が null）：まとめた窓ごとに 1 つ。(ユーザー, ベル, 窓の始まり) で一意
 * - 状態：sent（送る）、limited（上限で送らない）、bundled（まとめに入れる。通知の記事の行だけ）。
 *   通知のまとめの行がまだない窓の bundled が、まとめ待ち
 * - 時刻は、書く文の中の DB の時計（db/clock.ts の DB_NOW_MS）で決める
 */
export const bellNotifications = sqliteTable(
  "bell_notifications",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    bellId: text("bell_id")
      .notNull()
      .references(() => bells.id, { onDelete: "cascade" }),
    /** 当たった記事。通知のまとめの行は null */
    articleId: text("article_id").references(() => articles.id, { onDelete: "cascade" }),
    /** 入った窓の始まり。窓を開いた通知の記事の行の、作った時刻 */
    windowStart: integer("window_start", { mode: "timestamp_ms" }).notNull(),
    /** 作った時刻。通知の記事の行では、当たった時刻 */
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    state: text("state", { enum: BELL_NOTIFICATION_STATES }).notNull(),
  },
  (t) => [
    // 1 人 × 1 記事に 1 つ。記事（articles）の行が消えたときの連鎖でも引く
    uniqueIndex("bell_notifications_article_id_user_id_idx").on(t.articleId, t.userId),
    // 通知のまとめの行は 1 つの窓に 1 つ
    uniqueIndex("bell_notifications_bundle_idx")
      .on(t.userId, t.bellId, t.windowStart)
      .where(sql`${t.articleId} is null`),
    // 窓と何件目かを数え、まとめの仕事が窓の行を読む。ベルの行が消えたときの連鎖でも引く
    index("bell_notifications_bell_id_window_start_idx").on(t.bellId, t.windowStart),
    // 1 時間の上限を数える
    index("bell_notifications_user_id_created_at_idx").on(t.userId, t.createdAt),
    // 1 日たった行を片付ける
    index("bell_notifications_created_at_idx").on(t.createdAt),
    check(
      "bell_notifications_state_check",
      sql`${t.state} in ('sent', 'limited', 'bundled')
        and (${t.state} <> 'bundled' or ${t.articleId} is not null)`,
    ),
  ],
);

export type Bell = typeof bells.$inferSelect;
