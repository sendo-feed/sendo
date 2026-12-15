import { describe, expect, it, vi } from "vitest";
import { insertArticles } from "../../src/db/articles";
import { createSession } from "../../src/db/sessions";
import { createAccessToken } from "../../src/db/tokens";
import {
  addToInbox,
  createSessionHeaders,
  createTestPlatform,
  createUser,
  requestApp,
  statementHook,
  subscribeFeed,
  TEST_USER,
  uniqueUrl,
} from "../helpers";

// 画面が名乗る手元のユーザーの確かめ（docs/decisions/accounts.md の 6）。本番と同じ入口（HTTP のリクエスト）から呼ぶ

const HEADER = "Sendo-User-Id";

type Platform = Parameters<typeof requestApp>[0];

/** DB に書き込む文（何も書き込まないことを確かめる） */
const WRITE = /^\s*(insert|update|delete|replace)\b/i;

/** 書き込む文を数える platform。fired() が true なら、何かを書き込んだ */
function watchedPlatform(overrides: Parameters<typeof createTestPlatform>[0] = {}) {
  const hook = statementHook(WRITE, async () => {});
  const { platform } = createTestPlatform({ ...overrides, db: hook.db });
  return { platform, wrote: hook.fired };
}

/** 未読の記事を 1 つ持つユーザー（セッションと、アクセストークン） */
async function userWithUnread(platform: Platform) {
  const user = await createUser();
  const now = new Date();
  const feed = await subscribeFeed(platform, { userId: user.id, now });
  const articleId = crypto.randomUUID();
  await insertArticles(platform.db, [
    {
      id: articleId,
      feedId: feed.id,
      guid: articleId,
      url: null,
      title: "a",
      summary: null,
      author: null,
      publishedAt: now,
      createdAt: now,
    },
  ]);
  await addToInbox(platform, [
    { articleId, feedId: feed.id, publishedAt: now, receivedAt: now, userId: user.id },
  ]);
  const session = await createSessionHeaders(user.id);
  return { ...user, articleId, session };
}

async function unreadIds(platform: Platform, token: string) {
  const res = await requestApp(platform, "/api/v1/articles?state=unread", { token });
  return ((await res.json()) as { items: { id: string }[] }).items.map((item) => item.id);
}

async function expectMismatch(res: Response) {
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({
    error: { code: "user_mismatch", message: expect.any(String) },
  });
}

describe("名乗ったユーザーと違う求め", () => {
  it("既読・購読・設定の書き込みを 409（user_mismatch）で断り、何も書き込まない（セッション）", async () => {
    const { platform: seedPlatform } = createTestPlatform();
    const user = await userWithUnread(seedPlatform);
    const other = await createUser();
    const fetch = vi.fn(async () => new Response("not found", { status: 404 }));
    const { platform, wrote } = watchedPlatform({ fetch });
    const headers = { ...user.session, [HEADER]: other.id };

    const requests: [string, RequestInit & { json: unknown }][] = [
      ["/api/v1/articles/mark-read", { method: "POST", json: { ids: [user.articleId] } }],
      ["/api/v1/feeds", { method: "POST", json: { url: uniqueUrl() } }],
      [
        "/api/v1/settings/mobile",
        { method: "PATCH", json: { put: [{ name: "theme", value: "dark" }] } },
      ],
    ];
    for (const [path, init] of requests) {
      await expectMismatch(await requestApp(platform, path, { ...init, token: null, headers }));
    }

    expect(wrote()).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(await unreadIds(seedPlatform, user.token)).toEqual([user.articleId]);
    const feeds = await requestApp(seedPlatform, "/api/v1/feeds", { token: user.token });
    expect(((await feeds.json()) as { items: unknown[] }).items).toHaveLength(1);
  });

  it("アクセストークンで名乗っても同じに断り、最後に使った時刻も書き直さない", async () => {
    const { platform: seedPlatform } = createTestPlatform();
    const user = await userWithUnread(seedPlatform);
    const { platform, wrote } = watchedPlatform();

    const res = await requestApp(platform, "/api/v1/articles/mark-read", {
      method: "POST",
      token: user.token,
      headers: { [HEADER]: TEST_USER.id },
      json: { ids: [user.articleId] },
    });

    await expectMismatch(res);
    expect(wrote()).toBe(false);
    expect(await unreadIds(seedPlatform, user.token)).toEqual([user.articleId]);
  });

  it("セッションの期限を延ばさず、クッキーも置き直さない", async () => {
    const now = new Date();
    const { platform: seedPlatform } = createTestPlatform();
    const user = await createUser();
    // 最後に使ってから 2 時間たったセッション（名乗りが合えば延ばす）
    const { token } = await createSession(seedPlatform.db, {
      userId: user.id,
      now: new Date(now.getTime() - 2 * 60 * 60 * 1000),
    });
    const cookie = `__Host-sendo_session=${token}`;
    const { platform, wrote } = watchedPlatform({ now: () => now });

    const res = await requestApp(platform, "/api/v1/me", {
      token: null,
      headers: { cookie, [HEADER]: TEST_USER.id },
    });

    await expectMismatch(res);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(wrote()).toBe(false);

    // 名乗りが合えば、同じセッションの期限を延ばす
    const matched = await requestApp(platform, "/api/v1/me", {
      token: null,
      headers: { cookie, [HEADER]: user.id },
    });
    expect(matched.status).toBe(200);
    expect(matched.headers.get("set-cookie")).toContain("__Host-sendo_session=");
    expect(wrote()).toBe(true);
  });

  it.each([
    ["空", ""],
    ["ID の形でない", "not a user id"],
    ["大文字と小文字だけが違う", "TEST-USER"],
    ["同じ ID を 2 つ重ねた", "test-user, test-user"],
  ])("値が%s（%j）なら、違う ID として断る", async (_label, value) => {
    const { platform, wrote } = watchedPlatform();
    const { cookie, "sec-fetch-site": site } = await createSessionHeaders(TEST_USER.id);
    const headers = new Headers({ cookie, "sec-fetch-site": site });
    headers.set(HEADER, value);

    const res = await requestApp(platform, "/api/v1/folders", {
      method: "POST",
      token: null,
      headers,
      json: { name: crypto.randomUUID() },
    });

    await expectMismatch(res);
    expect(wrote()).toBe(false);
  });
});

