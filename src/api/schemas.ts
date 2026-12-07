import { z } from "@hono/zod-openapi";
import type { ArticleTag } from "../db/article-tags";
import type { ActiveBell } from "../db/bells";
import type { InboxArticle } from "../db/inbox";
import type { Feed, Folder, Workspace } from "../db/schema";
import type { SubscriptionWithFeed } from "../db/subscriptions";
import type { ActiveTag } from "../db/tags";
import { FETCH_FEED_ERROR_CODES } from "../fetcher/fetch-feed";
import type { ImageSigner } from "../lib/image-url";

export const ErrorSchema = z
  .object({
    error: z.object({
      code: z.string().openapi({ example: "invalid_request" }),
      message: z.string(),
    }),
  })
  .openapi("Error");

export function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

const dateTime = z.iso.datetime();

/** 中継を通る画像の URL（docs/decisions/images.md の 9） */
const relayImageUrl = (what: string) =>
  z
    .string()
    .nullable()
    .openapi({
      description: `${what}。中継を通る画像の URL（/api/v1/images?url=…&sig=… の形のパス。オリジンは付かない）で、そのまま <img src> に入れる。クライアントは組み立てたり書き換えたりしない。なければ null`,
      example: "/api/v1/images?url=https%3A%2F%2Fexample.com%2Fa.png&sig=0123456789abcdefghijkl",
    });

export const FeedIconUrlSchema = relayImageUrl("フィードのアイコン");

/** 訳したモデルの説明（docs/decisions/translation.md の 18） */
export const TRANSLATION_MODEL_DESCRIPTION =
  "訳したモデル（Claude のモデルの ID。claude-sonnet-5-5 など）。応答が返したモデルで、拒否されて代わりのモデルに替わったときは代わりのモデル。同じ元記事から写した訳文は、写した元の訳文のモデル（docs/decisions/translation.md の 18）";

/**
 * 訳したときの思考量（docs/decisions/translation.md の 9、18）。Sendo の版で値が増えても読み手が
 * 壊れないよう、enum にせず文字列で返し、値は説明に書く。note は、応答ごとに null になる場合を足す
 */
export const translationEffortSchema = (note?: string) =>
  z
    .string()
    .nullable()
    .openapi({
      description: `訳したときの思考量（Claude API の effort。low ／ medium ／ high ／ xhigh ／ max）。Sendo の版によって値が増えることがあるので、読む側は知らない値もそのまま扱う。モデルと同じく、同じ元記事から写した訳文は写した元の訳文のもの（docs/decisions/translation.md の 18）。思考量を残していない訳文（思考量を残す前に送ったバッチの結果など）は null${note === undefined ? "" : `。${note}`}`,
      example: "medium",
    });

/** 設定の値。JSON の値なら何でもよく、sendo は中身を解釈しない（docs/decisions/settings.md の 2） */
export const SettingValueSchema = z.unknown().openapi({
  description: "JSON の値（オブジェクト、配列、文字列、数、真偽、null）。Sendo は中身を解釈しない",
});

export const FeedDisplayNameSchema = z.string().nullable().openapi({
  description: "この購読の表示名。null なら配信元の title（なければ URL）を使う",
});

export const FeedStatusSchema = z.enum(["active", "failing", "stalled"]).openapi({
  description:
    "Sendo からの取得状態。active は数えた失敗なし（429 を除く）、failing は失敗中、stalled は長期の失敗または HTTP 410",
});

