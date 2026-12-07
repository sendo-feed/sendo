import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pdfFetchLimits } from "../../src/fetcher/article-pdf";
import { FetchImageError, fetchImage } from "../../src/fetcher/fetch-image";
import { FETCH_KINDS } from "../../src/fetcher/fetch-kinds";
import { FetchPageError } from "../../src/fetcher/fetch-page";
import { FetchTimeBudget, withFetchSource } from "../../src/fetcher/fetch-time-budget";
import { GateTicket } from "../../src/fetcher/host-gate";
import { politeFetchPage } from "../../src/fetcher/polite-fetch";
import { readSitemapFile } from "../../src/fetcher/sitemap";
import { fetchYoutubeOembed } from "../../src/fetcher/youtube-oembed";
import { createTestPlatform } from "../helpers";
import { timeoutAfterWaiting } from "../timeouts";

/*
 * 応答を 1 秒に 1 バイトずつ返す手元のサーバーへの取得が、種類ごとの期限で止まり、決めた扱いになる
 * （docs/decisions/fetch.md の 2）。本物の fetch（undici）で、本物のサーバーから本体を少しずつ受け取る。
 * 宛先の制限（toFetchableUrl）は手元のアドレスを通さないので、外の名前の URL を、手元のサーバーへつなぎ替える
 */

let server: Server;
let port: number;
const timers = new Set<ReturnType<typeof setInterval>>();

/** パスごとの Content-Type。ヘッダーはすぐに返し、本体を 1 秒に 1 バイトずつ送る */
const TYPES: Record<string, string> = {
  "/page": "text/html",
  "/paper.pdf": "application/pdf",
  "/image.png": "image/png",
  "/oembed": "application/json",
  "/sitemap.xml": "application/xml",
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === "/robots.txt") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": TYPES[path] ?? "text/plain" });
    res.flushHeaders();
    const timer = setInterval(() => res.write("a"), 1000);
    timers.add(timer);
    const stop = () => {
      clearInterval(timer);
      timers.delete(timer);
    };
    res.on("close", stop);
    req.on("close", stop);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  for (const timer of timers) clearInterval(timer);
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

/** 外の名前の URL を、手元のサーバーへつなぎ替える本物の fetch */
const localFetch: typeof fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
};

/** task が終わるまでの長さ（ミリ秒） */
async function timed<T>(task: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const started = performance.now();
  const result = await task();
  return { result, ms: performance.now() - started };
}

/** 決めた期限で止まった（期限より早くはなく、2 秒より遅れない） */
function expectStoppedAt(ms: number, timeoutMs: number) {
  expect(ms).toBeGreaterThanOrEqual(timeoutMs - 50);
  expect(ms).toBeLessThan(timeoutMs + 2000);
}

const platformOf = () => createTestPlatform({ fetch: localFetch }).platform;

describe("応答を 1 秒に 1 バイトずつ返すサーバーへの取得", () => {
  it.concurrent("記事のページは 10 秒で止まり、timeout の失敗になる。かかった時間は、取得のもとの予算に数える", {
    timeout: timeoutAfterWaiting(FETCH_KINDS.page.timeoutMs),
  }, async () => {
    const budget = new FetchTimeBudget();
    const platform = withFetchSource(platformOf(), "feed-page", budget);
    const host = `${crypto.randomUUID()}.example.com`;
    const { result, ms } = await timed(() =>
      politeFetchPage(platform, `https://${host}/page`, new GateTicket("background")).catch(
        (error: unknown) => error,
      ),
    );
    expect(result).toBeInstanceOf(FetchPageError);
    expect((result as FetchPageError).code).toBe("timeout");
    expectStoppedAt(ms, FETCH_KINDS.page.timeoutMs);
    // robots.txt（すぐに 404）とページの取得の長さの合計。同じホストの順番を待つ間は数えない
    const counted = budget.total("feed-page", Date.now());
    expect(counted).toBeGreaterThanOrEqual(FETCH_KINDS.page.timeoutMs - 50);
    expect(counted).toBeLessThan(ms + 50);
  });

  it.concurrent("記事のページとして取りにいった PDF は、要求を送ってから 60 秒で止まり、timeout の失敗になる", {
    timeout: timeoutAfterWaiting(FETCH_KINDS.pdf.timeoutMs),
  }, async () => {
    const platform = platformOf();
    const host = `${crypto.randomUUID()}.example.com`;
    const { result, ms } = await timed(() =>
      politeFetchPage(platform, `https://${host}/paper.pdf`, new GateTicket("background"), {
        pdf: pdfFetchLimits(platform),
      }).catch((error: unknown) => error),
    );
    expect(result).toBeInstanceOf(FetchPageError);
    expect((result as FetchPageError).code).toBe("timeout");
    expectStoppedAt(ms, FETCH_KINDS.pdf.timeoutMs);
  });

  it.concurrent("画像の中継の画像は 15 秒で止まり、timeout の失敗になる", {
    timeout: timeoutAfterWaiting(FETCH_KINDS.image.timeoutMs),
  }, async () => {
    const { result, ms } = await timed(() =>
      fetchImage(`https://${crypto.randomUUID()}.example.com/image.png`, {
        fetch: localFetch,
      }).catch((error: unknown) => error),
    );
    expect(result).toBeInstanceOf(FetchImageError);
    expect((result as FetchImageError).code).toBe("timeout");
    expectStoppedAt(ms, FETCH_KINDS.image.timeoutMs);
  });

  it.concurrent("YouTube の oEmbed は 10 秒で止まり、一時的な timeout の失敗になる", {
    timeout: timeoutAfterWaiting(FETCH_KINDS.oembed.timeoutMs),
  }, async () => {
    const { result, ms } = await timed(() =>
      fetchYoutubeOembed(platformOf(), "dQw4w9WgXcQ", new GateTicket("background")),
    );
    expect(result).toEqual({ ok: false, code: "timeout", transient: true });
    expectStoppedAt(ms, FETCH_KINDS.oembed.timeoutMs);
  });

  it.concurrent("サイトマップのファイルは 10 秒で止まり、timeout になる", {
    timeout: timeoutAfterWaiting(FETCH_KINDS.sitemap.timeoutMs),
  }, async () => {
    const host = `${crypto.randomUUID()}.example.com`;
    const { result, ms } = await timed(() =>
      readSitemapFile(platformOf(), `https://${host}/sitemap.xml`, {
        listHost: host,
        ticket: new GateTicket("background"),
      }),
    );
    expect(result).toEqual({ status: "timeout" });
    expectStoppedAt(ms, FETCH_KINDS.sitemap.timeoutMs);
  });
});
