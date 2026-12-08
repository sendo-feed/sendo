import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pdfFetchLimits } from "../../src/fetcher/article-pdf";
import { FetchImageError, fetchImage } from "../../src/fetcher/fetch-image";
import { FETCH_KINDS, type FetchKind } from "../../src/fetcher/fetch-kinds";
import { FetchPageError } from "../../src/fetcher/fetch-page";
import { FetchTimeBudget, withFetchSource } from "../../src/fetcher/fetch-time-budget";
import { GateTicket } from "../../src/fetcher/host-gate";
import { politeFetchPage } from "../../src/fetcher/polite-fetch";
import { readSitemapFile } from "../../src/fetcher/sitemap";
import { fetchYoutubeOembed } from "../../src/fetcher/youtube-oembed";
import { createTestPlatform, runWithFakeClock, useHostGateInterval } from "../helpers";
import { timeoutAfterWaiting } from "../timeouts";
import { timingDescribe } from "../timing";

/*
 * 本体を 1 秒に 1 バイトずつ返す相手への取得が、種類ごとの期限で止まり、決めた扱いになる（docs/decisions/fetch.md の 2）。
 * 確かめることを 2 つに分け、どちらも期限を実際に待ち切らない。
 *
 * - 本物の通信：本物の fetch（undici）で、手元のサーバーから本体を少しずつ受け取る。届くたびに期限が延びず、期限で
 *   止まって、種類ごとの決めた失敗になる。期限は、このまとまりの間だけ表（FETCH_KINDS）の値を短くして確かめる
 * - 種類ごとの期限の値：偽の時計（runWithFakeClock）で、要求を送ってから止まるまでの長さが、決定の表の値になる。
 *   値は表から読まずに決定の数をそのまま書く（表の値を変えたら、ここが落ちる）
 *
 * 宛先の制限（toFetchableUrl）は手元のアドレスを通さないので、外の名前の URL を、手元のサーバーや偽の相手へつなぎ替える
 */

/** パスごとの Content-Type。ヘッダーはすぐに返し、本体を 1 秒に 1 バイトずつ送る */
const TYPES: Record<string, string> = {
  "/page": "text/html",
  "/paper.pdf": "application/pdf",
  "/image.png": "image/png",
  "/oembed": "application/json",
  "/sitemap.xml": "application/xml",
};

/** 本体の 1 バイトを送る間（ミリ秒） */
const TRICKLE_MS = 1000;

/** task が終わるまでの長さ（ミリ秒）。偽の時計の中では、偽の時計の長さ */
async function timed<T>(task: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const started = Date.now();
  const result = await task();
  return { result, ms: Date.now() - started };
}

/** 取得を 5 つの種類で起こす。fetch はつなぎ替えた取得、budget は記事のページの取得を数える予算 */
const fetchers = {
  page: (fetch: typeof globalThis.fetch, budget?: FetchTimeBudget) => {
    const base = createTestPlatform({ fetch }).platform;
    const platform = budget ? withFetchSource(base, "feed-page", budget) : base;
    return politeFetchPage(
      platform,
      `https://${crypto.randomUUID()}.example.com/page`,
      new GateTicket("background"),
    ).catch((error: unknown) => error);
  },
  pdf: (fetch: typeof globalThis.fetch) => {
    const { platform } = createTestPlatform({ fetch });
    return politeFetchPage(
      platform,
      `https://${crypto.randomUUID()}.example.com/paper.pdf`,
      new GateTicket("background"),
      { pdf: pdfFetchLimits(platform) },
    ).catch((error: unknown) => error);
  },
  image: (fetch: typeof globalThis.fetch) =>
    fetchImage(`https://${crypto.randomUUID()}.example.com/image.png`, { fetch }).catch(
      (error: unknown) => error,
    ),
  oembed: (fetch: typeof globalThis.fetch) =>
    fetchYoutubeOembed(
      createTestPlatform({ fetch }).platform,
      "dQw4w9WgXcQ",
      new GateTicket("background"),
    ),
  sitemap: (fetch: typeof globalThis.fetch) => {
    const host = `${crypto.randomUUID()}.example.com`;
    return readSitemapFile(createTestPlatform({ fetch }).platform, `https://${host}/sitemap.xml`, {
      listHost: host,
      ticket: new GateTicket("background"),
    });
  },
} satisfies Record<string, (fetch: typeof globalThis.fetch) => Promise<unknown>>;

