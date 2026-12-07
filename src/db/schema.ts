/**
 * DB のスキーマの入口。drizzle-kit（drizzle.config.ts）と、ほかのモジュール・テストは、このファイルだけを読む。
 * 表は分野ごとのファイル（src/db/schema-<分野>.ts）に置き、ここで読み出し直す。分けたファイルを、ここと
 * 分けたファイルどうしのほかから読まない。
 *
 * データは、共有のデータ（feeds、articles）と、人ごとのデータ（folders、subscriptions、user_articles など）に
 * 分かれる（docs/decisions/accounts.md）。
 *
 * 分野の境目は、今の並びのまとまりで決めた。分野どうしの参照は、アカウント ← 購読 ← 記事 ← 受信箱・ベルとタグ・
 * 保存容量 の一方向で、分けたファイルは参照する分野のファイルを直に読む。表をまたぐ参照は
 * .references(() => …) の関数の中でだけ読み、表を定義するときには読まないので、読み込みが循環しても動く
 * （schema-storage.ts は、そのために記事とフィードを関数の中でだけ読む）。分野を足すときも、定義のときに
 * ほかの分野の列を読まない
 */

// アカウントと認可：users、identities、access_tokens、sessions、OAuth の表
export * from "./schema-accounts";
// 記事：articles から article_search_pending、content_notes まで
export * from "./schema-articles";
// ベルとタグ：bells から bell_notifications まで
export * from "./schema-bells-tags";
// 受信箱と同期：user_articles から saved_page_horizons まで
export * from "./schema-inbox";
// 保存容量：content_sizes、pdf_fetch_attempts、storage_usage、feed_storage_usage
export * from "./schema-storage";
// 購読：folders、workspaces、discord_connections、feeds、subscriptions
export * from "./schema-subscriptions";
// 裏の仕事と健全性：app_secrets から health_events まで
export * from "./schema-system";
