import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { createAdaptorServer, type WebSocketServerLike } from "@hono/node-server";
import { WebSocketServer } from "ws";

/** WebSocket を受けるパス（同期の通知と、今の状態の知らせ） */
const WEBSOCKET_PATHS = new Set(["/api/v1/sync/updates", "/api/v1/admin/status/updates"]);
const UPGRADE_TIMEOUT_MS = 5_000;

/** WebSocket の入口のサーバーを作る。同期の通知と今の状態の知らせで共有する（どちらも noServer） */
export function createNodeWebSocketServer(): WebSocketServer {
  return new WebSocketServer({ noServer: true, maxPayload: 1024 });
}

/** HTTP と WebSocket の入口を組み立てる。 */
export function createNodeServer(
  fetch: Parameters<typeof createAdaptorServer>[0]["fetch"],
  webSocketServer: WebSocketServerLike,
  hostname: string,
): Server {
  const server = createAdaptorServer({
    createServer,
    fetch,
    hostname,
    serverOptions: {
      shouldUpgradeCallback: (request) =>
        request.method === "GET" &&
        WEBSOCKET_PATHS.has(request.url?.split("?", 1)[0] ?? "") &&
        request.headers.upgrade?.toLowerCase() === "websocket",
    },
    websocket: { server: webSocketServer },
  }) as Server;
  const [upgrade] = server.listeners("upgrade") as Array<
    (request: IncomingMessage, socket: Duplex, head: Buffer) => void
  >;
  if (!upgrade) throw new Error("missing Hono WebSocket upgrade listener");

  const pending = new WeakMap<IncomingMessage, NodeJS.Timeout>();
  const clearDeadline = (request: IncomingMessage) => {
    clearTimeout(pending.get(request));
    pending.delete(request);
  };
  webSocketServer.on("connection", (_socket, request) => clearDeadline(request));

  // Hono の拒否応答を保つため、upgrade のリスナーは 1 つにする。
  server.off("upgrade", upgrade);
  server.on("upgrade", (request, socket, head) => {
    // 接続が成立するか閉じるまで期限を置き、ハンドシェイク途中のソケットを回収する。
    pending.set(request, setTimeout(() => socket.destroy(), UPGRADE_TIMEOUT_MS).unref());
    socket.once("close", () => clearDeadline(request));
    upgrade.call(server, request, socket, head);
  });
  return server;
}
