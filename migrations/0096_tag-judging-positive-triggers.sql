-- drizzle-kit はトリガーを扱わないので、このマイグレーションは手で書いている（drizzle-kit generate --custom で作った枠）。
--
-- 手で外した記事はタグのベクトルに使わない（docs/decisions/auto-tagging.md の 1）。版を上げるのを、手で付けた
-- 記事の集まりが変わったときに絞る（4）。手で外すだけと、外したのを取り消すだけでは上げない（取り消した記事は
-- 判定待ちの表で判定し直す。5）。

DROP TRIGGER IF EXISTS `article_tags_judging_insert`;
--> statement-breakpoint
-- 手で付けた行を作ったとき
CREATE TRIGGER `article_tags_judging_insert` AFTER INSERT ON `article_tags`
WHEN NEW.`kind` = 'manual' AND NEW.`on` = 1 AND NEW.`deleted_at` IS NULL
BEGIN
  INSERT INTO `tag_judging` (`user_id`, `revision`, `revised_at`, `cursor_created_at`, `cursor_article_id`, `finished`, `cursor_moved_at`)
    VALUES (NEW.`user_id`, 1, cast(unixepoch('subsec') * 1000 as integer), NULL, NULL, 0, cast(unixepoch('subsec') * 1000 as integer))
    ON CONFLICT (`user_id`) DO UPDATE SET
      `revision` = `revision` + 1, `revised_at` = excluded.`revised_at`,
      `cursor_created_at` = NULL, `cursor_article_id` = NULL, `finished` = 0,
      `cursor_moved_at` = excluded.`cursor_moved_at`;
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `article_tags_judging_update`;
--> statement-breakpoint
-- 手で付けた状態（消した印のない、手で付けた行）になった、またはそうでなくなったとき。手で付けた行を外す・
-- 手で付けた行の手直しを取り消すと当たり、手で外す・手で外した行の手直しを取り消すだけでは当たらない。タグの
-- 削除の連鎖（タグが有効でない）と、受信箱の削除の連鎖（受信箱の行がもうない）では上げない。自動の書き込みは
-- 手直しの行を変えないので当たらない
CREATE TRIGGER `article_tags_judging_update` AFTER UPDATE ON `article_tags`
WHEN (OLD.`kind` = 'manual' AND OLD.`on` = 1 AND OLD.`deleted_at` IS NULL)
  != (NEW.`kind` = 'manual' AND NEW.`on` = 1 AND NEW.`deleted_at` IS NULL)
AND EXISTS (SELECT 1 FROM `tags` WHERE `id` = NEW.`tag_id` AND `deleted_at` IS NULL)
AND EXISTS (SELECT 1 FROM `user_articles` WHERE `user_id` = NEW.`user_id` AND `article_id` = NEW.`article_id`)
BEGIN
  INSERT INTO `tag_judging` (`user_id`, `revision`, `revised_at`, `cursor_created_at`, `cursor_article_id`, `finished`, `cursor_moved_at`)
    VALUES (NEW.`user_id`, 1, cast(unixepoch('subsec') * 1000 as integer), NULL, NULL, 0, cast(unixepoch('subsec') * 1000 as integer))
    ON CONFLICT (`user_id`) DO UPDATE SET
      `revision` = `revision` + 1, `revised_at` = excluded.`revised_at`,
      `cursor_created_at` = NULL, `cursor_article_id` = NULL, `finished` = 0,
      `cursor_moved_at` = excluded.`cursor_moved_at`;
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `article_analyses_judging_insert`;
--> statement-breakpoint
-- 手で付けた記事に、埋め込みが初めて入ったとき（前の版の埋め込みがなかったとき）、その記事を手で付けた人の版を
-- 上げる。手で外しただけの人は上げない
CREATE TRIGGER `article_analyses_judging_insert` AFTER INSERT ON `article_analyses`
WHEN NEW.`embedding` IS NOT NULL
BEGIN
  INSERT INTO `tag_judging` (`user_id`, `revision`, `revised_at`, `cursor_created_at`, `cursor_article_id`, `finished`, `cursor_moved_at`)
    SELECT DISTINCT g.`user_id`, 1, cast(unixepoch('subsec') * 1000 as integer), NULL, NULL, 0, cast(unixepoch('subsec') * 1000 as integer)
    FROM `user_articles` ua
    JOIN `article_tags` g ON g.`user_id` = ua.`user_id` AND g.`article_id` = ua.`article_id`
    WHERE ua.`article_id` = NEW.`article_id` AND g.`kind` = 'manual' AND g.`on` = 1 AND g.`deleted_at` IS NULL
      AND EXISTS (SELECT 1 FROM `tags` t WHERE t.`id` = g.`tag_id` AND t.`deleted_at` IS NULL)
    ON CONFLICT (`user_id`) DO UPDATE SET
      `revision` = `revision` + 1, `revised_at` = excluded.`revised_at`,
      `cursor_created_at` = NULL, `cursor_article_id` = NULL, `finished` = 0,
      `cursor_moved_at` = excluded.`cursor_moved_at`;
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `article_analyses_judging_update`;
--> statement-breakpoint
CREATE TRIGGER `article_analyses_judging_update` AFTER UPDATE OF `embedding` ON `article_analyses`
WHEN OLD.`embedding` IS NULL AND NEW.`embedding` IS NOT NULL
BEGIN
  INSERT INTO `tag_judging` (`user_id`, `revision`, `revised_at`, `cursor_created_at`, `cursor_article_id`, `finished`, `cursor_moved_at`)
    SELECT DISTINCT g.`user_id`, 1, cast(unixepoch('subsec') * 1000 as integer), NULL, NULL, 0, cast(unixepoch('subsec') * 1000 as integer)
    FROM `user_articles` ua
    JOIN `article_tags` g ON g.`user_id` = ua.`user_id` AND g.`article_id` = ua.`article_id`
    WHERE ua.`article_id` = NEW.`article_id` AND g.`kind` = 'manual' AND g.`on` = 1 AND g.`deleted_at` IS NULL
      AND EXISTS (SELECT 1 FROM `tags` t WHERE t.`id` = g.`tag_id` AND t.`deleted_at` IS NULL)
    ON CONFLICT (`user_id`) DO UPDATE SET
      `revision` = `revision` + 1, `revised_at` = excluded.`revised_at`,
      `cursor_created_at` = NULL, `cursor_article_id` = NULL, `finished` = 0,
      `cursor_moved_at` = excluded.`cursor_moved_at`;
END;