export const FeedErrorCodeSchema = z
  .enum([
    ...FETCH_FEED_ERROR_CODES,
    "invalid_feed",
    "robots_disallowed",
    "no_articles",
    "page_layout_changed",
    "sitemap_too_large",
    "sitemap_unreadable",
  ])
  .nullable()
  .openapi({
    description:
      "直近の取得失敗の理由。成功後や、理由を記録していない場合は null。記事の一覧のページから作るフィードでは、robots.txt で許されていない（robots_disallowed）、記事のカードが見つからない（no_articles）、ページの作りが変わったとみて取り込みを保留した（page_layout_changed）も返す。サイトマップの方式のフィードでは、サイトマップのファイルの数・大きさ・URL の数が上限を超えた（sitemap_too_large）、サイトマップがない・取れない・別のホストを指す・robots.txt で許されていない（sitemap_unreadable）、新しい URL が大きく増えたので確かめるまで取り込みを保留した（page_layout_changed）も返す",
  });

export const FeedRelocationCandidateSchema = z
  .object({
    url: z.string().openapi({ description: "確認できた候補のフィード URL" }),
    title: z.string().nullable().openapi({ description: "プレーンテキストのタイトル" }),
    siteUrl: z.string().nullable(),
  })
  .nullable()
  .openapi({ description: "取得に失敗した応答から確認した移転先候補" });

export function toFeedHealthResponse(
  feed: Pick<Feed, "fetchStalled" | "errorCount" | "lastErrorCode" | "relocationCandidate">,
): {
  status: z.infer<typeof FeedStatusSchema>;
  lastErrorCode: z.infer<typeof FeedErrorCodeSchema>;
  relocationCandidate: z.infer<typeof FeedRelocationCandidateSchema>;
} {
  return {
    status: feed.fetchStalled ? "stalled" : feed.errorCount > 0 ? "failing" : "active",
    lastErrorCode: feed.lastErrorCode,
    relocationCandidate: feed.relocationCandidate,
  };
}

export const FeedSchema = z
  .object({
    id: z.string(),
    url: z.string().openapi({ example: "https://example.com/feed.xml" }),
    title: z.string().nullable(),
    displayName: FeedDisplayNameSchema,
    siteUrl: z.string().nullable(),
    iconUrl: FeedIconUrlSchema,
    folderId: z.string().nullable(),
    workspaceId: z.string().nullable().openapi({ description: "購読の所属。未割り当てなら null" }),
    subscriptionId: z.string().openapi({ description: "購読の ID。購読し直すと変わる" }),
    autoTagging: z.boolean().openapi({
      description: "自動のタグを付けるか。購読し直すと、既定の true に戻る",
    }),
    lastFetchedAt: dateTime.nullable().openapi({ description: "最後に取得を試した時刻" }),
    lastSuccessfulFetchAt: dateTime.nullable().openapi({
      description: "最後に成功した取得（HTTP 304 を含む）を試した時刻。記録がなければ null",
    }),
    nextFetchAt: dateTime,
    status: FeedStatusSchema,
    errorCount: z.int().nonnegative().openapi({ description: "連続した失敗の回数（429 を除く）" }),
    lastErrorCode: FeedErrorCodeSchema,
    relocationCandidate: FeedRelocationCandidateSchema,
    lastError: z.string().nullable(),
    createdAt: dateTime.openapi({ description: "購読した時刻" }),
  })
  .openapi("Feed");

export const SitemapBaselineSchema = z
  .object({
    baselineAt: dateTime.nullable().openapi({
      description:
        "基準ができた時刻。基準ができた時刻と、この購読をした時刻（createdAt）の遅いほう。基準がまだなければ（購読して最初の取得の前、または誰も購読しない間に片付けで基準を消したあと）null",
    }),
    urlCount: z.int().nonnegative().nullable().openapi({
      description:
        "今のサイトマップの件数。最後に最後まで読めた回の、区切りに合う URL の件数。基準がまだないか、まだ数えていなければ null",
    }),
    prefixes: z.array(z.string()).openapi({
      description: "区切り（同じ区切りと、ほかの区切りに含まれる長い区切りを除いて並べ替えたもの）",
    }),
  })
  .nullable()
  .openapi("SitemapBaseline", {
    description: "サイトマップの方式のフィードの基準。ほかのフィードは null",
  });

