import { readLimited, TooLargeError } from "../lib/read-limited";
import type { Platform, SitemapFile } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { FetchPageError } from "./fetch-page";
import type { GateTicket } from "./host-gate";
import { hostGate, politeFetchPage, robots } from "./polite-fetch";

/*
 * サイトマップの取得（docs/decisions/page-feed-sitemaps.md の 2、4、14）。サイトマップと、その中の記事は、
 * 一覧のページと同じホストのものだけを使う。取得には記事のページと同じ守り（toFetchableUrl、リダイレクトごとの
 * 確かめと回数の上限）、robots.txt、同じホストへの順番を当てる。gzip は大きさの上限つきで伸ばし、XML は
 * 緩衝層の pageFeed（Rust）で読む。robots.txt の `Sitemap:` の行は robots.ts（RobotsCache）が覚える。
 */

/** 1 つのファイルの、取る量（gzip のまま）と伸ばしたあとの大きさの上限（決定の 4） */
export const SITEMAP_FILE_BYTES = FIXED_VALUES.sitemapFileBytes.value;

/** 1 つのファイルを取りにいく時間の上限（「サイトマップ」の期限。docs/decisions/fetch.md の 2） */
export const SITEMAP_FILE_MS = FIXED_VALUES.sitemapFileSeconds.value * 1000;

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
  input: {
    ticket: GateTicket;
    /** 同じホストの順番を待つのをやめる合図（締め切り）。中断されたら取りにいかず、timeout の失敗にする */
    queueSignal?: AbortSignal;
    /**
     * 取る側の中断の合図（購読の手続きの期限。docs/decisions/long-responses.md の 3）。robots.txt を取るときに渡し、
     * 中断された結果を共有も保存もしない
     */
    signal?: AbortSignal | undefined;
  },
): Promise<string[]> {
  const list = new URL(listUrl);
  const host = comparableHost(list);
  // 置いた robots.txt の結果（一覧のページや前の取得が、同じホストの順番の中で読んだもの）があれば使う。なければ、
  // 記事のページと同じく、同じホストへの順番の中で取りにいく（docs/decisions/content.md の 17）
  const lines =
    robots.cachedSitemaps(list, platform.now()) ??
    (await inHostTurn(list.hostname, input, () =>
      robots.sitemaps(list, {
        fetch: platform.fetch,
        now: platform.now(),
        // 取る側の中断の合図（購読の手続きの期限）で中断された結果は、共有も保存もしない
        ...(input.signal && { signal: input.signal }),
      }),
    ));
  const sameHost = lines.filter((line) => comparableHost(line) === host);
  return sameHost.length > 0 ? sameHost : [new URL("/sitemap.xml", list.origin).href];
}

/** ホストの順番の中で task を動かす。順番を待つ間に queueSignal が中断されたら、timeout の失敗にする */
async function inHostTurn<T>(
  host: string,
  input: { ticket: GateTicket; queueSignal?: AbortSignal },
  task: () => Promise<T>,
): Promise<T> {
  const signal = input.queueSignal;
  if (signal === undefined) return hostGate.run(host, input.ticket, task);
  try {
    return await hostGate.run(host, input.ticket, task, { signal });
  } catch (error) {
    if (signal.aborted && error === signal.reason) {
      throw new FetchPageError("timeout", "stopped waiting for the turn of the host");
    }
    throw error;
  }
}

/** 条件付き GET に使う、応答の検証子（ETag と Last-Modified） */
export type SitemapValidators = { etag: string | null; lastModified: string | null };

/** 条件付き GET の記録の、ファイル 1 つ分（docs/decisions/page-feed-sitemaps.md の 8） */
export type SitemapFileValidator = SitemapValidators & { url: string };

