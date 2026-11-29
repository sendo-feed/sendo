-- drizzle-kit はトリガーを扱わないので、このマイグレーションは手で書いている（drizzle-kit generate --custom で作った枠）。
--
-- 購読ごとに自動のタグを付けないを選べる（docs/decisions/auto-tagging.md の 9）。設定が変わったときと、付けない
-- 設定の購読に消した印が付いたとき（購読をやめると付ける設定の扱いに戻る）、同じ文の中でその人のタグの版を上げ、
-- 判定し直しの位置を先頭に戻す（4）。判定し直しの対象を決めるハッシュに付けない設定の購読の集まりが入るので、
-- 全部のタグで受信箱を判定し直す（6）。有効なタグのない人は上げない。

CREATE TRIGGER `subscriptions_judging_auto_tagging` AFTER UPDATE OF `auto_tagging`, `deleted_at` ON `subscriptions`
WHEN (
  (NEW.`deleted_at` IS NULL AND OLD.`deleted_at` IS NULL AND OLD.`auto_tagging` IS NOT NEW.`auto_tagging`)
  OR (OLD.`deleted_at` IS NULL AND NEW.`deleted_at` IS NOT NULL AND OLD.`auto_tagging` = 0)
)
AND EXISTS (SELECT 1 FROM `tags` t WHERE t.`user_id` = NEW.`user_id` AND t.`deleted_at` IS NULL)
BEGIN
  INSERT INTO `tag_judging` (`user_id`, `revision`, `revised_at`, `cursor_created_at`, `cursor_article_id`, `finished`, `cursor_moved_at`)
    VALUES (NEW.`user_id`, 1, cast(unixepoch('subsec') * 1000 as integer), NULL, NULL, 0, cast(unixepoch('subsec') * 1000 as integer))
    ON CONFLICT (`user_id`) DO UPDATE SET
      `revision` = `revision` + 1, `revised_at` = excluded.`revised_at`,
      `cursor_created_at` = NULL, `cursor_article_id` = NULL, `finished` = 0,
      `cursor_moved_at` = excluded.`cursor_moved_at`;
END;
