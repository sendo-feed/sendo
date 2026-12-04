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
import { FIXED_VALUES } from "../platform/config-values";
import { FetchPageError, fetchPage } from "./fetch-page";
import type { PageFetchBudget } from "./page-images";
import { speakerdeckPlayerUrl } from "./speakerdeck";
import { MAX_IMAGE_URL_LENGTH } from "./thumbnail";

/** プレイヤーのページの大きさの上限（記事のページと同じ。決定の 12） */
const PLAYER_PAGE_MAX_BYTES = FIXED_VALUES.pageFetchBytes.value;

/** 表紙の画像の印を探す class */
const SLIDE_CLASS = "js-sd-slide";

/**
 * 表紙の画像として使える URL か。`https://files.speakerdeck.com/presentations/<印と同じ ID>/` で始まり、2,000 文字以下の
 * ときだけ、その値をそのまま返す。URL として整えると値が変わるもの（`/../`、空白など）は、保存するときのサニタイズで
 * 書き換わるので使わない
 */
export function speakerdeckCoverUrl(value: string | undefined, slideId: string): string | null {
  if (value === undefined) return null;
  if (!value.startsWith(`https://files.speakerdeck.com/presentations/${slideId}/`)) return null;
  if (value.length > MAX_IMAGE_URL_LENGTH || !URL.canParse(value)) return null;
  // 保存と返すときのサニタイズは URL を整えるので、整えても同じ値になるものだけを使う（`/../` で ID の下を外れる、
  // エンコードで 2,000 文字を超える、などを入れない）
  return new URL(value).href === value ? value : null;
}

/** スライドのページの HTML の `og:image`（最初の 1 つ）が、そのスライドの表紙の画像として使えれば、その URL */
export function speakerdeckCoverFromSlidePage(html: string, slideId: string): string | null {
  for (const token of tokenizeHtml(html)) {
    if (token.type !== "tag" || token.closing || token.name !== "meta") continue;
    const attributes = parseAttributes(token.attributes);
    const content = attributes.get("content");
    if (attributes.get("property") !== "og:image" || content === undefined) continue;
    return speakerdeckCoverUrl(decodeHTML(content), slideId);
  }
  return null;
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
