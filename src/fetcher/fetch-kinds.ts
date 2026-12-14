import { CONFIG_VALUES, FIXED_VALUES } from "../platform/config-values";
import { type FetchSource, fetchSourceOf } from "./fetch-time-budget";

/*
 * 外への取得の共通の仕組み（docs/decisions/fetch.md の 1、2、3）。外への取得は、すべて表（FETCH_KINDS）のどれかの
 * 種類として、ここ（ExternalFetch）を通す。表にない取得はしない。
 *
 * - 取得する側は種類を指定する。ここが、その種類の期限と本体の大きさの上限を当てる。機能は、これより短い期限や小さい
 *   上限を重ねてよい（渡した値と表の値の小さいほう）が、長く・大きくはできない
 * - 期限は、要求を送ってから応答を読み終えるまで（リダイレクトをたどるのを含む）。応答のヘッダーを読んで種類が替わる
 *   取得（記事のページが PDF だったとき、本文の画像のリンク先が画像のページだったとき）は switchKind で替え、替わった
 *   種類の期限を、要求を送ったときから数える
 * - 取得に使う fetch に取得のもとの印（fetch-time-budget.ts）があれば、始めてから終える（読み終えるか切れる）までの
 *   長さを、そのもとの時間の予算に記録する。同じホストへの順番を待つ時間と、前の取得から空ける間は、取得を始める前
 *   なので数えない。取得の途中で、別の取得（robots.txt）を待つ間は excluding で除く（その取得が自分で数える）
 * - 基になる取得（fetchFeed、fetchPage、画像の fetchResource、fetchRobotsTxt、Discord の request）が、ここを通す。
 *   ほかの取得は、それらに種類を渡して取る
 *
 * src/fetcher/ は src/jobs/ を読み込まない（biome.json の noRestrictedImports）。仕事を積むのと jobs の確かめは、呼ぶ
 * 側が渡す（src/jobs/after-extract.ts）
 */

const MIB = 1024 * 1024;

/** 取得の種類 */
export type FetchKind =
  | "feed"
  | "page"
  | "pdf"
  | "page-image"
  | "page-image-page"
  | "image"
  | "icon"
  | "icon-page"
  | "oembed"
  | "sitemap"
  | "robots"
  | "discord-rest";

/** 種類ごとの期限と大きさ（docs/decisions/fetch.md の 2 の表） */
export const FETCH_KINDS: Record<FetchKind, { timeoutMs: number; maxBytes: number }> = {
  feed: {
    timeoutMs: FIXED_VALUES.feedFetchSeconds.value * 1000,
    maxBytes: FIXED_VALUES.feedFetchBytes.value,
  },
  page: {
    timeoutMs: FIXED_VALUES.pageFetchSeconds.value * 1000,
    maxBytes: FIXED_VALUES.pageFetchBytes.value,
  },
  // PDF の大きさは PDF_MAX_MIB（取る側が渡す）。表では、その範囲の最大を上限にする
  pdf: {
    timeoutMs: FIXED_VALUES.pdfFetchSeconds.value * 1000,
    maxBytes: CONFIG_VALUES.pdfMaxMib.max * MIB,
  },
  "page-image": {
    timeoutMs: FIXED_VALUES.pageImageFetchSeconds.value * 1000,
    maxBytes: FIXED_VALUES.pageLinkImageBytes.value,
  },
  "page-image-page": {
    timeoutMs: FIXED_VALUES.pageImageFetchSeconds.value * 1000,
    maxBytes: FIXED_VALUES.pageLinkHtmlBytes.value,
  },
  image: {
    timeoutMs: FIXED_VALUES.imageFetchSeconds.value * 1000,
    maxBytes: FIXED_VALUES.imageFetchBytes.value,
  },
  icon: {
    timeoutMs: FIXED_VALUES.iconFetchSeconds.value * 1000,
    maxBytes: FIXED_VALUES.iconFetchBytes.value,
  },
  "icon-page": {
    timeoutMs: FIXED_VALUES.iconPageFetchSeconds.value * 1000,
    maxBytes: FIXED_VALUES.iconPageFetchBytes.value,
  },
  oembed: {
    timeoutMs: FIXED_VALUES.oembedFetchSeconds.value * 1000,
    maxBytes: FIXED_VALUES.oembedFetchBytes.value,
  },
  sitemap: {
    timeoutMs: FIXED_VALUES.sitemapFileSeconds.value * 1000,
    maxBytes: FIXED_VALUES.sitemapFileBytes.value,
  },
  robots: {
    timeoutMs: FIXED_VALUES.robotsFetchSeconds.value * 1000,
    maxBytes: FIXED_VALUES.robotsBytes.value,
  },
  "discord-rest": {
    timeoutMs: FIXED_VALUES.discordRestSeconds.value * 1000,
    maxBytes: FIXED_VALUES.discordRestBytes.value,
  },
};

/** 機能が重ねる上限。表の値より大きければ、表の値になる */
export type FetchLimits = { timeoutMs?: number | undefined; maxBytes?: number | undefined };

/**
 * 1 回の取得（リダイレクトをたどるのを含む）。作ったときに取得を始めたとし、end で終える。期限の合図（signal）と
 * 大きさの上限（maxBytes）を持ち、取得のもとの印があれば、終えたときに長さを予算に記録する
 */
