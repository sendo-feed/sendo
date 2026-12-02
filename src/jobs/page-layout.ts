import { FIXED_VALUES } from "../platform/config-values";

/*
 * 記事の一覧のページの作りが変わったかの判定（docs/decisions/page-feed-discovery.md の 5、9）。フィードの行に、
 * 最後に受け入れた一覧の URL の集まり（基準の集まり）と、保留中の集まりを持つ。どちらも、正規化した URL の
 * SHA-256 の先頭 16 バイトを一覧の順に並べたバイト列で、200 件まで。DB への書き込みは、取得の記録
 * （db/feeds.ts の recordFetchSuccess・recordFetchFailure）と同じ文で行う。
 */

/** 集まりに持つ、正規化した URL のハッシュの長さ（バイト） */
export const URL_HASH_BYTES = FIXED_VALUES.pageLayoutUrlHashBytes.value;
/** 集まりに持つ URL の数の上限 */
const MAX_SET_URLS = FIXED_VALUES.pageFeedCardsCount.value;
/** 基準の集まりがこれより少なければ、重ならなくてもふつうに受け入れる */
const MIN_BASELINE_URLS = FIXED_VALUES.pageLayoutMinUrlsCount.value;
/** 保留中の集まりと、小さいほうの集まりに対してこの割合以上重なれば、新しい一覧として受け入れる */
const OVERLAP_RATIO = FIXED_VALUES.pageLayoutOverlapRatio.value;
/** 前回受け入れた回からこの長さ以上たっていれば、新しい一覧として受け入れる */
const ACCEPT_AFTER_MS = FIXED_VALUES.pageLayoutAcceptAfterDays.value * 24 * 60 * 60 * 1000;
/** この回数続けて保留したら、次の重ならない回は新しい一覧として受け入れる */
const MAX_HOLDS = FIXED_VALUES.pageLayoutMaxHoldsCount.value;

/** 正規化した URL のハッシュ（16 バイトを 16 進の文字にしたもの。集まりの中で比べるのに使う） */
export async function hashPageUrl(guid: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(guid));
  return toHex(new Uint8Array(digest, 0, URL_HASH_BYTES));
}

/** ハッシュの並びを、行に持つバイト列にする（上から 200 件まで。同じハッシュは先に出るものだけ） */
export function encodeUrlSet(hashes: readonly string[]): Uint8Array {
  const unique = [...new Set(hashes)].slice(0, MAX_SET_URLS);
  const bytes = new Uint8Array(unique.length * URL_HASH_BYTES);
  unique.forEach((hash, index) => {
    for (let i = 0; i < URL_HASH_BYTES; i++) {
      bytes[index * URL_HASH_BYTES + i] = Number.parseInt(hash.slice(i * 2, i * 2 + 2), 16);
    }
  });
  return bytes;
}

/** 行に持つバイト列を、ハッシュの集まりにする。null（集まりがない）は null */
export function decodeUrlSet(bytes: Uint8Array | null): Set<string> | null {
  if (bytes === null) return null;
  const hashes = new Set<string>();
  for (let offset = 0; offset + URL_HASH_BYTES <= bytes.length; offset += URL_HASH_BYTES) {
    hashes.add(toHex(bytes.subarray(offset, offset + URL_HASH_BYTES)));
  }
  return hashes;
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 一覧をどう扱うか（決定の 9）
 * - `first`：基準の集まりがない（購読して最初の取得）。見えた URL のすべてを基準にし、ベルでは判定しない
 * - `normal`：ふつうに受け入れる。前の基準にない URL の行だけをベルで判定する
 * - `new-list`：新しい一覧として受け入れる。見えた URL のすべてを基準にし、ベルでは判定しない
 * - `hold`：行を入れず、page_layout_changed を記録し、今回の集まりを保留中にする
 */
export type PageLayoutDecision = "first" | "normal" | "new-list" | "hold";

/** フィードの行に持つ、判定に使う状態 */
export type PageLayoutState = {
  baseline: ReadonlySet<string> | null;
  pending: ReadonlySet<string> | null;
  holdCount: number;
  acceptedAt: Date | null;
};

/** 今回見えた URL のハッシュの集まりを、フィードの行の状態と比べて、一覧をどう扱うかを決める（決定の 9） */
export function decidePageLayout(
  state: PageLayoutState,
  current: ReadonlySet<string>,
  startedAt: Date,
): PageLayoutDecision {
  const { baseline } = state;
  if (baseline === null) return "first";
  if (baseline.size < MIN_BASELINE_URLS || overlapCount(baseline, current) > 0) return "normal";
  // 5 件以上あった基準の集まりと 1 件も重ならない。新しい一覧かを確かめる
  if (
    state.acceptedAt === null ||
    startedAt.getTime() - state.acceptedAt.getTime() >= ACCEPT_AFTER_MS
  ) {
    return "new-list";
  }
  if (state.pending !== null && state.pending.size > 0 && current.size > 0) {
    const smaller = Math.min(state.pending.size, current.size);
    if (overlapCount(state.pending, current) >= smaller * OVERLAP_RATIO) return "new-list";
  }
  if (state.holdCount >= MAX_HOLDS) return "new-list";
  return "hold";
}

function overlapCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  for (const hash of b) if (a.has(hash)) count++;
  return count;
}
