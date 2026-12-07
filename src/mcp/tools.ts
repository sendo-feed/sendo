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
import { toolContext } from "./tool-kit";
import { registerWorkspaceMoveTools, registerWorkspaceTools } from "./workspaces";

/*
 * MCP のツールとリソース（docs/decisions/mcp.md の 6、8〜12）。ツールは機能ごとのファイル
 * （articles.ts、subscriptions.ts、workspaces.ts、folders.ts、bells.ts、tags.ts、activity.ts）で
 * 登録し、共通の道具は tool-kit.ts に置く。状態を変える処理は db/ と feeds/ に任せる。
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
  const server = new McpServer({
    name: "sendo",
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
  });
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
