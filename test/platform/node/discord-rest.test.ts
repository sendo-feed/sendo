import { expect, it, onTestFinished, vi } from "vitest";
import { getDiscordMessages } from "../../../src/discord/client";
import { FetchTimeBudget, withFetchSource } from "../../../src/fetcher/fetch-time-budget";
import { createNodePlatform } from "../../../src/platform/node";
import { createDiscordBotFetch } from "../../../src/platform/node/discord-rest";
import { createSqliteJobQueue } from "../../../src/platform/node/job-queue";
import { defaultConfigValues } from "../../../src/platform/resolve-config-values";
import { createExternalCallCounter, NO_RESPONSE } from "../../../src/system-status/external-calls";
import { testDatabase } from "../../db";
import {
  fakeFetch,
  inThreadHeavyRead,
  unusedNative,
  unusedStatusUpdates,
  unusedSyncUpdates,
} from "../../helpers";

const API = "https://discord.com/api/v10";
const TOKEN = "test-bot-token";
const bot = { headers: { authorization: `Bot ${TOKEN}` } };

it.each(["relative", "absolute"])(
  "同じ枠を %s の期限まで止め、別のサーバーは取得できる",
  async (form) => {
    let time = 10_000;
    const lastInBucket = Promise.withResolvers<Response>();
    const upstream = fakeFetch((url) => {
      if (url.pathname === "/api/v10/guilds/201/members/501") return lastInBucket.promise;
      return Response.json({}, { headers: { "x-ratelimit-bucket": "guild-bucket" } });
    });
    const fetch = createDiscordBotFetch(upstream.fetch, TOKEN, () => time);
    await fetch(`${API}/guilds/201`, bot);

    const reading = fetch(`${API}/guilds/201/members/501`, bot);
    await vi.waitFor(() => expect(upstream.calls).toHaveLength(2));
    const blocked = expect(fetch(`${API}/guilds/201`, bot)).rejects.toMatchObject({
      code: "rate_limited",
      retryAfterMs: 250,
    });
    const independent = fetch(`${API}/guilds/202`, bot);
    expect(upstream.calls).toHaveLength(2);
    lastInBucket.resolve(
      Response.json(
        {},
        {
          headers: {
            "x-ratelimit-bucket": "guild-bucket",
            "x-ratelimit-remaining": "0",
            ...(form === "relative"
              ? { "x-ratelimit-reset-after": "0.250" }
              : {
                  date: new Date(time).toUTCString(),
                  "x-ratelimit-reset": "10.25",
                }),
          },
        },
      ),
    );
    expect((await reading).status).toBe(200);
    await blocked;
    expect((await independent).status).toBe(200);
    expect(upstream.calls).toHaveLength(3);

    time += 249;
    await expect(fetch(`${API}/guilds/201/members/502`, bot)).rejects.toMatchObject({
      code: "rate_limited",
      retryAfterMs: 1,
    });
    expect(upstream.calls).toHaveLength(3);
    time++;
    expect((await fetch(`${API}/guilds/201/members/502`, bot)).status).toBe(200);
    expect(upstream.calls).toHaveLength(4);
  },
);

it("本文で返った Bot 全体の 429 は別の枠にも適用し、期限後に再開する", async () => {
  let time = 10_000;
  const upstream = fakeFetch((url) =>
    url.pathname.endsWith("/201")
      ? Response.json({ retry_after: 0.5, global: true }, { status: 429 })
      : Response.json({}),
  );
  const fetch = createDiscordBotFetch(upstream.fetch, TOKEN, () => time);
  await expect(fetch(`${API}/guilds/201`, bot)).rejects.toMatchObject({
    code: "rate_limited",
    retryAfterMs: 500,
  });
  await expect(fetch(`${API}/channels/301/messages`, bot)).rejects.toMatchObject({
    code: "rate_limited",
    retryAfterMs: 500,
  });
  expect(upstream.calls).toHaveLength(1);
  expect((await fetch(`${API}/oauth2/token`, { method: "POST" })).status).toBe(200);
  time += 500;
  expect((await fetch(`${API}/channels/301/messages`, bot)).status).toBe(200);
  expect(upstream.calls).toHaveLength(3);
});

