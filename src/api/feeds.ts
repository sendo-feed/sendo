import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { getFolder } from "../db/folders";
import { imageSigner } from "../db/secrets";
import {
  getSubscription,
  listSubscriptions,
  unsubscribe,
  updateSubscription,
} from "../db/subscriptions";
import { getWorkspace, WorkspaceNotFoundError } from "../db/workspaces";
import { FeedDisplayNameInput } from "../feeds/display-name";
import {
  PreviewError,
  previewSubscription,
  toPreviewResponse,
  withSubscribeRequest,
} from "../feeds/preview";
import { SitemapPrefixesInput } from "../feeds/sitemap-prefixes";
import { subscribeToUrl } from "../feeds/subscribe";
import { DiscoverError, findFeedLinks } from "../fetcher/discover";
import { FetchFeedError, fetchFeed } from "../fetcher/fetch-feed";
import { ParseFeedError, parseFeed } from "../fetcher/parse-feed";
import { toFetchableUrl, UrlNotAllowedError } from "../fetcher/url-guard";
import { enqueueRejudgeAfterWrite } from "../jobs/tag-judging";
import { LONG_RESPONSE_RETRY_AFTER_SECONDS } from "../lib/response-slots";
import type { Platform } from "../platform";
import type { AuthVariables } from "./auth";
import { defaultHook } from "./hook";
import {
  ErrorSchema,
  errorBody,
  FeedListItemSchema,
  FeedSchema,
  toFeedListItemResponse,
  toFeedResponse,
} from "./schemas";

const IdParamSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .openapi({ param: { name: "id", in: "path" } }),
});

const error = (description: string) => ({
  description,
  content: { "application/json": { schema: ErrorSchema } },
});

/** 購読の手続き（購読・フィードの候補・プレビュー）の同時の数の上限（docs/decisions/long-responses.md の 2） */
const tooManyRequests = {
  description:
    "購読の手続き（購読、フィードの候補、プレビュー。MCP の subscribe と preview_subscription も合わせて数える）を同時に進めている数が上限（同じ利用者で 2 本、全体で 8 本）に達した（too_many_subscribe_requests）。Retry-After の秒数のあとで試す",
  headers: z.object({
    "Retry-After": z.string().openapi({ description: "試し直すまで待つ秒数" }),
  }),
  content: { "application/json": { schema: ErrorSchema } },
};

/** 購読の手続きの説明に足す、同時の数とリクエスト全体の期限の文 */
const LIMITS_DESCRIPTION =
  "購読の手続きを同時に進めている数が上限（同じ利用者で 2 本、全体で 8 本）なら、取りにいかずに 429（too_many_subscribe_requests）を返す。リクエスト全体で 2 分たったら打ち切り、取れなかったときと同じ 422（fetch_failed）にする。";

const SubscribeBodySchema = z
  .object({
    url: z.string().max(2048).openapi({
      example: "https://example.com/",
      description: "フィードの URL か、フィードを持つサイトの URL",
    }),
    folderId: z.string().min(1).max(64).nullable().optional(),
    workspaceId: z
      .string()
      .min(1)
      .max(64)
      .nullable()
      .optional()
      .openapi({ description: "購読の所属先。省略または null ならデフォルトに追加する" }),
    sitemapPrefixes: SitemapPrefixesInput.optional().openapi({
      description:
        "サイトマップの区切り（例：/inside/）。プレビューが page.sitemap に区切りの候補を返す URL で、サイトマップの方式のフィードとして購読するときに渡す。1〜5 個で、どれも / で始まり / で終わる 200 文字までのパス（%XX にした形）。同じ区切りと、ほかの区切りに含まれる長い区切りは除いて扱い、一覧のページと区切りの集まりの組が同じなら同じフィードになる",
    }),
  })
  .openapi("SubscribeRequest");

