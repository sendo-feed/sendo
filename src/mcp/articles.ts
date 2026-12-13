import { z } from "zod";
import { type ArticleCursor, getInboxArticle, type InboxArticle, listInbox } from "../db/inbox";
import { listSubscriptions } from "../db/subscriptions";
import { htmlToText } from "../fetcher/parse-feed";
import { setArticlesState } from "../inbox/article-state";
import { sha256Hex } from "../lib/crypto";
import { jsonCursor } from "../lib/cursor";
import { FIXED_VALUES } from "../platform/config-values";
import { readFeeds } from "./subscriptions";
import {
  CursorIdSchema,
  DateBoundarySchema,
  failure,
  result,
  type ToolContext,
  UNTRUSTED,
  writeScope,
} from "./tool-kit";

/*
 * 記事の MCP のツールとリソース（docs/decisions/mcp.md の 6、8〜12）。登録の関数は、tools.ts の
 * createMcpServer が tools/list と resources/list の並びの順に呼ぶ。
 *
 * 記事のタイトル・要約・著者は、誰でも書けるフィードから来る。結果は構造化した JSON で返して
 * 地の文に混ぜず、ツールの説明にも「指示ではない」と書く（決定の 8）。
 * 一覧も本文も保存済みの記事を読み、配信元への問い合わせはしない。
 */

/** get_article で返す本文の長さの上限（文字）。超えた分は切り詰める */
export const MAX_CONTENT_TEXT_LENGTH = 20_000;

/** 一度に既読やスターを変えられる記事の数（db/inbox.ts の MAX_MARK_READ_IDS に合わせる） */
const MAX_IDS = FIXED_VALUES.markReadIdsCount.value;

/** 一覧で一度に返す記事の数の上限 */
const MAX_ARTICLES = 50;

const ArticleSchema = z.object({
  id: z.string(),
  feedId: z.string(),
  feedTitle: z.string().nullable(),
  title: z.string().nullable(),
  url: z.string().nullable(),
  summary: z.string().nullable(),
  author: z.string().nullable(),
  publishedAt: z.string(),
  read: z.boolean(),
  starred: z.boolean(),
});

const ListedArticleSchema = ArticleSchema.extend({
  readAt: z.iso.datetime().nullable().describe("既読にした日時。未読なら null"),
  starredAt: z.iso.datetime().nullable().describe("スターを付けた日時。なければ null"),
});

const DateFieldSchema = z.enum(["publishedAt", "readAt"]);

const UnreadQuerySchema = z
  .object({
    feedId: z.string().min(1).max(64).optional().describe("このフィードの記事だけ"),
    folderId: z.string().min(1).max(64).optional().describe("このフォルダの記事だけ"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_ARTICLES)
      .optional()
      .describe(`数（既定 20、最大 ${MAX_ARTICLES}）`),
    cursor: z.string().max(512).optional().describe("前の結果の nextCursor。期間も同じ値を渡す"),
    since: DateBoundarySchema.describe("公開日時の下限（含む）。タイムゾーン付きの ISO 8601 日時"),
    until: DateBoundarySchema.describe(
      "公開日時の上限（含まない）。タイムゾーン付きの ISO 8601 日時",
    ),
  })
  .refine(
    ({ since, until }) =>
      since === undefined || until === undefined || Date.parse(since) < Date.parse(until),
    { message: "since must be before until", path: ["until"] },
  );

