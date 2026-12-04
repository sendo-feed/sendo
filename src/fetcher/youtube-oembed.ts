import type { Platform } from "../platform";
import { FIXED_VALUES } from "../platform/config-values";
import { FetchPageError } from "./fetch-page";
import type { GateTicket } from "./host-gate";
import type { PageFetchBudget } from "./page-images";
import { htmlToText } from "./parse-feed";
import { politeFetchPage } from "./polite-fetch";
import { MAX_IMAGE_URL_LENGTH } from "./thumbnail";
import { youtubeWatchUrl } from "./youtube";

/*
 * YouTube の公式の oEmbed から、動画のタイトル・チャンネル名・サムネイルを取る（docs/decisions/content.md の 23）。
 * フィードの取得と同じ守り（toFetchableUrl、リダイレクトごとの確認、接続する IP の確認、読者のことを渡さない）を
 * かけ、同じホストへの順番（17）に並ぶ。robots.txt は当てない（18）。応答は保存しない。
 */

const OEMBED_BYTES = FIXED_VALUES.oembedFetchBytes.value;
const OEMBED_TIMEOUT_MS = FIXED_VALUES.oembedFetchSeconds.value * 1000;
const OEMBED_REDIRECTS = FIXED_VALUES.oembedRedirectsCount.value;
/** title と author_name を切る長さ（記事の一覧のページのタイトルと同じ） */
const TEXT_CHARS = FIXED_VALUES.pageArticleTitleChars.value;
/** 全文の印に画像を足すために、記事 1 件で oEmbed を取る動画の数（content.md の 25） */
export const YOUTUBE_CONTENT_VIDEO_LIMIT = FIXED_VALUES.youtubeVideosPerArticleCount.value;

/** oEmbed から使う値。どれも、使える形でなければ null */
export type YoutubeOembed = {
  title: string | null;
  authorName: string | null;
  thumbnailUrl: string | null;
};

export type YoutubeOembedResult =
  | { ok: true; oembed: YoutubeOembed }
  | {
      ok: false;
      /** 取れなかった理由。fetchPage の失敗の code か、JSON のオブジェクトでない（not_json） */
      code: FetchPageError["code"] | "not_json";
      /**
       * 一時的なものか（docs/decisions/page-feeds.md の 10）。時間切れ、つながらない、5xx、429 は一時的。429 を除く
       * 4xx、JSON でない、大きすぎる、リダイレクトが多すぎるは確か。どちらにも入らないものは一時的とする
       */
      transient: boolean;
      httpStatus?: number;
    };

/** oEmbed を取りにいく URL */
export function youtubeOembedUrl(videoId: string): string {
  return `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(youtubeWatchUrl(videoId))}`;
}

/**
 * 動画の oEmbed を取る。取れなかったときも投げずに結果で返す（取り込みを失敗にしない）。
 *
 * options.signal は、順番を待つ間と、取りにいっている間の両方の打ち切り（1 回の取得の 30 秒。content.md の 26）。
 *
 * options.budget は、全文の印に画像を足すときの、記事 1 件の取得の上限（content.md の 20、25）。回数と本体の大きさを
 * 上限に数え、期限で取得を打ち切る。すでに並んだ順番待ちは中断せず、順番が来ても期限切れなら取りにいかない
 */
export async function fetchYoutubeOembed(
  platform: Pick<Platform, "fetch" | "now">,
  videoId: string,
  ticket: GateTicket,
  options: { signal?: AbortSignal; budget?: PageFetchBudget } = {},
): Promise<YoutubeOembedResult> {
  const { budget } = options;
  let bytes: Uint8Array;
  try {
    const page = await politeFetchPage(
      // 上限があれば、回数と本体の大きさを数える fetch で取る。期限切れなら、この fetch が取りにいかずに失敗する
      budget ? { fetch: budget.resourceFetch, now: platform.now } : platform,
      youtubeOembedUrl(videoId),
      ticket,
      {
        accept: "application/json",
        anyMediaType: true,
        maxBytes: budget ? Math.min(OEMBED_BYTES, budget.remainingBytes()) : OEMBED_BYTES,
        maxRedirects: OEMBED_REDIRECTS,
        timeoutMs: OEMBED_TIMEOUT_MS,
        robots: false,
        ...(options.signal && { signal: options.signal, queueSignal: options.signal }),
        // 上限の期限は取得だけを打ち切り、すでに並んだ順番待ちは中断しない
        ...(budget && {
          signal: options.signal ? AbortSignal.any([options.signal, budget.signal]) : budget.signal,
        }),
      },
    );
    bytes = page.bytes;
  } catch (error) {
    if (!(error instanceof FetchPageError)) throw error;
    const httpStatus = error.detail?.stage === "article_http" ? error.detail.httpStatus : undefined;
    return {
      ok: false,
      code: error.code,
      transient: isTransient(error.code, httpStatus),
      ...(httpStatus !== undefined && { httpStatus }),
    };
  }
  const json = parseObject(bytes);
  if (json === null) return { ok: false, code: "not_json", transient: false };
  return {
    ok: true,
    oembed: {
      title: text(json.title),
      authorName: text(json.author_name),
      thumbnailUrl: imageUrl(json.thumbnail_url),
    },
  };
}

/**
 * 全文の中の YouTube の印に足す画像を、動画ごとに oEmbed から取る（content.md の 25。動画の ID → thumbnail_url）。
 * 本文に出る順で最初の YOUTUBE_CONTENT_VIDEO_LIMIT 件まで、1 件ずつ取る。上限（budget）を使い切ったら取りにいかない。
 * 取れなかった動画と、thumbnail_url が使えない動画は、結果に入れない
 */
export async function resolveYoutubeThumbnails(
  platform: Pick<Platform, "fetch" | "now">,
  videoIds: readonly string[],
  ticket: GateTicket,
  budget: PageFetchBudget,
): Promise<Map<string, string>> {
  const thumbnails = new Map<string, string>();
  for (const videoId of videoIds.slice(0, YOUTUBE_CONTENT_VIDEO_LIMIT)) {
    if (budget.exhausted()) break;
    const result = await fetchYoutubeOembed(platform, videoId, ticket, { budget });
    if (!result.ok) {
      // 非公開・削除済み、時間切れ、上限切れなどでも、印は画像なしで残す。理由はログにだけ出す
      console.warn("could not fetch the youtube oembed of a video in the content", {
        code: result.code,
        httpStatus: result.httpStatus,
      });
      continue;
    }
    if (result.oembed.thumbnailUrl !== null) thumbnails.set(videoId, result.oembed.thumbnailUrl);
  }
  return thumbnails;
}

function isTransient(code: FetchPageError["code"], httpStatus: number | undefined): boolean {
  switch (code) {
    case "blocked_url":
    case "not_html":
    case "too_large":
    case "too_many_redirects":
      return false;
    case "http_status":
      return (
        httpStatus === undefined || httpStatus === 429 || httpStatus < 400 || httpStatus >= 500
      );
    default:
      return true;
  }
}

/** JSON のオブジェクト（配列と null を除く）なら、そのオブジェクト */
export function parseObject(bytes: Uint8Array): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 文字列のときだけ、フィードのタイトルと同じくタグを除いたプレーンテキストにし、500 文字で切る */
function text(value: unknown): string | null {
  return typeof value === "string" ? htmlToText(value, TEXT_CHARS) : null;
}

/** http ／ https で 2,000 文字以下の URL のときだけ使う（docs/decisions/images.md の 7） */
function imageUrl(value: unknown): string | null {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url.href.length > MAX_IMAGE_URL_LENGTH ? null : url.href;
}