const subscribeRoute = createRoute({
  method: "post",
  path: "/feeds",
  summary: "フィードを購読する",
  description: [
    "フィードの URL か、サイトの URL を受け取る。サイトの URL なら、ページの",
    '<link rel="alternate"> からフィードを見つける。見つけたフィードを実際に取得して、',
    "読めることを確かめてから登録し、記事の取得をキューに積む。",
    "フィードが見つからなければ、プレビューと同じくそのページを記事の一覧のページとして読み、記事が見つかれば",
    "一覧のページから作るフィードとして購読する。記事が見つからなければ 422（no_articles）、robots.txt で",
    "許されていなければ 422（robots_disallowed）、ほかの購読の手続きがサイトマップを読んでいて読めないときは 503（preview_busy）を返す。",
    LIMITS_DESCRIPTION,
    "sitemapPrefixes を渡すと、プレビューがサイトマップの区切りの候補を返すときだけ、サイトマップの方式のフィードとして購読する。",
    "ふつうのフィードがあるか、同じホストの記事のカードがあるか、別のホストのカードだけでサイトマップがないか、まとめられる URL がなければ 422（sitemap_not_available）、",
    "記事のカードもサイトマップもなければ 422（no_articles）、",
    "サイトマップが大きすぎれば 422（sitemap_too_large）、一部しか読めなければ 422（sitemap_unreadable）を返す。",
    "同じフィードをすでに購読していれば、それを返す（200）。",
    "新しい購読で、有効な購読（フィードと Discord のチャンネル。ワークスペースをまたいで数える）の数が上限に達していれば、",
    "422（subscription_limit_reached）を返し、フィードも作らず取得も積まない。すでに購読しているフィードは断らない。",
  ].join("\n"),
  request: {
    body: { required: true, content: { "application/json": { schema: SubscribeBodySchema } } },
  },
  responses: {
    200: {
      description: "すでに購読している",
      content: { "application/json": { schema: z.object({ feed: FeedSchema }) } },
    },
    201: {
      description: "購読した",
      content: { "application/json": { schema: z.object({ feed: FeedSchema }) } },
    },
    400: error("URL が正しくない、取得が許されていない、フォルダかワークスペースがない"),
    422: error(
      "取得できなかった（fetch_failed）、記事の一覧のページとして読んでも記事が見つからなかった（no_articles）、robots.txt で許されていない（robots_disallowed）、区切りを渡したが、ふつうのフィードがある・同じホストのカードがある・別のホストのカードだけでサイトマップがないか、まとめられる URL がない（sitemap_not_available）、サイトマップが大きすぎる（sitemap_too_large）、サイトマップの一部が読めない（sitemap_unreadable）、利用者ごとの購読の数の上限に達した（subscription_limit_reached）",
    ),
    429: tooManyRequests,
    503: error("ほかの購読の手続きがサイトマップを読んでいる（preview_busy）。あとで試す"),
  },
});

const discoverRoute = createRoute({
  method: "get",
  path: "/feeds/discover",
  summary: "URL にあるフィードの候補を調べる",
  description: [
    "購読はしない。サイトに複数のフィード（記事、コメントなど）があるときに選ぶのに使う。",
    LIMITS_DESCRIPTION,
  ].join("\n"),
  request: { query: z.object({ url: z.string().max(2048) }) },
  responses: {
    200: {
      description: "フィードの候補。URL そのものがフィードなら、それだけを返す",
      content: {
        "application/json": {
          schema: z.object({
            candidates: z.array(z.object({ url: z.string(), title: z.string().nullable() })),
          }),
        },
      },
    },
    400: error("URL が正しくない、または取得が許されていない"),
    422: error("取得できなかった（fetch_failed）"),
    429: tooManyRequests,
  },
});

const PreviewSchema = z
  .object({
    kind: z.enum(["feed", "page"]).openapi({
      description:
        "feed：ふつうのフィードが見つかった。page：フィードのないサイトを、記事の一覧のページとして読んだ",
    }),
    feed: z
      .object({ url: z.string(), title: z.string().nullable() })
      .nullable()
      .openapi({ description: "kind が feed のとき、購読するフィード" }),
    page: z
      .object({
        url: z.string().openapi({ description: "一覧のページの URL（リダイレクトのあと）" }),
        title: z.string().nullable().openapi({ description: "一覧のページの名前" }),
        articles: z
          .array(
            z.object({
              url: z.string(),
              title: z.string().nullable().openapi({ description: "カードの見出し" }),
              publishedAt: z.iso
                .datetime()
                .nullable()
                .openapi({ description: "カードの日付。日付だけなら、その日の 0 時（UTC）" }),
              otherHost: z.boolean().openapi({
                description: "一覧のページと別のホストの記事か（www. の有無は同じとみなす）",
              }),
            }),
          )
          .openapi({ description: "ページの上から順の記事" }),
        sitemap: z
          .object({
            partial: z.boolean().openapi({
              description:
                "ファイルの数か時間の上限で、サイトマップを途中まで読んで止めたか。止めたら、count はそこまでの数で、groups が空のこともある（目次だけを読んで止めたときなど）",
            }),
            groups: z
              .array(
                z.object({
                  prefix: z.string().openapi({
                    description: "パスの先頭の区切り（例：/inside/）。購読するときに選ぶ",
                  }),
                  count: z.number().int().openapi({
                    description: "区切りに合う URL の数（正規化した URL の重なりを除く）",
                  }),
                  examples: z.array(z.string()).openapi({
                    description: "区切りに合う URL の例（サイトマップの順に 3 件まで）",
                  }),
                }),
              )
              .openapi({ description: "区切りの候補。数の多い順に 20 個まで" }),
          })
          .nullable()
          .openapi({
            description:
              "同じホストのカードが 0 件で、サイトマップ（robots.txt の Sitemap: の行のうち同じホストのもの、なければ /sitemap.xml）から区切りの候補が見つかったか、途中で止めた（partial が true。groups が空のこともある）ときの候補。それ以外は null",
          }),
      })
      .nullable()
      .openapi({
        description:
          "kind が page のとき、一覧のページで見つかる記事と、サイトマップの区切りの候補。同じホストのカードが 0 件なら、articles には別のホストのカードだけが並ぶ（空のこともある）",
      }),
  })
  .openapi("SubscriptionPreview");