it.each([
  {
    headers: new Headers({ "retry-after": "999999999999999" }),
    body: { retry_after: 2 },
    expected: 2_000,
  },
  {
    headers: new Headers({ "x-ratelimit-reset": "1" }),
    body: { retry_after: -0.0001 },
    expected: undefined,
  },
])("429 の無効な待機を除外して有効な値 $expected を返す", async ({ headers, body, expected }) => {
  const upstream = fakeFetch(() => Response.json(body, { status: 429, headers }));
  const fetch = createDiscordBotFetch(upstream.fetch, TOKEN, () => 10_000);
  await expect(fetch(`${API}/guilds/201`, bot)).rejects.toMatchObject({
    code: "rate_limited",
    retryAfterMs: expected,
  });
});

it("429 の本文が壊れてもヘッダーで分かった待機を返す", async () => {
  const upstream = fakeFetch(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("connection closed after headers"));
          },
        }),
        { status: 429, headers: { "retry-after": "2" } },
      ),
  );
  const fetch = createDiscordBotFetch(upstream.fetch, TOKEN, () => 10_000);
  await expect(fetch(`${API}/guilds/201`, bot)).rejects.toMatchObject({
    code: "rate_limited",
    retryAfterMs: 2_000,
  });
  await expect(fetch(`${API}/guilds/201`, bot)).rejects.toMatchObject({
    code: "rate_limited",
    retryAfterMs: 2_000,
  });
  expect(upstream.calls).toHaveLength(1);
});

it("Node の組み立てで Bot の読み取りに制限を反映し、通信失敗のあとも送信を続ける", async () => {
  const first = Promise.withResolvers<Response>();
  const upstream = fakeFetch((url) => {
    if (url.pathname === "/api/v10/channels/201/messages") return first.promise;
    return Response.json([], {
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset-after": "60",
      },
    });
  });
  const platform = createNodePlatform({
    configValues: defaultConfigValues(),
    db: testDatabase.db,
    heavyRead: inThreadHeavyRead(testDatabase.db),
    jobs: createSqliteJobQueue(testDatabase.db),
    fetch: upstream.fetch,
    env: {
      DISCORD_CLIENT_ID: "101",
      DISCORD_CLIENT_SECRET: "test-secret",
      DISCORD_BOT_TOKEN: TOKEN,
      READER_URL: "https://reader.example.com",
    },
    ...unusedNative,
    syncUpdates: unusedSyncUpdates,
    statusUpdates: unusedStatusUpdates,
  });
  const discord = platform.discord;
  if (!discord) throw new Error("Discord is not configured");
  const read = (channel: string) => getDiscordMessages(platform.fetch, discord, channel, "0");
  const timeout = vi.spyOn(AbortSignal, "timeout");
  onTestFinished(() => timeout.mockRestore());
  const before = expect(read("201")).rejects.toMatchObject({ code: "network" });
  const after = read("202");
  await vi.waitFor(() => expect(upstream.calls).toHaveLength(1));
  expect(timeout.mock.calls).toEqual([[10_000]]);
  first.reject(new Error("connection closed"));
  await before;
  expect(await after).toEqual([]);
  expect(timeout.mock.calls).toEqual([[10_000], [10_000]]);
  await expect(read("202")).rejects.toMatchObject({
    code: "rate_limited",
  });
  expect(upstream.calls).toHaveLength(2);
  expect((await platform.fetch("https://example.com/rss")).status).toBe(200);
  expect(upstream.calls).toHaveLength(3);
});

