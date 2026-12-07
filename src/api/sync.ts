import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { imageSigner } from "../db/secrets";
import {
  eraseSyncTableSpec,
  INITIAL_POSITION,
  isCursorExpired,
  readChanges,
  resolveSyncCursor,
  type SyncCursor,
  type SyncPosition,
} from "../db/sync";
import { syncTableSpecs } from "../db/sync-tables";
import { jsonCursor } from "../lib/cursor";
import type { Platform } from "../platform";
import type { AuthVariables } from "./auth";
import { defaultHook } from "./hook";
import { ErrorSchema, errorBody } from "./schemas";
import { SYNC_ROUTE_DESCRIPTION } from "./sync-schemas";

/*
 * 差分同期の API（docs/decisions/sync.md）。カーソルの鍵、include の旗、応答の配列は、同期する表の宣言の
 * 一覧（src/db/sync-tables.ts）を回して作る。ここに表の名前を書かない（test/db/sync-tables.test.ts）。
 * 表ごとの応答の要素のスキーマは src/api/sync-schemas.ts にある。
 */

/** カーソルの形の版。形を変えたら上げ、古い版のカーソルには最初から同期し直させる */
const CURSOR_VERSION = 1;

const PositionSchema = z.tuple([
  z.int().nonnegative(),
  z.string().max(64).nullable(),
  z.int().min(-1).nullable(),
  z.boolean(),
]);
type PositionTuple = z.infer<typeof PositionSchema>;
/** 符号にする前のカーソル。v のほかは、宣言の cursorKey ごとの位置 */
type CursorJson = Record<string, PositionTuple | typeof CURSOR_VERSION | undefined>;

/** 宣言の項目を、行と項目の型を問わずに扱う */
const specs = syncTableSpecs.map(eraseSyncTableSpec);

// 最初の版から持つ鍵は欠けたら読めないものとし、あとから足した鍵は欠けてよい（宣言の inFirstCursor）
const CursorSchema = z.object({
  v: z.literal(CURSOR_VERSION),
  ...Object.fromEntries(
    specs.map((spec) => [
      spec.cursorKey,
      spec.inFirstCursor ? PositionSchema : PositionSchema.optional(),
    ]),
  ),
}) as unknown as z.ZodType<CursorJson>;

const toTuple = (p: SyncPosition): PositionTuple => [p.seq, p.id, p.upTo, p.done];
const fromTuple = ([seq, id, upTo, done]: PositionTuple): SyncPosition => ({
  seq,
  id,
  upTo,
  done,
});

const syncCursor = jsonCursor(CursorSchema, "base64-utf8");

/** カーソルを、URL にそのまま載せられる文字列にする（中身に意味を持たせない）。鍵は宣言の順に並べる */
export function encodeSyncCursor(cursor: SyncCursor): string {
  const positions: Record<string, SyncPosition | undefined> = cursor;
  const value: CursorJson = { v: CURSOR_VERSION };
  for (const spec of specs) {
    const at = positions[spec.name];
    if (at !== undefined) value[spec.cursorKey] = toTuple(at);
  }
  return syncCursor.encode(value);
}

/**
 * 文字列からカーソルに戻す。読めなければ null。いつも送る表で位置のないもの（あとから足した表の、
 * 足す前のカーソル）は、その表だけを最初から送る（docs/decisions/settings.md の 4）
 */
export function decodeSyncCursor(value: string): SyncCursor | null {
  const parsed = syncCursor.decode(value);
  if (parsed === null) return null;
  const positions: Record<string, SyncPosition> = {};
  for (const spec of specs) {
    const tuple = parsed[spec.cursorKey];
    if (Array.isArray(tuple)) positions[spec.name] = fromTuple(tuple);
    else if (spec.include === null) positions[spec.name] = INITIAL_POSITION;
  }
  return positions as SyncCursor;
}

/** include の旗（宣言の順。同じ旗を持つ表が続いても 1 つにする） */
const includeFlags = [
  ...new Set(specs.flatMap((spec) => (spec.include === null ? [] : [spec.include]))),
];

const syncRoute = createRoute({
  method: "get",
  path: "/sync",
  summary: "前回の同期からの差分を取る",
  description: SYNC_ROUTE_DESCRIPTION,
  request: {
    query: z.object({
      ...Object.fromEntries(
        includeFlags.map((flag) => [flag, z.enum(["true", "false"]).optional()]),
      ),
      cursor: z.string().max(1024).optional().openapi({ description: "前回の応答の cursor" }),
    }),
  },
  responses: {
    200: {
      description: "差分",
      content: {
        "application/json": {
          schema: z
            .object({
              cursor: z.string(),
              hasMore: z.boolean(),
              ...Object.fromEntries(
                specs.map((spec) => [
                  spec.response.key,
                  spec.include === null
                    ? z.array(spec.response.schema)
                    : z.array(spec.response.schema).optional(),
                ]),
              ),
              ...Object.fromEntries(
                specs.flatMap((spec) =>
                  spec.response.extra
                    ? [[spec.response.extra.key, spec.response.extra.schema]]
                    : [],
                ),
              ),
            })
            .openapi("SyncChanges"),
        },
      },
    },
    400: {
      description: "カーソルが読めないか、古すぎて消した記録を送れない（最初から同期し直す）",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

export function syncApi(platform: Platform) {
  return new OpenAPIHono<{ Variables: AuthVariables }>({ defaultHook }).openapi(
    syncRoute,
    async (c) => {
      const query: Record<string, string | undefined> = c.req.valid("query");
      const raw = query.cursor;
      const includes = (flag: string) => query[flag] === "true";
      const decoded = raw === undefined ? null : decodeSyncCursor(raw);
      if (raw !== undefined && decoded === null) {
        return c.json(errorBody("invalid_cursor", "cursor is invalid; start over without it"), 400);
      }

      const cursor = resolveSyncCursor(decoded, includes);
      const userId = c.get("user").id;
      const changes = await readChanges(platform.db, {
        userId,
        cursor,
        now: platform.now(),
      });
      // 消した記録の回収は、読んだあとで確かめる（isCursorExpired）
      if (raw !== undefined && (await isCursorExpired(platform.db, { userId, cursor }))) {
        return c.json(errorBody("invalid_cursor", "cursor is too old; start over without it"), 400);
      }
      const ctx = { images: imageSigner(platform.db), includes };
      const items = changes as unknown as Record<string, unknown[] | undefined>;
      const body: Record<string, unknown> = {
        cursor: encodeSyncCursor(changes.cursor),
        hasMore: changes.hasMore,
      };
      for (const spec of specs) {
        const list = items[spec.name];
        if (list === undefined) continue;
        body[spec.response.key] = await Promise.all(
          list.map((item) => spec.response.toResponse(item, ctx)),
        );
        if (spec.response.extra) body[spec.response.extra.key] = spec.response.extra.value;
      }
      return c.json(body as { cursor: string; hasMore: boolean }, 200);
    },
  );
}
