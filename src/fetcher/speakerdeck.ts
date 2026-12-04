import { FIXED_VALUES } from "../platform/config-values";
import { hasExplicitPort } from "./youtube";

/*
 * Speaker Deck のプレイヤーの URL と、スライドのページの URL を、定型の形で見分ける（docs/decisions/content.md の 32、33）。
 */

/** スライドの ID。小文字の 16 進で、ちょうど 24 文字（古いスライド）か 32 文字（新しいスライド） */
const SLIDE_ID = new RegExp(
  `^(?:${FIXED_VALUES.speakerdeckIdChars.value.map((chars) => `[0-9a-f]{${chars}}`).join("|")})$`,
);

const PLAYER_PATH = "/player/";

/** スライドの ID の形（小文字の 16 進の 24 文字か 32 文字）か */
export function isSpeakerdeckSlideId(id: string): boolean {
  return SLIDE_ID.test(id);
}

/**
 * URL が Speaker Deck のプレイヤーの URL なら、スライドの ID を返す。そうでなければ null。
 *
 * - 絶対の URL で、`https`、ホストが `speakerdeck.com`（大文字と小文字は区別しない）、認証情報とポートがないもの
 * - パスがちょうど `/player/<ID>`。ID のあとに何かが続く形（末尾の `/` を含む）は、プレイヤーの URL としない
 * - クエリ（`slide` など）とハッシュは見ない
 */
export function speakerdeckPlayerId(url: string | null | undefined): string | null {
  if (!url || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.hostname !== "speakerdeck.com") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.port !== "" || hasExplicitPort(url)) return null;
  if (!parsed.pathname.startsWith(PLAYER_PATH)) return null;
  const id = parsed.pathname.slice(PLAYER_PATH.length);
  return isSpeakerdeckSlideId(id) ? id : null;
}

/** プレイヤーの URL をそろえた形（印のリンク） */
export function speakerdeckPlayerUrl(id: string): string {
  return `https://speakerdeck.com${PLAYER_PATH}${id}`;
}

/**
 * URL が Speaker Deck のスライドのページの URL なら、クエリとハッシュを落とした URL を返す（oEmbed に渡す URL）。
 * そうでなければ null（docs/decisions/content.md の 33）。
 *
 * - 絶対の URL で、`https`、ホストが `speakerdeck.com`（大文字と小文字は区別しない）、認証情報とポートがないもの
 * - パスがちょうど 2 段（`/<ユーザー>/<スライド>`。どちらの段も空でない）。末尾の `/` は段の数に数える
 * - クエリ（`slide` など）とハッシュは見ない
 */
export function speakerdeckSlidePageUrl(url: string | null | undefined): string | null {
  if (!url || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.hostname !== "speakerdeck.com") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.port !== "" || hasExplicitPort(url)) return null;
  const segments = parsed.pathname.split("/");
  if (segments.length !== 3 || segments.slice(1).some((segment) => segment === "")) return null;
  parsed.search = "";
  parsed.hash = "";
  return parsed.href;
}
