/**
 * 今の状態が変わったことの知らせ（docs/decisions/system-status.md の 15）。管理者だけがつなげる WebSocket の
 * 接続を、HTTP と仕事が動く同じプロセスのメモリに持ち、仕事を積んだ・取り出した・終えたときと、標本と見張りの
 * 判定をメモリに置いたときに、{"type":"status_changed"} を送る。値は載せない（正の値は今の状態の API）。
 *
 * 接続の数は、同期の通知（sync-updates.ts）とは別に数える。WebSocket のサーバーは同期の通知と共有するので、
 * サーバーの clients ではなく、ここで受けた接続だけを数える
 */
import { type HttpBindings, upgradeWebSocket, type WebSocketServerLike } from "@hono/node-server";
import { inArray } from "drizzle-orm";
import { WebSocket, type WebSocketServer } from "ws";
import type { Database } from "../../db";
import { users } from "../../db/schema";
import { activeSessionIds, type SessionIdentity } from "../../db/sessions";
import { loggableError } from "../../lib/log-error";
import type { StatusUpdates } from "..";
import { FIXED_VALUES } from "../config-values";
import { createNodeWebSocketServer } from "./server";

const STATUS_CHANGED = JSON.stringify({ type: "status_changed" });
const MAX_CONNECTIONS = FIXED_VALUES.adminStatusConnectionsCount.value;
const MAX_CONNECTIONS_PER_USER = FIXED_VALUES.adminStatusConnectionsPerUserCount.value;
/** 応答しない接続を切る間隔（同期の通知と同じ） */
const HEARTBEAT_INTERVAL_MS = 30_000;
/** 止めるときに、1001 の閉じる手続きが終わるのを待つ上限。過ぎたら切る */
const CLOSE_TIMEOUT_MS = 1_000;
/** 知らせをプロセス全体でまとめる長さ */
const COALESCE_MS = FIXED_VALUES.adminStatusNotifyCoalesceSeconds.value * 1000;

export function createNodeStatusUpdates(
  db: Database,
  options: {
    /** 管理者のメール（小文字。docs/decisions/system-status.md の 5） */
    adminEmails: ReadonlySet<string>;
    /** 同期の通知と共有するサーバー。なければ作る */
    webSocketServer?: WebSocketServer;
    heartbeatIntervalMs?: number;
    closeTimeoutMs?: number;
    coalesceMs?: number;
    invalidPublicOrigin?: boolean;
  },
) {
  const webSocketServer = options.webSocketServer ?? createNodeWebSocketServer();
  const connections = new Map<WebSocket, SessionIdentity>();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let stopping = false;

  const countOf = (userId: string) => {
    let count = 0;
    for (const session of connections.values()) if (session.userId === userId) count++;
    return count;
  };

  /**
   * セッションが有効で、そのユーザーが管理者のままの接続だけを返す。違う接続は 1008 で閉じる
   * （docs/decisions/system-status.md の 15）
   */
  async function allowedConnections(): Promise<WebSocket[]> {
    const open = [...connections].filter(([socket]) => socket.readyState === WebSocket.OPEN);
    if (open.length === 0) return [];
    const sessions = new Map(open.map(([, session]) => [session.id, session]));
    const active = await activeSessionIds(db, [...sessions.values()], new Date());
    const userIds = [...new Set(open.map(([, session]) => session.userId))];
    const rows = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(inArray(users.id, userIds))
      .all();
    const admins = new Set(
      rows.filter((row) => options.adminEmails.has(row.email)).map((row) => row.id),
    );
    return open.flatMap(([socket, session]) => {
      if (socket.readyState !== WebSocket.OPEN) return [];
      if (active.has(session.id) && admins.has(session.userId)) return [socket];
      socket.close(1008, "session ended");
      return [];
    });
  }

  // 切断が TCP から伝わらないときも、応答しない接続の枠を空ける（同期の通知と同じ）
  const waitingForPong = new WeakSet<WebSocket>();
  let checking = false;
  const heartbeat = setInterval(() => {
    for (const socket of connections.keys()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (waitingForPong.has(socket)) {
        socket.terminate();
      } else {
        waitingForPong.add(socket);
        socket.ping();
      }
    }
    if (checking || connections.size === 0) return;
    checking = true;
    void allowedConnections()
      .catch(() => console.warn("could not check status update sessions"))
      .finally(() => {
        checking = false;
      });
  }, options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS).unref();

  /** まとめた知らせを、確かめた接続にだけ送る */
  async function send() {
    for (const socket of await allowedConnections()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      try {
        if (socket.bufferedAmount > 64 * 1024) socket.terminate();
        else socket.send(STATUS_CHANGED);
      } catch {
        // 接続が途中で切れても、残りの接続への知らせは続ける
      }
    }
  }

  const updates: StatusUpdates = {
    async connect(context, session) {
      // 通常の HTTP には outgoing があり、Upgrade のときは incoming だけが渡る
      const bindings: Partial<HttpBindings> | undefined = context.env;
      if (!bindings?.incoming || bindings.outgoing !== undefined) {
        return new Response(null, { status: 400 });
      }
      if (options.invalidPublicOrigin) return new Response(null, { status: 403 });
      if (stopping) return new Response(null, { status: 503 });
      const userId = session.userId;
      if (connections.size >= MAX_CONNECTIONS || countOf(userId) >= MAX_CONNECTIONS_PER_USER) {
        return new Response(null, { status: 429 });
      }

      return upgradeWebSocket(context, {
        onOpen(_event, ws) {
          const socket = ws.raw;
          if (!(socket instanceof WebSocket)) return;
          if (stopping) {
            socket.close(1001, "going away");
            return;
          }
          // 開いた時点で、認証の途中に通った別の接続も数え直す
          if (connections.size >= MAX_CONNECTIONS || countOf(userId) >= MAX_CONNECTIONS_PER_USER) {
            socket.close(1013, "try again later");
            return;
          }
          connections.set(socket, session);
          const remove = () => connections.delete(socket);
          socket.on("close", remove);
          socket.on("error", remove);
          socket.on("pong", () => waitingForPong.delete(socket));
        },
        onMessage(_event, socket) {
          socket.close(1008, "client messages are not supported");
        },
      });
    },

    notify() {
      // つないでいる管理者がいなければ、知らせを貯めない。窓の中で何度変わっても、窓の終わりに 1 回だけ送る
      if (stopping || connections.size === 0 || flushTimer !== undefined) return;
      flushTimer = setTimeout(() => {
        flushTimer = undefined;
        void send().catch((error) =>
          console.warn("could not send status updates", loggableError(error)),
        );
      }, options.coalesceMs ?? COALESCE_MS);
      flushTimer.unref();
    },
  };

  return {
    updates,
    // ws の send オーバーロードと Hono の省略可能な options は、実行時は同じ呼び方を受ける
    webSocketServer: webSocketServer as unknown as WebSocketServerLike,
    /** 接続を 1001（going away）で閉じる。閉じる手続きに応えない接続は、少し待ってから切る */
    stop(): Promise<void> {
      stopping = true;
      clearInterval(heartbeat);
      clearTimeout(flushTimer);
      flushTimer = undefined;
      const sockets = [...connections.keys()];
      const closed = sockets.map((socket) =>
        socket.readyState === WebSocket.CLOSED
          ? Promise.resolve()
          : new Promise<void>((resolve) => socket.once("close", () => resolve())),
      );
      for (const socket of sockets) socket.close(1001, "going away");
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          for (const socket of sockets) socket.terminate();
          resolve();
        }, options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS);
        void Promise.all(closed).then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}