/** 種類ごとの、決めた失敗（docs/decisions/fetch.md の 2 の「超えたときの扱い」を、それぞれの決定が書いたもの） */
const expectFailure = {
  page: (result: unknown) => {
    expect(result).toBeInstanceOf(FetchPageError);
    expect((result as FetchPageError).code).toBe("timeout");
  },
  pdf: (result: unknown) => {
    expect(result).toBeInstanceOf(FetchPageError);
    expect((result as FetchPageError).code).toBe("timeout");
  },
  image: (result: unknown) => {
    expect(result).toBeInstanceOf(FetchImageError);
    expect((result as FetchImageError).code).toBe("timeout");
  },
  oembed: (result: unknown) => {
    expect(result).toEqual({ ok: false, code: "timeout", transient: true });
  },
  sitemap: (result: unknown) => {
    expect(result).toEqual({ status: "timeout" });
  },
} satisfies Record<keyof typeof fetchers, (result: unknown) => void>;

timingDescribe("本物の手元のサーバーが本体を 1 秒に 1 バイトずつ返すとき", () => {
  /** このまとまりの間だけの期限。本体が 2 バイト届いたあと、3 バイト目の前に切れる */
  const SHORT_MS = 2500;
  /** 期限を短くする種類（robots.txt はすぐに 404 を返すので、期限に届かない） */
  const KINDS: readonly FetchKind[] = ["page", "pdf", "image", "oembed", "sitemap"];

  let server: Server;
  let port: number;
  const timers = new Set<ReturnType<typeof setInterval>>();
  const original = new Map<FetchKind, number>();
  // robots.txt のあとの、同じホストへの 1 秒の間隔を待たない（測る長さを、期限だけにする）
  useHostGateInterval(0);

  beforeAll(async () => {
    // 期限は表の値を、このまとまりの間だけ短くする（本番の値は変えない。afterAll で戻す）
    for (const kind of KINDS) {
      original.set(kind, FETCH_KINDS[kind].timeoutMs);
      FETCH_KINDS[kind].timeoutMs = SHORT_MS;
    }
    server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (path === "/robots.txt") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": TYPES[path] ?? "text/plain" });
      res.flushHeaders();
      const timer = setInterval(() => res.write("a"), TRICKLE_MS);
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
    for (const [kind, ms] of original) FETCH_KINDS[kind].timeoutMs = ms;
    for (const timer of timers) clearInterval(timer);
    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
  });

  /** 外の名前の URL を、手元のサーバーへつなぎ替える本物の fetch */
  const localFetch: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
  };

  /**
   * 期限で止まった（期限より早くはなく、2 秒より遅れない）。届くたびに期限が延びるなら、1 秒ごとに届くので止まらず、
   * テストの時間の上限で落ちる
   */
  function expectStoppedAt(ms: number) {
    expect(ms).toBeGreaterThanOrEqual(SHORT_MS - 50);
    expect(ms).toBeLessThan(SHORT_MS + 2000);
  }

  const LIMIT = timeoutAfterWaiting(SHORT_MS);

  it.concurrent("記事のページは期限で止まり、timeout の失敗になる。かかった時間は、取得のもとの予算に数える", {
    timeout: LIMIT,
  }, async () => {
    const budget = new FetchTimeBudget();
    const { result, ms } = await timed(() => fetchers.page(localFetch, budget));
    expectFailure.page(result);
    expectStoppedAt(ms);
    // robots.txt（すぐに 404）とページの取得の長さの合計。同じホストの順番を待つ間は数えない
    const counted = budget.total("feed-page", Date.now());
    expect(counted).toBeGreaterThanOrEqual(SHORT_MS - 50);
    expect(counted).toBeLessThan(ms + 50);
  });

  it.concurrent("記事のページとして取りにいった PDF は期限で止まり、timeout の失敗になる", {
    timeout: LIMIT,
  }, async () => {
    const { result, ms } = await timed(() => fetchers.pdf(localFetch));
    expectFailure.pdf(result);
    expectStoppedAt(ms);
  });

  it.concurrent("画像の中継の画像は期限で止まり、timeout の失敗になる", {
    timeout: LIMIT,
  }, async () => {
    const { result, ms } = await timed(() => fetchers.image(localFetch));
    expectFailure.image(result);
    expectStoppedAt(ms);
  });

  it.concurrent("YouTube の oEmbed は期限で止まり、一時的な timeout の失敗になる", {
    timeout: LIMIT,
  }, async () => {
    const { result, ms } = await timed(() => fetchers.oembed(localFetch));
    expectFailure.oembed(result);
    expectStoppedAt(ms);
  });

  it.concurrent("サイトマップのファイルは期限で止まり、timeout になる", {
    timeout: LIMIT,
  }, async () => {
    const { result, ms } = await timed(() => fetchers.sitemap(localFetch));
    expectFailure.sitemap(result);
    expectStoppedAt(ms);
  });
});

