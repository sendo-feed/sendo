/**
 * 分野ごとのスキーマのファイル（src/db/schema-*.ts）で共通に使う列の作り方。表は置かない。
 * src/db/schema.ts は読み出し直さない（書き出す名前を増やさない）
 *
 * 人ごとのデータは、差分同期のために変更番号（seq）と消した印（deleted_at）を持つ
 * （docs/decisions/sync.md）。番号の振り方は db/seq.ts。
 */
import { integer } from "drizzle-orm/sqlite-core";

/** 変更番号の列。作ったときと変えたときに、db/seq.ts の nextSeq で振る */
export const seq = () => integer("seq").notNull();
