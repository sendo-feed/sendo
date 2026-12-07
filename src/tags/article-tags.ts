import {
  type ArticleTag,
  clearArticleTag as clearManualArticleTag,
  setArticleTag as putManualArticleTag,
} from "../db/article-tags";
import { enqueueQueuedJudges, enqueueRejudgeAfterWrite } from "../jobs/tag-judging";
import type { Platform } from "../platform";

/*
 * 記事のタグの手の付け外しと取り消しの手続き（docs/decisions/tags.md の 5、6）。REST API の書き込みの
 * 入口（docs/tech-deck.md の「6. ディレクトリ構成」）。
 *
 * 手続き（利用者での絞り込み、書き込み、判定を積むこと）をここに置く。誤りのコードと文、同期の知らせは
 * 入口が決める。
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * 記事のタグを手で付け外しし、判定し直しを積む。手直しの見える状態が変わっていれば、トリガーが
 * タグの版を上げている（docs/decisions/auto-tagging.md の 4）。
 * @returns 付け外ししたあとの記事のタグ。本人の有効なタグがないか、記事が本人の受信箱になければ not_found
 */
export async function setArticleTag(
  platform: Platform,
  input: { userId: string; articleId: string; tagId: string; on: boolean },
): Promise<ArticleTag | "not_found"> {
  const result = await putManualArticleTag(platform.db, input);
  if (result === "not_found") return result;
  await enqueueRejudgeAfterWrite(platform, input.userId);
  return result;
}

/**
 * 記事のタグの手直しを取り消して自動に戻し、判定し直しと、判定待ちの記事の判定を積む。取り消した記事は、
 * トリガーが判定待ちに積んでいる（docs/decisions/auto-tagging.md の 5）。
 * @returns 取り消したか、取り消す手直しがなければ cleared。本人の有効なタグがないか、記事が本人の
 * 受信箱になければ not_found
 */
export async function clearArticleTag(
  platform: Platform,
  input: { userId: string; articleId: string; tagId: string },
): Promise<"cleared" | "not_found"> {
  const result = await clearManualArticleTag(platform.db, input);
  if (result === "not_found") return result;
  await enqueueRejudgeAfterWrite(platform, input.userId);
  await enqueueQueuedJudges(platform, { userId: input.userId });
  return result;
}
