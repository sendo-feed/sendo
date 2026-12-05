import { decodeHTML } from "entities";
import { parseAttributes, tokenizeHtml } from "../lib/html";
import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { FetchPageError } from "./fetch-page";
import type { GateTicket } from "./host-gate";
import { politeFetchPage } from "./polite-fetch";
import { speakerdeckPlayerId } from "./speakerdeck";
import { parseObject } from "./youtube-oembed";

/*
 * Speaker Deck の oEmbed から、スライドの ID を知る（docs/decisions/content.md の 33）。YouTube の oEmbed（23）と同じ
 * 守り（toFetchableUrl、リダイレクトごとの確認、接続する IP の確認、読者のことを渡さない、大きさと時間の上限）をかけ、
 * 同じホストへの順番（17）に並ぶ。robots.txt は当てない（18）。全文を作るための取得なので、20 の上限には数えない。
 * 応答は保存しない。
 */

const OEMBED_BYTES = FIXED_VALUES.oembedFetchBytes.value;
const OEMBED_TIMEOUT_MS = FIXED_VALUES.oembedFetchSeconds.value * 1000;
const OEMBED_REDIRECTS = FIXED_VALUES.oembedRedirectsCount.value;

/** oEmbed を取りにいく URL。slidePageUrl は、クエリとハッシュを落としたスライドのページの URL */
export function speakerdeckOembedUrl(slidePageUrl: string): string {
  return `https://speakerdeck.com/oembed.json?url=${encodeURIComponent(slidePageUrl)}`;
}

/**
 * スライドのページの oEmbed を取り、`html` の最初の `iframe` の `src` がプレイヤーの URL（32）なら、その ID を返す。
 * 取れない（2xx でない、時間切れ、つながらない、JSON でない、上限を超えた）、`html` がない、形が合わない、のどれも
 * null（理由はログにだけ出す）。投げずに返す（全文の保存を失敗にしない）
 */
export async function fetchSpeakerdeckSlideId(
  platform: Pick<Platform, "fetch" | "now">,
  slidePageUrl: string,
  ticket: GateTicket,
  /** ログに添える情報 */
  detail: Record<string, unknown> = {},
): Promise<string | null> {
  const url = speakerdeckOembedUrl(slidePageUrl);
  let bytes: Uint8Array;
  try {
    const page = await politeFetchPage(platform, url, ticket, {
      kind: "oembed",
      accept: "application/json",
      anyMediaType: true,
      maxBytes: OEMBED_BYTES,
      maxRedirects: OEMBED_REDIRECTS,
      timeoutMs: OEMBED_TIMEOUT_MS,
      robots: false,
    });
    bytes = page.bytes;
  } catch (error) {
    if (!(error instanceof FetchPageError)) throw error;
    console.warn("could not fetch the speaker deck oembed", {
      ...detail,
      code: error.code,
      httpStatus: error.detail?.stage === "article_http" ? error.detail.httpStatus : undefined,
    });
    return null;
  }
  const json = parseObject(bytes);
  if (json === null || typeof json.html !== "string") {
    console.warn("the speaker deck oembed is not an object with html", detail);
    return null;
  }
  const id = firstIframePlayerId(json.html, url);
  if (id === null) console.warn("the speaker deck oembed has no player iframe", detail);
  return id;
}

/** HTML の最初の `iframe` の `src` を、baseUrl を基準に絶対の URL にしたものがプレイヤーの URL なら、その ID */
function firstIframePlayerId(html: string, baseUrl: string): string | null {
  for (const token of tokenizeHtml(html)) {
    if (token.type !== "tag" || token.closing || token.name !== "iframe") continue;
    const src = parseAttributes(token.attributes).get("src");
    if (src === undefined) return null;
    const trimmed = decodeHTML(src).trim();
    return URL.canParse(trimmed, baseUrl)
      ? speakerdeckPlayerId(new URL(trimmed, baseUrl).href)
      : null;
  }
  return null;
}
