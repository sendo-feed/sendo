/**
 * 差分同期（docs/decisions/sync.md）の、表によらない読み方と、同期する表の宣言の型。
 *
 * 同期する表は src/db/sync-tables.ts の一覧で、defineSyncTable を使って宣言する。1 つの項目は、その表の
 * `/sync` に要るもの（カーソルの鍵、件数の上限、読み手、期限切れを決める horizon、応答の鍵とスキーマ、
 * include の旗）をすべて持つ。どれかが欠けると型で落ちる。src/db/sync.ts と src/api/sync.ts は、一覧を
 * 回して作り、表を名前で書かない（test/db/sync-tables.test.ts が確かめる）。
 *
 * このファイルは一覧を読み込まない（一覧がこのファイルを読み込むので、輪にしない）
 */
import type { z } from "@hono/zod-openapi";
import { type AnyColumn, and, eq, gt, lte, max, or, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { ImageSigner } from "../lib/image-url";
import { type Database, getRow } from ".";

/**
 * 表ごとの「どこまで送ったか」。
 *
 * - seq と id：最後に送った行。同じ文で変えた行は同じ番号になるので、番号だけだと、ページの
 *   境目でその一部を取りこぼす。ID も組にして、境目で分かれても続きから送れるようにする。
 *   id が null なら、その番号の行はすべて送り終えている
 * - upTo：最初の同期の途中なら、始めたときのその表の最大の番号。最初の同期では、この番号までの
 *   範囲内の行（消した印の付いていない行、未読・スター・直近の記事）だけを送る。ページを送る間に
 *   変わった行はこれより大きい番号になり、差分として届く。null なら差分のモード
 * - done：この位置を返したページで、この表の変更を送り切ったか（続く行がなかった）。まとめて既読の
 *   境界に使えるのは、送り切った位置だけ（docs/decisions/sync.md の 6）。送り切っていない位置では、
 *   既読・未読が境界より前に変わった記事でも、番号が後ろへ動いてまだ届いていないことがある
 */
export type SyncPosition = { seq: number; id: string | null; upTo: number | null; done: boolean };

/**
 * 最初の同期の始まりの位置。upTo は、最初のページで決める（-1 は「まだ決めていない」）。
 * 位置を持たない古いカーソルで、その表だけを最初から送るのにも使う
 */
export const INITIAL_POSITION: SyncPosition = { seq: 0, id: null, upTo: -1, done: false };

/** 既存のクライアントに所属を補うとき、変更と削除の印を番号0から読む。 */
export const START_OF_CHANGES: SyncPosition = { ...INITIAL_POSITION, upTo: null };

/** 読み手に渡すもの */
export type SyncReadContext = {
  db: Database;
  userId: string;
  /** 最初の同期で送る記事の範囲を決める今の時刻 */
  since: Date;
};

/** 1 つの表を読むのに要るもの */
export type TableReader<T> = {
  /** 最初の同期で送る行を、位置より後で upTo まで、(seq, id) の順に limit 件まで読む */
  readInitial: (at: SyncPosition, upTo: number, limit: number) => Promise<T[]>;
  /** 位置より後に変わった行（消した印・消した記録を含む）を、(seq, id) の順に limit 件まで読む */
  readDelta: (at: SyncPosition, limit: number) => Promise<T[]>;
  position: (row: T) => { seq: number; id: string };
  /** そのユーザーの行の最大の番号（消した記録と、回収した下限を含む） */
  maxSeq: () => Promise<number>;
};

/** (seq, id) が位置より後か */
export function after(seq: AnyColumn, id: AnyColumn, at: SyncPosition): SQL | undefined {
  if (at.id === null) return gt(seq, at.seq);
  return or(gt(seq, at.seq), and(eq(seq, at.seq), gt(id, at.id)));
}

/** 1 つの表だけを読む表の読み方。最初の同期では initialFilter で範囲内の行に絞る */
export function singleTable<T>(spec: {
  seq: AnyColumn;
  id: AnyColumn;
  initialFilter: SQL | undefined;
  /** 差分で送る行だけに絞る条件（なければすべて） */
  deltaFilter?: SQL | undefined;
  /** 条件に合う行を、(seq, id) の順に limit 件まで読む */
  read: (where: SQL | undefined, limit: number) => Promise<T[]>;
  position: (row: T) => { seq: number; id: string };
  maxSeq: () => Promise<number>;
}): TableReader<T> {
  return {
    readInitial: (at, upTo, limit) =>
      spec.read(and(after(spec.seq, spec.id, at), lte(spec.seq, upTo), spec.initialFilter), limit),
    readDelta: (at, limit) => spec.read(and(after(spec.seq, spec.id, at), spec.deltaFilter), limit),
    position: spec.position,
    maxSeq: spec.maxSeq,
  };
}

/** そのユーザーの行の最大の番号 */
export async function maxSeqOf(
  ctx: SyncReadContext,
  table: SQLiteTable & { seq: SQLiteColumn; userId: SQLiteColumn },
): Promise<number> {
  const row = await ctx.db
    .select({ value: max(table.seq) })
    .from(table)
    .where(eq(table.userId, ctx.userId))
    .get();
  return (row?.value as number | null | undefined) ?? 0;
}

/**
 * そのユーザーの行の最大の番号と、消した印の行を回収した下限の大きいほう。1 つの文で読む。
 * 最初の同期を、下限より前の位置で終えると、続きの差分で最初から同期し直しを求められ続ける
 * （回収した記録が、その人の最大だった場合など）
 */
export async function maxSeqWithHorizon(
  ctx: SyncReadContext,
  table: SQLiteTable & { seq: SQLiteColumn; userId: SQLiteColumn },
  horizons: SQLiteTable & { seq: SQLiteColumn; userId: SQLiteColumn },
): Promise<number> {
  const row = await getRow<{ value: number }>(
    ctx.db,
    sql`select max(
          coalesce((select max(${table.seq}) from ${table} where ${table.userId} = ${ctx.userId}), 0),
          coalesce((select ${horizons.seq} from ${horizons} where ${horizons.userId} = ${ctx.userId}), 0)
        ) as value`,
  );
  return row?.value ?? 0;
}

/**
 * 1 つの表の、位置より後の行を読む。
 *
 * 最初の同期では、始めたときの最大の番号（upTo）を最初のページで決め、その番号までの範囲内の
 * 行だけを送る。送り終えたら「その番号まですべて済んだ」位置にして、差分のモードに切り替える。
 * 始めたあとに変わった行（すでに送った行が既読になった、消した印が付いたなど）は upTo より大きい
 * 番号になるので、差分として必ず届く。
 */
export async function readTable<T>(
  reader: TableReader<T>,
  limit: number,
  at: SyncPosition,
): Promise<{ items: T[]; next: SyncPosition; more: boolean }> {
  if (at.upTo === null) {
    const rows = await reader.readDelta(at, limit + 1);
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    const more = rows.length > limit;
    return {
      items,
      next: last ? { ...reader.position(last), upTo: null, done: !more } : { ...at, done: true },
      more,
    };
  }

  const upTo = at.upTo < 0 ? await reader.maxSeq() : at.upTo;
  const rows = await reader.readInitial(at, upTo, limit + 1);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  if (rows.length > limit && last) {
    return { items, next: { ...reader.position(last), upTo, done: false }, more: true };
  }
  // 最初の同期を送り終えた。始めたあとに変わった行があれば、続けて差分を取ってもらう
  // （hasMore を false で返すと、クライアントは次に開くまでその変更を受け取らない）
  const changedSince = (await reader.maxSeq()) > upTo;
  return {
    items,
    next: { seq: upTo, id: null, upTo: null, done: !changedSince },
    more: changedSince,
  };
}

/**
 * 消した印の行や消した記録を回収したかを決める下限（horizon）と、その比べ方。
 *
 * - before：位置が下限より前なら回収されている。1 つの番号に 1 つの記録しかない表（受信箱の消した記録、
 *   保存の解除）に使う
 * - beforeOrMidway：before に加えて、差分の位置がその番号の途中（続きのあるページの終わり）で、その番号
 *   まで回収されていても、回収されている。1 つの文で消した印を付けた行が同じ番号になる表（設定、ベル、
 *   タグ、記事のタグ）に使う。送り切った位置（done）なら、同じ番号の行は 1 つの文で書かれているので、
 *   すべて送ってある
 */
export type SyncHorizon = {
  read: (db: Database, userId: string) => Promise<number>;
  collected: "before" | "beforeOrMidway";
};

/** 応答を作るときに渡すもの */
export type SyncResponseContext = {
  images: ImageSigner;
  /** その include の旗が指定されたか */
  includes: (flag: string) => boolean;
};

/** 同期する表の 1 つの宣言。src/db/sync-tables.ts の一覧に並べる */
export type SyncTableSpec<
  Table extends SQLiteTable = SQLiteTable,
  Name extends string = string,
  Include extends string | null = string | null,
  Row = unknown,
  Item = unknown,
> = {
  /** nextSeq で番号を振る表（src/db/seq.ts の SeqTable） */
  table: Table;
  /** カーソル（SyncCursor）と変更（SyncChanges）の中での名前 */
  name: Name;
  /** 符号にしたカーソルの中での 1 文字の鍵。変えると、手元に残ったカーソルが読めなくなる */
  cursorKey: string;
  /**
   * 最初の版のカーソルから鍵を持っていたか。持っていた表は、鍵のないカーソルを読めないものとする。
   * あとから足した表は、鍵のないカーソルでは、その表だけを最初から送る
   */
  inFirstCursor: boolean;
  /** 1 回の応答で返す行の数の上限 */
  limit: number;
  /** 送るのに要る include の旗（`includeTags` など）。null ならいつも送る */
  include: Include;
  /**
   * 位置を持たない既存のカーソルで、この表を送り始めるときの扱い。なければ INITIAL_POSITION から送る。
   * restart に挙げた表は、変更と削除の印を番号0から送り直す（docs/decisions/workspaces.md の 6）
   */
  whenMissing?: { position: SyncPosition; restart: readonly string[] };
  /** その人の行を読む */
  reader: (ctx: SyncReadContext) => TableReader<Row>;
  /** 読んだ行を、変更の 1 項目にする */
  toItem: (row: Row) => Item;
  /** 消した印の行や消した記録を回収する表の下限。回収しない表は null */
  horizon: SyncHorizon | null;
  /** 応答の配列の鍵と要素のスキーマ */
  response: {
    key: string;
    schema: z.ZodType;
    toResponse: (item: Item, ctx: SyncResponseContext) => unknown;
    /** 配列を返すときに、あわせて応答に付ける項目 */
    extra?: { key: string; schema: z.ZodType; value: unknown };
  };
};

/** 同期する表を 1 つ宣言する。読み手と変更の項目と応答の型を結ぶ */
export function defineSyncTable<
  const Table extends SQLiteTable,
  const Name extends string,
  const Include extends string | null,
  Row,
  Item,
>(
  spec: SyncTableSpec<Table, Name, Include, Row, Item>,
): SyncTableSpec<Table, Name, Include, Row, Item> {
  return spec;
}
