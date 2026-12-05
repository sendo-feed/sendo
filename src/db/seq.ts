/**
 * 人ごとのデータの変更番号（docs/decisions/sync.md）。人ごとのデータの行を作る ／ 変えるときは、nextSeq で
 * 変更番号を振る。行を物理的に消すと、表に付けたトリガーが削除と同じ文の中で下限を記録する（受信箱では、同期で
 * 伝える「消した記録」も残す）。コードで記録しない。フォルダと購読は消さずに消した印（deleted_at）を付ける
 */
import { getTableName, type SQL, sql } from "drizzle-orm";
import {
  type articleTags,
  type bells,
  type clientSettings,
  type folders,
  type savedPages,
  seqFloors,
  type subscriptions,
  type tags,
  type userArticles,
  type workspaces,
} from "./schema";

/**
 * 変更番号を持つ表（docs/decisions/sync.md）。表を足したら、下限のトリガーを付け、test/db/seq-floors.test.ts に
 * 行を作る手順を足す（足さないと、そのテストが落ちる）
 */
export type SeqTable =
  | typeof folders
  | typeof subscriptions
  | typeof userArticles
  | typeof clientSettings
  | typeof savedPages
  | typeof workspaces
  | typeof bells
  | typeof tags
  | typeof articleTags;

/**
 * 次の変更番号を返す SQL の式。行を作る ／ 変える文の中で、seq の値として使う。
 *
 * 「その表の最大」と「下限」の大きいほうに 1 を足す。下限は、行が物理的に消えたときにトリガーが
 * 引き上げる（migrations/0001_seq_floor_triggers.sql。受信箱は
 * 0005_user_article_removals_trigger.sql、設定は 0018_client_settings_seq_floor_trigger.sql）。SQLite は書き込みを 1 つずつ順に処理するので、同じ文の中で
 * 振れば、番号の順が書き込みの順と一致する。同じ文で変えた行は、同じ番号になってよい。
 */
export function nextSeq(table: SeqTable): SQL<number> {
  // 表の名前はコードで決まる定数なので、変数にせず SQL に直接書く。変数にすると、複数行を
  // まとめて入れるときに 1 行ごとに変数が増え、chunked の「1 文あたりの変数の数」の計算が狂う
  const name = sql.raw(`'${getTableName(table)}'`);
  return sql<number>`(select max(
    coalesce((select max(${sql.identifier("seq")}) from ${table}), 0),
    coalesce((select ${seqFloors.floor} from ${seqFloors} where ${seqFloors.tableName} = ${name}), 0)
  ) + 1)`;
}
