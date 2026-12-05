-- drizzle-kit はトリガーを扱わないので、このマイグレーションは手で書いている（drizzle-kit generate --custom で作った枠）。
--
-- あとから付く行（言語判定、索引、解析と候補の語）とフィードのカテゴリも、書いたあとの記事のフィードの使用量が予算
-- （storage_usage.feed_limit_bytes）を超えるなら、同じ文の中で断る（docs/decisions/retention.md の 8）。
--
-- - 確かめ方は取り込みのトリガー（0126）と同じ：スター付きの記事は断らず、本文を確保して記事の行をまだ入れていない
--   記事の、記事の行の見積もりも足す。式は src/db/feed-budget.ts の fitsFeedBudget と同じ
-- - 使用量を増やす書き込みだけを断る。版を上げて同じ大きさで書き直すときは断らない（行がすでにあれば、入れる側の
--   トリガーは確かめず、書き直しで大きくなる分だけを書き直す側のトリガーが確かめる）
-- - ふだんは書く文の中の確かめと、書く前の確かめ（解析と索引）が先に止める。トリガーは、並んで書いたときの止め
-- - 断られた記事の後回しの印（feed_budget_deferrals）は仕事が付ける。索引の待ちが積み直されたとき（再試行の時刻を 0 に
--   した）と、待ちが消えたときは、ここのトリガーが索引の印を消す（書き直しを待つ行を、遅れに数えるため）

CREATE TRIGGER `article_languages_feed_budget_admission` BEFORE INSERT ON `article_languages`
WHEN NOT EXISTS (SELECT 1 FROM article_languages WHERE article_id = NEW.article_id AND source = NEW.source)
  AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + 512 + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = u.feed_id AND p.feed_article_bytes > 0) > s.feed_limit_bytes
    FROM articles a JOIN feed_storage_usage u ON u.feed_id = a.feed_id, storage_usage s
    WHERE a.id = NEW.article_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER `article_search_documents_feed_budget_admission` BEFORE INSERT ON `article_search_documents`
WHEN NOT EXISTS (SELECT 1 FROM article_search_documents WHERE article_id = NEW.article_id)
  AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + coalesce(NEW.bytes, 0) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = u.feed_id AND p.feed_article_bytes > 0) > s.feed_limit_bytes
    FROM articles a JOIN feed_storage_usage u ON u.feed_id = a.feed_id, storage_usage s
    WHERE a.id = NEW.article_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER `article_search_documents_feed_budget_update_admission` BEFORE UPDATE OF `bytes` ON `article_search_documents`
WHEN coalesce(NEW.bytes, 0) > coalesce(OLD.bytes, 0)
  AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + coalesce(NEW.bytes, 0) - coalesce(OLD.bytes, 0) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = u.feed_id AND p.feed_article_bytes > 0) > s.feed_limit_bytes
    FROM articles a JOIN feed_storage_usage u ON u.feed_id = a.feed_id, storage_usage s
    WHERE a.id = NEW.article_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER `article_analyses_feed_budget_admission` BEFORE INSERT ON `article_analyses`
WHEN NOT EXISTS (SELECT 1 FROM article_analyses WHERE article_id = NEW.article_id)
  AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + 256 + coalesce(length(NEW.embedding), 0) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = u.feed_id AND p.feed_article_bytes > 0) > s.feed_limit_bytes
    FROM articles a JOIN feed_storage_usage u ON u.feed_id = a.feed_id, storage_usage s
    WHERE a.id = NEW.article_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER `article_analyses_feed_budget_update_admission` BEFORE UPDATE OF `embedding` ON `article_analyses`
WHEN coalesce(length(NEW.embedding), 0) > coalesce(length(OLD.embedding), 0)
  AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + coalesce(length(NEW.embedding), 0) - coalesce(length(OLD.embedding), 0) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = u.feed_id AND p.feed_article_bytes > 0) > s.feed_limit_bytes
    FROM articles a JOIN feed_storage_usage u ON u.feed_id = a.feed_id, storage_usage s
    WHERE a.id = NEW.article_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER `article_candidates_feed_budget_admission` BEFORE INSERT ON `article_candidates`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + 128 + coalesce(length(cast(NEW.key as blob)), 0) + coalesce(length(cast(NEW.surface as blob)), 0)
      + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = u.feed_id AND p.feed_article_bytes > 0) > s.feed_limit_bytes
    FROM articles a JOIN feed_storage_usage u ON u.feed_id = a.feed_id, storage_usage s
    WHERE a.id = NEW.article_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER `article_categories_feed_budget_admission` BEFORE INSERT ON `article_categories`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + 128 + coalesce(length(cast(NEW.name as blob)), 0) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = u.feed_id AND p.feed_article_bytes > 0) > s.feed_limit_bytes
    FROM articles a JOIN feed_storage_usage u ON u.feed_id = a.feed_id, storage_usage s
    WHERE a.id = NEW.article_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
-- 索引の待ちが積み直されたら（本文が変わったなど。0034 のトリガーは再試行の時刻を 0 にする）、索引の後回しの印を消す
CREATE TRIGGER `article_search_pending_feed_budget_requeue` AFTER UPDATE OF `retry_at` ON `article_search_pending`
WHEN NEW.retry_at = 0
BEGIN
  DELETE FROM feed_budget_deferrals WHERE article_id = NEW.article_id AND kind = 'search';
END;
--> statement-breakpoint
CREATE TRIGGER `article_search_pending_feed_budget_delete` AFTER DELETE ON `article_search_pending`
BEGIN
  DELETE FROM feed_budget_deferrals WHERE article_id = OLD.article_id AND kind = 'search';
END;
