import {
  type ArticleView,
  type LinkOpen,
  recordArticleViews,
  recordLinkOpens,
} from "../db/activity";
import type { Platform } from "../platform";

/*
 * 閲覧の記録の書き込みの手続き（REST API の書き込みの入口。docs/tech-deck.md の
 * 「6. ディレクトリ構成」。記録の決まりは docs/decisions/activity.md）。
 *
 * 項目ごとの形の確かめ、時刻の範囲で捨てること、同じイベント ID の項目をまとめることは、入口
 * （api/activity.ts）に残す。時刻は、入口が範囲を確かめたのと同じ時刻を受け取る。
 *
 * db の書き込みの関数を、名前だけ付け替えて書き出さない（scripts/check-db-writes.mjs をすり抜けるだけになる）。
 */

/**
 * 記事の閲覧とリンクを開いたことを記録する。短い閲覧は記録しない（設定の activityMinViewSeconds）。
 * @returns 作った行と値を大きくした行の数
 */
export async function recordActivity(
  platform: Platform,
  input: {
    userId: string;
    now: Date;
    views: readonly ArticleView[];
    links: readonly LinkOpen[];
  },
): Promise<number> {
  const { userId, now } = input;
  return (
    (await recordArticleViews(platform.db, {
      userId,
      now,
      events: input.views,
      minViewSeconds: platform.configValues.activityMinViewSeconds,
    })) + (await recordLinkOpens(platform.db, { userId, now, events: input.links }))
  );
}
