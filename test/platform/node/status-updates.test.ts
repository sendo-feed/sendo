import { once } from "node:events";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createApp } from "../../../src/app";
import { insertFeed } from "../../../src/db/feeds";
import { jobQueue, users } from "../../../src/db/schema";
import { createSession } from "../../../src/db/sessions";
import { createAccessToken } from "../../../src/db/tokens";
import type { Platform } from "../../../src/platform";
import { createNodePlatform, withPublicOrigin } from "../../../src/platform/node";
import {
  createSqliteJobQueue,
  MAX_ATTEMPTS,
  type SqliteJobQueue,
} from "../../../src/platform/node/job-queue";
import { createNodeServer, createNodeWebSocketServer } from "../../../src/platform/node/server";
import { createNodeStatusUpdates } from "../../../src/platform/node/status-updates";
import { createNodeSyncUpdates } from "../../../src/platform/node/sync-updates";
import { defaultConfigValues } from "../../../src/platform/resolve-config-values";
import { takeSystemSample } from "../../../src/system-status/sampler";
import { watchSampling } from "../../../src/system-status/watchdog";
import { openTestDatabase } from "../../db";
import { inThreadHeavyRead, unusedNative } from "../../helpers";

const ORIGIN = "https://reader.example";
const STATUS = "/api/v1/admin/status/updates";
const SYNC = "/api/v1/sync/updates";
const COALESCE_MS = 100;
const CHANGED = JSON.stringify({ type: "status_changed" });

let database: Awaited<ReturnType<typeof openTestDatabase>>;
let platform: Platform;
let jobs: SqliteJobQueue;
let adminEmails: Set<string>;
let sync: ReturnType<typeof createNodeSyncUpdates>;
let status: ReturnType<typeof createNodeStatusUpdates>;
let server: ReturnType<typeof createNodeServer>;
let wsUrl: string;
let httpUrl: string;

beforeEach(async () => {
  database = await openTestDatabase();
  adminEmails = new Set();
  // 本番と同じく、同期の通知と WebSocket のサーバーを共有する
  const webSocketServer = createNodeWebSocketServer();
  sync = createNodeSyncUpdates(database.db, {
    webSocketServer,
    heartbeatIntervalMs: 200,
    coalesceMs: COALESCE_MS,
  });
  status = createNodeStatusUpdates(database.db, {
    webSocketServer,
    adminEmails,
    heartbeatIntervalMs: 200,
    coalesceMs: COALESCE_MS,
  });
  jobs = createSqliteJobQueue(database.db, { onChange: () => status.updates.notify() });
  const env = { DATA_DIR: database.directory };
  platform = createNodePlatform({
    configValues: defaultConfigValues(),
    env,
    db: database.db,
    heavyRead: inThreadHeavyRead(database.db),
    jobs,
    syncUpdates: sync.updates,
    statusUpdates: status.updates,
    ...unusedNative,
    fetch: async () => new Response(null, { status: 404 }),
  });
  platform.auth = { ...platform.auth, adminEmails };
  const app = createApp(platform);
  server = createNodeServer(withPublicOrigin(app.fetch, ORIGIN), sync.webSocketServer, "127.0.0.1");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing HTTP address");
  httpUrl = `http://127.0.0.1:${address.port}`;
  wsUrl = httpUrl.replace("http:", "ws:");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([sync.stop(), status.stop()]);
  await jobs.stop();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await database.cleanup();
});

/** ユーザーとブラウザのセッションを作る。admin なら ADMIN_EMAILS に入れる */
async function session(options: { admin?: boolean; userId?: string } = {}) {
  const userId = options.userId ?? crypto.randomUUID();
  const email = `${userId}@example.com`;
  const now = new Date();
  await database.db
    .insert(users)
    .values({ id: userId, email, createdAt: now })
    .onConflictDoNothing()
    .run();
  if (options.admin ?? true) adminEmails.add(email);
  const { token } = await createSession(database.db, { userId, now });
  return { userId, email, cookie: `__Host-sendo_session=${token}` };
}

const connect = (path: string, headers: Record<string, string>) =>
  new WebSocket(`${wsUrl}${path}`, { headers });

async function openSocket(cookie: string, path = STATUS) {
  const socket = connect(path, { cookie, origin: ORIGIN });
  await once(socket, "open");
  return socket;
}

