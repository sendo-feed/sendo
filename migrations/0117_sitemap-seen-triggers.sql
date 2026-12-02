-- drizzle-kit はトリガーを扱わないので、このマイグレーションは手で書いている（drizzle-kit generate --custom で作った枠）。
--
-- サイトマップの方式のフィードの見た記録（docs/decisions/page-feed-sitemaps.md の 5）。
--
-- 1. 見た記録を保存容量に数える（docs/decisions/retention.md の 2）。正規化した URL のバイト数に、1 行 128 バイトを
--    足す。行の URL は入れたあとで変えないので、変えるトリガーは持たない。
-- 2. サイトマップの方式のフィードの待ちの行を入れたら、同じ文の中で、その URL を見た記録に足す（入れた文と同じ文で
--    足す）。待ちの行の上限や保存容量で入らなかった行は、見た記録に足さず、次の回に入れる。入った待ちの行の見た
--    記録は、保存容量の門で断らない（1 の門の注を見る）。

CREATE TRIGGER `sitemap_seen_storage_insert` AFTER INSERT ON `sitemap_seen` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` + (128 + coalesce(length(cast(NEW.`guid` as blob)), 0)) WHERE `id` = 1;
END;
--> statement-breakpoint
CREATE TRIGGER `sitemap_seen_storage_delete` AFTER DELETE ON `sitemap_seen` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` - (128 + coalesce(length(cast(OLD.`guid` as blob)), 0)) WHERE `id` = 1;
END;
--> statement-breakpoint
-- 保存容量が上限に届くなら、行を入れない（入れる文は、残りの行を続ける）。ただし、同じ組の待ちの行がある行（待ちの
-- 行の表のトリガーが足す行と、待ちの行がすでにある URL を足す行）は断らない。待ちの行が入れば見た記録も必ず入る
-- ようにし、トリガーの動く順（待ちの行の使用量を足すトリガーと、見た記録を足すトリガーのどちらが先か）に頼らない
-- ため。
--
-- そのため、使用量が上限を少し超えることがある。トリガーの道では、待ちの行が保存容量の門（0112）を通った直後に
-- 見た記録が入るので、超えるのは見た記録の 1 行分（128 バイト＋URL）まで。一度超えると、0112 の門が次の待ちの行を
-- 断り、その見た記録も入らない。待ちの行がすでにある URL を足す道でも、足すのは、すでに門を通った待ちの行と組の
-- 見た記録だけ。
--
-- 決定の 5 の「保存容量が上限のときは、その回は何も入れない」は、取得の仕事が回の始めに使用量を確かめて守る
-- （jobs/fetch-feed.ts）。この門の例外は、すでに門を通った待ちの行と組で入る見た記録だけ。
CREATE TRIGGER `sitemap_seen_storage_admission` BEFORE INSERT ON `sitemap_seen`
WHEN (SELECT `bytes` + (128 + coalesce(length(cast(NEW.`guid` as blob)), 0)) > `limit_bytes` FROM `storage_usage` WHERE `id` = 1)
  AND NOT EXISTS (
    SELECT 1 FROM `page_article_queue` WHERE `feed_id` = NEW.`feed_id` AND `guid` = NEW.`guid`
  )
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER `page_article_queue_sitemap_seen` AFTER INSERT ON `page_article_queue`
WHEN EXISTS (SELECT 1 FROM `feeds` WHERE `id` = NEW.`feed_id` AND `sitemap_prefixes` IS NOT NULL)
BEGIN
  INSERT INTO `sitemap_seen` (`feed_id`, `guid`)
  SELECT NEW.`feed_id`, NEW.`guid`
  WHERE NOT EXISTS (
    SELECT 1 FROM `sitemap_seen` WHERE `feed_id` = NEW.`feed_id` AND `guid` = NEW.`guid`
  );
END;