it("Bot の要求を、外のサービスの失敗として数える。チャンネルごとの 403 ／ 404 と Bot 全体でない 429 は数えない", async () => {
  const counter = createExternalCallCounter();
  const replies: (() => Response)[] = [
    () => Response.json({ id: "1" }),
    // チャンネルの権限がない（利用者が直すもの）
    () => Response.json({ code: 50001 }, { status: 403 }),
    () => Response.json({ code: 10003 }, { status: 404 }),
    // エラーコードのない 403（プロキシなどが全部の要求を断る）
    () => new Response("forbidden", { status: 403 }),
    // トークンの失効
    () => Response.json({ code: 0 }, { status: 401 }),
    () => new Response(null, { status: 502 }),
    () => {
      throw new TypeError("fetch failed");
    },
  ];
  const upstream = fakeFetch(() => (replies.shift() ?? (() => Response.json({})))());
  let time = 10_000;
  const fetch = createDiscordBotFetch(upstream.fetch, TOKEN, () => time, counter);
  const responses: Response[] = [];
  for (let i = 0; i < 6; i++) responses.push(await fetch(`${API}/channels/${i}`, bot));
  await expect(fetch(`${API}/channels/9`, bot)).rejects.toThrow("fetch failed");
  // 呼び出し元は、数える側が写しを読んだあとも本文を読める
  expect(await responses[1]?.json()).toEqual({ code: 50001 });
  expect(upstream.calls).toHaveLength(7);

  // Bot 全体でない 429 は待機で扱い、Bot 全体の 429 は数える
  const limited = createDiscordBotFetch(
    fakeFetch((url) =>
      Response.json(
        { retry_after: 1, global: url.pathname.endsWith("/global") },
        {
          status: 429,
          headers: url.pathname.endsWith("/global") ? { "x-ratelimit-global": "true" } : {},
        },
      ),
    ).fetch,
    TOKEN,
    () => time,
    counter,
  );
  await expect(limited(`${API}/channels/route`, bot)).rejects.toMatchObject({
    code: "rate_limited",
  });
  time += 10_000;
  await expect(limited(`${API}/global`, bot)).rejects.toMatchObject({ code: "rate_limited" });

  // Bot のトークンを付けない要求（利用者の OAuth など）は数えない
  await fetch(`${API}/users/@me`, { headers: { authorization: "Bearer user-token" } });

  // 数えるのは応答を返したあと（写しの本文を読み終えてから）なので、数がそろうのを待つ
  await vi.waitFor(() =>
    expect(counter.snapshot().find((row) => row.service === "discord-api")?.requests).toBe(9),
  );
  const discord = counter.snapshot().find((row) => row.service === "discord-api");
  expect(discord).toEqual({
    service: "discord-api",
    requests: 9,
    failures: { "403": 1, "401": 1, "502": 1, [NO_RESPONSE]: 1, "429": 1 },
    failedRegistrations: 0,
  });
});

it("Node の組み立てで、Discord の Bot の要求と翻訳の Claude API の要求を、同じ数え手（platform.externalCalls）に数える", async () => {
  const upstream = fakeFetch((url) => {
    if (url.hostname === "api.anthropic.com") {
      return Response.json(
        { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } },
        { status: 401 },
      );
    }
    return Response.json([]);
  });
  const platform = createNodePlatform({
    configValues: defaultConfigValues(),
    db: testDatabase.db,
    heavyRead: inThreadHeavyRead(testDatabase.db),
    jobs: createSqliteJobQueue(testDatabase.db),
    fetch: upstream.fetch,
    env: {
      DISCORD_CLIENT_ID: "101",
      DISCORD_CLIENT_SECRET: "test-secret",
      DISCORD_BOT_TOKEN: TOKEN,
      READER_URL: "https://reader.example.com",
      ANTHROPIC_API_KEY: "test-key",
      TRANSLATION_MODEL: "claude-opus-5-5",
    },
    ...unusedNative,
    syncUpdates: unusedSyncUpdates,
    statusUpdates: unusedStatusUpdates,
  });
  const discord = platform.discord;
  if (!discord) throw new Error("Discord is not configured");
  expect(await getDiscordMessages(platform.fetch, discord, "301", "0")).toEqual([]);
  // フィードの取得のような、Bot の要求でないものは数えない
  await platform.fetch("https://example.com/rss");
  await expect(platform.translator?.checkBatch("msgbatch_1")).rejects.toThrow();

  const counts = Object.fromEntries(
    platform.externalCalls.snapshot().map((row) => [row.service, row]),
  );
  expect(counts["discord-api"]).toMatchObject({ requests: 1, failures: {} });
  expect(counts["claude-api"]?.requests).toBeGreaterThanOrEqual(1);
  expect(counts["claude-api"]?.failures).toEqual({ "401": counts["claude-api"]?.requests });
});

