/**
 * 全文の中の Speaker Deck の印に足す、表紙（最初のスライド）の画像を決める（docs/decisions/content.md の 34）。
 *
 * - 33 の oEmbed で ID を知った記事は、抜くために取ったスライドのページの `og:image` を使う（取得は増えない）
 * - それ以外の印は、プレイヤーのページを記事のページと同じ守りと上限（fetchPage。SSRF の確認、大きさと時間の上限、
 *   リダイレクトの行き先ごとの robots.txt）で取り、最初の `.js-sd-slide` の要素の `data-url` を使う。ホストごとの
 *   順番は、呼ぶ側の run で待つ。回数・本体の大きさ・期限は、20〜22、25 と 1 つの上限（PageFetchBudget）を分け合う
 * - 読み方は 22 と同じ（`og:*` は `property` で探し、複数あれば最初の 1 つ。値は文字参照を戻したあとの値を、書き換えずに
 *   使う）。ID から画像の URL を組み立てない。画像そのものは取らない（返すときに中継が取って確かめる）
 */
import { decodeHTML } from "entities";
import { parseAttributes, tokenizeHtml } from "../lib/html";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { FetchPageError, fetchPage } from "./fetch-page";
import type { GateTicket } from "./host-gate";
import type { PageFetchBudget } from "./page-images";
import { politeFetchPage } from "./polite-fetch";
import { isSpeakerdeckSlideId, speakerdeckPlayerUrl } from "./speakerdeck";
import { MAX_IMAGE_URL_LENGTH } from "./thumbnail";

/** プレイヤーのページの大きさの上限（記事のページと同じ。決定の 12） */
const PLAYER_PAGE_MAX_BYTES = FIXED_VALUES.pageFetchBytes.value;

/** 表紙の画像の URL の始まり（このあとに ID と `/` が続く） */
const COVER_PREFIX = "https://files.speakerdeck.com/presentations/";

/** 表紙の画像の印を探す class */
const SLIDE_CLASS = "js-sd-slide";

/**
 * 表紙の画像として使える URL か。`https://files.speakerdeck.com/presentations/<印と同じ ID>/` で始まり、2,000 文字以下の
 * ときだけ、その値をそのまま返す。URL として整えると値が変わるもの（`/../`、空白など）は、保存するときのサニタイズで
 * 書き換わるので使わない
 */
export function speakerdeckCoverUrl(value: string | undefined, slideId: string): string | null {
  if (value === undefined) return null;
  if (!value.startsWith(`${COVER_PREFIX}${slideId}/`)) return null;
  if (value.length > MAX_IMAGE_URL_LENGTH || !URL.canParse(value)) return null;
  // 保存と返すときのサニタイズは URL を整えるので、整えても同じ値になるものだけを使う（`/../` で ID の下を外れる、
  // エンコードで 2,000 文字を超える、などを入れない）
  return new URL(value).href === value ? value : null;
}

/**
 * スライドのページの HTML の `og:image`（最初の 1 つ）が、そのスライドの表紙の画像として使えれば、その URL。
 * slideId が null なら（記事のサムネイル。docs/decisions/content.md の 35）、ID を知らないので、
 * `https://files.speakerdeck.com/presentations/` のあとの段が ID の形（32）であることだけを確かめる
 */
export function speakerdeckCoverFromSlidePage(html: string, slideId: string | null): string | null {
  for (const token of tokenizeHtml(html)) {
    if (token.type !== "tag" || token.closing || token.name !== "meta") continue;
    const attributes = parseAttributes(token.attributes);
    const content = attributes.get("content");
    if (attributes.get("property") !== "og:image" || content === undefined) continue;
    const value = decodeHTML(content);
    const id = slideId ?? coverSlideId(value);
    return id === null ? null : speakerdeckCoverUrl(value, id);
  }
  return null;
}

/** 表紙の画像の URL の、`https://files.speakerdeck.com/presentations/` のあとの段が ID の形なら、その ID */
function coverSlideId(value: string): string | null {
  if (!value.startsWith(COVER_PREFIX)) return null;
  const id = value.slice(COVER_PREFIX.length).split("/", 1)[0] ?? "";
  return isSpeakerdeckSlideId(id) ? id : null;
}