const previewRoute = createRoute({
  method: "get",
  path: "/feeds/preview",
  summary: "購読する前に、URL を購読したときに入るものを調べる",
  description: [
    "購読はしない。URL からふつうのフィードが見つかればそれを返す（kind: feed）。",
    "見つからなければ、そのページを記事の一覧のページとして読み、見つけた記事を返す（kind: page）。",
    "一覧のページの取得は、robots.txt と同じホストへの順番を守る。",
    "同じホストの記事のカードが 0 件なら、同じホストのサイトマップを 3 ファイル・30 秒まで読み、URL をパスの先頭の区切りでまとめた候補を返す（page.sitemap）。",
    "サイトマップのファイル（最初に読むファイルのうち目次でないものと、目次の子。重なりを除く）が 20 個を超えると分かったか、目次の子がまた目次か、ファイルが大きすぎれば 422（sitemap_too_large）、一部のファイルしか読めなければ 422（sitemap_unreadable）、一時的に取れなければ（5xx、429、時間切れなど）422（fetch_failed）を返す。",
    "記事のカードもサイトマップの候補もなければ 422（no_articles）、robots.txt で許されていなければ 422（robots_disallowed）、",
    "取れなければ 422（fetch_failed）を返す。",
    LIMITS_DESCRIPTION,
    "サイトマップを読むのはプロセスの中で同時に 1 本だけで、ほかのプレビューがサイトマップを読んでいるときに、サイトマップを読む必要が出たら 503（preview_busy）を返す。",
  ].join("\n"),
  request: { query: z.object({ url: z.string().max(2048) }) },
  responses: {
    200: {
      description: "購読したときに入るもの",
      content: { "application/json": { schema: PreviewSchema } },
    },
    400: error("URL が正しくない、または取得が許されていない"),
    422: error(
      "記事が見つからない（no_articles）、robots.txt で許されていない（robots_disallowed）、取れない（fetch_failed）、サイトマップが大きすぎる（sitemap_too_large）、サイトマップの一部が読めない（sitemap_unreadable）",
    ),
    429: tooManyRequests,
    503: error("ほかのプレビューがサイトマップを読んでいる（preview_busy）。あとで試せる"),
  },
});

const listRoute = createRoute({
  method: "get",
  path: "/feeds",
  summary: "購読しているフィードの一覧",
  description:
    "サイトマップの方式のフィードには、基準（sitemap）を付ける。基準は差分同期と MCP には載せない（取得のたびに件数が変わりうるため）ので、購読の管理の画面を開いたときにここで読む",
  responses: {
    200: {
      description: "購読しているフィード（登録した順）",
      content: {
        "application/json": { schema: z.object({ items: z.array(FeedListItemSchema) }) },
      },
    },
  },
});