/** 101 の前に断られたときの状態コード */
function rejectSocket(headers: Record<string, string>, path = STATUS) {
  const socket = connect(path, headers);
  return new Promise<number | undefined>((resolve, reject) => {
    socket.on("error", reject);
    socket.once("open", () => {
      socket.terminate();
      reject(new Error("unexpected WebSocket connection"));
    });
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
  });
}

/** 届いた知らせを数える */
function collect(socket: WebSocket) {
  const messages: string[] = [];
  socket.on("message", (data) => messages.push(data.toString()));
  return messages;
}

/** まとめる長さを十分に過ぎるまで待つ */
const settle = () => new Promise((resolve) => setTimeout(resolve, COALESCE_MS * 3));

describe("つなぐ（docs/decisions/system-status.md の 15）", () => {
  it("管理者のセッションだけを受け、セッションのない・違うオリジン・管理者でない・トークンだけのリクエストは断る", async () => {
    const admin = await session();
    const member = await session({ admin: false });
    expect(await rejectSocket({ origin: "https://another.example", cookie: admin.cookie })).toBe(
      403,
    );
    expect(await rejectSocket({ cookie: admin.cookie })).toBe(403);
    expect(await rejectSocket({ origin: ORIGIN })).toBe(401);
    expect(await rejectSocket({ origin: ORIGIN, cookie: "__Host-sendo_session=invalid" })).toBe(
      401,
    );
    expect(await rejectSocket({ origin: ORIGIN, cookie: member.cookie })).toBe(403);
    // アクセストークン（Authorization: Bearer）は受けない
    const { token } = await createAccessToken(database.db, {
      userId: admin.userId,
      name: "CLI",
      now: new Date(),
    });
    expect(await rejectSocket({ origin: ORIGIN, authorization: `Bearer ${token}` })).toBe(401);
    // 通常の HTTP で受けたら 400
    const plain = await fetch(`${httpUrl}${STATUS}`, {
      headers: { cookie: admin.cookie, origin: ORIGIN },
    });
    expect(plain.status).toBe(400);

    const socket = await openSocket(admin.cookie);
    const closed = once(socket, "close");
    await status.stop();
    const [code, reason] = await closed;
    expect(code).toBe(1001);
    expect(String(reason)).toBe("going away");
    // 止める途中は 503 で断る
    expect(await rejectSocket({ origin: ORIGIN, cookie: admin.cookie })).toBe(503);
  });

  it("公開オリジンの設定が不正なら 403 で断る", async () => {
    const invalid = createNodeStatusUpdates(database.db, {
      adminEmails,
      invalidPublicOrigin: true,
    });
    try {
      platform.statusUpdates = invalid.updates;
      const admin = await session();
      expect(await rejectSocket({ origin: ORIGIN, cookie: admin.cookie })).toBe(403);
    } finally {
      await invalid.stop();
    }
  });

  it("1 人 4 本、全体 16 本に達すると 429 で断る。同期の通知の接続とは別に数える", async () => {
    const admins = await Promise.all([0, 1, 2, 3].map(() => session()));
    const [first] = admins;
    if (!first) throw new Error("missing admin");
    const sockets: WebSocket[] = [];
    for (let i = 0; i < 4; i++) sockets.push(await openSocket(first.cookie));
    expect(await rejectSocket({ origin: ORIGIN, cookie: first.cookie })).toBe(429);
    // 同じ人の同期の通知は、上限（1 人 8 本）まで別に数える
    for (let i = 0; i < 8; i++) sockets.push(await openSocket(first.cookie, SYNC));
    expect(await rejectSocket({ origin: ORIGIN, cookie: first.cookie }, SYNC)).toBe(429);

    for (const admin of admins.slice(1)) {
      for (let i = 0; i < 4; i++) sockets.push(await openSocket(admin.cookie));
    }
    const another = await session();
    expect(await rejectSocket({ origin: ORIGIN, cookie: another.cookie })).toBe(429);
    // 今の状態の知らせが 16 本あっても、同期の通知はつなげる
    sockets.push(await openSocket(another.cookie, SYNC));

    // 1 本閉じれば、また受ける
    const closing = sockets[0];
    if (!closing) throw new Error("missing socket");
    closing.close();
    await once(closing, "close");
    await expect
      .poll(async () => {
        const socket = connect(STATUS, { cookie: another.cookie, origin: ORIGIN });
        const opened = await new Promise<boolean>((resolve) => {
          socket.once("open", () => resolve(true));
          socket.once("unexpected-response", () => resolve(false));
          socket.once("error", () => resolve(false));
        });
        if (opened) sockets.push(socket);
        return opened;
      })
      .toBe(true);
    for (const socket of sockets) socket.terminate();
  });

  it("同時につないでも、1 人 4 本を超えた接続は 429 か、開いたときに数え直して 1013 で閉じる", async () => {
    const admin = await session();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => {
        const socket = connect(STATUS, { cookie: admin.cookie, origin: ORIGIN });
        return new Promise<{ socket: WebSocket; result: string }>((resolve) => {
          socket.once("unexpected-response", (_request, response) => {
            response.resume();
            resolve({ socket, result: String(response.statusCode) });
          });
          socket.once("open", () => {
            const timer = setTimeout(() => resolve({ socket, result: "open" }), 200);
            socket.once("close", (code) => {
              clearTimeout(timer);
              resolve({ socket, result: String(code) });
            });
          });
        });
      }),
    );
    const outcomes = results.map(({ result }) => result);
    expect(outcomes.filter((result) => result === "open")).toHaveLength(4);
    for (const result of outcomes.filter((result) => result !== "open")) {
      expect(["429", "1013"]).toContain(result);
    }
    for (const { socket } of results) {
      if (socket.readyState === WebSocket.OPEN) socket.terminate();
    }
  });
});