export class ExternalFetch {
  readonly #fetch: typeof fetch;
  readonly #deadline = new AbortController();
  /** 期限と、取る側の中断の合図。どちらかで止まる */
  readonly signal: AbortSignal;
  readonly #source: FetchSource | null;
  /** 期限を数える起点（実際の時刻） */
  readonly #startedAt = Date.now();
  /** 長さを測る起点（予算の時計） */
  #measuredFrom: number;
  #excludedMs = 0;
  /** 除いている途中の区間の始まり（予算の時計）。除いていなければ null */
  #excludingSince: number | null = null;
  /** 機能が重ねた期限。種類を替えるときに渡さなければ、持ち続ける */
  #featureTimeoutMs: number;
  #kind!: FetchKind;
  #timeoutMs!: number;
  #maxBytes!: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #ended = false;
  /** 期限で切れたか */
  #timedOut = false;
  /** 期限が来ても止めない（期限は基になる fetch が当てる。Discord の Bot の取得） */
  readonly #transportDeadline: boolean;
  /** 取る側の中断の合図から外す（長く使う合図に、終えた取得の聞き手を残さない） */
  readonly #unlisten: () => void;

  constructor(
    kind: FetchKind,
    fetcher: typeof fetch,
    options: FetchLimits & {
      /** 取る側の中断の合図 */
      signal?: AbortSignal | undefined;
      /**
       * 期限を基になる fetch が当てるか（Discord の Bot の取得。順番を待ったあとに、同じ種類の期限を当てる）。省くと
       * ここで当てる
       */
      transportDeadline?: boolean;
    } = {},
  ) {
    this.#fetch = fetcher;
    this.#source = fetchSourceOf(fetcher);
    this.#measuredFrom = this.#source?.budget.now() ?? 0;
    this.#transportDeadline = options.transportDeadline === true;
    this.#featureTimeoutMs = options.timeoutMs ?? Number.POSITIVE_INFINITY;
    this.signal =
      options.signal === undefined
        ? this.#deadline.signal
        : AbortSignal.any([this.#deadline.signal, options.signal]);
    // 取る側が中断したら、そこで切れたとして終える
    const { signal } = options;
    const onAbort = () => this.end();
    signal?.addEventListener("abort", onAbort, { once: true });
    this.#unlisten = () => signal?.removeEventListener("abort", onAbort);
    this.#apply(kind, options);
  }

  get kind(): FetchKind {
    return this.#kind;
  }

  /** 今の種類の期限（ミリ秒。要求を送ったときから数える） */
  get timeoutMs(): number {
    return this.#timeoutMs;
  }

  /** 今の種類の本体の大きさの上限（バイト） */
  get maxBytes(): number {
    return this.#maxBytes;
  }

  /** 期限で切れたか */
  get timedOut(): boolean {
    return this.#timedOut;
  }

  /** 期限と中断の合図を付けて取る */
  fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    return this.#fetch(input, { ...init, signal: this.signal });
  }

  /**
   * 応答のヘッダーを読んで、種類を替える。替わった種類の期限と大きさを当てる（期限は、要求を送ったときから数える）
   */
  switchKind(kind: FetchKind, limits: FetchLimits = {}): void {
    if (this.#ended || this.#deadline.signal.aborted) return;
    // 替えた種類の期限を機能が渡したら、それに替える（PDF の期限）。渡さなければ、前に重ねた期限を持ち続ける
    if (limits.timeoutMs !== undefined) this.#featureTimeoutMs = limits.timeoutMs;
    this.#apply(kind, limits);
  }

  /**
   * 基になる fetch が順番を待ち終えて、要求を送り始めたときに呼ぶ（Discord の Bot の取得）。長さを、ここから測り直す
   * （順番を待つ時間は数えない。docs/decisions/fetch.md の 3）
   */
  sending(): void {
    if (this.#ended || this.#source === null) return;
    this.#measuredFrom = this.#source.budget.now();
  }

  /** task の間（別の取得を待つ間）を、この取得の長さから除く。除いている途中で終えたら、そこまでを除く */
  async excluding<T>(task: () => Promise<T>): Promise<T> {
    if (this.#source === null || this.#excludingSince !== null) return task();
    const budget = this.#source.budget;
    this.#excludingSince = budget.now();
    try {
      return await task();
    } finally {
      if (!this.#ended && this.#excludingSince !== null) {
        this.#excludedMs += budget.now() - this.#excludingSince;
      }
      this.#excludingSince = null;
    }
  }

  /** 取得を終える（読み終えたか切れた）。長さを予算に記録する。何度呼んでも 1 回だけ */
  end(): void {
    if (this.#ended) return;
    this.#ended = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#unlisten();
    if (this.#source === null) return;
    const { source, budget } = this.#source;
    const at = budget.now();
    const excluding = this.#excludingSince === null ? 0 : at - this.#excludingSince;
    budget.record(source, at - this.#measuredFrom - this.#excludedMs - excluding, at);
  }

  #apply(kind: FetchKind, limits: FetchLimits): void {
    const table = FETCH_KINDS[kind];
    this.#kind = kind;
    this.#timeoutMs = Math.min(
      table.timeoutMs,
      this.#featureTimeoutMs,
      limits.timeoutMs ?? Number.POSITIVE_INFINITY,
    );
    this.#maxBytes = Math.min(table.maxBytes, limits.maxBytes ?? Number.POSITIVE_INFINITY);
    if (this.#transportDeadline) return;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    const rest = this.#startedAt + this.#timeoutMs - Date.now();
    if (rest <= 0) {
      this.#expire();
      return;
    }
    this.#timer = setTimeout(() => this.#expire(), rest);
    // 期限の見張りで、プロセスが終わるのを止めない（Node のタイマー）
    (this.#timer as { unref?: () => void }).unref?.();
  }

  #expire(): void {
    if (this.#ended) return;
    this.#timedOut = true;
    this.#deadline.abort(new DOMException("The fetch timed out", "TimeoutError"));
    // 期限で切れたら、本体を読んでいなくても、そこで終える
    this.end();
  }
}
