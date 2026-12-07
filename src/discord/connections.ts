import { addDiscordSubscription, connectDiscord, disconnectDiscord } from "../db/discord";
import type { Feed } from "../db/schema";
import type { Platform } from "../platform";
import { DISCORD_CURSOR_START } from "./client";

/*
 * Discord の接続と購読の書き込みの手続き（REST API の書き込みの入口。docs/tech-deck.md の
 * 「6. ディレクトリ構成」。連携の決まりは docs/decisions/discord.md）。
 *
 * セッションでなければ断ること、Discord 連携の設定がなければ断ること、OAuth の state とクッキー、
 * 手続きの枠（docs/decisions/long-responses.md）、Discord の REST を呼ぶこと、誤りのコードと文は
 * 入口（api/discord.ts）に残す。ここは、Discord から確かめ終えたあとの書き込みだけを受け持つ。
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * 利用者に Discord のアカウントをつなぐ。
 * @returns つないだか、もう同じアカウントにつないでいた（true）。別のアカウントにつないでいれば false
 */
export function linkDiscordAccount(
  platform: Platform,
  input: { userId: string; discordUserId: string },
): Promise<boolean> {
  return connectDiscord(platform.db, input.userId, input.discordUserId);
}

/** 接続を外す。この接続の購読と取り込んだ投稿も消える。つないでいなければ何もしない */
export function unlinkDiscordAccount(platform: Platform, input: { userId: string }): Promise<void> {
  return disconnectDiscord(platform.db, input.userId);
}

/**
 * 読めると確かめたチャンネルを購読する。新しく作ったフィードなら、取得を積む。
 * 時刻は platform.now()、有効な購読の上限は設定の subscriptionsPerUserCount を使う。
 * @returns 購読（新しく作ったか）。上限で断ったら "limit"（フィードを作らず、取得も積まない）、
 * 接続が変わっていたら null
 */
export async function subscribeDiscordChannel(
  platform: Platform,
  input: {
    userId: string;
    connectionId: string;
    url: string;
    name: string;
    folderId: string | null;
  },
): Promise<{ feed: Feed; created: boolean } | "limit" | null> {
  const added = await addDiscordSubscription(platform.db, {
    ...input,
    now: platform.now(),
    cursor: DISCORD_CURSOR_START,
    limit: platform.configValues.subscriptionsPerUserCount,
  });
  if (added && added !== "limit" && added.created) {
    await platform.jobs.enqueue([{ type: "fetch-discord", feedId: added.feed.id }]);
  }
  return added;
}