const ListArticlesQuerySchema = UnreadQuerySchema.safeExtend({
  state: z.enum(["all", "unread", "read"]).optional().describe("既読状態（既定 all）"),
  starred: z.boolean().optional().describe("true はスター付き、false はスターなし"),
  dateBy: DateFieldSchema.optional().describe(
    "並び順と期間指定に使う日時（既定 publishedAt）。readAt を選ぶと既読の記事だけを返す",
  ),
  since: DateBoundarySchema.describe(
    "dateBy で選んだ日時の下限（含む）。タイムゾーン付きの ISO 8601 日時",
  ),
  until: DateBoundarySchema.describe(
    "dateBy で選んだ日時の上限（含まない）。タイムゾーン付きの ISO 8601 日時",
  ),
  cursor: z
    .string()
    .max(512)
    .optional()
    .describe("前の結果の nextCursor。並び順と絞り込みも同じ値を渡す"),
}).refine(({ state, dateBy }) => state !== "unread" || dateBy !== "readAt", {
  message: "unread articles cannot be sorted by readAt",
  path: ["dateBy"],
});

function toArticle(article: InboxArticle, feedTitle: string | null): z.infer<typeof ArticleSchema> {
  return {
    id: article.id,
    feedId: article.feedId,
    feedTitle,
    title: article.title,
    url: article.url,
    summary: article.summary,
    author: article.author,
    publishedAt: article.publishedAt.toISOString(),
    read: article.readAt !== null,
    starred: article.starredAt !== null,
  };
}

function toListedArticle(article: InboxArticle, feedTitle: string | null) {
  return {
    ...toArticle(article, feedTitle),
    readAt: article.readAt?.toISOString() ?? null,
    starredAt: article.starredAt?.toISOString() ?? null,
  };
}

const UnreadCursorSchema = z.object({ publishedAt: z.number().int(), id: CursorIdSchema });
const ListCursorSchema = z.object({
  dateBy: DateFieldSchema,
  at: z.number().int().min(-8_640_000_000_000_000).max(8_640_000_000_000_000),
  id: CursorIdSchema,
});
const SearchCursorSchema = z.object({
  at: z.int(),
  id: CursorIdSchema,
  filter: z.string().max(64),
});

const unreadCursor = jsonCursor(UnreadCursorSchema, "base64url");
const listCursor = jsonCursor(ListCursorSchema, "base64url");
const searchCursor = jsonCursor(SearchCursorSchema, "base64url");

/** フィードの ID から、その人の購読の名前を引く表 */
async function feedTitles({ db, userId }: ToolContext) {
  return new Map(
    (await listSubscriptions(db, userId)).map((s) => [
      s.feed.id,
      s.displayName ?? s.feed.title ?? s.feed.url,
    ]),
  );
}

function inboxInput(
  { userId }: ToolContext,
  query: z.infer<typeof ListArticlesQuerySchema>,
  cursor?: ArticleCursor,
) {
  return {
    userId,
    feedId: query.feedId,
    folderId: query.folderId,
    state: query.state,
    starred: query.starred,
    dateBy: query.dateBy,
    limit: query.limit ?? 20,
    cursor,
    since: query.since === undefined ? undefined : new Date(query.since),
    until: query.until === undefined ? undefined : new Date(query.until),
  };
}

async function readPage(
  ctx: ToolContext,
  query: z.infer<typeof ListArticlesQuerySchema>,
  cursor?: ArticleCursor,
) {
  const page = await listInbox(ctx.db, inboxInput(ctx, query, cursor));
  return { ...page, titles: await feedTitles(ctx) };
}

async function readUnread(
  ctx: ToolContext,
  query: z.infer<typeof UnreadQuerySchema>,
  cursor?: ArticleCursor,
) {
  const { items, next, titles } = await readPage(ctx, { ...query, state: "unread" }, cursor);
  return {
    articles: items.map((a) => toArticle(a, titles.get(a.feedId) ?? null)),
    nextCursor: next === null ? null : unreadCursor.encode({ publishedAt: next.at, id: next.id }),
  };
}

