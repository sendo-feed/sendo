import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { getArticlePdfKey } from "../db/article-pdfs";
import { isActiveTag, listArticleTagsFor } from "../db/article-tags";
import { isDiscordArticle } from "../db/articles";
import { dbNow } from "../db/clock";
import {
  type ArticleCursor,
  countUnread,
  getInboxArticle,
  listInbox,
  MAX_MARK_READ_IDS,
  type MarkReadBoundary,
  type MarkReadScope,
  markArticlesRead,
  setArticleState,
} from "../db/inbox";
import { imageSigner } from "../db/secrets";
import { listSubscriptions } from "../db/subscriptions";
import { loadPageContent } from "../fetcher/page-content";
import { createResponseSlots, guardResponseBody, type ResponseSlots } from "../lib/response-slots";
import { sanitizeHtmlWithImages } from "../lib/sanitize-html";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import type { AuthVariables } from "./auth";
import { defaultHook } from "./hook";
import {
  ArticleSchema,
  ArticleTagSchema,
  ErrorSchema,
  errorBody,
  toArticleResponse,
  toArticleTagResponse,
} from "./schemas";
import { decodeSyncCursor } from "./sync";

const ListQuerySchema = z
  .object({
    feedId: z.string().min(1).optional().openapi({ description: "このフィードの記事だけにする" }),
    folderId: z
      .string()
      .min(1)
      .optional()
      .openapi({ description: "このフォルダのフィードの記事だけにする" }),
    tagId: z.string().min(1).max(64).optional().openapi({
      description:
        "このタグが付いている（自動で付いた・手で付けた）記事だけにする。本人の有効なタグがなければ 404",
    }),
    state: z
      .enum(["all", "unread", "starred"])
      .default("all")
      .openapi({ description: "unread なら未読だけ、starred ならスター付きだけ" }),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z
      .string()
      .max(512)
      .optional()
      .openapi({ description: "前のページの nextCursor。最初のページでは付けない" }),
    since: z.iso.datetime({ offset: true }).optional().openapi({
      description: "公開日時の下限（この日時を含む）。タイムゾーン付きの ISO 8601 日時",
    }),
    until: z.iso.datetime({ offset: true }).optional().openapi({
      description: "公開日時の上限（この日時を含まない）。続きのページでも同じ期間を指定する",
    }),
  })
  .refine(
    ({ since, until }) =>
      since === undefined || until === undefined || Date.parse(since) < Date.parse(until),
    { message: "since must be before until", path: ["until"] },
  );