/** 購読の一覧（GET /feeds）の 1 件。フィードに、サイトマップの方式のフィードの基準を足したもの */
export const FeedListItemSchema = FeedSchema.extend({ sitemap: SitemapBaselineSchema }).openapi(
  "FeedListItem",
);

export const FolderSchema = z
  .object({ id: z.string(), name: z.string(), createdAt: dateTime })
  .openapi("Folder");

export function toFolderResponse(folder: Folder): z.infer<typeof FolderSchema> {
  return { id: folder.id, name: folder.name, createdAt: folder.createdAt.toISOString() };
}

export const WorkspaceSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    createdAt: dateTime,
    isDefault: z.boolean().openapi({ description: "アカウントのデフォルトか" }),
  })
  .openapi("Workspace");

export function toWorkspaceResponse(
  workspace: Pick<Workspace, "id" | "name" | "createdAt" | "isDefault">,
): z.infer<typeof WorkspaceSchema> {
  return {
    id: workspace.id,
    name: workspace.name,
    createdAt: workspace.createdAt.toISOString(),
    isDefault: workspace.isDefault,
  };
}

export const BellSchema = z
  .object({
    id: z.string(),
    subscriptionId: z
      .string()
      .nullable()
      .openapi({ description: "鳴らす購読の ID。購読し直すと変わる。購読のないベルは null" }),
    feedId: z
      .string()
      .nullable()
      .openapi({ description: "鳴らす購読のフィードの ID。購読のないベルは null" }),
    words: z.string().nullable().openapi({
      description:
        "当てる言葉（NFKC にして区切った言葉を、半角の空白 1 つでつないだもの）。言葉のないベルは null",
    }),
    createdAt: dateTime,
  })
  .openapi("Bell");

export function toBellResponse(bell: ActiveBell): z.infer<typeof BellSchema> {
  return {
    id: bell.id,
    subscriptionId: bell.subscriptionId,
    feedId: bell.feedId,
    words: bell.words,
    createdAt: bell.createdAt.toISOString(),
  };
}

export const TagSchema = z
  .object({
    id: z.string(),
    name: z.string().openapi({ description: "前後の空白を除いた名前" }),
    description: z.string().openapi({ description: "前後の空白を除いた説明。なければ空文字" }),
    createdAt: z.string().openapi({ format: "date-time" }),
  })
  .openapi("Tag");

export function toTagResponse(tag: ActiveTag): z.infer<typeof TagSchema> {
  return {
    id: tag.id,
    name: tag.name,
    description: tag.description,
    createdAt: tag.createdAt.toISOString(),
  };
}

export const ArticleTagSchema = z
  .object({
    id: z.string(),
    tagId: z.string(),
    articleId: z.string(),
    kind: z.enum(["auto", "manual"]).openapi({
      description: "付け方。auto は自動で付いた、manual は手で付け外しした",
    }),
    on: z.boolean().openapi({ description: "付いているか。manual で false なら手で外した" }),
  })
  .openapi("ArticleTag");

export function toArticleTagResponse(tag: ArticleTag): z.infer<typeof ArticleTagSchema> {
  return {
    id: tag.id,
    tagId: tag.tagId,
    articleId: tag.articleId,
    kind: tag.kind,
    on: tag.on,
  };
}

export const ArticleSchema = z
  .object({
    id: z.string(),
    feedId: z.string(),
    url: z.string().nullable().openapi({ description: "http ／ https の URL だけ" }),
    title: z
      .string()
      .nullable()
      .openapi({ description: "プレーンテキスト。表示する側でエスケープすること" }),
    summary: z.string().nullable().openapi({
      description: "プレーンテキスト（最大 500 文字）。表示する側でエスケープすること",
    }),
    author: z.string().nullable(),
    thumbnailUrl: relayImageUrl("記事のサムネイル"),
    hasContent: z.boolean().openapi({
      description:
        "本文（HTML）があるか。あれば、GET /articles/{id}/content で取れる。記事を取り込んだときに決まり、あとから変わらない",
    }),
    publishedAt: dateTime,
    receivedAt: dateTime.openapi({ description: "受信箱に入った時刻（サーバーの DB の時計）" }),
    readAt: dateTime.nullable().openapi({ description: "既読にした時刻。未読なら null" }),
    starredAt: dateTime.nullable().openapi({ description: "スターを付けた時刻。なければ null" }),
  })
  .openapi("Article");

