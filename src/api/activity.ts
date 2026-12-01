import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  ACTIVITY_BATCH_LIMIT,
  ACTIVITY_RETENTION_MS,
  type ArticleView,
  type LinkOpen,
  recordArticleViews,
  recordLinkOpens,
} from "../db/activity";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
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

/** 元の記事と本文のリンクを開いたこと（docs/decisions/activity.md の 5） */
const LinkOpenedEventSchema = z
  .object({
    id: z.uuid().openapi({ description: "イベント ID。同じイベント ID がもうあれば何もしない" }),
    type: z.literal("link_opened"),
    articleId: z.string().min(1).max(64),
    openedAt: z.iso.datetime({ offset: true }).openapi({ description: "開いた時刻" }),
    kind: z.enum(["original", "body"]).openapi({
      description: "元の記事を開く操作は original、本文の中のリンクは body",
    }),
    url: z
      .url({ protocol: /^https?$/ })
      .max(FIXED_VALUES.activityLinkUrlChars.value)
      .openapi({
        description: "開いた先の URL（http ／ https。整えた形で 2,048 文字まで）",
      }),
  })
  .openapi("LinkOpenedEvent");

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
const ActivityEventSchema = z.union([
  ArticleViewEventSchema,
  LinkOpenedEventSchema,
  LegacyArticleOpenEventSchema,
]);

/**
 * リクエストでは項目を確かめず、ハンドラーで 1 つずつ確かめる。形・値の範囲が合わない項目と、
 * 知らない種類の項目は、その項目だけを捨てる。1 件のために、まとめて送った残りを失わないため
 * （reader は 400 を受けた操作を捨てる。docs/decisions/activity.md の 6）。OpenAPI には、
 * 項目の形を出す
 */
const ActivityEventInputSchema = z.unknown().openapi({
  anyOf: [
    { $ref: "#/components/schemas/ArticleViewEvent" },
    { $ref: "#/components/schemas/LinkOpenedEvent" },
    { $ref: "#/components/schemas/LegacyArticleOpenEvent" },
  ],
});

const route = createRoute({
  method: "post",
  path: "/activity",
  summary: "reader での記事の閲覧と、リンクを開いたことを記録する",
  description:
    "同じ閲覧は同じイベント ID で送り直し、読んでいた時間とどこまで読んだかを、それぞれ大きいほうに更新する。読んでいた時間が短い閲覧は記録しない。リンクを開いたことは、閲覧の長さによらず記録し、同じイベント ID がもうあれば何もしない。形の合わない項目は、その項目だけを記録しない。応答は、作った行と値を大きくした行の数。",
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
  app.openAPIRegistry.register("LinkOpenedEvent", LinkOpenedEventSchema);
  app.openAPIRegistry.register("LegacyArticleOpenEvent", LegacyArticleOpenEventSchema);
  return app.openapi(route, async (c) => {
    const now = platform.now();
    const earliest = now.getTime() - ACTIVITY_RETENTION_MS;
    const latest = now.getTime() + FIXED_VALUES.activityFutureOffsetMinutes.value * 60 * 1000;
    const inWindow = (time: string) => {
      const at = Date.parse(time);
      return at >= earliest && at <= latest;
    };
    const views: ArticleView[] = [];
    const links: LinkOpen[] = [];
    // 時刻を含めて確かめを通った項目の中で、同じイベント ID の項目は、最初の項目の種類だけを残す。リンクは最初の項目だけを使い、閲覧は
    // 記録する側で値ごとに大きいほうにまとめる（docs/decisions/activity.md の 3）
    const firstTypes = new Map<string, "article_opened" | "link_opened">();
    for (const item of c.req.valid("json").events) {
      const parsed = ActivityEventSchema.safeParse(item);
      if (!parsed.success) continue;
      const event = parsed.data;
      if (!("type" in event)) continue;
      if (!inWindow(event.type === "article_opened" ? event.startedAt : event.openedAt)) continue;
      const id = event.id.toLowerCase();
      const firstType = firstTypes.get(id);
      if (firstType !== undefined && (firstType !== event.type || event.type === "link_opened")) {
        continue;
      }
      if (event.type === "article_opened") {
        firstTypes.set(id, event.type);
        views.push({
          id,
          articleId: event.articleId,
          startedAt: new Date(event.startedAt),
          activeSeconds: event.activeSeconds,
          depth: event.depth,
        });
      } else {
        // URL は整えた形で数えて置く（整え方と長さの数え方は、あとで読むページと同じ。日本語などは
        // % の形になる）
        const url = new URL(event.url).href;
        if (url.length > FIXED_VALUES.activityLinkUrlChars.value) continue;
        firstTypes.set(id, event.type);
        links.push({
          id,
          articleId: event.articleId,
          openedAt: new Date(event.openedAt),
          kind: event.kind,
          url,
        });
      }
    }
    const userId = c.get("user").id;
    const recorded =
      (await recordArticleViews(platform.db, {
        userId,
        now,
        events: views,
        minViewSeconds: platform.configValues.activityMinViewSeconds,
      })) + (await recordLinkOpens(platform.db, { userId, now, events: links }));
    return c.json({ recorded }, 200);
  });
}
