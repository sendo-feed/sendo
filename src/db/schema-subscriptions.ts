/**
 * 購読の表（folders、workspaces、discord_connections、feeds、subscriptions）。
 * src/db/schema.ts が読み出し直すので、ほかからは schema.ts を読む。分け方の理由は schema.ts の先頭のコメント
 */
import { sql } from "drizzle-orm";
import { blob, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { FeedRelocationCandidate } from "../fetcher/discover";
import type { FetchFeedErrorCode } from "../fetcher/fetch-feed";
import type { SitemapFileValidator } from "../fetcher/sitemap";
import { users } from "./schema-accounts";
import { seq } from "./schema-columns";

/** ユーザーのフォルダ（Feedly のカテゴリ、OPML の入れ子の outline） */
export const folders = sqliteTable(
  "folders",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    /** 消した時刻。消した印として行は残し、同期でクライアントに伝える */
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    seq: seq(),
  },
  (t) => [
    // 消した印の付いたフォルダと同じ名前は、もう一度作れる
    uniqueIndex("folders_user_id_name_idx").on(t.userId, t.name).where(sql`${t.deletedAt} is null`),
    index("folders_user_id_seq_idx").on(t.userId, t.seq),
    // 次の変更番号を振るときの「表の最大」を、全部読まずに 1 行で取る（db/seq.ts）
    index("folders_seq_idx").on(t.seq),
  ],
);

/** ユーザーが、購読の表示範囲を分けるためのワークスペース。 */
export const workspaces = sqliteTable(
  "workspaces",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    seq: seq(),
  },
  (t) => [
    uniqueIndex("workspaces_user_id_name_idx")
      .on(t.userId, t.name)
      .where(sql`${t.deletedAt} is null`),
    uniqueIndex("workspaces_user_id_default_idx")
      .on(t.userId)
      .where(sql`${t.isDefault} = 1 and ${t.deletedAt} is null`),
    index("workspaces_user_id_seq_idx").on(t.userId, t.seq),
    index("workspaces_seq_idx").on(t.seq),
  ],
);

/**
 * 取得の失敗の理由（docs/decisions/jobs.md の 10）。記事の一覧のページから作るフィードには、robots.txt で
 * 許されていない（robots_disallowed）、カードが 0 件（no_articles）、ページの作りが変わったとみて取り込みを
 * 保留した（page_layout_changed）も使う（docs/decisions/page-feed-discovery.md の 9、11）。サイトマップの方式の
 * フィードには、サイトマップが上限を超えた（sitemap_too_large）、読めない（sitemap_unreadable）も使う
 * （docs/decisions/page-feed-sitemaps.md の 4）
 */
export type FeedErrorCode =
  | FetchFeedErrorCode
  | "invalid_feed"
  | "robots_disallowed"
  | "no_articles"
  | "page_layout_changed"
  | "sitemap_too_large"
  | "sitemap_unreadable";

/** Discord OAuth で確認した、Sendo のユーザーと Discord のアカウントの結び付き */
export const discordConnections = sqliteTable("discord_connections", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  discordUserId: text("discord_user_id").notNull(),
});

