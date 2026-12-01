import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { ACTIVITY_BATCH_LIMIT, type ArticleView, recordArticleViews } from "../db/activity";
import type { Platform } from "../platform";
import type { AuthVariables } from "./auth";
import { defaultHook } from "./hook";
import { ErrorSchema } from "./schemas";

/** 記事の閲覧（docs/decisions/activity.md の 1〜3） */
const ArticleViewEventSchema = z
  .object({
    id: z.uuid().openapi({ description: "閲覧ごとのイベント ID。同じ閲覧を送り直すときも同じ値" }),
    type: z.literal("article_opened"),
    articleId: z.string().min(1).max(64),
    startedAt: z.iso.datetime({ offset: true }).openapi({ description: "閲覧を始めた時刻" }),
    activeSeconds: z.int().nonnegative().openapi({ description: "読んでいた時間（秒）" }),
    depth: z.int().min(0).max(100).openapi({ description: "どこまで読んだか（0〜100）" }),
  })
  .openapi("ArticleViewEvent");

/** 前の版の reader が送る形。誤りにせず、記録しない（docs/decisions/activity.md の 6） */
const LegacyArticleOpenEventSchema = z
  .object({
    id: z.uuid(),
    articleId: z.string().min(1).max(64),
    occurredAt: z.iso.datetime({ offset: true }),
  })
  .openapi("LegacyArticleOpenEvent", {
    description:
      "前の版の reader が送る形。誤りにせず受けるが、記録しない。新しいクライアントは送らない",
  });

/** 1 つの項目。種類ごとに足していく */
const ActivityEventSchema = z.union([ArticleViewEventSchema, LegacyArticleOpenEventSchema]);

/**
 * リクエストでは項目を確かめず、ハンドラーで 1 つずつ確かめる。形・値の範囲が合わない項目と、
 * 知らない種類の項目は、その項目だけを捨てる。1 件のために、まとめて送った残りを失わないため
 * （reader は 400 を受けた操作を捨てる。docs/decisions/activity.md の 6）。OpenAPI には、
 * 項目の形を出す
 */
const ActivityEventInputSchema = z.unknown().openapi({
  anyOf: [
    { $ref: "#/components/schemas/ArticleViewEvent" },
    { $ref: "#/components/schemas/LegacyArticleOpenEvent" },
  ],
});

const route = createRoute({
  method: "post",
  path: "/activity",
  summary: "reader での記事の閲覧を記録する",
  description:
    "同じ閲覧は同じイベント ID で送り直し、読んでいた時間とどこまで読んだかを、それぞれ大きいほうに更新する。読んでいた時間が短い閲覧は記録しない。形の合わない項目は、その項目だけを記録しない。応答は、作った行と値を大きくした行の数。",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({
            events: z.array(ActivityEventInputSchema).min(1).max(ACTIVITY_BATCH_LIMIT),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "作った行と値を大きくした行の数",
      content: { "application/json": { schema: z.object({ recorded: z.int().nonnegative() }) } },
    },
    400: {
      description: "events が 1〜50 件の項目の並びになっていない",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

export function activityApi(platform: Platform) {
  const app = new OpenAPIHono<{ Variables: AuthVariables }>({ defaultHook });
  app.openAPIRegistry.register("ArticleViewEvent", ArticleViewEventSchema);
  app.openAPIRegistry.register("LegacyArticleOpenEvent", LegacyArticleOpenEventSchema);
  return app.openapi(route, async (c) => {
    const views: ArticleView[] = [];
    for (const item of c.req.valid("json").events) {
      const parsed = ActivityEventSchema.safeParse(item);
      if (!parsed.success) continue;
      const event = parsed.data;
      if (!("type" in event)) continue;
      views.push({
        id: event.id.toLowerCase(),
        articleId: event.articleId,
        startedAt: new Date(event.startedAt),
        activeSeconds: event.activeSeconds,
        depth: event.depth,
      });
    }
    const recorded = await recordArticleViews(platform.db, {
      userId: c.get("user").id,
      now: platform.now(),
      events: views,
      minViewSeconds: platform.configValues.activityMinViewSeconds,
    });
    return c.json({ recorded }, 200);
  });
}
