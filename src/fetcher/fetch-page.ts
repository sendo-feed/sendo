import { readLimited, TooLargeError } from "../lib/read-limited";
import { FIXED_VALUES } from "../platform/config-values";
import { parseRetryAfter, USER_AGENT } from "./fetch-feed";
import type { RobotsDenial } from "./robots";
import { toFetchableUrl, UrlNotAllowedError } from "./url-guard";

/*
 * 記事のページの取得（docs/decisions/content.md の 12）。本文を抜く前に、ページの HTML を取ってくる。
 * フィードの取得（fetch-feed.ts）と同じ守りをかける。接続する IP アドレスの確認は、緩衝層の fetch
 * （platform/node/safe-fetch.ts）が行う。
 *
 * robots.txt（決定の 18）は、isAllowed で受け取り、取りにいく URL ごと（リダイレクトの行き先も）に
 * 確かめる。同じホストへの取得を 1 本ずつにする（決定の 17）のは、呼ぶ側（page-content.ts）が行う。
 */

export type FetchPageOptions = {
  /** 取得に使う fetch。テストや移植先で差し替えられるように受け取る */
  fetch: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /**
   * URL を取りにいってよいか（robots.txt）。取りにいく前に、URL ごとに呼ぶ。なければ確かめない
   */
  isAllowed?: (url: URL) => Promise<boolean | RobotsDenial>;
  /**
   * 条件付き GET（記事の一覧のページ。docs/decisions/page-feed-discovery.md の 10）。前回の応答の ETag と
   * Last-Modified を送り、304 なら notModified の結果を返す。なければ送らない
   */
  conditional?: { etag: string | null; lastModified: string | null };
  /** Retry-After の日付を、応答に Date がないときに比べる時刻。省くと今 */
  now?: Date;
  /** 送る Accept。省くと HTML を求める */
  accept?: string;
  /**
   * Content-Type を確かめないか（サイトマップ。XML も gzip も、決まった Content-Type で来るとは限らない）。
   * 省くと、HTML でない応答を受けない
   */
  anyMediaType?: boolean;
  /**
   * 取りにいく URL（リダイレクトの行き先を含む）を、toFetchableUrl に加えて絞る。false を返した URL は
   * blocked_url にする（サイトマップは同じホストだけを読む。docs/decisions/page-feed-sitemaps.md の 2）
   */
  allowUrl?: (url: URL) => boolean;
  /**
   * 200 の応答の中身を読まずに捨て、bytes を空で返す（サイトマップの条件付き GET。変わったかだけを知りたいとき。
   * docs/decisions/page-feed-sitemaps.md の 8）
   */
  discardBody?: boolean;
  /**
   * 取得を中断する合図（YouTube の oEmbed の、1 回の取得の打ち切り。docs/decisions/content.md の 26）。中断されたら
   * timeout の失敗にする
   */
  signal?: AbortSignal;
  /**
   * PDF の応答も受ける（記事の URL が PDF のとき。docs/decisions/content.md の 27）。Content-Type が PDF を表す型なら、
   * 大きさと時間の上限を、ここの値に替える（時間は、取りにいき始めたときから数える）。省くと、PDF は HTML でない応答と
   * 同じく受けない。detectOnly なら、PDF と分かったところで本文を読まずにやめ、bytes を空で返す（開いたときの抜き取り。
   * docs/decisions/content.md の 14）
   */
  pdf?:
    | {
        maxBytes: number;
        timeoutMs: number;
        /**
         * PDF と分かったあと、本文を読む前に呼ぶ（フィードごとの試みの確保。docs/decisions/content.md の 27）。false なら
         * 本文を読まずにやめ、pdf_limit の失敗にする
         */
        beforeRead?: () => Promise<boolean>;
      }
    | { detectOnly: true };
};

export type FetchedPage = {
  /** リダイレクトをたどったあとの URL。本文の中のリンクと画像の基準にする */
  url: string;
  /** 応答の Content-Type。文字コードの判定に使う */
  contentType: string | null;
  bytes: Uint8Array;
  /** 応答の ETag と Last-Modified（条件付き GET の次の回に送る） */
  etag?: string | null;
  lastModified?: string | null;
  /** 条件付き GET で 304 が返った（bytes は空） */
  notModified?: boolean;
  /**
   * Content-Type が PDF を表す型だった（options.pdf を渡したときだけ）。中身が PDF かは確かめていない。保存する前に
   * 先頭のバイトを確かめる（docs/decisions/content.md の 27）
   */
  pdf?: boolean;
};

export type FetchPageErrorCode =
  | "blocked_url"
  | RobotsDenial["code"]
  | "http_status"
  | "not_html"
  | "too_large"
  | "pdf_limit"
  | "too_many_redirects"
  | "timeout"
  | "network";