/** ユーザーの購読を、フィードとして返す（id はフィードの ID。フォルダはその人のもの） */
export async function toFeedResponse(
  subscription: SubscriptionWithFeed,
  images: ImageSigner,
): Promise<z.infer<typeof FeedSchema>> {
  const { feed } = subscription;
  return {
    id: feed.id,
    url: feed.url,
    title: feed.title,
    displayName: subscription.displayName,
    siteUrl: feed.siteUrl,
    iconUrl: await images.toRelayUrl(feed.iconUrl),
    folderId: subscription.folderId,
    workspaceId: subscription.workspaceId,
    subscriptionId: subscription.id,
    autoTagging: subscription.autoTagging,
    lastFetchedAt: feed.lastFetchedAt?.toISOString() ?? null,
    lastSuccessfulFetchAt: feed.lastSuccessfulFetchAt?.toISOString() ?? null,
    nextFetchAt: feed.nextFetchAt.toISOString(),
    ...toFeedHealthResponse(feed),
    errorCount: feed.errorCount,
    lastError: feed.lastError,
    createdAt: subscription.createdAt.toISOString(),
  };
}

/** 購読の一覧（GET /feeds）の 1 件として返す */
export async function toFeedListItemResponse(
  subscription: SubscriptionWithFeed,
  images: ImageSigner,
): Promise<z.infer<typeof FeedListItemSchema>> {
  return {
    ...(await toFeedResponse(subscription, images)),
    sitemap: toSitemapBaselineResponse(subscription),
  };
}

/**
 * サイトマップの方式のフィードの基準（docs/decisions/page-feed-sitemaps.md の 15）。基準の時刻は、本人が購読した時刻
 * より前にしない（共有のフィードで、ほかの人がいつから購読しているかを分からせない。docs/decisions/accounts.md の
 * 5）。件数は見た記録の件数ではなく、今のサイトマップの件数を返す（見た記録は消さないので、ほかの人が購読していた
 * 間に消えた URL も数えてしまう）。基準がなければ、件数も返さない
 */
function toSitemapBaselineResponse(
  subscription: SubscriptionWithFeed,
): z.infer<typeof SitemapBaselineSchema> {
  const { feed } = subscription;
  if (feed.sitemapPrefixes === null) return null;
  const baselineAt = feed.sitemapBaselineAt;
  if (baselineAt === null)
    return { baselineAt: null, urlCount: null, prefixes: feed.sitemapPrefixes };
  const subscribedAt = subscription.createdAt;
  return {
    baselineAt: new Date(Math.max(baselineAt.getTime(), subscribedAt.getTime())).toISOString(),
    urlCount: feed.sitemapUrlCount,
    prefixes: feed.sitemapPrefixes,
  };
}

export async function toArticleResponse(
  article: InboxArticle,
  images: ImageSigner,
): Promise<z.infer<typeof ArticleSchema>> {
  return {
    id: article.id,
    feedId: article.feedId,
    url: article.url,
    title: article.title,
    summary: article.summary,
    author: article.author,
    thumbnailUrl: await images.toRelayUrl(article.thumbnailUrl),
    hasContent: article.contentKey !== null,
    publishedAt: article.publishedAt.toISOString(),
    receivedAt: article.receivedAt.toISOString(),
    readAt: article.readAt?.toISOString() ?? null,
    starredAt: article.starredAt?.toISOString() ?? null,
  };
}
