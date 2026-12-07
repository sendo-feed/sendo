/*
 * 差分同期（docs/decisions/sync.md）。人ごとの表から、カーソルより後に変わった行を返す。
 *
 * 表ごとの読み方（読み手、件数の上限、期限切れを決める horizon、include の旗）は、同期する表の宣言の一覧
 * （src/db/sync-tables.ts）にある。ここでは一覧を回すだけにし、表を名前で書かない
 * （test/db/sync-tables.test.ts が確かめる）。表によらない読み方は src/db/sync-reader.ts にある。
 */
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { FIXED_VALUES } from "../platform/config-values";
import type { Database } from ".";
import {
  INITIAL_POSITION,
  readTable,
  START_OF_CHANGES,
  type SyncHorizon,
  type SyncPosition,
  type SyncReadContext,
  type SyncTableSpec,
} from "./sync-reader";
import { type SyncItemOf, type SyncTableSpecs, syncTableSpecs } from "./sync-tables";

export { INITIAL_POSITION, START_OF_CHANGES, type SyncPosition };

/** いつも送る表の宣言 */
type AlwaysSpec = Extract<SyncTableSpecs, { include: null }>;
/** include の旗を指定したときだけ送る表の宣言 */
type IncludedSpec = Exclude<SyncTableSpecs, { include: null }>;

/** 表ごとの「どこまで送ったか」をまとめたもの。include の旗で送る表の位置は、送るときだけ持つ */
export type SyncCursor = { [S in AlwaysSpec as S["name"]]: SyncPosition } & {
  [S in IncludedSpec as S["name"]]?: SyncPosition | undefined;
};

/** カーソルより後に変わった行。include の旗で送る表は、送るときだけ持つ */
export type SyncChanges = { [S in AlwaysSpec as S["name"]]: SyncItemOf<S>[] } & {
  [S in IncludedSpec as S["name"]]?: SyncItemOf<S>[];
} & { cursor: SyncCursor; hasMore: boolean };

/**
 * 宣言の項目を、行と項目の型を問わずに扱う。項目ごとの読み手・toItem・応答の型は defineSyncTable で
 * 結んであるので、同じ項目の中で渡し合うかぎり食い違わない
 */
export function eraseSyncTableSpec(
  spec: SyncTableSpecs,
): SyncTableSpec<SQLiteTable, string, string | null, unknown, unknown> {
  return spec as unknown as SyncTableSpec<SQLiteTable, string, string | null, unknown, unknown>;
}

/** 位置を、表の名前で読み書きする */
type Positions = Record<string, SyncPosition | undefined>;

/** カーソルなしで来たとき（最初の同期の始まり） */
export const INITIAL_CURSOR = Object.fromEntries(
  syncTableSpecs
    .filter((spec) => spec.include === null)
    .map((spec) => [spec.name, INITIAL_POSITION]),
) as SyncCursor;

/** 1 回の応答で返す行の数の上限（表ごと） */
export const SYNC_LIMITS = Object.fromEntries(
  syncTableSpecs.map((spec) => [spec.name, spec.limit]),
) as { readonly [S in SyncTableSpecs as S["name"]]: number };

/** 最初の同期で送る、既読の記事の範囲（受信箱に入ってからの日数） */
export const INITIAL_SYNC_DAYS = FIXED_VALUES.initialSyncDays.value;

/**
 * 読むカーソルを決める。given は送られたカーソル（なければ null）。
 *
 * - include の旗が指定されなかった表は、位置を持たない（読まず、返すカーソルからも落とす）
 * - 指定されたが位置を持たない表は、最初から送る。既存のカーソルで、宣言に whenMissing があれば、
 *   その位置から送り、restart に挙げた表を番号0から送り直す
 */
export function resolveSyncCursor(
  given: SyncCursor | null,
  includes: (flag: string) => boolean,
): SyncCursor {
  const base: Positions = { ...(given ?? INITIAL_CURSOR) };
  const positions: Positions = { ...base };
  const restarted = new Set<string>();
  for (const spec of syncTableSpecs) {
    if (spec.include === null) continue;
    if (!includes(spec.include)) {
      positions[spec.name] = undefined;
      continue;
    }
    if (base[spec.name] !== undefined) continue;
    const whenMissing = given !== null ? eraseSyncTableSpec(spec).whenMissing : undefined;
    positions[spec.name] = whenMissing?.position ?? INITIAL_POSITION;
    for (const name of whenMissing?.restart ?? []) restarted.add(name);
  }
  for (const name of restarted) positions[name] = START_OF_CHANGES;
  return positions as SyncCursor;
}