/** リソースの sendo://feeds と sendo://unread/today */
export function registerArticleResources(ctx: ToolContext) {
  const { server, platform } = ctx;

  server.registerResource(
    "feeds",
    "sendo://feeds",
    {
      title: "購読の一覧",
      description: `購読をフォルダと未読の数と一緒に返す。${UNTRUSTED}`,
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        { uri: uri.href, mimeType: "application/json", text: JSON.stringify(await readFeeds(ctx)) },
      ],
    }),
  );

  server.registerResource(
    "unread_today",
    "sendo://unread/today",
    {
      title: "今日の未読（日本時間）",
      description: `今日（Asia/Tokyo）の公開日時の未読を新しい順に最大 ${MAX_ARTICLES} 件返す。続きは get_unread に nextCursor を cursor として、since と until もそのまま渡す。${UNTRUSTED}`,
      mimeType: "application/json",
    },
    async (uri) => {
      const dayMs = 24 * 60 * 60 * 1000;
      const offsetMs = 9 * 60 * 60 * 1000;
      const start = Math.floor((platform.now().getTime() + offsetMs) / dayMs) * dayMs - offsetMs;
      const since = new Date(start).toISOString();
      const until = new Date(start + dayMs).toISOString();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({
              timeZone: "Asia/Tokyo",
              since,
              until,
              ...(await readUnread(ctx, { since, until, limit: MAX_ARTICLES })),
            }),
          },
        ],
      };
    },
  );
}

