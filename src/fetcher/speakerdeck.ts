import { FIXED_VALUES } from "../platform/config-values";
import { hasExplicitPort } from "./youtube";

/*
 * Speaker Deck のプレイヤーの URL を、定型の形で見分ける（docs/decisions/content.md の 32）。
 */

/** スライドの ID。小文字の 16 進で、ちょうど 24 文字（古いスライド）か 32 文字（新しいスライド） */
const SLIDE_ID = new RegExp(
  `^(?:${FIXED_VALUES.speakerdeckIdChars.value.map((chars) => `[0-9a-f]{${chars}}`).join("|")})$`,
);

const PLAYER_PATH = "/player/";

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
  return SLIDE_ID.test(id) ? id : null;
}

/** プレイヤーの URL をそろえた形（印のリンク） */
export function speakerdeckPlayerUrl(id: string): string {
  return `https://speakerdeck.com${PLAYER_PATH}${id}`;
}