/** プレイヤーのページの HTML の、最初の `.js-sd-slide` の要素の `data-url` が使えれば、その URL */
export function speakerdeckCoverFromPlayerPage(html: string, slideId: string): string | null {
  for (const token of tokenizeHtml(html)) {
    if (token.type !== "tag" || token.closing) continue;
    const attributes = parseAttributes(token.attributes);
    if (!(attributes.get("class") ?? "").split(/\s+/).includes(SLIDE_CLASS)) continue;
    const url = attributes.get("data-url");
    return speakerdeckCoverUrl(url === undefined ? undefined : decodeHTML(url), slideId);
  }
  return null;
}

type Options = {
  budget: PageFetchBudget;
  isAllowed: (url: URL, fetcher: typeof fetch, signal: AbortSignal) => Promise<boolean>;
  /** 記事のページと同じ HostGate に並ぶ。robots.txt とリダイレクトもこの中で行う */
  run: <T>(url: string, task: () => Promise<T>) => Promise<T>;
};

/**
 * プレイヤーのページを取り、表紙の画像を返す。取れない（2xx でない、時間切れ、robots.txt で許されていない、上限を
 * 超えた）、`.js-sd-slide` がない、形が合わない、のどれも null（理由はログにだけ出す）
 */
export async function fetchSpeakerdeckCover(
  slideId: string,
  options: Options,
): Promise<string | null> {
  const { budget } = options;
  const player = speakerdeckPlayerUrl(slideId);
  try {
    const page = await options.run(player, async () => {
      // 順番が来ても、期限が切れていれば取りにいかない
      budget.signal.throwIfAborted();
      return fetchPage(player, {
        fetch: budget.resourceFetch,
        maxBytes: Math.min(PLAYER_PAGE_MAX_BYTES, budget.remainingBytes()),
        isAllowed: (target) => options.isAllowed(target, budget.fetch, budget.signal),
      });
    });
    const cover = speakerdeckCoverFromPlayerPage(new TextDecoder().decode(page.bytes), slideId);
    if (cover === null) console.warn("the speaker deck player page has no usable cover image");
    return cover;
  } catch (error) {
    // robots 不許可、404、時間切れ、上限切れ、順番が来たときの期限切れなどでも、印は画像なしで残す。理由はログにだけ
    // 出す（22 の投稿のページと同じ）
    if (error instanceof FetchPageError) {
      console.warn("could not fetch the speaker deck player page", { code: error.code });
    }
    return null;
  }
}

/**
 * 記事のサムネイルのために、スライドのページを取り、`og:image` を返す（docs/decisions/content.md の 35）。記事のページと
 * 同じ守りと上限（12）・同じホストへの順番（17）・robots.txt（18）で取る。signal で、順番待ちと走っている取得を
 * 打ち切る（1 回の取得の 30 秒）。取れない（2xx でない、時間切れ、robots.txt で許されていない、上限を超えた）、
 * `og:image` がない、形が合わない、のどれも null（理由はログにだけ出す）。投げずに返す（取り込みを失敗にしない）
 */
export async function fetchSpeakerdeckThumbnail(
  platform: Pick<Platform, "fetch" | "now">,
  slidePageUrl: string,
  ticket: GateTicket,
  options: { signal: AbortSignal; detail?: Record<string, unknown> },
): Promise<string | null> {
  const detail = options.detail ?? {};
  let bytes: Uint8Array;
  try {
    const page = await untilAborted(
      politeFetchPage(platform, slidePageUrl, ticket, {
        signal: options.signal,
        queueSignal: options.signal,
      }),
      options.signal,
    );
    bytes = page.bytes;
  } catch (error) {
    if (!(error instanceof FetchPageError)) throw error;
    console.warn("could not fetch the speaker deck slide page for a thumbnail", {
      ...detail,
      code: error.code,
      httpStatus: error.detail?.stage === "article_http" ? error.detail.httpStatus : undefined,
    });
    return null;
  }
  const cover = speakerdeckCoverFromSlidePage(new TextDecoder().decode(bytes), null);
  if (cover === null) console.warn("the speaker deck slide page has no usable og:image", detail);
  return cover;
}

/**
 * promise を待つが、signal が中断されたら待つのをやめて timeout の失敗にする。robots.txt の取得は呼ぶ側の signal を
 * 受け取らないので、1 回の取得の 30 秒（docs/decisions/content.md の 35）を過ぎて待たないため。待つのをやめたあとの
 * 取得は、それぞれの時間の上限で終わる（結果は捨てる）
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new FetchPageError("timeout", "the deadline has passed"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new FetchPageError("timeout", "the deadline has passed"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
