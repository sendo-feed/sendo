/**
 * REST API（src/api/）の入口。入力は zod のスキーマで検証し、OpenAPI の定義も同じスキーマから作る。
 *
 * - 翻訳や Discord のように設定で有無が分かれる機能は、その機能の API で伝える。機能の有無をまとめて返す API は
 *   持たない。版を付けずに来るリクエストのうち、API トークンのクライアントと MCP、画面からでもヘッダーを付けられない
 *   リクエスト（同期の通知の WebSocket など）は、新しい機能に対応する前の Sendo と組み合わさっても、その機能を呼んで
 *   失敗したら使わずに動き続ける形で扱い、版で確かめずに通す。版を名乗る sendo-reader の画面のうち、ヘッダーを
 *   付けられるリクエストは、この扱いに頼らない。前提より古い API の版の Sendo に届けば、api-version.ts の確かめで
 *   断られる。版を確かめる前の Sendo との組み合わせは支えない
 *   （docs/decisions/container.md の 3、docs/decisions/api-version.md の 3、8）
 * - 認証は auth.ts のミドルウェア（アクセストークンか、ブラウザのセッションのクッキー）。画面が名乗る手元の
 *   ユーザーの確かめは user-id.ts で、このミドルウェアを通る入口（protectedApi）だけが比べる
 * - 返す画像の URL は、db/secrets.ts の imageSigner で中継の URL にする
 * - API の版（OpenAPI の info.version）は api-versions.ts、画面が名乗る版の確かめは api-version.ts
 *   （docs/decisions/api-version.md）。
 *   OpenAPI の定義は apiDocument で作り、/api/v1/openapi.json と spec/openapi.json で同じものを出す
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { MCP_ICON_PATH, MCP_ICON_PNG, MCP_ICON_TYPE } from "../mcp/icon";
import type { Platform } from "../platform";
import { activityApi } from "./activity";
import { activitySummaryApi } from "./activity-summary";
import { adminApi } from "./admin";
import { withApiVersion } from "./api-version";
import { API_VERSION } from "./api-versions";
import { articleTagsApi } from "./article-tags";
import { articlesApi } from "./articles";
import { authenticate, SESSION_COOKIE } from "./auth";
import { bellsApi } from "./bells";
import { discordApi } from "./discord";
import { feedsApi } from "./feeds";
import { foldersApi } from "./folders";
import { healthApi } from "./health";
import { defaultHook } from "./hook";
import { imagesApi } from "./images";
import { loginApi } from "./login";
import { meApi } from "./me";
import { notifyChanges } from "./notify-changes";
import { oauthApi } from "./oauth";
import { opmlApi } from "./opml";
import { pushApi } from "./push";
import { savedApi } from "./saved";
import { settingsApi } from "./settings";
import { statusUpdatesApi } from "./status-updates";
import { syncApi } from "./sync";
import { syncUpdatesApi } from "./sync-updates";
import { tagsApi } from "./tags";
import { tokensApi } from "./tokens";
import { translationsApi } from "./translations";
import { operationKey, withUserIdCheck } from "./user-id";
import { workspacesApi } from "./workspaces";

/** OpenAPI の定義の、paths 以外の部分。/api/v1/openapi.json と spec/openapi.json で同じものを使う */
export const OPENAPI_CONFIG = {
  openapi: "3.1.0",
  // API の版（docs/decisions/api-version.md の 2）
  info: { title: "Sendo API", version: String(API_VERSION) },
  // paths は /api/v1 からの相対で書かれる。クライアントが正しい URL を組み立てられるように示す
  servers: [{ url: "/api/v1" }],
  // アクセストークンか、ブラウザのセッションのクッキーのどちらか
  security: [{ bearerAuth: [] }, { sessionCookie: [] }],
};

const mcpIconRoute = createRoute({
  method: "get",
  path: MCP_ICON_PATH,
  summary: "MCP サーバーのアイコン",
  security: [],
  responses: {
    200: {
      description: "Sendo のアイコン",
      content: { [MCP_ICON_TYPE]: { schema: z.string().openapi({ format: "binary" }) } },
    },
  },
});

/** createApi が作った API ごとの、認証のミドルウェアを通る操作（user-id.ts の operationKey） */
const authenticatedOperations = new WeakMap<OpenAPIHono, ReadonlySet<string>>();