describe("種類ごとの期限（偽の時計で、実際には待たない）", () => {
  /**
   * 偽の相手。robots.txt にはすぐに 404 を返し、ほかのパスにはヘッダーをすぐに返して、本体を偽の時計で 1 秒に 1 バイト
   * ずつ送る。中断されたら本体を止める（本物の fetch と同じに、読んでいる途中の本体が中断の理由で失敗する）。
   * 本体を送るパスの要求を送った時刻と、中断された時刻を記録する
   */
  function tricklingFetch() {
    const sent: { path: string; at: number; abortedAt?: number }[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/robots.txt") return new Response("", { status: 404 });
      const signal = init?.signal ?? undefined;
      signal?.throwIfAborted();
      const record: (typeof sent)[number] = { path: url.pathname, at: Date.now() };
      sent.push(record);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const tick = () => {
            controller.enqueue(new TextEncoder().encode("a"));
            timer = setTimeout(tick, TRICKLE_MS);
          };
          timer = setTimeout(tick, TRICKLE_MS);
          signal?.addEventListener(
            "abort",
            () => {
              record.abortedAt = Date.now();
              clearTimeout(timer);
              controller.error(signal.reason);
            },
            { once: true },
          );
        },
        cancel() {
          clearTimeout(timer);
        },
      });
      return new Response(body, {
        headers: { "content-type": TYPES[url.pathname] ?? "text/plain" },
      });
    };
    return { fetch, sent };
  }

  /** 決定の表の期限（docs/decisions/fetch.md の 2）。表から読まずに書く */
  it.each([
    ["page", "記事のページ", 10_000],
    ["pdf", "記事のページとして取りにいった PDF", 60_000],
    ["image", "画像の中継の画像", 15_000],
    ["oembed", "YouTube の oEmbed", 10_000],
    ["sitemap", "サイトマップのファイル", 10_000],
  ] as const)(
    "%s：%s は、要求を送ってから %i ミリ秒で止まり、決めた失敗になる",
    async (kind, _, deadlineMs) => {
      const { fetch, sent } = tricklingFetch();
      const result = await runWithFakeClock(() => fetchers[kind](fetch));
      expectFailure[kind](result);
      expect(sent).toHaveLength(1);
      const [request] = sent;
      // 要求を送ってから止まるまでの、偽の時計の長さ。届いたバイト（1 秒ごと）で延びていない
      expect((request?.abortedAt ?? Number.NaN) - (request?.at ?? Number.NaN)).toBe(deadlineMs);
    },
  );
});