type FetchPageErrorDetail =
  | { stage: "robots"; redirects: number; reason?: RobotsDenial["reason"]; httpStatus?: number }
  | {
      stage: "article_http";
      redirects: number;
      httpStatus: number;
      challenge: boolean;
      /** 429 ／ 503 の Retry-After が伝えた、待ってほしい長さ（ミリ秒）。なければ undefined */
      retryAfterMs?: number;
    };

/** ページを取得できなかった */
export class FetchPageError extends Error {
  override readonly name = "FetchPageError";
  constructor(
    readonly code: FetchPageErrorCode,
    message: string,
    readonly detail?: FetchPageErrorDetail,
  ) {
    super(message);
  }
}

/** 大きさと時間の上限（決定の 12） */
const DEFAULTS = {
  timeoutMs: FIXED_VALUES.pageFetchSeconds.value * 1000,
  maxBytes: FIXED_VALUES.pageFetchBytes.value,
  maxRedirects: 5,
};

const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);

/** PDF を表す Content-Type（docs/decisions/content.md の 27） */
const PDF_TYPES = new Set(["application/pdf", "application/x-pdf"]);

/**
 * 記事のページを取得する。
 *
 * - リダイレクトは自分でたどり、行き先ごとに SSRF の確認をかける
 * - 時間と大きさに上限を設ける
 * - HTML でない応答（Content-Type が text/html ／ application/xhtml+xml でない）は受けない。options.pdf を渡したときは、
 *   PDF を表す型の応答も受け、大きさと時間の上限を PDF のものに替える
 * - 読者のこと（クッキーや言語など）は渡さない。送るのは、決めたヘッダーだけ
 * - robots.txt で許されていない URL は、取りにいかない（options.isAllowed）。最初の URL の
 *   robots.txt の取得は、時間の上限に数えない（robots.txt の取得には、別に上限がある）
 */
export async function fetchPage(url: string, options: FetchPageOptions): Promise<FetchedPage> {
  const { timeoutMs, maxBytes, maxRedirects } = { ...DEFAULTS, ...options };
  const headers = new Headers({
    accept:
      options.accept ??
      (options.pdf
        ? "text/html,application/xhtml+xml;q=0.9,application/pdf;q=0.8,*/*;q=0.1"
        : "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1"),
    "user-agent": USER_AGENT,
  });
  if (options.conditional?.etag) headers.set("if-none-match", options.conditional.etag);
  if (options.conditional?.lastModified) {
    headers.set("if-modified-since", options.conditional.lastModified);
  }

  let current = guard(url, options.allowUrl);
  await checkRobots(current, options, 0);
  // 時間の上限は、PDF の応答と分かったら PDF の上限に替える。どちらも取りにいき始めたときから数える
  const pdfLimits = options.pdf && "maxBytes" in options.pdf ? options.pdf : undefined;
  const deadline = new Deadline(timeoutMs, pdfLimits?.timeoutMs);
  const signal =
    options.signal === undefined
      ? deadline.signal
      : AbortSignal.any([deadline.signal, options.signal]);
  try {
    for (let redirects = 0; ; redirects++) {
      if (redirects > 0) await checkRobots(current, options, redirects);
      const res = await options.fetch(current, { headers, redirect: "manual", signal });

      if ([301, 302, 303, 307, 308].includes(res.status)) {
        await res.body?.cancel();
        const location = res.headers.get("location");
        if (!location) throw httpError(res, redirects, "redirect without location");
        if (redirects >= maxRedirects) {
          throw new FetchPageError("too_many_redirects", `more than ${maxRedirects} redirects`);
        }
        current = guard(new URL(location, current), options.allowUrl);
        continue;
      }
      // 検証子（ETag か Last-Modified）を送った回だけ、304 を変わっていないとみなす。送っていない回の 304 は、
      // ほかの想定しない応答と同じく取得の失敗にする
      if (res.status === 304 && (options.conditional?.etag || options.conditional?.lastModified)) {
        await res.body?.cancel().catch(() => {});
        return { url: current.href, contentType: null, bytes: new Uint8Array(), notModified: true };
      }
      if (res.status !== 200) {
        // 応答の途中で切れても、受け取った HTTP ステータスを残す。
        await res.body?.cancel().catch(() => {});
        throw httpError(res, redirects, `unexpected status ${res.status}`, options.now);
      }

      const contentType = res.headers.get("content-type");
      const mediaType = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
      if (options.pdf && PDF_TYPES.has(mediaType)) {
        if (pdfLimits === undefined) {
          await res.body?.cancel().catch(() => {});
          return { url: current.href, contentType, bytes: new Uint8Array(), pdf: true };
        }
        if (pdfLimits.beforeRead && !(await beforeRead(pdfLimits.beforeRead, res))) {
          await res.body?.cancel().catch(() => {});
          throw new FetchPageError("pdf_limit", "no pdf fetches left for the feed");
        }
        deadline.extend();
        const bytes = await readLimited(
          res.body,
          res.headers.get("content-length"),
          pdfLimits.maxBytes,
        );
        return { url: current.href, contentType, bytes, pdf: true };
      }
      if (!options.anyMediaType && !HTML_TYPES.has(mediaType)) {
        await res.body?.cancel();
        throw new FetchPageError("not_html", `not an html page: ${mediaType || "(none)"}`);
      }

      if (options.discardBody) {
        await res.body?.cancel().catch(() => {});
        return {
          url: current.href,
          contentType,
          bytes: new Uint8Array(),
          etag: res.headers.get("etag"),
          lastModified: res.headers.get("last-modified"),
        };
      }
      const bytes = await readLimited(res.body, res.headers.get("content-length"), maxBytes);
      return {
        url: current.href,
        contentType,
        bytes,
        etag: res.headers.get("etag"),
        lastModified: res.headers.get("last-modified"),
      };
    }
  } catch (error) {
    if (error instanceof FetchPageError) throw error;
    // 確保（DB）の失敗は、取得の失敗にせず、そのまま投げる（仕事のやり直しに回す）
    if (error instanceof BeforeReadError) throw error.cause;
    if (error instanceof TooLargeError) throw new FetchPageError("too_large", error.message);
    if (signal.aborted) {
      throw new FetchPageError("timeout", `timed out after ${deadline.currentMs}ms`);
    }
    throw new FetchPageError("network", error instanceof Error ? error.message : String(error));
  }
}