const updateRoute = createRoute({
  method: "patch",
  path: "/feeds/{id}",
  summary: "購読を変える（フォルダ、表示名、ワークスペース）",
  request: {
    params: IdParamSchema,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z
            .object({
              folderId: z
                .string()
                .min(1)
                .max(64)
                .nullable()
                .openapi({ description: "null ならフォルダなしにする" })
                .optional(),
              workspaceId: z
                .string()
                .min(1)
                .max(64)
                .nullable()
                .openapi({ description: "null ならワークスペースから外す" })
                .optional(),
              subscriptionId: z
                .string()
                .min(1)
                .max(64)
                .openapi({
                  description: "所属を変更するときは、変更対象の購読 ID を指定する",
                })
                .optional(),
              displayName: FeedDisplayNameInput.openapi({
                description: "前後の空白を除いた購読の表示名。null なら配信元の名前に戻す",
              }).optional(),
              autoTagging: z
                .boolean()
                .openapi({
                  description:
                    "自動のタグを付けるか。false なら、この購読の記事に自動ではタグを付けず、自動で付いたタグを外す（手で付けたタグは残す）",
                })
                .optional(),
            })
            .refine(
              ({ folderId, displayName, workspaceId, autoTagging }) =>
                folderId !== undefined ||
                displayName !== undefined ||
                workspaceId !== undefined ||
                autoTagging !== undefined,
              { message: "at least one subscription field is required" },
            )
            .refine(
              ({ workspaceId, subscriptionId }) =>
                workspaceId === undefined || subscriptionId !== undefined,
              { path: ["subscriptionId"], message: "subscriptionId is required with workspaceId" },
            )
            .openapi("UpdateFeedRequest", {
              anyOf: [
                { required: ["workspaceId", "subscriptionId"] },
                {
                  not: { required: ["workspaceId"] },
                  anyOf: [
                    { required: ["folderId"] },
                    { required: ["displayName"] },
                    { required: ["autoTagging"] },
                  ],
                },
              ],
            }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "変えた",
      content: { "application/json": { schema: z.object({ feed: FeedSchema }) } },
    },
    400: error("フォルダかワークスペースがない"),
    404: error("フィードがない"),
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/feeds/{id}",
  summary: "購読をやめる",
  description:
    "フィードの記事は、スターを付けたものを除いて受信箱から消える。フィードと記事そのものは、ほかの人のために残る。",
  request: { params: IdParamSchema },
  responses: {
    204: { description: "消した" },
    404: error("フィードがない"),
  },
});

export function feedsApi(platform: Platform) {
  const { db } = platform;

  const parseUrl = (raw: string): URL | UrlNotAllowedError => {
    try {
      return toFetchableUrl(raw);
    } catch (e) {
      if (e instanceof UrlNotAllowedError) return e;
      throw e;
    }
  };

  return new OpenAPIHono<{ Variables: AuthVariables }>({ defaultHook })
    .openapi(subscribeRoute, async (c) => {
      const user = c.get("user");
      const body = c.req.valid("json");
      const url = parseUrl(body.url);
      if (url instanceof UrlNotAllowedError) {
        return c.json(errorBody("url_not_allowed", url.message), 400);
      }
      const folderId = body.folderId ?? null;
      if (folderId !== null && !(await getFolder(db, { userId: user.id, id: folderId }))) {
        return c.json(errorBody("folder_not_found", "folder does not exist"), 400);
      }

      try {
        const { subscription, created } = await subscribeToUrl(platform, {
          userId: user.id,
          url: url.href,
          folderId,
          workspaceId: body.workspaceId,
          sitemapPrefixes: body.sitemapPrefixes,
          signal: c.req.raw.signal,
        });
        return c.json(
          { feed: await toFeedResponse(subscription, imageSigner(db)) },
          created ? 201 : 200,
        );
      } catch (e) {
        if (e instanceof DiscoverError) return c.json(errorBody(e.code, e.message), 422);
        if (e instanceof PreviewError) return previewFailure(c, e);
        if (e instanceof WorkspaceNotFoundError) {
          return c.json(errorBody("workspace_not_found", e.message), 400);
        }
        throw e;
      }
    })
    .openapi(discoverRoute, async (c) => {
      const url = parseUrl(c.req.valid("query").url);
      if (url instanceof UrlNotAllowedError) {
        return c.json(errorBody("url_not_allowed", url.message), 400);
      }

      let page: Awaited<ReturnType<typeof fetchFeed>>;
      try {
        // 購読の手続きの枠を取ってから取りにいく。期限か切断で打ち切ったら、取れなかったときと同じ 422 にする
        page = await withSubscribeRequest(
          platform,
          { userId: c.get("user").id, signal: c.req.raw.signal },
          (scoped) => fetchFeed(url.href, { fetch: scoped.fetch }),
        );
      } catch (e) {
        if (e instanceof FetchFeedError) return c.json(errorBody("fetch_failed", e.message), 422);
        if (e instanceof PreviewError && e.code === "too_many_subscribe_requests") {
          return c.json(errorBody(e.code, e.message), 429, {
            "retry-after": String(LONG_RESPONSE_RETRY_AFTER_SECONDS),
          });
        }
        throw e;
      }
      if (page.status !== "ok") return c.json({ candidates: [] }, 200);

      try {
        const feed = parseFeed(page.body, page.url);
        return c.json({ candidates: [{ url: url.href, title: feed.title }] }, 200);
      } catch (e) {
        if (!(e instanceof ParseFeedError)) throw e;
      }
      const candidates = findFeedLinks(page.body, page.url).filter(
        (candidate) => !(parseUrl(candidate.url) instanceof UrlNotAllowedError),
      );
      return c.json({ candidates }, 200);
    })
    .openapi(previewRoute, async (c) => {
      try {
        const preview = await previewSubscription(platform, {
          url: c.req.valid("query").url,
          userId: c.get("user").id,
          signal: c.req.raw.signal,
        });
        return c.json(toPreviewResponse(preview), 200);
      } catch (e) {
        if (e instanceof UrlNotAllowedError)
          return c.json(errorBody("url_not_allowed", e.message), 400);
        if (e instanceof PreviewError) return previewFailure(c, e);
        throw e;
      }
    })
    .openapi(listRoute, async (c) => {
      const subscriptions = await listSubscriptions(db, c.get("user").id);
      const images = imageSigner(db);
      return c.json(
        { items: await Promise.all(subscriptions.map((s) => toFeedListItemResponse(s, images))) },
        200,
      );
    })
    .openapi(updateRoute, async (c) => {
      const user = c.get("user");
      const { id } = c.req.valid("param");
      const { folderId, displayName, workspaceId, subscriptionId, autoTagging } =
        c.req.valid("json");
      const updated = await updateSubscription(db, {
        userId: user.id,
        feedId: id,
        folderId,
        displayName,
        workspaceId,
        subscriptionId,
        autoTagging,
      });
      // 自動のタグ付けの設定が変わっていれば、トリガーがタグの版を上げている（docs/decisions/auto-tagging.md の 9）
      if (updated && autoTagging !== undefined) await enqueueRejudgeAfterWrite(platform, user.id);
      if (!updated && subscriptionId !== undefined) {
        const current = await getSubscription(db, { userId: user.id, feedId: id });
        if (current?.id !== subscriptionId) {
          return c.json(errorBody("not_found", "feed is not subscribed"), 404);
        }
      }
      if (
        !updated &&
        typeof workspaceId === "string" &&
        !(await getWorkspace(db, { userId: user.id, id: workspaceId }))
      ) {
        return c.json(errorBody("workspace_not_found", "workspace does not exist"), 400);
      }
      if (
        !updated &&
        typeof folderId === "string" &&
        !(await getFolder(db, { userId: user.id, id: folderId }))
      ) {
        return c.json(errorBody("folder_not_found", "folder does not exist"), 400);
      }
      const subscription = updated && (await getSubscription(db, { userId: user.id, feedId: id }));
      if (!subscription || subscription.id !== updated?.id) {
        return c.json(errorBody("not_found", "feed is not subscribed"), 404);
      }
      return c.json({ feed: await toFeedResponse(subscription, imageSigner(db)) }, 200);
    })
    .openapi(deleteRoute, async (c) => {
      const { id } = c.req.valid("param");
      const userId = c.get("user").id;
      const before = await getSubscription(db, { userId, feedId: id });
      if (!(await unsubscribe(db, { userId, feedId: id, now: platform.now() }))) {
        return c.json(errorBody("not_found", "feed is not subscribed"), 404);
      }
      // 付けない設定の購読をやめたら、トリガーがタグの版を上げている（docs/decisions/auto-tagging.md の 9）
      if (before?.autoTagging === false) await enqueueRejudgeAfterWrite(platform, userId);
      return c.body(null, 204);
    });
}

/** 購読の手続きの失敗を返す。同時の数の上限は 429、サイトマップを読むのが埋まっていれば 503、ほかは 422 */
function previewFailure(c: Context, e: PreviewError) {
  if (e.code === "too_many_subscribe_requests") {
    return c.json(errorBody(e.code, e.message), 429, {
      "retry-after": String(LONG_RESPONSE_RETRY_AFTER_SECONDS),
    });
  }
  return c.json(errorBody(e.code, e.message), e.code === "preview_busy" ? 503 : 422);
}