/**
 * OpenAPI の定義。版のヘッダーと断る応答（docs/decisions/api-version.md の 2、3）と、認証のミドルウェアを
 * 通る操作には、手元のユーザーを名乗るヘッダーと断る応答（docs/decisions/accounts.md の 6）も載せる
 */
export function apiDocument(api: OpenAPIHono) {
  return withUserIdCheck(
    withApiVersion(api.getOpenAPI31Document(OPENAPI_CONFIG)),
    authenticatedOperations.get(api) ?? new Set(),
  );
}

/**
 * REST API（/api/v1）。機能はすべてここから使えるようにする（API ファースト）。
 * 定義（OpenAPI）は /api/v1/openapi.json で公開し、spec/openapi.json にも書き出す
 * （pnpm openapi:generate。sendo-reader が型を作るのに使う）。
 */
export function createApi(platform: Platform) {
  const api = new OpenAPIHono({ defaultHook });

  // 定義は認証なしで読めるようにする（中身に秘密はない）
  api.get("/openapi.json", (c) => c.json(apiDocument(api)));
  api.openAPIRegistry.registerComponent("securitySchemes", "bearerAuth", {
    type: "http",
    scheme: "bearer",
    description: "アクセストークン（sendo_ で始まる）",
  });
  api.openAPIRegistry.registerComponent("securitySchemes", "sessionCookie", {
    type: "apiKey",
    in: "cookie",
    name: `__Host-${SESSION_COOKIE}`,
    description:
      "ブラウザのセッション（/auth/{provider}/login でログインすると置かれる）。状態を変えるリクエストは、同じオリジンのページからだけ受ける",
  });

  // 認証の要らない入口は、認証のミドルウェアより先に登録する（あとに登録したものには、
  // protectedApi の use("*") がかかる）
  api.route("/", loginApi(platform));
  // WebSocket の接続はブラウザのセッションと Origin を専用の入口で確認する。
  api.route("/", syncUpdatesApi(platform));
  // 管理者だけの、今の状態が変わったことの知らせ（docs/decisions/system-status.md の 15）。同じく専用の入口で確かめる
  api.route("/", statusUpdatesApi(platform));
  api.openapi(mcpIconRoute, (c) =>
    c.body(MCP_ICON_PNG, 200, {
      "content-type": MCP_ICON_TYPE,
      "cache-control": "public, max-age=86400",
    }),
  );

  const protectedApi = new OpenAPIHono({ defaultHook });
  protectedApi.use("*", authenticate(platform));
  // 状態を変えるリクエストが成功したら、通知の接続に知らせる（docs/decisions/sync.md の 9）
  protectedApi.use("*", notifyChanges(platform));
  protectedApi.route("/", meApi(platform));
  protectedApi.route("/", discordApi(platform));
  protectedApi.route("/", feedsApi(platform));
  protectedApi.route("/", articlesApi(platform));
  protectedApi.route("/", translationsApi(platform));
  protectedApi.route("/", activityApi(platform));
  protectedApi.route("/", activitySummaryApi(platform));
  // 利用者の健全性の指標（docs/decisions/user-health.md の 6）
  protectedApi.route("/", healthApi(platform));
  protectedApi.route("/", foldersApi(platform));
  protectedApi.route("/", workspacesApi(platform));
  protectedApi.route("/", imagesApi(platform));
  protectedApi.route("/", opmlApi(platform));
  protectedApi.route("/", savedApi(platform));
  protectedApi.route("/", bellsApi(platform));
  protectedApi.route("/", tagsApi(platform));
  protectedApi.route("/", articleTagsApi(platform));
  protectedApi.route("/", pushApi(platform));
  protectedApi.route("/", settingsApi(platform));
  protectedApi.route("/", syncApi(platform));
  protectedApi.route("/", tokensApi(platform));
  protectedApi.route("/", oauthApi(platform));
  // 管理者だけが読める API（docs/decisions/system-status.md の 6）
  protectedApi.route("/", adminApi(platform));

  api.route("/", protectedApi);
  authenticatedOperations.set(
    api,
    new Set(
      protectedApi.openAPIRegistry.definitions.flatMap((definition) =>
        definition.type === "route"
          ? [operationKey(definition.route.method, definition.route.path)]
          : [],
      ),
    ),
  );
  return api;
}
