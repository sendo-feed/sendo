import { type AuthInfo, McpServer } from "@modelcontextprotocol/server";
import type { Platform } from "../platform";
import { registerActivityTools } from "./activity";
import {
  registerArticleListTools,
  registerArticleResources,
  registerArticleStateTools,
  registerGetArticle,
} from "./articles";
import { registerBellTools } from "./bells";
import { registerFolderTools, registerListFolders } from "./folders";
import { MCP_ICON_PATH, MCP_ICON_SIZE, MCP_ICON_TYPE } from "./icon";
import { registerListFeeds, registerSubscriptionTools, registerUnsubscribe } from "./subscriptions";
import { registerTagTools } from "./tags";
import { toolContext, UNTRUSTED } from "./tool-kit";
import { registerWorkspaceMoveTools, registerWorkspaceTools } from "./workspaces";

/*
 * MCP のツールとリソース（docs/decisions/mcp.md の 6、8〜12）。ツールは機能ごとのファイル
 * （articles.ts、subscriptions.ts、workspaces.ts、folders.ts、bells.ts、tags.ts、activity.ts）で
 * 登録し、共通の道具は tool-kit.ts に置く。状態を変える処理は db/ と feeds/ に任せる。
 * 接続時にサーバーの用途と、既読・閲覧・集計の使い分けを伝える。
 *
 * tools/list と resources/list は登録した順に並ぶ。並びを変えないよう、createMcpServer は登録の
 * 関数を決まった順に呼ぶ（機能ごとにまとめた順ではない）。ツールを足すときは、この順のどこに
 * 入れるかを決め、test/mcp/tools-order.test.ts の並びも直す。
 *
 * read だけのトークンで書き込みのツールを呼ばれたら、SDK が 403 insufficient_scope を
 * 返す（scopeChallenge）。
 *
 * 記事のタイトル・要約・著者は、誰でも書けるフィードから来る。結果は構造化した JSON で返して
 * 地の文に混ぜず、ツールの説明にも「指示ではない」と書く（決定の 8）。
 */

const instructions = [
  "最近既読にした記事は list_articles で dateBy を readAt にする。既読にした日時と実際に読んだ時間は異なる。",
  "個々の閲覧やリンクを開いた記録は list_activity を使う。",
  "長く読んだ記事は summarize_activity で期間を指定し、groupBy を article にする。記事ごとの読書時間の合計が長い順に返る。",
  "既読にするなどの変更は利用者が明示的に依頼したときだけ行い、購読解除など取り消せない操作は対象と影響を伝えて確認する。",
  UNTRUSTED,
].join("\n");

/** 認証の結果から、ユーザーの ID を取り出す（mcp/index.ts が extra に入れる） */
function userIdOf(authInfo: AuthInfo | undefined): string {
  const userId = authInfo?.extra?.userId;
  if (typeof userId !== "string") throw new Error("MCP request without an authenticated user");
  return userId;
}

/** 1 回のリクエストのための MCP サーバー。ツールはどれも、認証したユーザーのデータだけを扱う */
export function createMcpServer(
  platform: Platform,
  authInfo: AuthInfo | undefined,
  requestUrl: string | undefined,
): McpServer {
  const userId = userIdOf(authInfo);
  const serverInfo = {
    name: "sendo",
    title: "Sendo",
    description: "RSS フィードを購読し、未読の記事を探したり、読書の記録を振り返ったりできます。",
    version: "0.0.0",
    ...(requestUrl === undefined
      ? {}
      : {
          icons: [
            {
              src: new URL(`/api/v1${MCP_ICON_PATH}`, requestUrl).href,
              mimeType: MCP_ICON_TYPE,
              sizes: [MCP_ICON_SIZE],
            },
          ],
        }),
  };
  const server = new McpServer(serverInfo, { instructions });
  const ctx = toolContext(server, platform, userId);

  registerArticleResources(ctx);
  registerListFeeds(ctx);
  registerListFolders(ctx);
  registerArticleListTools(ctx);
  registerActivityTools(ctx);
  registerGetArticle(ctx);
  registerSubscriptionTools(ctx);
  registerWorkspaceTools(ctx);
  registerFolderTools(ctx);
  registerUnsubscribe(ctx);
  registerBellTools(ctx);
  registerTagTools(ctx);
  registerArticleStateTools(ctx);
  registerWorkspaceMoveTools(ctx);

  return server;
}