/** サイトマップのファイルを 1 つ読んだ結果 */
export type SitemapFileResult =
  | {
      status: "read";
      file: SitemapFile & { kind: "urlset" | "sitemapindex" };
      /** 応答の ETag と Last-Modified（条件付き GET の記録にする） */
      validators: SitemapValidators;
    }
  /** 取る量か伸ばしたあとの大きさが上限を超えた、`<loc>` が上限を超えた（sitemap_too_large） */
  | { status: "too_large" }
  /** 時間の上限（timeoutMs）に届いた。一時的な失敗（決定の 4 の「時間切れなど」） */
  | { status: "timeout" }
  /**
   * 一時的に取れなかった（429、5xx、接続できない、そのオリジンの robots.txt に届かない）。サイトマップが
   * ないとはみなさず、今の理由のコードで失敗にする（決定の 4、page-feed-discovery.md の 11）
   */
  | { status: "failed"; reason: string; error: FetchPageError }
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
    /**
     * 取る側の中断の合図（購読の手続きの期限。docs/decisions/long-responses.md の 3）。取得と robots.txt の確認に
     * 渡し、中断された robots.txt の結果を共有も保存もしない
     */
    signal?: AbortSignal | undefined;
  },
): Promise<SitemapFileResult> {
  const site = comparableHost(`https://${input.listHost}`);
  // 取ったバイト列は、この関数の変数に置かない（Rust に渡したら手放し、読み終えるまで持ち続けない）
  let validators: SitemapValidators = { etag: null, lastModified: null };
  const file = await fetchSitemapBytes(platform, url, {
    ticket: input.ticket,
    site,
    timeoutMs: input.timeoutMs ?? SITEMAP_FILE_MS,
    ...(input.queueSignal && { queueSignal: input.queueSignal }),
    ...(input.signal && { signal: input.signal }),
  }).then<SitemapFile | SitemapFailure>((fetched) => {
    if ("status" in fetched) return fetched;
    validators = fetched.validators;
    // Rust は先頭の `www.` を 1 回だけ外して比べるので、ホストは外さずに渡す
    return platform.pageFeed.readSitemap({ bytes: fetched.bytes, host: input.listHost });
  });
  if (!("kind" in file)) return file;
  if (file.tooManyLocs) return { status: "too_large" };
  if (file.kind === "other") return { status: "unreadable", reason: "not_sitemap" };
  return { status: "read", file: { ...file, kind: file.kind }, validators };
}

/**
 * 覚えたファイル 1 つに条件付きで要求し、変わっていない（304）かを返す（docs/decisions/page-feed-sitemaps.md の
 * 8）。中身が返ったら読まずに捨て、false を返す（変わったファイルがあれば、すべてのファイルを条件なしで読み直す
 * ので）。取れなかったときも false。守り、robots.txt、同じホストへの順番は readSitemapFile と同じ。例外は
 * 投げない（取得の失敗でない例外を除く）
 */
export async function sitemapFileUnchanged(
  platform: Pick<Platform, "fetch" | "now">,
  file: SitemapFileValidator,
  input: {
    listHost: string;
    ticket: GateTicket;
    timeoutMs: () => number;
    queueSignal?: AbortSignal;
  },
): Promise<boolean> {
  const site = comparableHost(`https://${input.listHost}`);
  try {
    const page = await politeFetchPage(platform, file.url, input.ticket, {
      kind: "sitemap",
      accept: ACCEPT,
      anyMediaType: true,
      maxBytes: SITEMAP_FILE_BYTES,
      allowUrl: (target) => comparableHost(target) === site,
      timeoutMs: input.timeoutMs,
      conditional: { etag: file.etag, lastModified: file.lastModified },
      discardBody: true,
      ...(input.queueSignal && { queueSignal: input.queueSignal }),
    });
    return page.notModified === true;
  } catch (error) {
    if (error instanceof FetchPageError) return false;
    throw error;
  }
}

/** 記録する ETag の長さの上限。超える値は覚えない（相手が決める値を、フィードの行に大きく置かない） */
const VALIDATOR_ETAG_CHARS = 256;

/** 記録する Last-Modified の長さの上限（HTTP の日付は 29 文字） */
const VALIDATOR_LAST_MODIFIED_CHARS = 64;