/** フィード。公開フィードは共有し、Discord のフィードは接続ごとに持つ */
export const feeds = sqliteTable(
  "feeds",
  {
    id: text("id").primaryKey(),
    /**
     * 取得に使う URL。正規化してから保存する。記事の一覧のページから作るフィードでは、購読したときに入力された
     * URL の、リダイレクトをたどったあと
     */
    url: text("url").notNull(),
    /**
     * 記事の一覧のページから作るフィード（docs/decisions/page-feed-discovery.md の 1）を見分ける鍵。一覧のページの
     * URL（リダイレクトのあと）を記事の URL と同じく正規化したもの（translation/source-url.ts の
     * normalizePageFeedUrl）。全員で共有する。ふつうのフィードと Discord のフィードは null
     */
    pageKey: text("page_key"),
    discordConnectionId: text("discord_connection_id").references(() => discordConnections.id),
    /** Discord の新着取得の位置。解除後も、公開フィードと区別するため null には戻さない */
    discordCursor: text("discord_cursor"),
    title: text("title"),
    siteUrl: text("site_url"),
    /** 条件付き GET に使う。前回の応答の ETag ／ Last-Modified */
    etag: text("etag"),
    lastModified: text("last_modified"),
    /** 取得を試した時刻 */
    lastFetchedAt: integer("last_fetched_at", { mode: "timestamp_ms" }),
    /** 取得に成功した最後の試行の開始時刻（304 を含む） */
    lastSuccessfulFetchAt: integer("last_successful_fetch_at", { mode: "timestamp_ms" }),
    /** この時刻を過ぎたら、定期実行で取得のキューに積む（購読している人がいるときだけ） */
    nextFetchAt: integer("next_fetch_at", { mode: "timestamp_ms" }).notNull(),
    /** 通常の取得予定と別に覚える Discord REST の再開期限（仕事の流し方の 8） */
    discordRetryAt: integer("discord_retry_at", { mode: "timestamp_ms" }),
    /**
     * 取得の間隔（ミリ秒。docs/decisions/jobs.md の 7、11）。取得に成功するたびに、記事の出るペースか
     * 時刻の癖（枠）から決め直した、次の取得までの長さ。null なら、まだ決めていない（設定の間隔を使う）。書くのは取得の記録の UPDATE の中だけ
     * にし、索引は付けない（取得のたびに索引を書き換えないため）
     */
    fetchIntervalMs: integer("fetch_interval_ms"),
    /** 続けて失敗した回数（429 を除く）。成功したら 0 に戻す */
    errorCount: integer("error_count").notNull().default(0),
    lastError: text("last_error"),
    lastErrorCode: text("last_error_code").$type<FeedErrorCode>(),
    /** 今の失敗が続き始めた時刻。導入前の失敗は開始時刻が分からない */
    failureStartedAt: integer("failure_started_at", { mode: "timestamp_ms" }),
    /** 取得の失敗が長期化したか、HTTP 410 が返ったか（docs/decisions/jobs.md の 9） */
    fetchStalled: integer("fetch_stalled", { mode: "boolean" }).notNull().default(false),
    /** 失敗した応答から確認できた候補（docs/decisions/feed-relocation.md） */
    relocationCandidate: text("relocation_candidate", {
      mode: "json",
    }).$type<FeedRelocationCandidate>(),
    /**
     * どこまでの記事を、購読している人の受信箱に配ったか（記事の created_at）。
     * 配るのが途中で落ちても、次の取得でここから配り直せる
     */
    deliveredUntil: integer("delivered_until", { mode: "timestamp_ms" }),
    /**
     * アイコンの URL（docs/decisions/images.md の 8）。実際に取得して、画像と確かめられたものだけを置く。
     * 変わると、トリガーが購読の変更番号を進める（migrations/0016_feed_icon_trigger.sql）。
     * API では、中継を通る URL にして返す
     */
    iconUrl: text("icon_url"),
    /** アイコンを最後に探した時刻。null なら、まだ探していない */
    iconCheckedAt: integer("icon_checked_at", { mode: "timestamp_ms" }),
    /**
     * 記事の一覧のページから作るフィードの基準の集まり（docs/decisions/page-feed-discovery.md の 9）。最後に
     * 受け入れた一覧の URL を正規化したものの SHA-256 の先頭 16 バイトを、一覧の順に並べたもの（200 件まで。
     * jobs/page-layout.ts）。受け入れた回にだけ書き換える。null なら、まだ受け入れた回がない（購読して最初の取得）
     */
    pageBaseline: blob("page_baseline", { mode: "buffer" }).$type<Uint8Array>(),
    /** 保留中の集まり（形は基準の集まりと同じ）。受け入れた回に消す。null なら、保留していない */
    pagePending: blob("page_pending", { mode: "buffer" }).$type<Uint8Array>(),
    /**
     * 続けて保留した回数（page_layout_changed）。受け入れた回に 0 に戻す。サイトマップの方式のフィードも、大きく増えた
     * 回の保留の回数（docs/decisions/page-feed-sitemaps.md の 7）に使い、保留にならない成功の回に 0 に戻す。どちらの
     * 方式かはフィードの行で決まって変わらないので、同じ列を使い回す
     */
    pageHoldCount: integer("page_hold_count").notNull().default(0),
    /** 一覧を最後に受け入れた取得の開始時刻 */
    pageAcceptedAt: integer("page_accepted_at", { mode: "timestamp_ms" }),
    /**
     * サイトマップの方式のフィード（docs/decisions/page-feed-sitemaps.md の 1、3）の区切りの集まり。重なりと、ほかの
     * 区切りに含まれる長い区切りを除いて並べ替えたもの（feeds/sitemap-prefixes.ts）。page_key と組でフィードの鍵に
     * する。カードの方式のフィード、ふつうのフィード、Discord のフィードは null
     */
    sitemapPrefixes: text("sitemap_prefixes", { mode: "json" }).$type<string[]>(),
    /**
     * サイトマップの方式のフィードで、見た記録の基準ができた時刻（決定の 6）。区切りに合う URL をすべて見た記録に
     * 書けたあとで、取得の記録と同じ文で書く。null なら、まだ基準がない（購読して最初の取得）
     */
    sitemapBaselineAt: integer("sitemap_baseline_at", { mode: "timestamp_ms" }),
    /**
     * サイトマップの方式のフィードで、大きく増えた回を受け入れている途中の印（決定の 7）。受け入れる回が、見た記録を
     * 書く前に、その回の開始時刻を書く。新しい記事の候補をすべて見た記録に書けた回の取得の記録と同じ文で消す。印が
     * あれば、次の回は大きさによらず受け入れを続け、待ちの行を入れない（途中で落ちるか、保存容量で書ききれなかった
     * 回の残りを、ふつうの回として入れないため）。null なら、受け入れている途中ではない
     */
    sitemapAcceptingAt: integer("sitemap_accepting_at", { mode: "timestamp_ms" }),
    /**
     * サイトマップの方式のフィードの条件付き GET の記録（決定の 8）。前回最後まで読めた回のファイル（最初に読む目次の
     * 5 件までと、4 で数える 20 個までのファイル）の URL と、ファイルごとの ETag・Last-Modified を、読んだ順に並べた
     * もの（fetcher/sitemap.ts の toSitemapValidators。URL と値の長さに上限を置く）。その回の処理（待ちの行、見た
     * 記録、印、保留の回数）をすべて書き終えたあとで、取得の記録と同じ文で書く。保留・失敗の回と、新しい記事の候補を
     * 見た記録にしきれなかった回は書かない。null なら条件付きで要求しない（まだ記録がないか、ETag も Last-Modified
     * もないファイルがあった）。基準の印がなければ使わない
     */
    sitemapValidators: text("sitemap_validators", { mode: "json" }).$type<SitemapFileValidator[]>(),
    /**
     * サイトマップの方式のフィードの、今のサイトマップの件数（決定の 15）。最後に最後まで読めた回の、区切りに合う URL
     * の件数（重なりを除く）。条件付き GET の記録と同じ文で、同じ回にだけ書く（基準を作る回と、5〜7 で受け入れた回。
     * 全部 304 の回、保留・失敗の回、新しい記事の候補を見た記録にしきれなかった回は変えない）。見た記録の件数とは
     * 違う（見た記録は消さないので、ほかの人が購読していた間に消えた URL も残る）。null なら、まだ数えた回がない
     */
    sitemapUrlCount: integer("sitemap_url_count"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    index("feeds_next_fetch_at_idx").on(t.nextFetchAt),
    uniqueIndex("feeds_public_url_idx")
      .on(t.url)
      .where(sql`${t.discordCursor} is null and ${t.pageKey} is null`),
    uniqueIndex("feeds_page_key_idx")
      .on(t.pageKey)
      .where(sql`${t.pageKey} is not null and ${t.sitemapPrefixes} is null`),
    // サイトマップの方式のフィードは、一覧のページの鍵と区切りの集まりの組で 1 つ（page-feed-sitemaps.md の 1）
    uniqueIndex("feeds_sitemap_key_idx")
      .on(t.pageKey, t.sitemapPrefixes)
      .where(sql`${t.sitemapPrefixes} is not null`),
    uniqueIndex("feeds_discord_connection_url_idx").on(t.discordConnectionId, t.url),
    index("feeds_discord_url_idx").on(t.url, t.id).where(sql`${t.discordConnectionId} is not null`),
  ],
);

/** ユーザーの購読。フィードは共有で、どのフォルダに入れるかは人ごと */
export const subscriptions = sqliteTable(
  "subscriptions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    feedId: text("feed_id")
      .notNull()
      .references(() => feeds.id, { onDelete: "cascade" }),
    /** 入っているフォルダ。フォルダを消すときは、先にこの列を null に戻す */
    folderId: text("folder_id").references(() => folders.id),
    workspaceId: text("workspace_id").references(() => workspaces.id),
    displayName: text("display_name"),
    /** 自動のタグを付けるか（docs/decisions/auto-tagging.md の 9）。既定は付ける */
    autoTagging: integer("auto_tagging", { mode: "boolean" }).notNull().default(true),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    /**
     * 購読を始めたときに、すでに取り込んであった最近の記事を受信箱に入れ終えた時刻。
     * null なら、まだ入れていない（入れる途中で落ちても、やり直せば入る）
     */
    backfilledAt: integer("backfilled_at", { mode: "timestamp_ms" }),
    /** 購読をやめた時刻。消した印として行は残し、同期でクライアントに伝える */
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    seq: seq(),
  },
  (t) => [
    // 購読をやめたフィードは、もう一度購読できる
    uniqueIndex("subscriptions_user_id_feed_id_idx")
      .on(t.userId, t.feedId)
      .where(sql`${t.deletedAt} is null`),
    index("subscriptions_feed_id_idx").on(t.feedId),
    index("subscriptions_active_workspace_idx")
      .on(t.userId, t.workspaceId)
      .where(sql`${t.deletedAt} is null`),
    index("subscriptions_user_id_seq_idx").on(t.userId, t.seq),
    index("subscriptions_seq_idx").on(t.seq),
  ],
);

export type Folder = typeof folders.$inferSelect;
export type Workspace = typeof workspaces.$inferSelect;
export type Feed = typeof feeds.$inferSelect;
export type NewFeed = typeof feeds.$inferInsert;
export type Subscription = typeof subscriptions.$inferSelect;