/**
 * カーソルより後に変わった、そのユーザーの行を、同期する表ごとに返す。
 *
 * - 最初の同期では、消した印の付いた行と消した記録は送らず、記事は未読・スター・直近
 *   INITIAL_SYNC_DAYS 日に受信箱に入ったものに絞る
 * - 設定は、端末の種類で絞らない（カーソルを、種類によらないものにする）
 * - 差分では、消した印の付いた行も、受信箱から消えた記録も送る（クライアントが手元から消せるように）
 * - カーソルに位置のない表は読まない（resolveSyncCursor）
 */
export async function readChanges(
  db: Database,
  input: { userId: string; cursor: SyncCursor; now: Date },
): Promise<SyncChanges> {
  const ctx: SyncReadContext = {
    db,
    userId: input.userId,
    since: new Date(input.now.getTime() - INITIAL_SYNC_DAYS * 24 * 60 * 60 * 1000),
  };
  const cursor: Positions = input.cursor;
  const items: Record<string, unknown[]> = {};
  const next: Positions = {};
  let hasMore = false;
  for (const spec of syncTableSpecs.map(eraseSyncTableSpec)) {
    const at = cursor[spec.name];
    if (at === undefined) continue;
    const read = await readTable(spec.reader(ctx), spec.limit, at);
    items[spec.name] = read.items.map(spec.toItem);
    next[spec.name] = read.next;
    hasMore ||= read.more;
  }
  return { ...items, cursor: next, hasMore } as SyncChanges;
}

/**
 * 最初の同期の途中なら、送り終えたあと upTo から差分を取るので、upTo を位置として見る。
 * 始めたばかり（upTo を決めていない、-1）なら、消した記録は要らない
 */
const positionOf = (at: SyncPosition) => (at.upTo === null ? at.seq : at.upTo);

/**
 * カーソルの位置より後の、その人の消した記録か消した印の行が、回収されているかもしれないか
 * （docs/decisions/retention.md の 5、settings.md の 3、notifications.md の 3、tags.md の 7）。
 * そうなら、クライアントには最初から同期し直してもらう。回収する表は、宣言に horizon を持つ。
 *
 * 変更を読んだ「あと」に呼ぶ。片付けは、回収の下限を引き上げてから記録を消すので、読んだときに
 * 記録が消えていたなら、そのあとで読む下限には、必ずそれが表れている。先に呼ぶと、確かめてから
 * 読むまでの間に記録が消えたとき、気づかずに取りこぼす
 */
export async function isCursorExpired(
  db: Database,
  input: { userId: string; cursor: SyncCursor },
): Promise<boolean> {
  const cursor: Positions = input.cursor;
  for (const spec of syncTableSpecs) {
    const at = cursor[spec.name];
    const { horizon } = spec;
    if (horizon === null || at === undefined) continue;
    if (await isCollectedAfter(at, horizon.collected, () => horizon.read(db, input.userId))) {
      return true;
    }
  }
  return false;
}

/**
 * 位置より後の消した記録や消した印の行が、回収されているかもしれないか。比べ方は SyncHorizon の collected。
 *
 * beforeOrMidway では、1 つの文で消した印を付けた行は同じ番号になる（設定は、1 回のリクエストで消した項目）。
 * 差分の位置がその番号の途中かもしれず（続きのあるページの終わり）、その番号まで回収されていたら、続きの
 * 消した印の行はもうない。送り切った位置（done）なら、同じ番号の行は 1 つの文で書かれているので、すべて送ってある
 */
async function isCollectedAfter(
  at: SyncPosition,
  collected: SyncHorizon["collected"],
  readHorizon: () => Promise<number>,
): Promise<boolean> {
  const position = positionOf(at);
  if (position < 0) return false;
  const horizon = await readHorizon();
  if (position < horizon) return true;
  const midway = at.upTo === null && at.id !== null && !at.done;
  return collected === "beforeOrMidway" && midway && position === horizon;
}
