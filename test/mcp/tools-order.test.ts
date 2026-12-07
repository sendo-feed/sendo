import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app";
import { createAccessToken } from "../../src/db/tokens";
import { createTestPlatform, createUser } from "../helpers";

/*
 * tools/list と resources/list の並び。ツールの登録は機能ごとのファイルに分けてあり、
 * createMcpServer が呼ぶ順で並びが決まる。並べ替えずに比べ、ファイルを分けたり足したりしても
 * 並びが変わらないことを確かめる。
 */

const MCP_URL = "https://sendo.example.com/mcp";

async function connect() {
  const user = await createUser();
  const { platform } = createTestPlatform();
  const { token } = await createAccessToken(platform.db, {
    userId: user.id,
    name: "agent",
    now: new Date(),
    purpose: "mcp",
    scopes: ["read", "write"],
  });
  const client = new Client({ name: "sendo-test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(MCP_URL), {
      fetch: async (input, init) =>
        createApp(platform).request(input instanceof Request ? input : String(input), init),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

describe("MCP のツールとリソースの並び", () => {
  it("tools/list は、登録した順のまま返す", async () => {
    const client = await connect();

    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name)).toEqual([
      "list_feeds",
      "list_folders",
      "get_unread",
      "list_articles",
      "search_articles",
      "summarize_activity",
      "list_activity",
      "get_article",
      "preview_subscription",
      "subscribe",
      "move_feed",
      "rename_feed",
      "list_workspaces",
      "create_workspace",
      "rename_workspace",
      "delete_workspace",
      "create_folder",
      "rename_folder",
      "delete_folder",
      "unsubscribe",
      "list_bells",
      "add_bell",
      "remove_bell",
      "list_tag_candidates",
      "list_tag_rejections",
      "reject_tag_candidate",
      "restore_tag_candidate",
      "mark_read",
      "star",
      "preview_workspace_move",
      "move_workspace_subscriptions",
    ]);
  });

  it("resources/list は、登録した順のまま返す", async () => {
    const client = await connect();

    const { resources } = await client.listResources();

    expect(resources.map((resource) => resource.uri)).toEqual([
      "sendo://feeds",
      "sendo://unread/today",
    ]);
  });
});