/** 記録するファイルの URL の長さの上限（`Sitemap:` の行と記事の URL と同じ） */
const VALIDATOR_URL_CHARS = FIXED_VALUES.pageArticleUrlChars.value;

/** 記録するファイルの数の上限（最初に読む目次の 5 件までと、4 で数える 20 個まで） */
const MAX_VALIDATOR_FILES =
  FIXED_VALUES.sitemapRobotsLinesCount.value + FIXED_VALUES.sitemapFilesCount.value;

/** 覚える検証子の値。空の値と、長すぎる値は覚えない（null） */
function validatorValue(value: string | null, maxChars: number): string | null {
  return value !== null && value.length > 0 && value.length <= maxChars ? value : null;
}

/**
 * 最後まで読めた回のファイルの検証子を、条件付き GET の記録にする。ETag も Last-Modified もないファイルがあれば
 * （空の値と、長すぎて覚えない値を除いたあとで）、すべてのファイルに条件付きで要求できないので null（記録を
 * 消し、次の回も条件なしで読む）。数か URL の長さが上限を超えるときも null
 */
export function toSitemapValidators(
  files: readonly SitemapFileValidator[],
): SitemapFileValidator[] | null {
  if (files.length === 0 || files.length > MAX_VALIDATOR_FILES) return null;
  const kept: SitemapFileValidator[] = [];
  for (const file of files) {
    if (file.url.length > VALIDATOR_URL_CHARS) return null;
    const etag = validatorValue(file.etag, VALIDATOR_ETAG_CHARS);
    const lastModified = validatorValue(file.lastModified, VALIDATOR_LAST_MODIFIED_CHARS);
    if (etag === null && lastModified === null) return null;
    kept.push({ url: file.url, etag, lastModified });
  }
  return kept;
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
    signal?: AbortSignal;
  },
): Promise<{ bytes: Uint8Array; validators: SitemapValidators } | SitemapFailure> {
  let bytes: Uint8Array;
  let validators: SitemapValidators;
  try {
    // 条件なしで要求する。304 は、ほかの想定しない応答と同じく読めなかったものになる（決定の 8）
    const page = await politeFetchPage(platform, url, input.ticket, {
      kind: "sitemap",
      accept: ACCEPT,
      anyMediaType: true,
      maxBytes: SITEMAP_FILE_BYTES,
      // 目次やリダイレクトが別のホストを指すファイルは、読めなかったものとする（決定の 2）
      allowUrl: (target) => comparableHost(target) === input.site,
      timeoutMs: input.timeoutMs,
      ...(input.queueSignal && { queueSignal: input.queueSignal }),
      ...(input.signal && { signal: input.signal }),
    });
    bytes = page.bytes;
    validators = { etag: page.etag ?? null, lastModified: page.lastModified ?? null };
  } catch (error) {
    if (!(error instanceof FetchPageError)) throw error;
    return fetchFailure(error);
  }
  if (!isGzip(bytes)) return { bytes, validators };
  try {
    return { bytes: await gunzip(bytes, SITEMAP_FILE_BYTES), validators };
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
      return { status: "failed", reason, error };
    case "http_status":
      // 429 と 5xx は一時的。ほかの 4xx（404 など）と、行き先のないリダイレクトは、ないものとする
      return httpStatus === 429 || (httpStatus !== undefined && httpStatus >= 500)
        ? { status: "failed", reason, error }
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

/** 目次（sitemapindex）をたどる段の数（決定の 2）。この段にある目次の子がまた目次なら、上限を超える */
const INDEX_DEPTH = FIXED_VALUES.sitemapIndexDepthCount.value;

/** 数えるファイルの上限（決定の 4。最初に読む目次を除く） */
const MAX_COUNTED_FILES = FIXED_VALUES.sitemapFilesCount.value;

/** 読むファイル。depth は目次をたどった段の数（最初に読むファイルは 0） */
export type SitemapPending = { url: string; depth: number };

/**
 * 読むファイルの並びと、ファイルの数え方（docs/decisions/page-feed-sitemaps.md の 4、13）。プレビューと、購読した
 * あとの取得で同じものを使う。
 *
 * - 最初に読むファイル（`Sitemap:` の行の 5 件まで、なければ `/sitemap.xml`）を先に並べ、目次の子はそのあとに並べる
 * - 最初に読むファイルのうち目次だったものは数えない。目次でなかったもの（読んで分かる）と、目次の子（中身によらず、
 *   並べたときに数える）を、URL の重なりを除いて数え、20 個を超えたら上限を超えたとする
 * - 目次は 1 段だけたどる。目次の子がまた目次なら、上限を超えたとする。最初に読むファイルがほかの目次の子に
 *   挙げられたときも子とみなし、目次なら上限を超えたとする（取りにいくのは 1 回だけ）
 * - 目次が別のホストを指す子は、読めなかったものとする（並べない）
 */
export class SitemapFiles {
  readonly #queue: SitemapPending[];
  /** 並べたことのあるファイル（最初に読むファイルと、目次の子） */
  readonly #known: Set<string>;
  /** 数えたファイル */
  readonly #counted = new Set<string>();
  /**
   * 目次の子として挙げられたファイル。最初に読むファイルが子として挙げられても、取りにいくのは 1 回だけにするが、
   * 子として数え、目次なら上限を超えたとする（並べたかどうかとは別に持つ）
   */
  readonly #children = new Set<string>();
  /** 目次として読んだ、最初に読むファイル */
  readonly #indexes = new Set<string>();
  /** 一覧のページのホスト（比べる形） */
  readonly #site: string;

  constructor(roots: readonly string[], listUrl: string) {
    this.#queue = roots.map((url) => ({ url, depth: 0 }));
    this.#known = new Set(roots);
    this.#site = comparableHost(listUrl);
  }

  /** 次に読むファイル。なければ undefined */
  next(): SitemapPending | undefined {
    return this.#queue.shift();
  }

  /** 数えたファイルの数 */
  get counted(): number {
    return this.#counted.size;
  }

  /**
   * 読めたファイルを数え、目次なら子を並べる。
   * @returns too_large：数が上限を超えたか、目次の子がまた目次。other_host：目次が別のホストの子を指していた（ほかの
   *   子は並べた）。ok：そのほか
   */
  read(
    pending: SitemapPending,
    file: Pick<SitemapFile, "sitemaps"> & { kind: "urlset" | "sitemapindex" },
  ): "ok" | "too_large" | "other_host" {
    if (file.kind === "urlset") {
      if (pending.depth === 0) this.#counted.add(pending.url);
      return this.#counted.size > MAX_COUNTED_FILES ? "too_large" : "ok";
    }
    // 目次の子がまた目次なら、1 段を超える。最初に読むファイルでも、ほかの目次の子に挙げられていれば子とみなす
    if (pending.depth >= INDEX_DEPTH || this.#children.has(pending.url)) return "too_large";
    this.#indexes.add(pending.url);
    let otherHost = false;
    for (const child of file.sitemaps) {
      const url = sameSiteUrl(child, this.#site);
      if (url === null) {
        otherHost = true;
        continue;
      }
      // すでに目次として読んだ最初に読むファイル（自分自身を含む）が子に挙げられた
      if (this.#indexes.has(url)) return "too_large";
      this.#children.add(url);
      // 子は中身によらず数える。最初に読むファイルと重なる子も数えるが、取りにいくのは 1 回だけ
      this.#counted.add(url);
      // 上限を超えたら、残りの子は並べない（目次は 5 万件まで子を並べられる）
      if (this.#counted.size > MAX_COUNTED_FILES) return "too_large";
      if (this.#known.has(url)) continue;
      this.#known.add(url);
      this.#queue.push({ url, depth: pending.depth + 1 });
    }
    return otherHost ? "other_host" : "ok";
  }
}

/** 一覧のページと同じホストの、http ／ https の絶対の URL なら、その形。違えば null */
function sameSiteUrl(text: string, site: string): string | null {
  if (!URL.canParse(text)) return null;
  const url = new URL(text);
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return comparableHost(url) === site ? url.href : null;
}
