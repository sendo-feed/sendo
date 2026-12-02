/**
 * 今の状態が変わったことの知らせ（docs/decisions/system-status.md の 15）。管理者だけがつなげる WebSocket の入口。
 * 認証は同期の通知（docs/decisions/sync.md の 9）と同じで、101 を返す前に、Origin とブラウザのセッションを確かめ、
 * そのユーザーが管理者（5）でなければ 403（admin_required）で断る。認証のミドルウェア（アクセストークンも受ける）
 * より先に登録する
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import { users } from "../db/schema";
import type { Platform } from "../platform";
import { isAdmin } from "./admin";
import { defaultHook } from "./hook";
import { ErrorSchema, errorBody } from "./schemas";
import { isUpgrade, websocketSession } from "./sync-updates";

const statusUpdatesRoute = createRoute({
  method: "get",
  path: "/admin/status/updates",
  summary: "今の状態が変わったことを WebSocket で受け取る（管理者だけ）",
  description: [
    '同じオリジンからセッションのクッキーで接続する（アクセストークンは受けない）。仕事を積んだ・取り出した・終えたときと、標本と見張りの判定が新しくなったときに {"type":"status_changed"} が届くので、GET /api/v1/admin/status を読み直す。知らせはプロセス全体で 1 秒にまとめ、値は載せない。積み残しの数が変わっただけでは届かない。知らせは重なることも欠けることもある。クライアントからはメッセージを送らない（docs/decisions/system-status.md の 15）。',
    "",
    "閉じるコードと意味は、同期の通知（GET /api/v1/sync/updates）と同じ。",
    "- 1001（going away）：Sendo が止まる、または入れ替わる",
    "- 1008（session ended）：セッションが切れたか、管理者でなくなった。クライアントからメッセージが届いたとき（client messages are not supported）も 1008 で閉じる",
    "- 1013（try again later）：接続の数の上限（1 人 4 本、全体 16 本。同期の通知の接続とは別に数える）に達した",
    "- そのほか（1006 など）：ネットワークの都合や、応答しない接続を切ったとき",
    "",
    "101 を返す前に断ったとき（下の 401、403、429、503）は、ブラウザの WebSocket からは状態コードが見えず、1006 で閉じたように見える。",
  ].join("\n"),
  security: [{ sessionCookie: [] }],
  responses: {
    101: { description: "WebSocket 接続を開始した" },
    400: {
      description:
        "切り替えが必要か、ハンドシェイクの形式が不正。通常の HTTP で受けた場合は本文なし",
      content: { "text/html": { schema: z.string() } },
    },
    401: { description: "有効なブラウザのセッションが必要" },
    403: {
      description:
        "管理者でない（admin_required）、公開オリジンと一致しない、または公開オリジンの設定が不正（本文なし）",
      content: { "application/json": { schema: ErrorSchema } },
    },
    429: { description: "WebSocket の接続数の上限に達した" },
    503: { description: "サーバーは終了処理中" },
  },
});

export function statusUpdatesApi(platform: Platform) {
  return new OpenAPIHono({ defaultHook }).openapi(statusUpdatesRoute, async (c) => {
    const checked = await websocketSession(c, platform);
    if ("response" in checked) return checked.response;
    const user = await platform.db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, checked.session.userId))
      .get();
    if (user === undefined || !isAdmin(platform.auth, user)) {
      return c.json(errorBody("admin_required", "this API is only for administrators"), 403);
    }
    if (!isUpgrade(c)) return c.body(null, 400);
    return platform.statusUpdates.connect(c, checked.session);
  });
}
