import { FIXED_VALUES } from "../platform/config-values";

/*
 * YouTube の動画の URL を、定型の形で見分ける（docs/decisions/content.md の 23）。YouTube のページは取りにいかない。
 */

/** 動画の ID。ちょうど 11 文字の英数字と `_`、`-` */
const VIDEO_ID = new RegExp(`^[A-Za-z0-9_-]{${FIXED_VALUES.youtubeVideoIdChars.value}}$`);

const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com"]);
const NOCOOKIE_HOSTS = new Set(["youtube-nocookie.com", "www.youtube-nocookie.com"]);

/**
 * 再生リストの公式の埋め込み（`/embed/videoseries?list=…`）と、チャンネルのライブの埋め込み
 * （`/embed/live_stream?channel=…`）。パスの部分が ID の形に合うが、動画ではない
 */
const NON_VIDEO_EMBED_PATHS = new Set(["/embed/videoseries", "/embed/live_stream"]);

/**
 * URL が YouTube の動画の URL なら、動画の ID を返す。そうでなければ null。
 *
 * - 絶対の URL で、`https`、認証情報とポートがないもの。ホストの大文字と小文字は区別しない
 * - youtube.com（www、m）の `/watch`（クエリの `v` の最初の 1 つ）、`/shorts/<ID>`、`/live/<ID>`、`/embed/<ID>`。
 *   youtu.be の `/<ID>`。youtube-nocookie.com（www）の `/embed/<ID>`
 * - パスの ID のあとに何かが続く形（末尾の `/` を含む）は、動画の URL としない。`v` のほかのクエリとハッシュは見ない
 * - `/embed/videoseries`（再生リスト）と `/embed/live_stream`（チャンネルのライブ）は、youtube.com でも
 *   youtube-nocookie.com でも動画の URL としない
 */
export function youtubeVideoId(url: string | null | undefined): string | null {
  if (!url || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.port !== "" || hasExplicitPort(url)) return null;
  const host = parsed.hostname;
  const path = parsed.pathname;
  if (NON_VIDEO_EMBED_PATHS.has(path)) return null;
  let id: string | null = null;
  if (YOUTUBE_HOSTS.has(host)) {
    if (path === "/watch") id = parsed.searchParams.get("v");
    else id = pathId(path, ["/shorts/", "/live/", "/embed/"]);
  } else if (host === "youtu.be") {
    id = pathId(path, ["/"]);
  } else if (NOCOOKIE_HOSTS.has(host)) {
    id = pathId(path, ["/embed/"]);
  }
  return id !== null && VIDEO_ID.test(id) ? id : null;
}

/** 動画の URL をそろえた形（印のリンク、oEmbed に渡す URL） */
export function youtubeWatchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/** パスが接頭辞のどれかと ID だけからなるなら、その ID の部分。ID の形は呼ぶ側で確かめる */
function pathId(path: string, prefixes: readonly string[]): string | null {
  for (const prefix of prefixes) {
    if (path.startsWith(prefix)) return path.slice(prefix.length);
  }
  return null;
}

/**
 * 既定のポート（`:443`）を書いた URL か（Speaker Deck のプレイヤーの URL でも使う）。URL の解析は既定のポートを消すので、もとの文字で確かめる。
 * スキームのあとの権限の部分（`//` から最初の `/`、`?`、`#` まで）の、最後の `:` 以降が数字だけならポートがある
 */
export function hasExplicitPort(url: string): boolean {
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url.trim())?.[1] ?? "";
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  return /:\d*$/.test(host);
}
