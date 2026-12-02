-- drizzle-kit はトリガーを扱わないので、このマイグレーションは手で書いている（drizzle-kit generate --custom で作った枠）。
--
-- 記事の一覧のページで見つけた URL の待ちの行を、保存容量に数える（docs/decisions/page-feeds.md の 1、
-- docs/decisions/retention.md の 2）。見つけたままの URL、記事を見分ける鍵、一覧の見出しのバイト数に、1 行 256 バイトを
-- 足す。行の URL と見出しは入れたあとで変えないので、変えるトリガーは持たない。

CREATE TRIGGER `page_article_queue_storage_insert` AFTER INSERT ON `page_article_queue` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` + (256 + coalesce(length(cast(NEW.`url` as blob)), 0) + coalesce(length(cast(NEW.`guid` as blob)), 0) + coalesce(length(cast(NEW.`title` as blob)), 0)) WHERE `id` = 1;
END;
--> statement-breakpoint
CREATE TRIGGER `page_article_queue_storage_delete` AFTER DELETE ON `page_article_queue` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` - (256 + coalesce(length(cast(OLD.`url` as blob)), 0) + coalesce(length(cast(OLD.`guid` as blob)), 0) + coalesce(length(cast(OLD.`title` as blob)), 0)) WHERE `id` = 1;
END;
--> statement-breakpoint
-- 保存容量が上限に届くなら、行を入れない（入れる文は、残りの行を続ける）
CREATE TRIGGER `page_article_queue_storage_admission` BEFORE INSERT ON `page_article_queue`
WHEN (SELECT `bytes` + (256 + coalesce(length(cast(NEW.`url` as blob)), 0) + coalesce(length(cast(NEW.`guid` as blob)), 0) + coalesce(length(cast(NEW.`title` as blob)), 0)) > `limit_bytes` FROM `storage_usage` WHERE `id` = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;