const listRoute = createRoute({
  method: "get",
  path: "/articles",
  summary: "記事の一覧（新しい順）",
  request: { query: ListQuerySchema },
  responses: {
    200: {
      description: "記事。続きがあれば nextCursor を付けてもう一度呼ぶ",
      content: {
        "application/json": {
          schema: z.object({
            items: z.array(
              ArticleSchema.extend({
                tags: z.array(ArticleTagSchema).openapi({
                  description:
                    "その人の記事のタグ（手で外したものも。docs/decisions/tags.md の 6）",
                }),
              }),
            ),
            nextCursor: z.string().nullable(),
            asOf: z.iso.datetime().openapi({
              description:
                "この一覧がいつ時点のものか（サーバーの DB の時計）。まとめて既読にするときは、最初のページの asOf を until に渡す。一覧に出ていなかった記事は未読のまま残る",
            }),
          }),
        },
      },
    },
    400: {
      description: "クエリが正しくない",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "tagId に本人の有効なタグがない",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const error = (description: string) => ({
  description,
  content: { "application/json": { schema: ErrorSchema } },
});

const contentRoute = createRoute({
  method: "get",
  path: "/articles/{id}/content",
  summary: "記事の本文",
  description: [
    "記事の本文（HTML）を返す。出どころは 2 つあり、source で選ぶ。",
    "- feed（既定）：フィードに入っていた本文。記事の hasContent が true のときだけ、取りにいく。",
    "- page：全文。記事のページから抜いた本文で、まだ抜いていなければ、このリクエストの中でページを取りにいって抜く（数秒かかることがある）。抜けなかったら 404（page_content_unavailable）で、1 日たつまで取りにいき直さない。Discord の投稿では、ページを取りにいかず、フィードの本文（投稿のテキストと埋め込み）を全文として返す。本文がなければ 404（page_content_unavailable）。",
    "記事の URL が PDF で、Sendo が PDF を保管した記事では、page の応答に hasPdf（true）が付く。PDF は GET /api/v1/articles/{id}/pdf で取る。PDF から文字が抜けていなければ、404 にせず、html を空の文字列にして返す。",
    "HTML は Sendo がサニタイズしてある（決めたタグと属性だけ。スクリプトやスタイルはない）。それでも外部から来たデータなので、クライアントの側でも、信頼できない HTML として扱う。",
    "本文の中の画像は、中継を通る URL（/api/v1/images?…。オリジンは付けない）に書き換えてある。リンクは絶対の URL。",
    "引用（blockquote）の data-x-post 属性は、X の投稿の引用の印で、値は投稿の ID（数字だけの文字列）。Sendo が、引用の中の投稿のリンクから付けたもので、そのリンクと同じ投稿を指す。",
    "本文は、いったん返したらあとから変わらないので、手元に置いてよい。",
  ].join("\n"),
  request: {
    params: z.object({
      id: z
        .string()
        .min(1)
        .max(64)
        .openapi({ param: { name: "id", in: "path" } }),
    }),
    query: z.object({
      source: z.enum(["feed", "page"]).default("feed").openapi({
        description:
          "本文の出どころ。feed はフィードに入っていた本文、page は全文（記事のページから抜いた本文。Discord の投稿では、フィードの本文）",
      }),
    }),
  },
  responses: {
    200: {
      description: "本文",
      content: {
        "application/json": {
          schema: z
            .object({
              html: z.string().openapi({ description: "サニタイズした HTML" }),
              source: z.enum(["feed", "page"]).openapi({
                description:
                  "求めた本文の種類（クエリの source と同じ）。feed はフィードに入っていた本文、page は全文（記事のページから抜いた本文。Discord の投稿では、フィードの本文）",
              }),
              hasPdf: z.literal(true).optional().openapi({
                description:
                  "記事の URL が PDF で、Sendo が PDF を保管してある（source が page のときだけ付く。PDF のない記事では付かない）。PDF は GET /api/v1/articles/{id}/pdf で取る",
              }),
            })
            .openapi("ArticleContent"),
        },
      },
    },
    404: {
      description:
        "記事がない（not_found）か、その記事にフィードの本文がない（no_content）か、全文が取れなかった（page_content_unavailable。ページから本文を抜けなかったか、Discord の投稿に本文がない）",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const pdfRoute = createRoute({
  method: "get",
  path: "/articles/{id}/pdf",
  summary: "記事の URL の PDF",
  description: [
    "記事の URL を取りにいって PDF が返った記事の、Sendo が保管した PDF を返す。全文（GET /api/v1/articles/{id}/content?source=page）の応答に hasPdf が付いた記事だけ、取りにいく。",
    "保管したバイト列をそのまま、いつも全体で返す（Range 要求は受けない）。中身はあとから変わらない。",
    "PDF は外部から来た信頼できないデータ。ブラウザーの PDF ビューアーで開かせず、クライアントの側で描く。",
  ].join("\n"),
  request: {
    params: z.object({
      id: z
        .string()
        .min(1)
        .max(64)
        .openapi({ param: { name: "id", in: "path" } }),
    }),
  },
  responses: {
    200: {
      description: "PDF",
      content: { "application/pdf": { schema: z.string().openapi({ format: "binary" }) } },
    },
    404: error("記事がない（not_found）か、その記事に保管した PDF がない（no_pdf）"),
    429: {
      description:
        "同時に送っている PDF の応答の数が上限（同じ利用者で 4 本、全体で 32 本）に達した（too_many_pdf_responses）。Retry-After の秒数のあとで取り直す",
      headers: z.object({
        "Retry-After": z.string().openapi({ description: "取り直すまで待つ秒数" }),
      }),
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

/**
 * PDF を配る応答の枠（決定の 29）。プロセスのメモリに持つ。Platform ごとに 1 つ（本番では 1 つ。テストでは Platform
 * を作るたびに新しくなる）
 */
const pdfResponseSlots = new WeakMap<Platform, ResponseSlots>();

function pdfSlotsOf(platform: Platform): ResponseSlots {
  let slots = pdfResponseSlots.get(platform);
  if (slots === undefined) {
    slots = createResponseSlots({
      perUser: FIXED_VALUES.pdfResponsesPerUserCount.value,
      total: FIXED_VALUES.pdfResponsesCount.value,
    });
    pdfResponseSlots.set(platform, slots);
  }
  return slots;
}

/** 上限に当たったときに、取り直すまで待たせる秒数（決定の 29 は、秒数を使う場所に置く） */
const PDF_RETRY_AFTER_SECONDS = 5;

/** PDF を配る応答を、送り始めてから送り終えるまでの期限（決定の 29） */
const PDF_RESPONSE_TIMEOUT_MS = FIXED_VALUES.pdfResponseMinutes.value * 60 * 1000;

/** PDF の応答をキャッシュしてよい期間（秒）。中身は変わらないので長めにし、本人の端末にだけ置かせる（決定の 29） */
const PDF_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

/**
 * PDF の応答に付けるヘッダー（docs/decisions/content.md の 29）。PDF は相手が作った信頼できないデータなので、
 * 同じオリジンで直接開かれても、スクリプトを動かさず、埋め込ませず、保存させる
 */
const PDF_HEADERS = {
  "content-type": "application/pdf",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "cache-control": `private, max-age=${PDF_MAX_AGE_SECONDS}, immutable`,
  "accept-ranges": "none",
};

/** 保存するときの名前（記事の ID。元の名前は使わない）。名前に使えない文字は _ にする */
function pdfFileName(articleId: string): string {
  return `${articleId.replace(/[^A-Za-z0-9_-]/g, "_")}.pdf`;
}

const updateRoute = createRoute({
  method: "patch",
  path: "/articles/{id}",
  summary: "記事の既読とスターを変える",
  description: "指定しなかったほうは変えない。すでにその状態なら、時刻は変えない。",
  request: {
    params: z.object({
      id: z
        .string()
        .min(1)
        .max(64)
        .openapi({ param: { name: "id", in: "path" } }),
    }),
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({ read: z.boolean().optional(), starred: z.boolean().optional() })
            .refine((body) => body.read !== undefined || body.starred !== undefined, {
              message: "read か starred のどちらかを指定する",
            })
            .openapi("UpdateArticleRequest"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "変えた",
      content: { "application/json": { schema: z.object({ article: ArticleSchema }) } },
    },
    400: error("本文が正しくない"),
    404: error("記事がない"),
  },
});

const MarkReadBodySchema = z
  .object({
    ids: z.array(z.string().min(1).max(64)).min(1).max(MAX_MARK_READ_IDS).optional(),
    feedId: z.string().min(1).max(64).optional(),
    folderId: z.string().min(1).max(64).optional(),
    all: z.literal(true).optional(),
    subscriptionIds: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(MAX_MARK_READ_IDS)
      .optional()
      .openapi({
        description: "操作時の有効な購読の ID。cursor と組み合わせ、他の範囲指定とは併用しない",
      }),
    until: z.iso.datetime().optional().openapi({
      description:
        "この時刻より前に受信箱に入った記事だけを既読にする。記事の一覧の最初のページの asOf を渡す。クライアントの時計の時刻は使わない（サーバーとずれていると、一覧に出ていなかった記事まで既読になる）",
    }),
    cursor: z.string().max(1024).optional().openapi({
      description:
        "同期で未読のまま手元に届いた記事だけを既読にする。hasMore が false になるまで同期した、最後の応答の cursor を渡す（ローカルファーストのクライアント向け）。途中の応答の cursor は 400（sync_incomplete）。その同期のあとに未読に戻した記事は、どの端末で戻したかによらず入らない（既読にするなら ids で送る）",
    }),
  })
  .superRefine((body, ctx) => {
    const scopes = [body.ids, body.feedId, body.folderId, body.all, body.subscriptionIds].filter(
      (v) => v !== undefined,
    );
    if (scopes.length !== 1) {
      ctx.addIssue({
        code: "custom",
        message: "ids ／ feedId ／ folderId ／ all ／ subscriptionIds のどれか 1 つを指定する",
      });
    }
    if (body.subscriptionIds !== undefined) {
      if (body.cursor === undefined || body.until !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["cursor"],
          message: "subscriptionIds には cursor を指定し、until は指定しない",
        });
      }
      return;
    }
    const boundaries = [body.until, body.cursor].filter((v) => v !== undefined);
    if (body.ids === undefined && boundaries.length !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["until"],
        message: "ids 以外では、until か cursor のどちらか 1 つが必須",
      });
    }
  })
  .openapi("MarkReadRequest");

const markReadRoute = createRoute({
  method: "post",
  path: "/articles/mark-read",
  summary: "まとめて既読にする",
  description: "記事 ID、操作時の購読 ID、フィード、フォルダ、またはすべてを指定する。",
  request: {
    body: { required: true, content: { "application/json": { schema: MarkReadBodySchema } } },
  },
  responses: {
    200: {
      description: "既読にした",
      content: {
        "application/json": {
          schema: z.object({
            updated: z.int().nonnegative().openapi({ description: "既読にした記事の数" }),
          }),
        },
      },
    },
    400: error("本文が正しくない"),
  },
});

const unreadCountsRoute = createRoute({
  method: "get",
  path: "/unread-counts",
  summary: "未読の数",
  description: "未読のないフィード ／ フォルダは含まない。",
  responses: {
    200: {
      description: "全体、フィードごと、フォルダごとの未読の数",
      content: {
        "application/json": {
          schema: z
            .object({
              total: z.int().nonnegative(),
              feeds: z.array(z.object({ feedId: z.string(), unread: z.int().positive() })),
              folders: z.array(z.object({ folderId: z.string(), unread: z.int().positive() })),
            })
            .openapi("UnreadCounts"),
        },
      },
    },
  },
});

export function articlesApi(platform: Platform) {
  const { db } = platform;
  return new OpenAPIHono<{ Variables: AuthVariables }>({ defaultHook })
    .openapi(contentRoute, async (c) => {
      const { id } = c.req.valid("param");
      const { source } = c.req.valid("query");
      const article = await getInboxArticle(db, { userId: c.get("user").id, articleId: id });
      if (!article) return c.json(errorBody("not_found", "article does not exist"), 404);
      const pageUnavailable = () =>
        c.json(errorBody("page_content_unavailable", "could not extract the article page"), 404);
      let stored: string | null;
      let hasPdf = false;
      if (source === "page" && !(await isDiscordArticle(db, id))) {
        const result = await loadPageContent(platform, platform.pageContent, id);
        if (result.status !== "ok") return pageUnavailable();
        stored = result.html;
        hasPdf = result.pdf;
      } else {
        // フィードの本文。Discord の投稿では、全文（source=page）としても返す。ページを取りにいかず、
        // 抜けなかった記録も付けない。置き場を読むのに失敗したら、そのまま 5xx にする
        // （docs/decisions/discord.md の 6）
        stored =
          article.contentKey === null ? null : await platform.content.get(article.contentKey);
        if (stored === null) {
          if (source === "page") return pageUnavailable();
          return c.json(errorBody("no_content", "article has no content"), 404);
        }
      }
      // 保存の前にサニタイズしてあるが、今の決まりをもう一度当てる。あわせて、画像を中継の URL に
      // 書き換える（docs/decisions/content.md の 2、7）。URL は保存の前に絶対にしてあるので、
      // 基準の URL は使われない
      const images = imageSigner(db);
      const html = await sanitizeHtmlWithImages(stored, "about:blank", (url) =>
        images.toRelayUrl(url),
      );
      return c.json({ html, source, ...(hasPdf && { hasPdf: true as const }) }, 200);
    })
    .openapi(pdfRoute, async (c) => {
      const { id } = c.req.valid("param");
      // 読めるのは、全文と同じく、その記事が受信箱にある人だけ（決定の 29）
      const article = await getInboxArticle(db, { userId: c.get("user").id, articleId: id });
      if (!article) return c.json(errorBody("not_found", "article does not exist"), 404);
      const key = await getArticlePdfKey(db, article.id);
      if (key === undefined) return c.json(errorBody("no_pdf", "article has no pdf"), 404);
      // 置き場のファイルを開く前に、同時に送っている応答の枠を取る。上限なら開かずに断る（決定の 29）
      const release = pdfSlotsOf(platform).acquire(c.get("user").id);
      if (release === null) {
        return c.json(
          errorBody("too_many_pdf_responses", "too many pdf responses are being sent"),
          429,
          { "retry-after": String(PDF_RETRY_AFTER_SECONDS) },
        );
      }
      // 置き場を読むのに失敗したら、枠を返してから、そのまま 5xx にする。全体をメモリに読まず、少しずつ返す
      let pdf: Awaited<ReturnType<typeof platform.content.openBytes>>;
      try {
        pdf = await platform.content.openBytes(key);
      } catch (cause) {
        release();
        throw cause;
      }
      if (pdf === null) {
        release();
        return c.json(errorBody("no_pdf", "article has no pdf"), 404);
      }
      const headers = {
        ...PDF_HEADERS,
        "content-length": String(pdf.size),
        "content-disposition": `attachment; filename="${pdfFileName(article.id)}"`,
      };
      // HEAD は本文を送らない（HTTP のサーバーは本文を読まずに捨て、取り消さない）。開いたファイルをすぐ閉じて枠を返す
      if (c.req.method === "HEAD") {
        await pdf.body.cancel().catch(() => {});
        release();
        return c.body(null, 200, headers);
      }
      // 送り終える・切断（書き始める前を含む）・送り始めてから期限での打ち切りのどれかで、ファイルを閉じて枠を返す
      const body = guardResponseBody(pdf.body, {
        release,
        timeoutMs: PDF_RESPONSE_TIMEOUT_MS,
        signal: c.req.raw.signal,
      });
      // c.body で返す（認証のミドルウェアが延ばしたセッションのクッキーも、一緒に返るように）
      return c.body(body, 200, headers);
    })
    .openapi(updateRoute, async (c) => {
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      const article = await setArticleState(db, {
        userId: c.get("user").id,
        articleId: id,
        read: body.read,
        starred: body.starred,
        now: platform.now(),
      });
      if (!article) return c.json(errorBody("not_found", "article does not exist"), 404);
      return c.json({ article: await toArticleResponse(article, imageSigner(db)) }, 200);
    })
    .openapi(markReadRoute, async (c) => {
      const body = c.req.valid("json");
      let boundary: MarkReadBoundary | undefined;
      if (body.until !== undefined) {
        boundary = { until: new Date(body.until) };
      } else if (body.cursor !== undefined) {
        const cursor = decodeSyncCursor(body.cursor);
        if (cursor === null) return c.json(errorBody("invalid_cursor", "cursor is invalid"), 400);
        // 送り切っていない位置では、既読・未読が境界より前に変わった記事でも、番号が後ろへ動いて
        // まだ届いていないことがある（docs/decisions/sync.md の 6、#25 のレビュー）
        if (!cursor.articles.done) {
          return c.json(
            errorBody("sync_incomplete", "sync until hasMore is false, then pass that cursor"),
            400,
          );
        }
        boundary = { synced: { seq: cursor.articles.seq, id: cursor.articles.id } };
      }
      if (body.subscriptionIds !== undefined) {
        if (!boundary || !("synced" in boundary)) {
          return c.json(errorBody("invalid_request", "subscriptionIds requires a cursor"), 400);
        }
        const updated = await markArticlesRead(db, {
          userId: c.get("user").id,
          scope: { subscriptionIds: body.subscriptionIds, ...boundary },
          now: platform.now(),
        });
        return c.json({ updated }, 200);
      }
      const scope: MarkReadScope | undefined =
        body.ids !== undefined
          ? { ids: body.ids }
          : boundary === undefined
            ? undefined
            : body.feedId !== undefined
              ? { feedId: body.feedId, ...boundary }
              : body.folderId !== undefined
                ? { folderId: body.folderId, ...boundary }
                : { all: true, ...boundary };
      // 本文の検証（superRefine）を通っていれば、ここには来ない
      if (scope === undefined) {
        return c.json(errorBody("invalid_request", "until or cursor: required"), 400);
      }
      const updated = await markArticlesRead(db, {
        userId: c.get("user").id,
        scope,
        now: platform.now(),
      });
      return c.json({ updated }, 200);
    })
    .openapi(unreadCountsRoute, async (c) => {
      const userId = c.get("user").id;
      const [{ total, byFeed }, subscriptions] = [
        await countUnread(db, userId),
        await listSubscriptions(db, userId),
      ];
      const byFolder = new Map<string, number>();
      for (const subscription of subscriptions) {
        const unread = byFeed.get(subscription.feedId);
        if (unread === undefined || subscription.folderId === null) continue;
        byFolder.set(subscription.folderId, (byFolder.get(subscription.folderId) ?? 0) + unread);
      }
      return c.json(
        {
          total,
          feeds: [...byFeed].map(([feedId, unread]) => ({ feedId, unread })),
          folders: [...byFolder].map(([folderId, unread]) => ({ folderId, unread })),
        },
        200,
      );
    })
    .openapi(listRoute, async (c) => {
      const query = c.req.valid("query");
      const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
      if (cursor === null) return c.json(errorBody("invalid_request", "cursor: invalid"), 400);

      const userId = c.get("user").id;
      if (query.tagId !== undefined && !(await isActiveTag(db, { userId, tagId: query.tagId }))) {
        return c.json(errorBody("not_found", "tag does not exist"), 404);
      }
      // 一覧を読む前に取る。読んだあとに取ると、読んだあとに届いた記事が asOf より前になり、
      // まとめて既読で、一覧に出ていなかったのに既読になる
      const asOf = await dbNow(platform.db);
      const { items, next } = await listInbox(platform.db, {
        userId,
        feedId: query.feedId,
        folderId: query.folderId,
        tagId: query.tagId,
        state: query.state,
        limit: query.limit,
        cursor,
        since: query.since === undefined ? undefined : new Date(query.since),
        until: query.until === undefined ? undefined : new Date(query.until),
      });
      const images = imageSigner(db);
      const tagsOf = await listArticleTagsFor(db, {
        userId,
        articleIds: items.map((item) => item.id),
      });
      return c.json(
        {
          items: await Promise.all(
            items.map(async (item) => ({
              ...(await toArticleResponse(item, images)),
              tags: (tagsOf.get(item.id) ?? []).map(toArticleTagResponse),
            })),
          ),
          nextCursor: next === null ? null : encodeCursor(next),
          asOf: asOf.toISOString(),
        },
        200,
      );
    });
}

// 公開日時は 1970 年より前（負の値）もありうるので、符号は問わない
const CursorSchema = z.object({ p: z.int(), i: z.string().min(1) });

/** ページ送りの位置を、URL にそのまま載せられる文字列にする（中身に意味を持たせない） */
function encodeCursor(cursor: ArticleCursor): string {
  const json = JSON.stringify({ p: cursor.at, i: cursor.id });
  return btoa(json).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(value: string): ArticleCursor | null {
  try {
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
    const parsed = CursorSchema.safeParse(JSON.parse(atob(base64)));
    return parsed.success ? { at: parsed.data.p, id: parsed.data.i } : null;
  } catch {
    return null;
  }
}