describe("知らせる（docs/decisions/system-status.md の 15）", () => {
  it("仕事を 1 つ積むと 1 回届き、続けて 10 個積んでも、まとめる間に 1 回だけ届く", async () => {
    const admin = await session();
    const socket = await openSocket(admin.cookie);
    const messages = collect(socket);

    await jobs.enqueue([{ type: "clean-up" }]);
    await expect.poll(() => messages).toEqual([CHANGED]);
    await settle();
    expect(messages).toEqual([CHANGED]);

    for (let i = 0; i < 10; i++) await jobs.enqueue([{ type: "clean-up" }]);
    await expect.poll(() => messages.length).toBe(2);
    await settle();
    expect(messages).toEqual([CHANGED, CHANGED]);
    socket.close();
  });

  it("取り出したとき・終えたとき（動かさずに消したときも）に届く。行ができなかったときと、積み残しが変わっただけでは届かない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const admin = await session();
    await jobs.enqueue([{ type: "judge-tags", userId: admin.userId }], { unlessWaiting: true });
    const socket = await openSocket(admin.cookie);
    const messages = collect(socket);

    // 同じ枠の仕事があって行ができなかった
    await jobs.enqueue([{ type: "judge-tags", userId: admin.userId }], { unlessWaiting: true });
    // 積み残し（フィードの取得）だけが変わった
    await insertFeed(database.db, {
      id: crypto.randomUUID(),
      url: "https://news.example.com/feed.xml",
      now: new Date(),
    });
    await settle();
    expect(messages).toEqual([]);

    // 取り出して、動かしている間
    let release: () => void = () => {};
    const running = jobs.runDue(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await expect.poll(() => messages).toEqual([CHANGED]);
    // 終えた
    release();
    await running;
    await expect.poll(() => messages.length).toBe(2);

    // 動かさずに消した（lease_expired と invalid_job）
    await database.db
      .insert(jobQueue)
      .values({
        id: "stuck",
        job: JSON.stringify({ type: "clean-up" }),
        attempts: MAX_ATTEMPTS,
        runAt: new Date(),
      })
      .run();
    await settle();
    expect(messages).toHaveLength(2);
    await jobs.runDue(async () => {});
    await expect.poll(() => messages.length).toBe(3);
    await database.db
      .insert(jobQueue)
      .values({ id: "broken", job: "{", attempts: 0, runAt: new Date() })
      .run();
    await jobs.runDue(async () => {});
    await expect.poll(() => messages.length).toBe(4);
    await settle();
    expect(messages).toEqual([CHANGED, CHANGED, CHANGED, CHANGED]);
    expect(await database.db.select().from(jobQueue).all()).toEqual([]);
    socket.close();
  });

  it("標本の判定と、見張りの sampling-stall の判定をメモリに置いたときに届く", async () => {
    const admin = await session();
    const socket = await openSocket(admin.cookie);
    const messages = collect(socket);
    const boundary = new Date(Math.floor(Date.now() / 600_000) * 600_000);

    expect(await takeSystemSample(platform, boundary)).toBe(true);
    await expect.poll(() => messages).toEqual([CHANGED]);
    // 同じ時刻の標本の行がすでにあれば、判定を置かないので届かない
    await settle();
    expect(await takeSystemSample(platform, boundary)).toBe(false);
    await settle();
    expect(messages).toEqual([CHANGED]);

    await watchSampling(platform, { lastTakenBefore: () => null }, boundary);
    await expect.poll(() => messages.length).toBe(2);
    socket.close();
  });

  it("つないでいる管理者がいなければ、知らせを貯めない", async () => {
    const admin = await session();
    await jobs.enqueue([{ type: "clean-up" }]);
    const socket = await openSocket(admin.cookie);
    const messages = collect(socket);
    await settle();
    expect(messages).toEqual([]);
    socket.close();
  });

  it("セッションが切れたか、管理者でなくなったら、送らずに 1008 で閉じる。ほかの管理者には送る", async () => {
    const loggedOut = await session();
    const demoted = await session();
    const staying = await session();
    const loggedOutSocket = await openSocket(loggedOut.cookie);
    const demotedSocket = await openSocket(demoted.cookie);
    const stayingSocket = await openSocket(staying.cookie);
    const loggedOutMessages = collect(loggedOutSocket);
    const demotedMessages = collect(demotedSocket);
    const stayingMessages = collect(stayingSocket);
    // 見張りの確かめより先に、知らせを送る前の確かめで閉じることを見る
    const logout = await fetch(`${httpUrl}/api/v1/auth/logout`, {
      method: "POST",
      headers: { origin: ORIGIN, cookie: loggedOut.cookie },
    });
    expect(logout.status).toBe(204);
    adminEmails.delete(demoted.email);
    const closed = Promise.all([once(loggedOutSocket, "close"), once(demotedSocket, "close")]);

    await jobs.enqueue([{ type: "clean-up" }]);
    const [[loggedOutCode, loggedOutReason], [demotedCode]] = await closed;
    expect(loggedOutCode).toBe(1008);
    expect(String(loggedOutReason)).toBe("session ended");
    expect(demotedCode).toBe(1008);
    await expect.poll(() => stayingMessages).toEqual([CHANGED]);
    expect(loggedOutMessages).toEqual([]);
    expect(demotedMessages).toEqual([]);
    stayingSocket.close();
  });

  it("管理者でなくなったユーザーは、メールが変わっても 1008 で閉じる", async () => {
    const admin = await session();
    const socket = await openSocket(admin.cookie);
    const messages = collect(socket);
    await database.db
      .update(users)
      .set({ email: "someone-else@example.com" })
      .where(eq(users.id, admin.userId))
      .run();
    const closed = once(socket, "close");
    status.updates.notify();
    expect((await closed)[0]).toBe(1008);
    expect(messages).toEqual([]);
  });

  it("クライアントからメッセージが来たら 1008 で閉じる", async () => {
    const admin = await session();
    const socket = await openSocket(admin.cookie);
    const closed = once(socket, "close");
    socket.send("hello");
    const [code, reason] = await closed;
    expect(code).toBe(1008);
    expect(String(reason)).toBe("client messages are not supported");
  });

  it("同期の通知の知らせは、今の状態の知らせの接続には届かない", async () => {
    const admin = await session();
    const statusSocket = await openSocket(admin.cookie);
    const syncSocket = await openSocket(admin.cookie, SYNC);
    const statusMessages = collect(statusSocket);
    const syncMessages = collect(syncSocket);
    await sync.updates.notify([admin.userId]);
    await expect.poll(() => syncMessages).toEqual(['{"type":"sync_required"}']);
    await settle();
    expect(statusMessages).toEqual([]);
    // 同期の通知を止めても、今の状態の知らせの接続は閉じない
    await sync.stop();
    expect(statusSocket.readyState).toBe(WebSocket.OPEN);
    statusSocket.close();
  });
});
