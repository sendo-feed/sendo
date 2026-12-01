import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { resolveSummaryQuery, summarizeActivity, summaryToJson } from "../db/activity-summary";
import type { Platform } from "../platform";
import type { AuthVariables } from "./auth";
import { defaultHook } from "./hook";
import { ErrorSchema, errorBody } from "./schemas";

const dateTime = z.iso.datetime();

/** 期間の集計の応答（docs/decisions/activity.md の 8）。MCP の summarize_activity と同じ形 */
export const ActivitySummarySchema = z
  .object({
    totals: z.object({
      views: z.int().nonnegative().openapi({ description: "閲覧の数" }),
      activeSeconds: z.int().nonnegative().openapi({ description: "読んでいた時間の合計（秒）" }),
      articles: z
        .int()
        .nonnegative()
        .openapi({ description: "読んだ記事の数（閲覧かリンクのどちらかがある記事）" }),
      linkOpens: z.int().nonnegative().openapi({ description: "リンクを開いた数" }),
    }),
    workspaces: z
      .array(z.object({ id: z.string(), name: z.string() }))
      .nullable()
      .openapi({
        description:
          "渡したワークスペースのうち本人の有効なものに当たったもの（名前の順）。絞らなかったときは null",
      }),
    articles: z
      .array(
        z.object({
          article: z.object({
            id: z.string(),
            title: z.string().nullable(),
            url: z.string().nullable(),
          }),
          feed: z.object({ id: z.string(), title: z.string().nullable() }).nullable(),
          views: z.int().nonnegative(),
          activeSeconds: z.int().nonnegative(),
          maxDepth: z.int().min(0).max(100).nullable().openapi({
            description: "どこまで読んだかの最大。リンクだけの記事は null",
          }),
          linkOpens: z.int().nonnegative(),
          firstAt: dateTime,
          lastAt: dateTime,
          starred: z
            .boolean()
            .nullable()
            .openapi({ description: "今スターが付いているか。受信箱にもうなければ null" }),
        }),
      )
      .nullable()
      .openapi({ description: "切り口が article のとき。読んでいた時間の合計の長い順" }),
    feeds: z
      .array(
        z.object({
          feed: z.object({ id: z.string(), title: z.string().nullable() }),
          views: z.int().nonnegative(),
          articles: z.int().nonnegative(),
          activeSeconds: z.int().nonnegative(),
          linkOpens: z.int().nonnegative(),
        }),
      )
      .nullable()
      .openapi({ description: "切り口が feed のとき。読んでいた時間の合計の長い順" }),
    slots: z
      .array(
        z.object({
          weekday: z.int().min(1).max(7).openapi({ description: "月曜 1〜日曜 7" }),
          hour: z.int().min(0).max(23),
          views: z.int().nonnegative(),
          activeSeconds: z.int().nonnegative(),
        }),
      )
      .nullable()
      .openapi({ description: "切り口が weekday_hour のとき。閲覧のある枠だけを曜日と時の順に" }),
    truncated: z.boolean().openapi({ description: "件数を超えた分があった（続きは取れない）" }),
  })
  .openapi("ActivitySummary");

const route = createRoute({
  method: "get",
  path: "/activity/summary",
  summary: "読書の記録を期間で集計する",
  description:
    "期間に始めた閲覧と、期間に開いたリンクを、記事ごと・フィードごと・曜日 × 時間帯で集計する。workspaceIds を渡すと、今の有効な購読がそのワークスペースに属する記録だけを数える。記事のタイトルと URL、フィードの名前は外から来たデータ。",
  request: {
    query: z.object({
      since: z.iso.datetime({ offset: true }).openapi({ description: "期間の始め（含む）" }),
      until: z.iso.datetime({ offset: true }).openapi({ description: "期間の終わり（含まない）" }),
      groupBy: z.enum(["article", "feed", "weekday_hour"]),
      limit: z.coerce.number().int().optional().openapi({
        description: "article と feed の件数（1〜100、既定 20）。weekday_hour には渡さない",
      }),
      timeZone: z
        .string()
        .max(64)
        .optional()
        .openapi({ description: "weekday_hour で分けるタイムゾーン（IANA の名前）" }),
      workspaceIds: z.string().optional().openapi({
        description:
          "絞るワークスペースの ID をカンマで区切って並べる（1〜100 個、1 つ 1〜64 文字）",
      }),
    }),
  },
  responses: {
    200: {
      description: "集計",
      content: { "application/json": { schema: ActivitySummarySchema } },
    },
    400: {
      description: "入力が正しくない",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

export function activitySummaryApi(platform: Platform) {
  return new OpenAPIHono<{ Variables: AuthVariables }>({ defaultHook }).openapi(
    route,
    async (c) => {
      const query = c.req.valid("query");
      let workspaceIds: string[] | undefined;
      if ((c.req.queries("workspaceIds")?.length ?? 0) > 1) {
        return c.json(errorBody("invalid_request", "workspaceIds must be given once"), 400);
      }
      if (query.workspaceIds !== undefined) {
        workspaceIds = query.workspaceIds.split(",");
        if (workspaceIds.some((id) => id === "")) {
          return c.json(errorBody("invalid_request", "workspaceIds has an empty id"), 400);
        }
      }
      const resolved = resolveSummaryQuery(
        { ...query, workspaceIds },
        { userId: c.get("user").id, now: platform.now() },
      );
      if ("error" in resolved) return c.json(errorBody("invalid_request", resolved.error), 400);
      const summary = await summarizeActivity(platform.db, resolved.input);
      return c.json(summaryToJson(summary), 200);
    },
  );
}
