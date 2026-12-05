/**
 * 外の仕事（外へ取りにいく仕事）のメモリの予算と取り分（docs/decisions/jobs.md の 2）。ジョブの表
 * （job-queue.ts）が、外の仕事を取り出す前に、ここで動かせるかを確かめ、取り出したら確保し、終わったら返す。
 *
 * - 予算で数えるのは、取ってきた応答の本体を持つ分だけ。仕事ごとに持ちうる最大の量（FETCH_JOB_BYTES）を確保する
 * - 量は docs/decisions/fetch.md の 2 の表の大きさから出し、新しい数は作らない
 * - 区分は、フィードの取得（fetch-feed、fetch-discord）と記事の中身（extract-page、fetch-page-articles）。どちらにも
 *   予算の fetchJobShareRatio（4 分の 1）を最低限の取り分として持たせる。相手に待ちがあれば、相手の取り分のうち
 *   相手が使っていない分を残し、待ちがなければ借りてよい。借りて動いている仕事は止めない
 * - 予算に収まっても、外の仕事は同時に fetchJobConcurrencyCount（32）本まで
 * - 数えるのはプロセスのメモリ。sendo は 1 つのプロセスで動く（docs/decisions/container.md の 7）
 */
import { FEED_MAX_BYTES } from "../../fetcher/fetch-feed";
import { ICON_PAGE_MAX_BYTES } from "../../fetcher/find-icon";
import { FIXED_VALUES } from "../config-values";

/** 外の仕事の区分 */
export type FetchJobCategory = "feed" | "content";

/** 外の仕事の種類と、その区分。外へ取りにいく仕事を足すときは、ここに足す */
export const FETCH_JOB_CATEGORIES = {
  "fetch-feed": "feed",
  "fetch-discord": "feed",
  "extract-page": "content",
  "fetch-page-articles": "content",
} as const satisfies Record<string, FetchJobCategory>;

export type FetchJobType = keyof typeof FETCH_JOB_CATEGORIES;

export const FETCH_JOB_TYPES = Object.keys(FETCH_JOB_CATEGORIES) as FetchJobType[];

export function isFetchJobType(type: string): type is FetchJobType {
  return Object.hasOwn(FETCH_JOB_CATEGORIES, type);
}

/** フィードの取得の方式。取り出すときに、フィードの行で見分ける */
export type FeedFetchMethod = "feed" | "page" | "sitemap";

const MIB = 1024 * 1024;

/**
 * 外の仕事が確保する量（バイト）。仕事の中で同時に持つ応答の本体は足し、順に取って次を取る前に手放すものは、
 * いちばん大きいもの 1 つだけを数える（docs/decisions/jobs.md の 2 の表）
 */
export const FETCH_JOB_BYTES = {
  /**
   * ふつうのフィードの取得：「フィード」5MiB と、そのあとに取る「アイコン」10MiB・「アイコンのページ」2MiB・
   * スライドのページ（「記事のページ」3MiB）・「oEmbed」64KiB の大きいほう
   */
  feed: Math.max(
    FEED_MAX_BYTES,
    FIXED_VALUES.iconFetchBytes.value,
    ICON_PAGE_MAX_BYTES,
    FIXED_VALUES.pageFetchBytes.value,
    FIXED_VALUES.oembedFetchBytes.value,
  ),
  /** 記事の一覧のページの方式：一覧のページ（「記事のページ」3MiB）と「アイコン」10MiB の大きいほう */
  page: Math.max(FIXED_VALUES.pageFetchBytes.value, FIXED_VALUES.iconFetchBytes.value),
  /** サイトマップの方式：1 つのファイルの取る量 10MiB と伸ばしたあと 10MiB を同時に持つ */
  sitemap: FIXED_VALUES.sitemapFileBytes.value * 2,
  /**
   * Discord の購読の取得：「Discord の REST」2MiB と、アイコンを探すときの「アイコン」10MiB の大きいほう
   */
  discord: Math.max(FIXED_VALUES.discordRestBytes.value, FIXED_VALUES.iconFetchBytes.value),
  /**
   * ページから抜く仕事と、記事の一覧のページから作るフィードの記事のページの仕事：「記事のページ」3MiB ＋ 記事 1 件の
   * 本文の画像と画像のページの合計 25MiB（docs/decisions/content.md の 20）。応答が PDF なら代わりに PDF_MAX_MIB を
   * 持つ（同じく 27）ので、確保するのは、これと PDF_MAX_MIB の大きいほう（fetchJobBytes）
   */
  content: FIXED_VALUES.pageFetchBytes.value + FIXED_VALUES.pageImageBytes.value,
} as const;

