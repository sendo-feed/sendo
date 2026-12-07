/**
 * アカウントと認可の表（users、identities、access_tokens、sessions、OAuth の表。docs/decisions/accounts.md、
 * docs/decisions/mcp.md の 3〜7）。
 * src/db/schema.ts が読み出し直すので、ほかからは schema.ts を読む。分け方の理由は schema.ts の先頭のコメント
 */
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * ユーザー。パスワードは持たない（docs/decisions/accounts.md）。
 * 外部の提供元でのログインは identities に置き、1 人が複数の提供元を持てる。
 */
export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  /** 小文字にそろえる。許可の判定、提供元のログインとの結び付け、表示に使う */
  email: text("email").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * 外部の提供元（Google、GitHub など）でのログイン。issuer と subject で見分ける。
 *
 * 初めてその提供元でログインしたとき、確認済みのメールが一致するユーザーに結び付ける。
 * 結び付けたあとは issuer と subject で見分けるので、提供元の側でメールが変わっても
 * 同じユーザーのまま。
 */
export const identities = sqliteTable(
  "identities",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    issuer: text("issuer").notNull(),
    subject: text("subject").notNull(),
    /** 最後にログインしたときに、提供元が確認済みとしたメール */
    email: text("email").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    uniqueIndex("identities_issuer_subject_idx").on(t.issuer, t.subject),
    index("identities_user_id_idx").on(t.userId),
  ],
);

/**
 * REST API と MCP のアクセストークン。中身は持たず、SHA-256 のハッシュだけを置く。
 */
export const accessTokens = sqliteTable(
  "access_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** 用途の名前（「CLI」「Claude Code」など） */
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    /** 最後に使った時刻。書き込みを減らすため、1 時間に 1 回だけ更新する */
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    /**
     * 用途（docs/decisions/mcp.md の 2）。reader は REST API 用、
     * mcp は /mcp 用。用途の違う入口では使えない
     */
    purpose: text("purpose", { enum: ["reader", "mcp"] })
      .notNull()
      .default("reader"),
    /** 範囲（空白で区切る）。mcp なら "read" か "read write"。reader は持たない（空） */
    scopes: text("scopes").notNull().default(""),
  },
  (t) => [index("access_tokens_user_id_idx").on(t.userId)],
);

/**
 * ブラウザのログインのセッション（docs/decisions/accounts.md の 6）。クッキーに入れる中身は持たず、
 * SHA-256 のハッシュだけを置く。行を消せば、そのセッションは使えなくなる（ログアウト、取り消し）。
 */
export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    /** 最後に使った時刻。書き込みを減らすため、1 時間に 1 回だけ更新する */
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }).notNull(),
    /** この時刻を過ぎたら使えない。使うたびに（last_used_at と一緒に）先へ延ばす */
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("sessions_user_id_idx").on(t.userId)],
);

/**
 * 動的登録（RFC 7591）で登録した OAuth のクライアント（docs/decisions/mcp.md の 5）。
 * 公開クライアント（秘密なし）だけ。Client ID Metadata Document のクライアント（ID が https の URL）は、
 * 情報をその URL から取るので、ここには置かない
 */
export const oauthClients = sqliteTable("oauth_clients", {
  /** client_id。Sendo が乱数で振る */
  id: text("id").primaryKey(),
  /** client_name。クライアントが名乗ったもので、確かめてはいない */
  name: text("name"),
  /** リダイレクト先。認可のリクエストでは、このどれかと完全に一致するものだけを受ける */
  redirectUris: text("redirect_uris", { mode: "json" }).$type<string[]>().notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  /**
   * 初めて許可された時刻。一度も許可されないまま 1 日たったクライアントは消す（誰でも登録できるので）。
   * 一度許可されたものは、許可を取り消したあとも残す（クライアントは同じ client_id でつなぎ直す）
   */
  authorizedAt: integer("authorized_at", { mode: "timestamp_ms" }),
});

/**
 * 利用者が OAuth のクライアントに出した許可（docs/decisions/mcp.md の 7）。許可の画面で「許可」を
 * 選ぶたびに 1 つ作る。認可コードとトークンはこれに付き、消すとまとめて使えなくなる。
 *
 * 使えなくなった許可（期限の切れていないリフレッシュトークンも、使っていない認可コードもない）は、
 * 一覧に出さず、同じ人が次に許可するときに消す（db/oauth.ts）
 */
export const oauthGrants = sqliteTable(
  "oauth_grants",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** 動的登録で振った ID か、Client ID Metadata Document の URL */
    clientId: text("client_id").notNull(),
    /** 許可したときのクライアントの名前（一覧に出す） */
    clientName: text("client_name"),
    /** 範囲（"read" か "read write"） */
    scopes: text("scopes").notNull(),
    /** トークンの宛先（RFC 8707）。https://<sendo>/mcp */
    resource: text("resource").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("oauth_grants_user_id_idx").on(t.userId)],
);

/** 認可コード。1 回だけ使える。使ったコードがもう一度来たら、許可ごと取り消す（OAuth 2.1 の 4.1.3） */
export const oauthCodes = sqliteTable(
  "oauth_codes",
  {
    /** コードのハッシュ（SHA-256 の 16 進）。中身は DB に置かない */
    codeHash: text("code_hash").primaryKey(),
    grantId: text("grant_id")
      .notNull()
      .references(() => oauthGrants.id, { onDelete: "cascade" }),
    /** 認可のリクエストの redirect_uri。トークンのリクエストでも同じものを求める */
    redirectUri: text("redirect_uri").notNull(),
    /** PKCE の code_challenge（S256） */
    codeChallenge: text("code_challenge").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    usedAt: integer("used_at", { mode: "timestamp_ms" }),
  },
  (t) => [index("oauth_codes_grant_id_idx").on(t.grantId)],
);

/**
 * OAuth で出したアクセストークン（1 時間）とリフレッシュトークン（30 日）。DB にはハッシュだけを置く。
 * リフレッシュトークンは使うたびに作り直し、作り直したものがもう一度来たら、許可ごと取り消す
 */
export const oauthTokens = sqliteTable(
  "oauth_tokens",
  {
    id: text("id").primaryKey(),
    grantId: text("grant_id")
      .notNull()
      .references(() => oauthGrants.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["access", "refresh"] }).notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    /** 範囲（"read" か "read write"） */
    scopes: text("scopes").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    /** リフレッシュトークンを使って、新しいものに作り直した時刻 */
    rotatedAt: integer("rotated_at", { mode: "timestamp_ms" }),
  },
  (t) => [index("oauth_tokens_grant_id_idx").on(t.grantId)],
);

export type User = typeof users.$inferSelect;
export type Identity = typeof identities.$inferSelect;
export type AccessToken = typeof accessTokens.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type OAuthRegisteredClient = typeof oauthClients.$inferSelect;
export type OAuthGrant = typeof oauthGrants.$inferSelect;
export type OAuthCode = typeof oauthCodes.$inferSelect;
export type OAuthToken = typeof oauthTokens.$inferSelect;
