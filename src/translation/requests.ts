import { cancelTranslating, startRetranslating, startTranslating } from "../db/translations";
import { notifyTranslationChanged } from "../jobs/translations";
import type { Platform } from "../platform";

/*
 * 読む人が求めた、その場の翻訳と訳し直しを始める手続き（REST API の書き込みの入口。
 * docs/tech-deck.md の「6. ディレクトリ構成」。翻訳の決まりは docs/decisions/translation.md の 5、6）。
 *
 * 記事が受信箱にあるか、翻訳を使う設定があるか、今の状態で始められるかの確かめと、誤りのコードと文は
 * 入口（api/translations.ts）に残す。ここは、確かめた状態を始める文の中でもう一度確かめ、仕事を積み、
 * 知らせる。
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * 記事の翻訳（retranslation なら訳し直し）を始め、訳す仕事を積む。
 *
 * 始める文の中で状態をもう一度確かめる（2 つの求めが重なっても、始めるのは 1 つ。確かめてから
 * 始めるまでの間に、ほかの求めやバッチが状態を変えたら始めない）。仕事を積めなかったら、始める前の
 * 状態（previous）に戻して知らせ、誤りを投げ直す（1 時間 translating に残さない）。
 * 訳文は記事ごとの共有のデータなので、求めた人だけでなく、記事を受信箱に持つ人すべてに知らせる。
 * @returns 始めたか。状態が変わっていて始めなかったら false（何も書かない）
 */
export async function requestTranslation(
  platform: Platform,
  input: {
    articleId: string;
    retranslation: boolean;
    previous: "queued" | "untranslated" | "translated";
  },
): Promise<boolean> {
  const { articleId, retranslation } = input;
  const startedAt = retranslation
    ? await startRetranslating(platform.db, articleId)
    : await startTranslating(platform.db, articleId);
  if (startedAt === undefined) return false;
  try {
    await platform.jobs.enqueue([
      {
        type: "translate-article",
        articleId,
        startedAt: startedAt.getTime(),
        ...(retranslation && { retranslation: true }),
      },
    ]);
  } catch (error) {
    await cancelTranslating(platform.db, articleId, startedAt, input.previous);
    await notifyTranslationChanged(platform, [articleId]);
    throw error;
  }
  await notifyTranslationChanged(platform, [articleId]);
  return true;
}