it("4KB を超える本文の 403 でも、数えるために要求を止めない。呼び出し元が本文を読んだあとに数える", async () => {
  const counter = createExternalCallCounter();
  const upstream = fakeFetch(
    () => new Response("x".repeat(5000), { status: 403, headers: { "content-length": "5000" } }),
  );
  const fetch = createDiscordBotFetch(upstream.fetch, TOKEN, () => 10_000, counter);
  const first = await fetch(`${API}/channels/1`, bot);
  // 後ろに並ぶ Bot の要求も止まらない
  const second = await fetch(`${API}/channels/2`, bot);
  expect(first.status).toBe(403);
  expect((await first.text()).length).toBe(5000);
  await second.body?.cancel();
  await vi.waitFor(() =>
    expect(counter.snapshot().find((row) => row.service === "discord-api")).toMatchObject({
      requests: 2,
      failures: { "403": 2 },
    }),
  );
});

it("Bot の取得は、順番を待ち終えてからの長さだけを、その購読の時間の予算に数える（送らずに抜けるときも、順番待ちは数えない）", async () => {
  let clock = 0;
  const budget = new FetchTimeBudget({ now: () => clock });
  const first = Promise.withResolvers<Response>();
  const upstream = fakeFetch((url) => {
    if (url.pathname.includes("/channels/301/")) return first.promise;
    // 2 本目は、すぐに route の制限を返す。3 本目は送らずに抜ける
    return Response.json([], {
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "60" },
    });
  });
  const config = {
    clientId: "client",
    clientSecret: "secret",
    botToken: TOKEN,
    redirectUri: "https://sendo.example/discord/callback",
    botFetch: createDiscordBotFetch(upstream.fetch, TOKEN, () => clock),
  };
  const fetchOf = (source: string) =>
    withFetchSource({ fetch: upstream.fetch }, source, budget).fetch;
  // 1 本目（購読 a）が応答を 5 秒待たせる間、2 本目（購読 b）と 3 本目（購読 c）は順番を待つ。順番待ちの 5 秒は、
  // b と c に数えない
  const a = getDiscordMessages(fetchOf("a"), config, "301", "0");
  await vi.waitFor(() => expect(upstream.calls).toHaveLength(1));
  const b = getDiscordMessages(fetchOf("b"), config, "302", "0");
  const c = getDiscordMessages(fetchOf("c"), config, "302", "0").catch((e: unknown) => e);
  clock += 5000;
  first.resolve(Response.json([]));
  await a;
  await b;
  expect(await c).toMatchObject({ code: "rate_limited" });
  expect(budget.total("a", clock)).toBe(5000);
  expect(budget.total("b", clock)).toBe(0);
  expect(budget.total("c", clock)).toBe(0);
});

it("順番を待つ間に中断された要求は、順番を待たずにすぐ失敗し、送らない。後ろの要求は順に送る", async () => {
  const first = Promise.withResolvers<Response>();
  const upstream = fakeFetch((url) =>
    url.pathname === "/api/v10/channels/301" ? first.promise : Response.json({}),
  );
  const fetch = createDiscordBotFetch(upstream.fetch, TOKEN);
  const holding = fetch(`${API}/channels/301`, bot);
  await vi.waitFor(() => expect(upstream.calls).toHaveLength(1));

  const controller = new AbortController();
  const cut = fetch(`${API}/channels/399`, { ...bot, signal: controller.signal });
  const after = fetch(`${API}/channels/302`, bot);
  controller.abort(new Error("cancelled"));
  // 前の要求がまだ終わっていなくても、すぐに失敗する
  await expect(cut).rejects.toThrow("cancelled");
  expect(upstream.calls).toHaveLength(1);

  first.resolve(Response.json({}));
  expect((await holding).status).toBe(200);
  expect((await after).status).toBe(200);
  expect(upstream.calls.map((call) => new URL(call.url).pathname)).toEqual([
    "/api/v10/channels/301",
    "/api/v10/channels/302",
  ]);
  // 中断済みの合図で頼んだ要求も、送らずに失敗する
  await expect(fetch(`${API}/channels/303`, { ...bot, signal: controller.signal })).rejects.toThrow(
    "cancelled",
  );
});