describe("名乗ったユーザーと同じ求めと、名乗らない求め", () => {
  it("同じ ID なら、今までどおり処理する", async () => {
    const { platform } = createTestPlatform();
    const user = await userWithUnread(platform);

    const res = await requestApp(platform, "/api/v1/articles/mark-read", {
      method: "POST",
      token: null,
      headers: { ...user.session, [HEADER]: user.id },
      json: { ids: [user.articleId] },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ updated: 1 });
    expect(await unreadIds(platform, user.token)).toEqual([]);
  });

  it("ヘッダーがなければ、確かめずに処理する（セッション、アクセストークン）", async () => {
    const { platform } = createTestPlatform();
    const bySession = await userWithUnread(platform);
    const byToken = await userWithUnread(platform);

    const session = await requestApp(platform, "/api/v1/articles/mark-read", {
      method: "POST",
      token: null,
      headers: bySession.session,
      json: { ids: [bySession.articleId] },
    });
    const token = await requestApp(platform, "/api/v1/articles/mark-read", {
      method: "POST",
      token: byToken.token,
      json: { ids: [byToken.articleId] },
    });

    expect([session.status, token.status]).toEqual([200, 200]);
    expect(await unreadIds(platform, bySession.token)).toEqual([]);
    expect(await unreadIds(platform, byToken.token)).toEqual([]);
  });

  it("ログインしていない求めは、ヘッダーがあっても 401", async () => {
    const { platform } = createTestPlatform();
    for (const headers of [
      { [HEADER]: TEST_USER.id },
      { [HEADER]: "someone-else" },
      { [HEADER]: TEST_USER.id, cookie: "__Host-sendo_session=unknown" },
      { [HEADER]: TEST_USER.id, authorization: "Bearer sendo_wrong" },
    ]) {
      const res = await requestApp(platform, "/api/v1/feeds", { token: null, headers });
      expect(res.status).toBe(401);
    }
  });
});

