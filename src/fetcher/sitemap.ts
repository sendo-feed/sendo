import { readLimited, TooLargeError } from "../lib/read-limited";
import type { Platform, SitemapFile } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { FetchPageError } from "./fetch-page";
import type { GateTicket } from "./host-gate";
import { politeFetchPage, robots } from "./polite-fetch";

/*
 * サイトマップの取得（docs/decisions/page-feed-sitemaps.md の 2、4、14）。サイトマップと、その中の記事は、
 * 一覧のページと同じホストのものだけを使う。取得には記事のページと同じ守り（toFetchableUrl、リダイレクトごとの
 * 確かめと回数の上限）、robots.txt、同じホストへの順番を当てる。gzip は大きさの上限つきで伸ばし、XML は
 * 緩衝層の pageFeed（Rust）で読む。
 */

/** 1 つのファイルの、取る量（gzip のまま）と伸ばしたあとの大きさの上限（決定の 4） */
export const SITEMAP_FILE_BYTES = FIXED_VALUES.sitemapFileBytes.value;

/** 1 つのファイルを取りにいく時間の上限（決定の 4。記事のページと同じ） */
export const SITEMAP_FILE_MS = FIXED_VALUES.pageFetchSeconds.value * 1000;

const ACCEPT = "application/xml,text/xml;q=0.9,*/*;q=0.1";

/** ホストを比べる形（小文字にし、先頭の `www.` を除く）。プレビューの「別のホストか」も同じ形で比べる */
export function comparableHost(url: string | URL): string {
  const host = new URL(url).hostname.toLowerCase();
  return host.startsWith("www.") ? host.slice(4) : host;
}

/**
 * 一覧のページの URL から、読むサイトマップのファイル（決定の 2）。robots.txt の `Sitemap:` の行のうち、一覧の
 * ページと同じホストのもの。なければ、一覧のページのオリジンの `/sitemap.xml`
 */
export async function sitemapRoots(
  platform: Pick<Platform, "fetch" | "now">,
  listUrl: string,
): Promise<string[]> {
  const list = new URL(listUrl);
  const host = comparableHost(list);
  // 一覧のページを取ったときに（同じホストの順番の中で）読んだ robots.txt の結果を使う。置いた結果がなくなって
  // いたときだけ、ここで取りにいく
  const lines = await robots.sitemaps(list, { fetch: platform.fetch, now: platform.now() });
  const sameHost = lines.filter((line) => comparableHost(line) === host);
  return sameHost.length > 0 ? sameHost : [new URL("/sitemap.xml", list.origin).href];
}

/** サイトマップのファイルを 1 つ読んだ結果 */
export type SitemapFileResult =
  | { status: "read"; file: SitemapFile & { kind: "urlset" | "sitemapindex" } }
  /** 取る量か伸ばしたあとの大きさが上限を超えた、`<loc>` が上限を超えた（sitemap_too_large） */
  | { status: "too_large" }
  /** 時間の上限（timeoutMs）に届いた。一時的な失敗（決定の 4 の「時間切れなど」） */
  | { status: "timeout" }
  /**
   * 一時的に取れなかった（429、5xx、接続できない、そのオリジンの robots.txt に届かない）。サイトマップが
   * ないとはみなさず、今の理由のコードで失敗にする（決定の 4、page-feed-discovery.md の 11）
   */
  | { status: "failed"; reason: string }
  /**
   * 読めなかった（sitemap_unreadable）：ない（404 など、429 を除く 4xx）、別のホストを指す（リダイレクトを
   * 含む）、robots.txt で許されていない、リダイレクトが多すぎる、サイトマップでない。reason はログと試験の
   * ためで、相手が決める文字を含まない
   */
  | { status: "unreadable"; reason: string };

/** 読めなかった結果 */
type SitemapFailure = Exclude<SitemapFileResult, { status: "read" }>;

/**
 * サイトマップのファイルを 1 つ読む。同じホストの順番を待ち、robots.txt を確かめてから取る。例外は投げない
 * （緩衝層の Rust の処理が落ちたときを除く）
 *
 * - `listHost`：一覧のページのホスト（`URL.hostname` のまま）。ファイル（リダイレクトの行き先を含む）と、返す
 *   URL を、このホストに絞る（先頭の `www.` の有無は同じとみなす）
 * - `timeoutMs`：時間の上限。順番が来たときに呼ぶ（プレビューの残りの時間）。省くと SITEMAP_FILE_MS
 */
