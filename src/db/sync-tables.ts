/**
 * 同期する表の一覧（docs/decisions/sync.md）。変更番号（seq）を振って同期で届ける表は、ここで宣言する。
 * src/db/seq.ts の SeqTable（nextSeq に渡せる表）と、test/db/seq-floors.test.ts の表ごとの行を作る道具は、
 * この一覧から作る。表を足したら、下限のトリガーをマイグレーションで付け、テストの道具を足す（足さないと型で落ちる）。
 * seq の列を持つが同期しない表は、ここに入れず、テストの除く表に理由とともに書く（書かないとテストが落ちる）
 */
import {
  articleTags,
  bells,
  clientSettings,
  folders,
  savedPages,
  subscriptions,
  tags,
  userArticles,
  workspaces,
} from "./schema";

export const syncTables = [
  folders,
  subscriptions,
  userArticles,
  clientSettings,
  savedPages,
  workspaces,
  bells,
  tags,
  articleTags,
] as const;

/** 同期する表の 1 つ */
export type SyncTable = (typeof syncTables)[number];

/** 同期する表の名前（DB の表の名前） */
export type SyncTableName = SyncTable["_"]["name"];