/**
 * 外の仕事が確保する量。fetch-feed はフィードの方式で分ける（フィードの行がなければ、ふつうのフィードとして数える）。
 * 記事の中身の仕事は、FETCH_JOB_BYTES.content と、PDF の大きさの上限（pdfMaxMib。PDF_MAX_MIB）の大きいほう
 */
export function fetchJobBytes(
  type: FetchJobType,
  method: FeedFetchMethod | null,
  pdfMaxMib: number,
): number {
  switch (type) {
    case "fetch-feed":
      return FETCH_JOB_BYTES[method ?? "feed"];
    case "fetch-discord":
      return FETCH_JOB_BYTES.discord;
    case "extract-page":
    case "fetch-page-articles":
      return Math.max(FETCH_JOB_BYTES.content, pdfMaxMib * MIB);
  }
}

/** 区分の外の仕事が確保する量のうち、いちばん小さいもの */
export function smallestFetchJobBytes(category: FetchJobCategory, pdfMaxMib: number): number {
  const types = FETCH_JOB_TYPES.filter((type) => FETCH_JOB_CATEGORIES[type] === category);
  const methods: (FeedFetchMethod | null)[] = ["feed", "page", "sitemap"];
  return Math.min(
    ...types.flatMap((type) => methods.map((method) => fetchJobBytes(type, method, pdfMaxMib))),
  );
}

export const FETCH_JOB_CONCURRENCY = FIXED_VALUES.fetchJobConcurrencyCount.value;

const SHARE_RATIO = FIXED_VALUES.fetchJobShareRatio.value;

const other = (category: FetchJobCategory): FetchJobCategory =>
  category === "feed" ? "content" : "feed";

/** 外の仕事のメモリの予算。今動いている外の仕事が確保した量と本数を持つ */
export class FetchJobBudget {
  readonly totalBytes: number;
  /** 区分ごとの最低限の取り分 */
  readonly shareBytes: number;
  readonly #used: Record<FetchJobCategory, number> = { feed: 0, content: 0 };
  #count = 0;

  constructor(memoryMib: number) {
    this.totalBytes = memoryMib * MIB;
    this.shareBytes = this.totalBytes * SHARE_RATIO;
  }

  /** 今動いている外の仕事の本数 */
  get count(): number {
    return this.#count;
  }

  /** 区分が使っている量 */
  used(category: FetchJobCategory): number {
    return this.#used[category];
  }

  /** 使っている量が取り分に満たないか */
  underShare(category: FetchJobCategory): boolean {
    return this.#used[category] < this.shareBytes;
  }

  /**
   * その区分の bytes の仕事を、今動かせるか。本数が上限に満たず、予算の残りに収まり、相手の区分に待ちがあるときは、
   * 動かしたあとの残りが、相手の取り分のうち相手が使っていない分以上のとき（ちょうどを含める）
   */
  canStart(category: FetchJobCategory, bytes: number, otherWaiting: boolean): boolean {
    if (this.#count >= FETCH_JOB_CONCURRENCY) return false;
    const rest = this.totalBytes - this.#used.feed - this.#used.content - bytes;
    if (rest < 0) return false;
    if (!otherWaiting) return true;
    return rest >= Math.max(0, this.shareBytes - this.#used[other(category)]);
  }

  /** 確保する。返した関数で返す（何度呼んでも 1 回だけ返す） */
  reserve(category: FetchJobCategory, bytes: number): () => void {
    this.#used[category] += bytes;
    this.#count++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#used[category] -= bytes;
      this.#count--;
    };
  }
}
