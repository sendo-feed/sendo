import { beforeEach, describe, expect, it, vi } from "vitest";
import { insertArticles } from "../../src/db/articles";
import { testDb } from "../db";
import {
  addToInbox,
  createSessionHeaders,
  createTestPlatform,
  requestApp,
  subscribeFeed,
  TEST_USER,
} from "../helpers";

// 受け入れる最も古い版より 1 つ古い版（client_outdated）を確かめられるよう、版を差し替える。
// 確かめは本番と同じ入口（createApp）から通る
vi.mock("../../src/api/api-versions", () => ({ API_VERSION: 3, MIN_CLIENT_API_VERSION: 2 }));

const HEADER = "Sendo-Api-Version";
const NOW = new Date("2026-12-01T00:00:00Z");

type Platform = Parameters<typeof requestApp>[0];

async function seed() {
  await testDb.exec("DELETE FROM feeds");
  const { platform } = createTestPlatform({ now: () => NOW });
  const feed = await subscribeFeed(platform, { now: NOW });
  await insertArticles(platform.db, [
    {
      id: "a1",
      feedId: feed.id,
      guid: "a1",
      url: null,
      title: "a1",
      summary: null,
      author: null,
      publishedAt: NOW,
      createdAt: NOW,
    },
  ]);
  await addToInbox(platform, [
    { articleId: "a1", feedId: feed.id, publishedAt: NOW, receivedAt: NOW },
  ]);
  return platform;
}

/** 画面と同じく、セッションのクッキーで既読にする。version が null ならヘッダーを付けない */
async function markReadFromScreen(platform: Platform, version: string | null) {
  const headers: Record<string, string> = await createSessionHeaders(TEST_USER.id);
  if (version !== null) headers[HEADER] = version;
  return requestApp(platform, "/api/v1/articles/mark-read", {
    method: "POST",
    token: null,
    headers,
    json: { ids: ["a1"] },
  });
}

async function unreadIds(platform: Platform) {
  const res = await requestApp(platform, "/api/v1/articles?state=unread");
  const body = (await res.json()) as { items: { id: string }[] };
  return body.items.map((item) => item.id);
}

async function expectRejected(res: Response, code: string) {
  expect(res.status).toBe(412);
  expect(await res.json()).toEqual({ error: { code, message: expect.any(String) } });
}

describe("画面が名乗る API の版", () => {
  let platform: Platform;
  beforeEach(async () => {
    platform = await seed();
  });

  it("API の版と同じなら、今までどおり処理する", async () => {
    const res = await markReadFromScreen(platform, "3");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ updated: 1 });
    expect(await unreadIds(platform)).toEqual([]);
  });

  it("受け入れる最も古い版とちょうど同じなら、処理する", async () => {
    const res = await markReadFromScreen(platform, "2");

    expect(res.status).toBe(200);
    expect(await unreadIds(platform)).toEqual([]);
  });

  it("受け入れる最も古い版より 1 つ古ければ、client_outdated で断り、既読にしない", async () => {
    await expectRejected(await markReadFromScreen(platform, "1"), "client_outdated");
    expect(await unreadIds(platform)).toEqual(["a1"]);
  });

  it("API の版より 1 つ新しければ、server_outdated で断り、既読にしない", async () => {
    await expectRejected(await markReadFromScreen(platform, "4"), "server_outdated");
    expect(await unreadIds(platform)).toEqual(["a1"]);
  });

  it.each([
    ["数でない", "abc"],
    ["空", ""],
    ["先頭に 0 がある", "03"],
    ["10 桁", "1000000000"],
    ["負", "-3"],
    ["小数", "3.0"],
  ])("%s（%j）なら、invalid_api_version で断り、既読にしない", async (_label, value) => {
    await expectRejected(await markReadFromScreen(platform, value), "invalid_api_version");
    expect(await unreadIds(platform)).toEqual(["a1"]);
  });

  it("ヘッダーがなければ確かめない（版を名乗らない画面、API トークンのクライアント）", async () => {
    expect((await markReadFromScreen(platform, null)).status).toBe(200);
    expect(await unreadIds(platform)).toEqual([]);

    const other = await seed();
    const res = await requestApp(other, "/api/v1/articles/mark-read", {
      method: "POST",
      json: { ids: ["a1"] },
    });
    expect(await res.json()).toEqual({ updated: 1 });
  });
});

describe("版を比べる順", () => {
  it("認証のいらないパスでも、先に比べる", async () => {
    const { platform } = createTestPlatform();
    for (const path of [
      "/healthz",
      "/api/v1/openapi.json",
      "/.well-known/oauth-authorization-server",
    ]) {
      await expectRejected(
        await requestApp(platform, path, { token: null, headers: { [HEADER]: "4" } }),
        "server_outdated",
      );
      expect(
        (await requestApp(platform, path, { token: null, headers: { [HEADER]: "3" } })).status,
      ).not.toBe(412);
    }
  });

  it("ログインしていないリクエストは、認証より先に比べる", async () => {
    const { platform } = createTestPlatform();
    await expectRejected(
      await requestApp(platform, "/api/v1/feeds", { token: null, headers: { [HEADER]: "1" } }),
      "client_outdated",
    );
    expect(
      (await requestApp(platform, "/api/v1/feeds", { token: null, headers: { [HEADER]: "3" } }))
        .status,
    ).toBe(401);
  });

  it("状態を変えるリクエストの確かめ（同じオリジン）より先に比べる", async () => {
    const { platform } = createTestPlatform();
    const { cookie } = await createSessionHeaders(TEST_USER.id);
    const send = (version: string) =>
      requestApp(platform, "/api/v1/folders", {
        method: "POST",
        token: null,
        headers: { cookie, "sec-fetch-site": "cross-site", [HEADER]: version },
        json: { name: "x" },
      });
    await expectRejected(await send("4"), "server_outdated");
    // 版が合えば、同じリクエストはほかのサイトからのものとして断られる
    expect((await send("3")).status).toBe(403);
  });

  it("本文を読む前に比べる（読めない本文でも 412）", async () => {
    const { platform } = createTestPlatform();
    const res = await requestApp(platform, "/api/v1/folders", {
      method: "POST",
      headers: { [HEADER]: "abc", "content-type": "application/json" },
      body: "{",
    });
    await expectRejected(res, "invalid_api_version");
    // 版が合えば、同じ本文は読めない本文として断られる
    const matched = await requestApp(platform, "/api/v1/folders", {
      method: "POST",
      headers: { [HEADER]: "3", "content-type": "application/json" },
      body: "{",
    });
    expect(matched.status).toBe(400);
  });

  it("MCP でも、ヘッダーを付ければ先に比べる", async () => {
    const { platform } = createTestPlatform();
    await expectRejected(
      await requestApp(platform, "/mcp", {
        method: "POST",
        headers: { [HEADER]: "4", "content-type": "application/json" },
        json: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      }),
      "server_outdated",
    );
  });
});
