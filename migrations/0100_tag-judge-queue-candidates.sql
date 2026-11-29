-- drizzle-kit はトリガーを扱わないので、このマイグレーションは手で書いている（drizzle-kit generate --custom で作った枠）。
--
-- 自動のタグ付けは、記事の候補の鍵にタグの語があるかも見る（docs/decisions/auto-tagging.md の 2）。候補だけを
-- 作り直したとき（候補の世代が変わったとき）も、記事の語があるかが変わりうるので、判定待ちに積む（5）。候補の
-- 行を入れてから世代を書く（記事の解析の 5）ので、世代が変わった時点で、新しい世代の候補の行はそろっている。
-- 埋め込みの版が今の版でない記事は、判定の仕事が飛ばす。

DROP TRIGGER IF EXISTS `article_analyses_judge_queue_update`;
--> statement-breakpoint
CREATE TRIGGER `article_analyses_judge_queue_update` AFTER UPDATE OF `embedding_revision`, `candidate_generation` ON `article_analyses`
WHEN NEW.`embedding_revision` IS NOT NULL
  AND (NEW.`embedding_revision` IS NOT OLD.`embedding_revision`
    OR NEW.`candidate_generation` IS NOT OLD.`candidate_generation`)
BEGIN
  DELETE FROM `tag_judge_queue` WHERE `article_id` = NEW.`article_id` AND `user_id` IN (
    SELECT ua.`user_id` FROM `user_articles` ua WHERE ua.`article_id` = NEW.`article_id`
  );
  INSERT INTO `tag_judge_queue` (`user_id`, `article_id`)
    SELECT ua.`user_id`, NEW.`article_id` FROM `user_articles` ua
    WHERE ua.`article_id` = NEW.`article_id`
      AND EXISTS (SELECT 1 FROM `tags` t WHERE t.`user_id` = ua.`user_id` AND t.`deleted_at` IS NULL);
END;