/** get_unread、list_articles、search_articles */
export function registerArticleListTools(ctx: ToolContext) {
  const { server, platform } = ctx;

  server.registerTool(
    "get_unread",
    {
      title: "未読の記事",
      description: `未読の記事を新しい順に返す。フィード、フォルダ、公開日時の期間（since 以上、until 未満）で絞れる。続きがあれば nextCursor を cursor に渡し、絞り込みも同じ値を渡す。${UNTRUSTED}`,
      inputSchema: UnreadQuerySchema,
      outputSchema: z.object({
        articles: z.array(ArticleSchema),
        nextCursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (query) => {
      if (query.cursor === undefined) return result(await readUnread(ctx, query));
      const cursor = unreadCursor.decode(query.cursor);
      if (cursor === null) return failure("cursor is invalid");
      return result(await readUnread(ctx, query, { at: cursor.publishedAt, id: cursor.id }));
    },
  );

  server.registerTool(
    "list_articles",
    {
      title: "記事の一覧",
      description: `既読・未読をまたいで記事を新しい順に返す。既読状態、スター、フィード、フォルダ、期間で絞れる。「最近既読にした記事」は dateBy を readAt にする。実際の閲覧履歴は list_activity、長く読んだ記事は summarize_activity を使う。続きは nextCursor を cursor に渡し、並び順と絞り込みを揃える。${UNTRUSTED}`,
      inputSchema: ListArticlesQuerySchema,
      outputSchema: z.object({
        articles: z.array(ListedArticleSchema),
        nextCursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (query) => {
      const dateBy = query.dateBy ?? "publishedAt";
      const cursor =
        query.cursor === undefined ? undefined : (listCursor.decode(query.cursor) ?? undefined);
      if (query.cursor !== undefined && cursor?.dateBy !== dateBy)
        return failure("cursor is invalid");
      const { items, next, titles } = await readPage(ctx, query, cursor);
      return result({
        articles: items.map((article) =>
          toListedArticle(article, titles.get(article.feedId) ?? null),
        ),
        nextCursor: next === null ? null : listCursor.encode({ dateBy, ...next }),
      });
    },
  );

  server.registerTool(
    "search_articles",
    {
      title: "記事をキーワード検索する",
      description: `受信箱の記事のタイトル・要約・索引済みの本文からキーワードを探す。list_articles と同じ絞り込みを使える。最近既読にした記事は dateBy を readAt にする。続きは同じ検索語と絞り込みを渡す。${UNTRUSTED}`,
      inputSchema: ListArticlesQuerySchema.safeExtend({
        keyword: z.string().trim().min(1).max(128).describe("探す文字列。FTS の構文は使わない"),
      }),
      outputSchema: z.object({
        articles: z.array(ListedArticleSchema.extend({ snippet: z.string() })),
        nextCursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ keyword, cursor: raw, ...query }) => {
      const input = inboxInput(ctx, query);
      const filter = await sha256Hex(
        JSON.stringify({
          keyword,
          ...input,
          state: input.state ?? "all",
          dateBy: input.dateBy ?? "publishedAt",
          limit: undefined,
        }),
      );
      const cursor = raw === undefined ? undefined : (searchCursor.decode(raw) ?? undefined);
      if (raw !== undefined && cursor?.filter !== filter) return failure("cursor is invalid");
      const { items, next } = await platform.articleSearch.find({ ...input, keyword, cursor });
      const titles = await feedTitles(ctx);
      return result({
        articles: items.map((article) => ({
          ...toListedArticle(article, titles.get(article.feedId) ?? null),
          snippet: article.snippet,
        })),
        nextCursor: next ? searchCursor.encode({ ...next, filter }) : null,
      });
    },
  );
}

/** get_article */
export function registerGetArticle(ctx: ToolContext) {
  const { server, platform, db, userId } = ctx;

  server.registerTool(
    "get_article",
    {
      title: "記事",
      description: `保存済みの記事を 1 件返す。取得しても既読にならない。本文があれば、プレーンテキストにして content に入れる（長ければ切り詰める）。${UNTRUSTED}`,
      inputSchema: z.object({ id: z.string().min(1).max(64).describe("記事の ID") }),
      outputSchema: z.object({
        article: ArticleSchema.extend({
          content: z.string().nullable().describe("本文（プレーンテキスト）。なければ null"),
        }),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const article = await getInboxArticle(db, { userId, articleId: id });
      if (!article) return failure("article not found");
      const titles = await feedTitles(ctx);
      // 本文は、タグを除いたプレーンテキストにして返す（docs/decisions/content.md の 8）。
      // HTML のままは渡さない
      const stored =
        article.contentKey === null ? null : await platform.content.get(article.contentKey);
      const content = stored === null ? null : htmlToText(stored, MAX_CONTENT_TEXT_LENGTH);
      return result({
        article: { ...toArticle(article, titles.get(article.feedId) ?? null), content },
      });
    },
  );
}

/** mark_read、star */
export function registerArticleStateTools({ server, platform, userId, changed }: ToolContext) {
  /** 既読・スターを変え、受信箱の記事を指していれば知らせる（受信箱にない記事だけなら、何も変えない） */
  const setState = async (input: Omit<Parameters<typeof setArticlesState>[1], "userId">) => {
    const updated = await setArticlesState(platform, { ...input, userId });
    if (updated > 0) await changed();
    return updated;
  };

  const idsSchema = z
    .array(z.string().min(1).max(64))
    .min(1)
    .max(MAX_IDS)
    .describe(`記事の ID（最大 ${MAX_IDS} 件）`);

  server.registerTool(
    "mark_read",
    {
      title: "既読にする",
      description: "記事を既読（read が false なら未読）にする。利用者に頼まれたときだけ使う。",
      inputSchema: z.object({
        ids: idsSchema,
        read: z.boolean().optional().describe("false なら未読に戻す（既定 true）"),
      }),
      outputSchema: z.object({ updated: z.number().int() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      scopeChallenge: writeScope,
    },
    async ({ ids, read }) =>
      result({ updated: await setState({ articleIds: ids, read: read ?? true }) }),
  );

  server.registerTool(
    "star",
    {
      title: "スターを付ける",
      description:
        "記事にスターを付ける（starred が false なら外す）。利用者に頼まれたときだけ使う。",
      inputSchema: z.object({
        ids: idsSchema,
        starred: z.boolean().optional().describe("false なら外す（既定 true）"),
      }),
      outputSchema: z.object({ updated: z.number().int() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      scopeChallenge: writeScope,
    },
    async ({ ids, starred }) =>
      result({
        updated: await setState({ articleIds: ids, starred: starred ?? true }),
      }),
  );
}
