import {
  type CreateTagResult,
  createTag as insertTag,
  removeTag as markTagRemoved,
  parseTagInput,
  updateTag as updateTagRow,
} from "../db/tags";
import { enqueueRejudgeAfterWrite } from "../jobs/tag-judging";
import type { Platform } from "../platform";

/*
 * タグの書き込み（作る、変える、消す）の手続き（docs/decisions/tags.md の 4、6）。REST API の書き込みの
 * 入口（docs/tech-deck.md の「6. ディレクトリ構成」）。
 *
 * 手続き（名前と説明の整え方、利用者での絞り込み、書き込み、判定し直しを積むこと）をここに置く。
 * タグを作る ／ 変える ／ 消すと、トリガーがタグの版を上げている（docs/decisions/auto-tagging.md の 4）。
 * - 誤りは理由（{ invalid }、tag_limit_reached など）で返す。コードと文は入口が決める
 * - ID は入口が決める
 * - 同期の知らせは入口が出す
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * タグを作る。名前と説明を整えて確かめてから書き、作ったら判定し直しを積む。
 * - { invalid }：名前か説明が決まりに合わない。その理由の文
 * - tag_limit_reached、tag_id_taken、{ tag, created }：db/tags.ts の createTag の結果
 */
export async function createTag(
  platform: Platform,
  input: { userId: string; id: string; name: string; description?: string | undefined },
): Promise<CreateTagResult | { invalid: string }> {
  const { userId, id, ...body } = input;
  const parsed = parseTagInput(body);
  if (typeof parsed === "string") return { invalid: parsed };
  const result = await insertTag(platform.db, { userId, id, ...parsed });
  if (typeof result !== "string" && result.created) {
    await enqueueRejudgeAfterWrite(platform, userId);
  }
  return result;
}

/**
 * タグの名前と説明を変える。名前と説明を整えて確かめてから書き、変えたら判定し直しを積む。
 * - { invalid }：名前か説明が決まりに合わない。その理由の文
 * - not_found、tag_name_taken、{ tag }：db/tags.ts の updateTag の結果
 */
export async function updateTag(
  platform: Platform,
  input: { userId: string; id: string; name: string; description?: string | undefined },
): Promise<Awaited<ReturnType<typeof updateTagRow>> | { invalid: string }> {
  const { userId, id, ...body } = input;
  const parsed = parseTagInput(body);
  if (typeof parsed === "string") return { invalid: parsed };
  const result = await updateTagRow(platform.db, { userId, id, ...parsed });
  if (typeof result !== "string") await enqueueRejudgeAfterWrite(platform, userId);
  return result;
}

/**
 * タグを消す。時刻は platform.now() を使い、消したら判定し直しを積む。
 * @returns 消したら removed、消してあったら already_removed、その人のタグがなければ not_found
 */
export async function removeTag(
  platform: Platform,
  input: { userId: string; id: string },
): Promise<"removed" | "already_removed" | "not_found"> {
  const removed = await markTagRemoved(platform.db, { ...input, now: platform.now() });
  if (removed === "removed") await enqueueRejudgeAfterWrite(platform, input.userId);
  return removed;
}