/** beforeRead が投げた例外。取得の失敗（network）に変えないために包む */
class BeforeReadError extends Error {
  override readonly name = "BeforeReadError";
}

/** beforeRead を呼ぶ。投げたら、読み始めていない本文を閉じてから、包んで投げる */
async function beforeRead(run: () => Promise<boolean>, res: Response): Promise<boolean> {
  try {
    return await run();
  } catch (error) {
    await res.body?.cancel().catch(() => {});
    throw new BeforeReadError("beforeRead failed", { cause: error });
  }
}

/**
 * 取得の時間の上限。最初は ms で打ち切り、extend を呼ぶと、取りにいき始めたときから extendedMs で打ち切るように替える
 * （PDF の応答。docs/decisions/content.md の 27）
 */
class Deadline {
  readonly #controller = new AbortController();
  #extended = false;
  #second: AbortSignal | undefined;

  constructor(
    readonly ms: number,
    readonly extendedMs: number | undefined,
  ) {
    const first = AbortSignal.timeout(ms);
    first.addEventListener("abort", () => {
      if (!this.#extended) this.#controller.abort(first.reason);
    });
    if (extendedMs !== undefined) {
      const second = AbortSignal.timeout(extendedMs);
      second.addEventListener("abort", () => {
        if (this.#extended) this.#controller.abort(second.reason);
      });
      this.#second = second;
    }
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get currentMs(): number {
    return this.#extended && this.extendedMs !== undefined ? this.extendedMs : this.ms;
  }

  /** 上限を extendedMs に替える。すでに打ち切っていれば、何もしない */
  extend(): void {
    if (this.#second === undefined || this.#controller.signal.aborted) return;
    this.#extended = true;
    if (this.#second.aborted) this.#controller.abort(this.#second.reason);
  }
}

function httpError(res: Response, redirects: number, message: string, now?: Date): FetchPageError {
  const retryAfterMs =
    res.status === 429 || res.status === 503
      ? parseRetryAfter(res.headers.get("retry-after"), {
          date: res.headers.get("date"),
          now: now ?? new Date(),
        })
      : undefined;
  return new FetchPageError("http_status", message, {
    stage: "article_http",
    redirects,
    httpStatus: res.status,
    challenge: res.headers.get("cf-mitigated") === "challenge",
    ...(retryAfterMs !== undefined && { retryAfterMs }),
  });
}

async function checkRobots(url: URL, options: FetchPageOptions, redirects: number): Promise<void> {
  const decision = await options.isAllowed?.(url);
  if (decision === undefined || decision === true) return;
  if (decision === false) {
    throw new FetchPageError("robots_disallowed", "disallowed by robots.txt", {
      stage: "robots",
      redirects,
    });
  }
  const { code, ...detail } = decision;
  throw new FetchPageError(code, "denied by robots.txt check", {
    stage: "robots",
    redirects,
    ...detail,
  });
}

function guard(url: string | URL, allowUrl: FetchPageOptions["allowUrl"]): URL {
  try {
    const fetchable = toFetchableUrl(url);
    if (allowUrl && !allowUrl(fetchable)) {
      throw new FetchPageError("blocked_url", "the url is not allowed for this fetch");
    }
    return fetchable;
  } catch (error) {
    if (error instanceof UrlNotAllowedError) {
      throw new FetchPageError("blocked_url", error.message);
    }
    throw error;
  }
}