describe("比べる順", () => {
  it("版の確かめのあと（版が合わなければ 412）", async () => {
    const { platform } = createTestPlatform();
    const res = await requestApp(platform, "/api/v1/feeds", {
      headers: { "Sendo-Api-Version": "999999", [HEADER]: "someone-else" },
    });
    expect(res.status).toBe(412);
  });

  it("状態を変えるリクエストの確かめ（同じオリジン）より前", async () => {
    const { platform, wrote } = watchedPlatform();
    const { cookie } = await createSessionHeaders(TEST_USER.id);
    const send = (userId: string) =>
      requestApp(platform, "/api/v1/folders", {
        method: "POST",
        token: null,
        headers: { cookie, "sec-fetch-site": "cross-site", [HEADER]: userId },
        json: { name: crypto.randomUUID() },
      });

    await expectMismatch(await send("someone-else"));
    // 名乗りが合えば、同じリクエストはほかのサイトからのものとして断られる
    expect((await send(TEST_USER.id)).status).toBe(403);
    expect(wrote()).toBe(false);
  });

  it("本文を読む前（読めない本文でも 409）", async () => {
    const { platform } = createTestPlatform();
    const send = (userId: string) =>
      requestApp(platform, "/api/v1/folders", {
        method: "POST",
        headers: { [HEADER]: userId, "content-type": "application/json" },
        body: "{",
      });

    await expectMismatch(await send("someone-else"));
    expect((await send(TEST_USER.id)).status).toBe(400);
  });

  it("購読の手続きの同時の数の上限より前で、上限に数えない", async () => {
    let release!: () => void;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetched: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      fetched.push(url.href);
      await holding;
      return new Response("not found", { status: 404 });
    };
    const { platform } = createTestPlatform({ fetch });
    const user = await createUser();
    const subscribe = (headers: Record<string, string> = {}) =>
      requestApp(platform, "/api/v1/feeds", {
        method: "POST",
        token: user.token,
        headers,
        json: { url: uniqueUrl() },
      });

    // 同じ利用者で 2 本ちょうどまで進める
    const running = [subscribe(), subscribe()];
    await vi.waitFor(() => expect(fetched.length).toBeGreaterThanOrEqual(2));
    const before = fetched.length;
    const mismatched = await subscribe({ [HEADER]: TEST_USER.id });
    const busy = await subscribe({ [HEADER]: user.id });
    release();
    await Promise.all(running);

    await expectMismatch(mismatched);
    // 上限に達していたことを、名乗りの合う求めで確かめる
    expect(busy.status).toBe(429);
    expect(fetched.length).toBe(before);
    // 終わったあとは、断った求めの分も残らず、2 本とも受ける
    const after = await Promise.all([subscribe(), subscribe()]);
    expect(after.map((res) => res.status)).not.toContain(429);
  });
});

describe("認証のミドルウェアを通らない入口では比べない", () => {
  it("ログアウトは、違う ID を名乗ってもログアウトする", async () => {
    const { platform } = createTestPlatform();
    const headers = await createSessionHeaders(TEST_USER.id);

    const res = await requestApp(platform, "/api/v1/auth/logout", {
      method: "POST",
      token: null,
      headers: { ...headers, [HEADER]: "someone-else" },
    });

    expect(res.status).toBe(204);
    const me = await requestApp(platform, "/api/v1/me", { token: null, headers });
    expect(me.status).toBe(401);
  });

  it("同期の通知と管理者の知らせの接続は、名乗りによらず同じに答える", async () => {
    const { platform } = createTestPlatform();
    const headers = await createSessionHeaders(TEST_USER.id);
    for (const path of ["/api/v1/sync/updates", "/api/v1/admin/status/updates"]) {
      const plain = await requestApp(platform, path, { token: null, headers });
      const claimed = await requestApp(platform, path, {
        token: null,
        headers: { ...headers, [HEADER]: "someone-else" },
      });
      expect(claimed.status).toBe(plain.status);
      expect(claimed.status).not.toBe(409);
    }
  });

  it("MCP と OAuth の認可サーバーは、名乗りを見ない", async () => {
    const { platform } = createTestPlatform();
    const metadata = (headers: Record<string, string>) =>
      requestApp(platform, "/.well-known/oauth-authorization-server", { token: null, headers });
    const claimed = await metadata({ [HEADER]: "someone-else" });
    expect(claimed.status).toBe((await metadata({})).status);
    expect(claimed.status).not.toBe(409);

    const { token } = await createAccessToken(platform.db, {
      userId: TEST_USER.id,
      name: "agent",
      now: new Date(),
      purpose: "mcp",
      scopes: ["read"],
    });
    const mcp = await requestApp(platform, "/mcp", {
      method: "POST",
      token,
      headers: { [HEADER]: "someone-else", accept: "application/json, text/event-stream" },
      json: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "0.0.0" },
        },
      },
    });
    expect(mcp.status).toBe(200);
  });
});

describe("OpenAPI の定義", () => {
  it("認証のミドルウェアを通る操作にだけ、名乗るヘッダーと 409 を載せる", async () => {
    const { platform } = createTestPlatform();
    const res = await requestApp(platform, "/api/v1/openapi.json", { token: null });
    type Operation = { parameters?: { $ref?: string }[]; responses: Record<string, unknown> };
    const document = (await res.json()) as { paths: Record<string, Record<string, Operation>> };
    const claims = (path: string, method: string) =>
      (document.paths[path]?.[method]?.parameters ?? []).some(
        (parameter) => parameter.$ref === "#/components/parameters/SendoUserId",
      );

    expect(claims("/feeds", "post")).toBe(true);
    expect(claims("/me", "get")).toBe(true);
    expect(document.paths["/feeds"]?.post?.responses["409"]).toEqual({
      $ref: "#/components/responses/UserMismatch",
    });
    for (const [path, method] of [
      ["/auth/logout", "post"],
      ["/auth/{provider}/login", "get"],
      ["/sync/updates", "get"],
      ["/admin/status/updates", "get"],
    ] as const) {
      expect(claims(path, method)).toBe(false);
    }
  });
});
