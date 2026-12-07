/**
 * 記事の表（articles から article_search_pending、content_notes まで）。共有のデータで、人ごとのデータは持たない。
 * src/db/schema.ts が読み出し直すので、ほかからは schema.ts を読む。分け方の理由は schema.ts の先頭のコメント
 */
import { sql } from "drizzle-orm";
import {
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
import { feeds } from "./schema-subscriptions";

/** フィードから取り込んだ記事。全員で共有し、取り込んだあとは変えない */
export const articles = sqliteTable(
  "articles",
  {
    id: text("id").primaryKey(),
    feedId: text("feed_id")
      .notNull()
      .references(() => feeds.id, { onDelete: "cascade" }),
    /** フィードの中で記事を見分けるキー。guid ／ id、なければリンク、それもなければ内容のハッシュ */
    guid: text("guid").notNull(),
    /** http ／ https の URL だけを保存する */
    url: text("url"),
    /** タイトルと要約はタグを除いたプレーンテキスト。表示する側でエスケープする */
    title: text("title"),
    summary: text("summary"),
    author: text("author"),
    /**
     * サムネイルのもとの URL（docs/decisions/images.md の 7）。http ／ https だけ。フィードの中から採り、
     * 取り込んだあとは変えない。API では、中継を通る URL にして返す
     */
    thumbnailUrl: text("thumbnail_url"),
    /** フィードに日付がなければ、取り込んだ時刻を入れる */
    publishedAt: integer("published_at", { mode: "timestamp_ms" }).notNull(),
    /**
     * 公開日時の時刻（時と分）まで分かるか（docs/decisions/jobs.md の 11）。フィードに時刻まで
     * 書いてあった記事と、Discord の投稿だけが true。日付だけの記事と、日付がなく取り込んだ時刻を
     * 入れた記事は false。この列を足す前に取り込んだ記事も false（あとから推し量って埋めない）。
     * 取得の時刻を決めるときに、記事の出る時刻の材料にするかを分ける
     */
    publishedTimeKnown: integer("published_time_known", { mode: "boolean" })
      .notNull()
      .default(false),
    /** 取り込んだ時刻（DB の時計）。受信箱に配る範囲を決めるのに使う */
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    /**
     * フィードに入っていた本文の、置き場での名前（docs/decisions/content.md の 3）。本文がなければ
     * null。取り込むときに決まり、あとから変えない。名前は置くたびに乱数で決め、二度使わない。
     * API には、名前ではなく、本文があるかどうかだけを出す
     */
    contentKey: text("content_key"),
    /** 直近の完全なフィードに載っているか。容量による削除で入り直すことを防ぐ */
    inCurrentFeed: integer("in_current_feed", { mode: "boolean" }).notNull().default(true),
    /** 配布を終えるまで確保する受信箱の容量。本文の有無によらず取り込みと同じ文で確保する */
    reservedInboxBytes: integer("reserved_inbox_bytes").notNull().default(0),
  },
  (t) => [
    // 本文のある記事だけを索引に入れる（片付けが、名前から記事の行があるかを引く）
    uniqueIndex("articles_content_key_idx").on(t.contentKey).where(sql`content_key is not null`),
    uniqueIndex("articles_feed_id_guid_idx").on(t.feedId, t.guid),
    index("articles_feed_id_created_at_idx").on(t.feedId, t.createdAt),
    index("articles_feed_id_published_at_idx").on(t.feedId, t.publishedAt),
    index("articles_created_at_id_idx").on(t.createdAt, t.id),
    index("articles_feed_id_current_idx").on(t.feedId, t.inCurrentFeed),
    index("articles_pending_delivery_idx")
      .on(t.feedId, t.createdAt)
      .where(sql`reserved_inbox_bytes > 0`),
  ],
);

/**
 * 記事のページから抜いた本文（docs/decisions/content.md の 10〜15）。記事ごとに 1 行。全員で
 * 共有する。記事の行は取り込んだあとは変えないので、あとから付く結果は、この表に持つ。
 *
 * - 抜けたとき：status は extracted、html にサニタイズした本文を入れる。あとから変えない
 * - 抜けなかったとき：status は failed。開いたときの抜き取りは、1 日たてば取りにいき直す
 * - 本文は置き場（ファイル）ではなく、この行に入れる（決定の 13）。記事の行が消えると、連鎖で消える
 */
export const pageContents = sqliteTable("page_contents", {
  articleId: text("article_id")
    .primaryKey()
    .references(() => articles.id, { onDelete: "cascade" }),
  status: text("status", { enum: ["extracted", "failed"] }).notNull(),
  /** サニタイズした本文の HTML。抜けたときだけ */
  html: text("html"),
  /** 最後に取りにいった時刻 */
  attemptedAt: integer("attempted_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * 記事の URL を取りにいって返った PDF の、置き場の名前（docs/decisions/content.md の 27〜30）。記事ごとに 1 行。
 * 全員で共有する。PDF は置き場（ファイル）に `pdf/` で始まる名前で置き、記事の行は変えない（同期の 7）。
 *
 * - 書き留めてから PDF を置き、そのあとでこの行を入れる（決定の 4、28）。行はあとから変えない
 * - 記事の行が消えると連鎖で消え、トリガーが削除と同じ文の中で名前を書き留める。1 日 1 回の片付けが PDF を消す
 * - 保存容量は、名前ごとの管理行（content_sizes）で数える（docs/decisions/retention.md の 2）
 */
export const articlePdfs = sqliteTable("article_pdfs", {
  articleId: text("article_id")
    .primaryKey()
    .references(() => articles.id, { onDelete: "cascade" }),
  key: text("key").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * 記事の一覧のページで見つけて、まだ記事にしていない URL の待ちの行（docs/decisions/page-feeds.md の 1）。フィードと
 * 記事を見分ける鍵（guid）の組ごとに 1 行。全員で共有する。記事にした行は消し、諦めた行は 30 日残してから 1 日 1 回の
 * 片付けが消す。フィードが消えると連鎖で消える。保存容量に数える（トリガー。docs/decisions/retention.md の 2）
 */
export const pageArticleQueue = sqliteTable(
  "page_article_queue",
  {
    id: text("id").primaryKey(),
    feedId: text("feed_id")
      .notNull()
      .references(() => feeds.id, { onDelete: "cascade" }),
    /** 記事を見分ける鍵。見つけた URL を正規化したもの（page-feed-discovery.md の 2）。記事の guid にする */
    guid: text("guid").notNull(),
    /** 見つけたままの URL。記事のページを取りにいくのに使い、記事の URL にする */
    url: text("url").notNull(),
    /** 一覧のページの見出し（500 文字まで）。なければ null */
    title: text("title"),
    /** 一覧のページの日付。なければ null */
    listedAt: integer("listed_at", { mode: "timestamp_ms" }),
    /** 見つけた時刻 */
    foundAt: integer("found_at", { mode: "timestamp_ms" }).notNull(),
    /**
     * 見つけた一覧の取得が始めに読んだ、フィードの前回の成功時刻。ベルで、購読して最初の取得で見つけた記事を
     * 見分けるのに使う（docs/decisions/notifications.md の 8）
     */
    previousSuccessAt: integer("previous_success_at", { mode: "timestamp_ms" }),
    /** 試した回数。取りにいく前に増やす（page-feeds.md の 5 の 6） */
    attempts: integer("attempts").notNull().default(0),
    /** 次に試す時刻。初めは見つけた時刻 */
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }).notNull(),
    /** 諦めた時刻。諦めていなければ null */
    givenUpAt: integer("given_up_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    uniqueIndex("page_article_queue_feed_id_guid_idx").on(t.feedId, t.guid),
    // フィードごとの仕事が、次に試す時刻の古い順に拾う。裏の区切りの拾い直しと積み残しの口も使う
    index("page_article_queue_next_attempt_at_idx")
      .on(t.nextAttemptAt, t.feedId)
      .where(sql`${t.givenUpAt} is null`),
    index("page_article_queue_feed_id_next_attempt_at_idx")
      .on(t.feedId, t.nextAttemptAt)
      .where(sql`${t.givenUpAt} is null`),
    // 1 日 1 回の片付けが、諦めてから 30 日たった行を拾う
    index("page_article_queue_given_up_at_idx")
      .on(t.givenUpAt)
      .where(sql`${t.givenUpAt} is not null`),
  ],
);

/**
 * サイトマップの方式のフィードの見た記録（docs/decisions/page-feed-sitemaps.md の 5）。フィードと、区切りに合った
 * URL を正規化したもの（記事の guid と同じ）の組ごとに 1 行。全員で共有する。消さない（購読がなくなったあとの
 * 片付けは決定の 9）。1 つのフィードの行は 5,000 行までにし、足す文の中で確かめる。保存容量に数える（トリガー。
 * URL のバイト数に 1 行 128 バイトを足す。docs/decisions/retention.md の 2）。サイトマップの方式のフィードの待ちの
 * 行を入れると、同じ文の中でトリガーが足す
 */
export const sitemapSeen = sqliteTable(
  "sitemap_seen",
  {
    feedId: text("feed_id")
      .notNull()
      .references(() => feeds.id, { onDelete: "cascade" }),
    /** 区切りに合った URL を正規化したもの（page-feed-discovery.md の 2） */
    guid: text("guid").notNull(),
  },
  (t) => [primaryKey({ columns: [t.feedId, t.guid] })],
);

/** 主言語の判定は共有の派生データ。元の記事・本文や人ごとの変更番号は変えない */
export const articleLanguages = sqliteTable(
  "article_languages",
  {
    articleId: text("article_id")
      .notNull()
      .references(() => articles.id, { onDelete: "cascade" }),
    source: text("source", { enum: ["feed", "page", "metadata"] }).notNull(),
    language: text("language").notNull(),
    status: text("status", {
      enum: ["detected", "provisional", "insufficient", "uncertain"],
    }).notNull(),
    score: real("score").notNull(),
    margin: real("margin").notNull(),
    inputHash: text("input_hash").notNull(),
    detector: text("detector").notNull(),
    pipelineRevision: integer("pipeline_revision").notNull(),
  },
  (t) => [primaryKey({ columns: [t.articleId, t.source] })],
);

export type ArticleLanguage = typeof articleLanguages.$inferSelect;

/**
 * フィードのカテゴリ（docs/decisions/article-analysis.md の 8）。取得の仕事が、記事を入れたあと、ページを
 * 抜く仕事と解析の仕事を積む前に、記事ごとに 10 個まで入れる。記事の行は変えない。position はフィードに
 * 出てきた順（0 から）。記事の行が消えると、連鎖で消える
 */
export const articleCategories = sqliteTable(
  "article_categories",
  {
    articleId: text("article_id")
      .notNull()
      .references(() => articles.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    name: text("name").notNull(),
  },
  (t) => [primaryKey({ columns: [t.articleId, t.position] })],
);

/**
 * 記事の解析の遡及の位置（docs/decisions/article-analysis.md の 2）。1 行だけ。取り込みの時刻と ID の
 * 新しい順にたどり、最後に見た記事を位置に持つ。位置が null なら先頭から。版を上げたときと、1 日 1 回の
 * 片付けのときに先頭に戻す。完了した埋め込みの版と時刻は、自動のタグ付けが使う
 */
export const articleAnalysisBackfill = sqliteTable(
  "article_analysis_backfill",
  {
    id: integer("id").primaryKey(),
    cursorCreatedAt: integer("cursor_created_at"),
    cursorId: text("cursor_id"),
    /** この遡及が対象にする候補と埋め込みの版 */
    candidateRevision: integer("candidate_revision").notNull(),
    embeddingRevision: integer("embedding_revision").notNull(),
    /** 最後までたどり終えた */
    finished: integer("finished", { mode: "boolean" }).notNull(),
    /**
     * 先頭に戻すたびに増やす番号。位置を書く文で、読んだときのままかを確かめる（先頭から始めた仕事と、
     * 途中で先頭に戻された位置は、どちらも位置が null で見分けられないため）
     */
    epoch: integer("epoch").notNull().default(0),
    /**
     * 埋め込みの版を上げたあと、その版で初めて最後までたどり終えた版と時刻（DB の時計）。行を作るときは、
     * 版に今の埋め込みの版を入れ、時刻は null にする（機能を入れたときの最初の遡及では記録しない）。記録が
     * あるかは、時刻が null でないかで見る
     */
    completedEmbeddingRevision: integer("completed_embedding_revision"),
    completedAt: integer("completed_at"),
  },
  (t) => [check("article_analysis_backfill_single", sql`${t.id} = 1`)],
);

/** 解析の状態。済み ／ 入力が空 ／ 失敗（docs/decisions/article-analysis.md の 5） */
export const ANALYSIS_STATUSES = ["done", "empty", "failed"] as const;

/**
 * 記事の解析（docs/decisions/article-analysis.md の 5）。記事ごとに 1 行。全員で共有する派生データで、
 * API と同期には出さない。記事の行が消えると、連鎖で消える。
 *
 * - 候補と埋め込みで版・状態を分け、それぞれの版を別々に比べて、古いほうの列だけを書く。同じ版は
 *   上書きしない
 * - candidate_generation は、この解析で入れた候補の行の世代。候補を読む側は、この世代の候補の行だけを使う
 * - summary_hash は、要約を NFKC にして空白をそろえた文の SHA-256。要約が空なら null（8）
 * - embedding は正規化した float32 のリトルエンディアン（7）
 */
export const articleAnalyses = sqliteTable(
  "article_analyses",
  {
    articleId: text("article_id")
      .primaryKey()
      .references(() => articles.id, { onDelete: "cascade" }),
    feedId: text("feed_id").notNull(),
    summaryHash: text("summary_hash"),
    candidateRevision: integer("candidate_revision"),
    candidateStatus: text("candidate_status", { enum: ANALYSIS_STATUSES }),
    candidateGeneration: text("candidate_generation"),
    embeddingRevision: integer("embedding_revision"),
    embeddingStatus: text("embedding_status", { enum: ANALYSIS_STATUSES }),
    embedding: blob("embedding", { mode: "buffer" }).$type<Uint8Array>(),
    /** 最後に書いた時刻。書く文の中の DB の時計で決める */
    analyzedAt: integer("analyzed_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    // 同じフィードのほかの記事に同じ要約があるかを引く（8）
    index("article_analyses_feed_id_summary_hash_idx")
      .on(t.feedId, t.summaryHash)
      .where(sql`${t.summaryHash} is not null`),
  ],
);

export type ArticleAnalysis = typeof articleAnalyses.$inferSelect;

/**
 * 記事の候補の語（docs/decisions/article-analysis.md の 5、10）。解析ごとに新しい世代の番号で、1 つの文で
 * まとめて入れる。解析の行の世代と合わない行は、どこからも読まれず、作ってから 1 日たつと 1 日 1 回の
 * 片付けが消す
 */
export const articleCandidates = sqliteTable(
  "article_candidates",
  {
    articleId: text("article_id")
      .notNull()
      .references(() => articles.id, { onDelete: "cascade" }),
    generation: text("generation").notNull(),
    /** まとめの鍵（11） */
    key: text("key").notNull(),
    /** 表記（NFKC のあと） */
    surface: text("surface").notNull(),
    source: text("source", { enum: ["category", "text"] }).notNull(),
    /** 作った時刻。書く文の中の DB の時計で決める */
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.articleId, t.generation, t.key] }),
    // 世代の合わない行の片付けで、古い行から引く
    index("article_candidates_created_at_idx").on(t.createdAt),
  ],
);

/**
 * 記事の翻訳（docs/decisions/translation.md）。記事ごとに 1 行。全員で共有する。訳すかどうかを
 * 決めたときに作り、記事の行は変えない。記事の行が消えると、連鎖で消える。
 *
 * - queued：自動の翻訳を待っている（バッチ）。untranslated：訳文がない（まだ訳していない ／ 訳せなかった）。
 *   translating：その場の翻訳の最中。translated：訳文がある。skipped：日本語と決めた（配らず、訳さない）
 * - 状態は、もとの状態を書き込みと同じ文で確かめて移す（決定の 4〜7）
 */
export const articleTranslations = sqliteTable(
  "article_translations",
  {
    articleId: text("article_id")
      .primaryKey()
      .references(() => articles.id, { onDelete: "cascade" }),
    status: text("status", {
      enum: ["queued", "translating", "translated", "untranslated", "skipped"],
    }).notNull(),
    /** 決めたときの主言語（ISO 639-1、判定できなければ und） */
    language: text("language").notNull(),
    /** 訳したタイトルと要約（プレーンテキスト）。訳文がなければ null */
    title: text("title"),
    summary: text("summary"),
    /**
     * 訳した本文（サニタイズした HTML）。本文のない記事、長すぎる本文は null
     * （docs/decisions/translation.md の 3、12）
     */
    content: text("content"),
    /** 訳した本文の出どころ。訳した本文がなければ null */
    contentSource: text("content_source", { enum: ["feed", "page"] }),
    /** 訳したモデル。訳文がなければ null */
    model: text("model"),
    translatedAt: integer("translated_at", { mode: "timestamp_ms" }),
    /** その場の翻訳を始めた時刻。translating のあいだだけ。結果を書く文で同じかを確かめる */
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    /** その場の翻訳で、やり直せる失敗が続いた回数。始めるたびに 0 に戻す */
    attempts: integer("attempts").notNull().default(0),
    decidedAt: integer("decided_at", { mode: "timestamp_ms" }).notNull(),
    /**
     * バッチで送る印（docs/decisions/translation.md の 4）。送る行を取る文で、そのバッチの印と時刻を
     * 付ける。訳文を書いたとき、待ちに戻すときに外す。差分同期では配らない
     */
    batchKey: text("batch_key"),
    batchMarkedAt: integer("batch_marked_at", { mode: "timestamp_ms" }),
    /** 送れたバッチの ID。印を付けてから送れるまでは null */
    batchId: text("batch_id"),
    /** バッチで送った本文の出どころ（結果を組み立てるときに、同じ本文で分け直す）。本文を送らなければ null */
    batchContentSource: text("batch_content_source", { enum: ["feed", "page"] }),
    /**
     * バッチで送った断片の指紋（SHA-256）。結果を組み立てるときに分け直した断片と照らし、合わなければ
     * 本文を置かない（送ってから返るまでに、分け方が変わったとき）
     */
    batchBodyHash: text("batch_body_hash"),
    /** 本文断片の補完を始めた時刻。記事ごとに 1 回にするため、バッチの印を外したあとも残す */
    batchBodyRepairStartedAt: integer("batch_body_repair_started_at", { mode: "timestamp_ms" }),
    /**
     * バッチで訳せなかった回数（docs/decisions/translation.md の 4、8）。待てば通る失敗は数えない。
     * 上限で untranslated にする
     */
    batchAttempts: integer("batch_attempts").notNull().default(0),
    /**
     * 訳し直したかどうかの印（docs/decisions/translation.md の 6）。訳し直した訳文を書く文で付け、
     * 付いた記事は訳し直さない。差分同期で配る（同じく 14）
     */
    retranslated: integer("retranslated", { mode: "boolean" }).notNull().default(false),
    /**
     * 同じ元記事を見分ける、正規化した記事の URL（docs/decisions/translation.md の 16）。行を作る
     * ときに書く。使い回さない記事（URL がない、サイトの最初のページ、16 より前に作った行）は null
     */
    urlKey: text("url_key"),
    /**
     * 訳した（写した）ときに送った本文の指紋（サニタイズした HTML の SHA-256 の 16 進）。本文を
     * 送らなかったら "none"。16 より前に訳した行と、まだ訳していない行は null（同じく 16）
     */
    bodyHash: text("body_hash"),
    /**
     * バッチで送らずに、結果を書くときに同じ元記事から写す部分（1 タイトル、2 要約、4 本文の和。
     * 同じく 16）。送る印と一緒に付け、一緒に外す
     */
    batchCopies: integer("batch_copies").notNull().default(0),
    /**
     * 訳せなかった理由（docs/decisions/translation.md の 17）。訳そうとして untranslated にしたときに
     * 書き、translated にしたときに消す。untranslated のときだけ意味を持つ。拒否された（refused）か、
     * そのほかの失敗（failed）か
     */
    failureKind: text("failure_kind", { enum: ["refused", "failed"] }),
    /** 拒否の種類（拒否の応答の stop_details.category。なければ null。同じく 17） */
    failureCategory: text("failure_category"),
    /** どこで訳せなかったか（バッチか、その場の翻訳か。同じく 17） */
    failureStage: text("failure_stage", { enum: ["batch", "on_demand"] }),
    /**
     * 訳したときの条件（docs/decisions/translation.md の 18）。訳文の代表の部分（本文、本文がなければ
     * タイトル、それもなければ要約）を作ったものの、思考量・段階・プロンプトの版。送って訳したなら
     * その呼び出しの条件、同じ元記事から写したなら写した元の行の条件。モデルは model。訳文を書く文で
     * 一緒に書き、訳せなかったときは書き換えない。18 より前に訳した行は、思考量が low でほかは null。
     * モデルと思考量は差分同期で配り、GET でも返す。段階とプロンプトの版は配らない（同じく 14、18）
     */
    effort: text("effort", { enum: ["low", "medium", "high", "xhigh", "max"] }),
    tier: text("tier", { enum: ["normal", "long", "quality"] }),
    promptVersion: integer("prompt_version"),
    /**
     * 訳文を書いた呼び出しの入力・出力のトークン数と、その呼び出しのモデル（同じく 18）。送らずにすべて
     * 写した行と、訳し直しを広げた行は 0 で、呼び出しのモデルは null
     */
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    callModel: text("call_model"),
    /**
     * タイトル・要約・本文のそれぞれを、同じ元記事から写したときの、写した元の記事の ID（同じく 16、
     * 18）。送って訳した部分は null。写した元の記事が消えても残す（外部キーにしない）
     */
    titleCopiedFrom: text("title_copied_from"),
    summaryCopiedFrom: text("summary_copied_from"),
    contentCopiedFrom: text("content_copied_from"),
    /**
     * バッチで送った条件（段階・思考量・プロンプトの版。同じく 9）。送る印を付けるときに書き、結果を
     * 書く文で上の条件に写す。送る印と一緒に外す。差分同期では配らない
     */
    batchTier: text("batch_tier", { enum: ["normal", "long"] }),
    batchEffort: text("batch_effort", { enum: ["low", "medium", "high", "xhigh", "max"] }),
    batchPromptVersion: integer("batch_prompt_version"),
  },
  (t) => [
    index("article_translations_translating_idx")
      .on(t.startedAt)
      .where(sql`status = 'translating'`),
    index("article_translations_batch_idx").on(t.batchMarkedAt).where(sql`batch_key is not null`),
    // バッチで送る行を、決めた順に取る
    index("article_translations_batch_queue_idx")
      .on(t.decidedAt, t.articleId)
      .where(sql`status = 'queued' and batch_key is null`),
    // バッチの結果を書く行を、バッチの ID で引く
    index("article_translations_batch_id_idx").on(t.batchId).where(sql`batch_id is not null`),
    // 同じ元記事の行を引く（写す元を選ぶ、バッチで待つ）
    index("article_translations_url_key_idx")
      .on(t.urlKey, t.status)
      .where(sql`url_key is not null`),
    // 訳し直しを広げる元の行を引く（定期実行が、写し損ねた行を探す）
    index("article_translations_retranslated_idx")
      .on(t.urlKey, t.bodyHash)
      .where(sql`retranslated = 1`),
  ],
);

export type ArticleTranslation = typeof articleTranslations.$inferSelect;

/** FTS5 が参照する本文の写し。整数 ID は仮想表の rowid に使う。 */
export const articleSearchDocuments = sqliteTable("article_search_documents", {
  id: integer("id").primaryKey(),
  articleId: text("article_id")
    .notNull()
    .unique()
    .references(() => articles.id, { onDelete: "cascade" }),
  revision: text("revision").notNull(),
  content: text("content").notNull(),
  bytes: integer("bytes").notNull(),
});

/** 検索索引の遡及の位置（docs/decisions/article-search.md の 3）。 */
export const articleSearchState = sqliteTable("article_search_state", {
  id: integer("id").primaryKey(),
  backfillAfter: text("backfill_after"),
  backfillDone: integer("backfill_done", { mode: "boolean" }).notNull().default(false),
});

/** 索引の新規作成・更新を待つ記事。本文を読み出せないときは、再試行を遅らせる。 */
export const articleSearchPending = sqliteTable(
  "article_search_pending",
  {
    articleId: text("article_id")
      .primaryKey()
      .references(() => articles.id, { onDelete: "cascade" }),
    retryAt: integer("retry_at").notNull().default(0),
    queuedAt: integer("queued_at").notNull().default(0),
  },
  (t) => [
    index("article_search_pending_order_idx").on(t.retryAt, sql`${t.queuedAt} desc`, t.articleId),
    // 拾う順（新しい記事の待ちは積んだ時刻の古い順、遡及の待ちは記事の ID の順）で読み、件数で止める
    // （docs/decisions/article-search.md の 3）
    index("article_search_pending_queue_idx").on(t.queuedAt, t.articleId, t.retryAt),
  ],
);

/**
 * 本文の置き場の名前の書き留め（docs/decisions/content.md の 4）。「この名前の本文は、どの記事の
 * 行にも入っていないかもしれない」という印。置き場（ファイル）と DB を 1 つの文でまとめて書けないので、
 * 行のない本文が残りうる。それを、置き場を全部見て回らずに片付けるために持つ。
 *
 * - 取り込むとき：本文を置く前に書き、記事の行に入ったら消す（db/content.ts）
 * - 記事の行が消えたとき：表に付けたトリガーが、削除と同じ文の中で書く
 *   （migrations/0020_article_content_note_trigger.sql）
 * - 1 日 1 回の片付けが、1 時間より前の書き留めを見て、どの行にも入っていない名前の本文を消す
 */
export const contentNotes = sqliteTable("content_notes", {
  key: text("key").primaryKey(),
  /**
   * 書き留めた時刻。取得のジョブが動いている間のものを片付けないために使う。索引は付けない
   * （行は片付けですぐ消えるので少なく、索引の分の書き込みのほうが高くつく）
   */
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

export type PageContent = typeof pageContents.$inferSelect;
export type PageArticleQueueRow = typeof pageArticleQueue.$inferSelect;
export type Article = typeof articles.$inferSelect;
export type NewArticle = typeof articles.$inferInsert;