export async function readSitemapFile(
  platform: Pick<Platform, "fetch" | "now" | "pageFeed">,
  url: string,
  input: {
    listHost: string;
    ticket: GateTicket;
    timeoutMs?: () => number;
    /** 同じホストの順番を待つのをやめる合図（締め切り）。中断されたら取りにいかず timeout にする */
    queueSignal?: AbortSignal;
  },
): Promise<SitemapFileResult> {
  const site = comparableHost(`https://${input.listHost}`);
  // 取ったバイト列は、この関数の変数に置かない（Rust に渡したら手放し、読み終えるまで持ち続けない）
  const file = await fetchSitemapBytes(platform, url, {
    ticket: input.ticket,
    site,
    timeoutMs: input.timeoutMs ?? SITEMAP_FILE_MS,
    ...(input.queueSignal && { queueSignal: input.queueSignal }),
  }).then<SitemapFile | SitemapFailure>((fetched) =>
    fetched instanceof Uint8Array
      ? // Rust は先頭の `www.` を 1 回だけ外して比べるので、ホストは外さずに渡す
        platform.pageFeed.readSitemap({ bytes: fetched, host: input.listHost })
      : fetched,
  );
  if (!("kind" in file)) return file;
  if (file.tooManyLocs) return { status: "too_large" };
  if (file.kind === "other") return { status: "unreadable", reason: "not_sitemap" };
  return { status: "read", file: { ...file, kind: file.kind } };
}

/**
 * ファイルを取り、gzip なら伸ばしたバイト列を返す。取ったままのバイト列は、伸ばしたあとに持ち続けない
 * （呼ぶ側が Rust に渡したあとは、どちらも手放す）
 */
async function fetchSitemapBytes(
  platform: Pick<Platform, "fetch" | "now">,
  url: string,
  input: {
    ticket: GateTicket;
    site: string;
    timeoutMs: number | (() => number);
    queueSignal?: AbortSignal;
  },
): Promise<Uint8Array | SitemapFailure> {
  let bytes: Uint8Array;
  try {
    bytes = (
      await politeFetchPage(platform, url, input.ticket, {
        accept: ACCEPT,
        anyMediaType: true,
        maxBytes: SITEMAP_FILE_BYTES,
        // 目次やリダイレクトが別のホストを指すファイルは、読めなかったものとする（決定の 2）
        allowUrl: (target) => comparableHost(target) === input.site,
        timeoutMs: input.timeoutMs,
        ...(input.queueSignal && { queueSignal: input.queueSignal }),
      })
    ).bytes;
  } catch (error) {
    if (!(error instanceof FetchPageError)) throw error;
    return fetchFailure(error);
  }
  if (!isGzip(bytes)) return bytes;
  try {
    return await gunzip(bytes, SITEMAP_FILE_BYTES);
  } catch (error) {
    if (error instanceof TooLargeError) return { status: "too_large" };
    return { status: "unreadable", reason: "gzip" };
  }
}

/** 取得の失敗を、一時的なもの（failed、timeout）と確かなもの（unreadable）に分ける */
function fetchFailure(error: FetchPageError): SitemapFailure {
  const httpStatus =
    error.detail && "httpStatus" in error.detail ? error.detail.httpStatus : undefined;
  const reason = httpStatus === undefined ? error.code : `${error.code} ${httpStatus}`;
  switch (error.code) {
    case "too_large":
      return { status: "too_large" };
    case "timeout":
      return { status: "timeout" };
    case "network":
    case "robots_unreachable":
      return { status: "failed", reason };
    case "http_status":
      // 429 と 5xx は一時的。ほかの 4xx（404 など）と、行き先のないリダイレクトは、ないものとする
      return httpStatus === 429 || (httpStatus !== undefined && httpStatus >= 500)
        ? { status: "failed", reason }
        : { status: "unreadable", reason };
    default:
      // robots_disallowed、blocked_url（別のホストを含む）、too_many_redirects、not_html（使わない）
      return { status: "unreadable", reason };
  }
}

/** gzip の印（RFC 1952 の ID1、ID2）で始まるか。Content-Type と名前（`.xml.gz`）は見ない */
function isGzip(bytes: Uint8Array): boolean {
  return bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * gzip を伸ばす。伸ばしたあとの大きさが maxBytes を超えたら、伸ばしきる前に止めて TooLargeError を投げる
 * （小さな gzip が大きく伸びるファイルで、メモリを使い切らないため）。壊れた gzip は例外
 */
async function gunzip(bytes: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const compressed = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return readLimited(compressed.pipeThrough(new DecompressionStream("gzip")), null, maxBytes);
}
