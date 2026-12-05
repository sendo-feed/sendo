-- drizzle-kit はトリガーとビューを扱わないので、このマイグレーションは手で書いている（drizzle-kit generate --custom で作った枠）。
--
-- フィードごとの保存容量の使用量（feed_storage_usage）を、書き込みと同時にトリガーで数え、取り込みの書き込みが
-- フィードの予算（storage_usage.feed_limit_bytes）を超えるなら、同じ文の中で断る（docs/decisions/retention.md の 8）。
--
-- - 数えるのは、記事情報（受信箱の確保の分は除く）、フィード本文と PDF（content_sizes。確保した時点から）、
--   ページの本文、言語判定、索引、解析、候補の語、カテゴリ、待ちの行、見た記録。大きさの見積もりは全体の集計
--   （retention.md の 2）と同じ。受信箱、記事のタグ、類似度、訳文、削除記録は数えない
-- - 断るのは取り込みの書き込み（記事、本文・PDF の確保、ページの本文、待ちの行、見た記録）だけ。あとから付く行
--   （言語判定、索引、解析、候補の語、カテゴリ）は数えるが、ここでは断らない（sendo-feed/sendo#743 で断る）
-- - スター付きの記事は、それに付くものごとフィードの使用量に数えない。スターが 0 人から 1 人になったら記事の分を
--   引き、0 人に戻ったら足す。スター付きの記事に付く書き込みは、数えず、断らない
-- - 記事を消すときは、消す前（BEFORE DELETE）に、記事とそれに付く行の分をまとめて引く。連鎖で消える子の行の
--   トリガーは、記事の行がもうないので、何も引かない（SQLite は、親の行を消してから連鎖で子を消す）。本文と PDF の
--   確保の行は記事のあとも残るので、確保の行を消したときに引く
-- - 今あるデータは、このマイグレーションで数え直す。確保の行には、記事の本文の名前と PDF の名前から、記事と
--   フィードを書き入れる（どの記事にも入っていない名前は、フィードの予算に数えない）

-- 記事 1 件がフィードの使用量に占める量。attached_bytes は記事の行とそれに付く行、content_bytes は本文・PDF の確保の行
CREATE VIEW `article_feed_storage` AS
SELECT a.id AS article_id, a.feed_id AS feed_id,
  (2048 + coalesce(length(cast(a.id as blob)), 0) + coalesce(length(cast(a.feed_id as blob)), 0) + coalesce(length(cast(a.guid as blob)), 0) + coalesce(length(cast(a.url as blob)), 0) + coalesce(length(cast(a.title as blob)), 0) + coalesce(length(cast(a.summary as blob)), 0) + coalesce(length(cast(a.author as blob)), 0) + coalesce(length(cast(a.thumbnail_url as blob)), 0) + coalesce(length(cast(a.content_key as blob)), 0))
  + coalesce((SELECT (256 + coalesce(length(cast(p.html as blob)), 0)) FROM page_contents p WHERE p.article_id = a.id), 0)
  + (SELECT count(*) * 512 FROM article_languages l WHERE l.article_id = a.id)
  + coalesce((SELECT sum(coalesce(d.bytes, 0)) FROM article_search_documents d WHERE d.article_id = a.id), 0)
  + coalesce((SELECT (256 + coalesce(length(n.embedding), 0)) FROM article_analyses n WHERE n.article_id = a.id), 0)
  + coalesce((SELECT sum((128 + coalesce(length(cast(c.key as blob)), 0) + coalesce(length(cast(c.surface as blob)), 0))) FROM article_candidates c WHERE c.article_id = a.id), 0)
  + coalesce((SELECT sum((128 + coalesce(length(cast(g.name as blob)), 0))) FROM article_categories g WHERE g.article_id = a.id), 0)
  AS attached_bytes,
  coalesce((SELECT sum((256 + coalesce(s.bytes, 0))) FROM content_sizes s WHERE s.article_id = a.id), 0) AS content_bytes
FROM articles a;
--> statement-breakpoint
-- 確保の行に、記事とフィードを書き入れる（フィード本文）
UPDATE content_sizes SET (article_id, feed_id) = (
  SELECT a.id, a.feed_id FROM articles a WHERE a.content_key = content_sizes.key LIMIT 1
) WHERE EXISTS (SELECT 1 FROM articles a WHERE a.content_key = content_sizes.key);
--> statement-breakpoint
-- PDF
UPDATE content_sizes SET (article_id, feed_id) = (
  SELECT a.id, a.feed_id FROM article_pdfs p JOIN articles a ON a.id = p.article_id WHERE p.key = content_sizes.key
) WHERE EXISTS (SELECT 1 FROM article_pdfs p WHERE p.key = content_sizes.key);
--> statement-breakpoint
-- 予算は、起動後の最初の確かめで設定（FEED_STORAGE_PERCENT）から書き直す。それまでは既定の 5%
UPDATE storage_usage SET feed_limit_bytes = limit_bytes * 5 / 100 WHERE id = 1;
--> statement-breakpoint
-- 今あるデータを、フィードごとに数え直す。上で記事とフィードを書き入れた確保の行は、どれも記事があるので、記事の分として数える
INSERT INTO feed_storage_usage (feed_id, bytes)
SELECT f.id,
  coalesce((SELECT sum(v.attached_bytes + v.content_bytes) FROM article_feed_storage v
    WHERE v.feed_id = f.id AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = v.article_id AND starred_at IS NOT NULL)), 0)
  + coalesce((SELECT sum((256 + coalesce(length(cast(q.url as blob)), 0) + coalesce(length(cast(q.guid as blob)), 0) + coalesce(length(cast(q.title as blob)), 0))) FROM page_article_queue q WHERE q.feed_id = f.id), 0)
  + coalesce((SELECT sum((128 + coalesce(length(cast(n.guid as blob)), 0))) FROM sitemap_seen n WHERE n.feed_id = f.id), 0)
FROM feeds f WHERE true
ON CONFLICT (feed_id) DO UPDATE SET bytes = excluded.bytes;
--> statement-breakpoint
-- フィードを作ったら、使用量の行を作る
CREATE TRIGGER `feeds_feed_storage_usage` AFTER INSERT ON `feeds`
BEGIN
  INSERT INTO feed_storage_usage (feed_id) VALUES (NEW.id) ON CONFLICT (feed_id) DO NOTHING;
END;
--> statement-breakpoint
-- 記事：書いたあとのフィードの使用量が予算を超えるなら入れない（入れる文は残りの行を続ける）。本文を確保して記事の行を
-- まだ入れていないほかの記事の、記事の行の見積もりも足して確かめ、本文のない記事が、その分の空きを使わないようにする
CREATE TRIGGER `articles_feed_storage_admission` BEFORE INSERT ON `articles`
WHEN NOT EXISTS (SELECT 1 FROM articles WHERE feed_id = NEW.feed_id AND guid = NEW.guid)
  AND (SELECT u.bytes + ((2048 + coalesce(length(cast(NEW.id as blob)), 0) + coalesce(length(cast(NEW.feed_id as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.author as blob)), 0) + coalesce(length(cast(NEW.thumbnail_url as blob)), 0) + coalesce(length(cast(NEW.content_key as blob)), 0)) + (SELECT coalesce(sum(max(p.article_bytes - 512 * (SELECT count(*) FROM subscriptions
      WHERE feed_id = NEW.feed_id AND deleted_at IS NULL), 0)), 0)
      FROM content_sizes p WHERE p.feed_id = NEW.feed_id AND p.article_bytes > 0
        AND p.key IS NOT NEW.content_key)) > s.feed_limit_bytes FROM feed_storage_usage u, storage_usage s
    WHERE u.feed_id = NEW.feed_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER `articles_feed_storage_insert` AFTER INSERT ON `articles`
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((2048 + coalesce(length(cast(NEW.id as blob)), 0) + coalesce(length(cast(NEW.feed_id as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.author as blob)), 0) + coalesce(length(cast(NEW.thumbnail_url as blob)), 0) + coalesce(length(cast(NEW.content_key as blob)), 0))) WHERE feed_id = NEW.feed_id;
END;
--> statement-breakpoint
CREATE TRIGGER `articles_feed_storage_update` AFTER UPDATE ON `articles`
WHEN (2048 + coalesce(length(cast(NEW.id as blob)), 0) + coalesce(length(cast(NEW.feed_id as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.author as blob)), 0) + coalesce(length(cast(NEW.thumbnail_url as blob)), 0) + coalesce(length(cast(NEW.content_key as blob)), 0)) != (2048 + coalesce(length(cast(OLD.id as blob)), 0) + coalesce(length(cast(OLD.feed_id as blob)), 0) + coalesce(length(cast(OLD.guid as blob)), 0) + coalesce(length(cast(OLD.url as blob)), 0) + coalesce(length(cast(OLD.title as blob)), 0) + coalesce(length(cast(OLD.summary as blob)), 0) + coalesce(length(cast(OLD.author as blob)), 0) + coalesce(length(cast(OLD.thumbnail_url as blob)), 0) + coalesce(length(cast(OLD.content_key as blob)), 0))
  AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((2048 + coalesce(length(cast(NEW.id as blob)), 0) + coalesce(length(cast(NEW.feed_id as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.author as blob)), 0) + coalesce(length(cast(NEW.thumbnail_url as blob)), 0) + coalesce(length(cast(NEW.content_key as blob)), 0)) - (2048 + coalesce(length(cast(OLD.id as blob)), 0) + coalesce(length(cast(OLD.feed_id as blob)), 0) + coalesce(length(cast(OLD.guid as blob)), 0) + coalesce(length(cast(OLD.url as blob)), 0) + coalesce(length(cast(OLD.title as blob)), 0) + coalesce(length(cast(OLD.summary as blob)), 0) + coalesce(length(cast(OLD.author as blob)), 0) + coalesce(length(cast(OLD.thumbnail_url as blob)), 0) + coalesce(length(cast(OLD.content_key as blob)), 0))) WHERE feed_id = NEW.feed_id;
END;
--> statement-breakpoint
-- 記事を消す前に、記事とそれに付く行の分を引く（本文・PDF の確保の行は、その行を消すときに引く）
CREATE TRIGGER `articles_feed_storage_delete` BEFORE DELETE ON `articles`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-coalesce((SELECT attached_bytes FROM article_feed_storage WHERE article_id = OLD.id), 0)) WHERE feed_id = OLD.feed_id;
END;
--> statement-breakpoint
-- スター付きの記事を消すとき（Discord の購読をやめたときなど）は、本文・PDF の確保の行がスターなしの行として残り、
-- 消すときに引かれるので、その分をここで足す
CREATE TRIGGER `articles_feed_storage_delete_starred` BEFORE DELETE ON `articles`
WHEN EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (coalesce((SELECT content_bytes FROM article_feed_storage WHERE article_id = OLD.id), 0)) WHERE feed_id = OLD.feed_id;
END;
--> statement-breakpoint
-- 本文・PDF の確保：置く前に、記事のフィードの分として確かめる。この行と、記事の行をまだ入れていないほかの確保の行（同じ文で
-- 先に確保した行も）の記事の行の見積もり（article_bytes から、確保する文が足した受信箱の分を引いたもの）も入るかを確かめ、
-- 本文だけが入って記事の行が断られることを防ぐ（数えるのは本文の分だけで、記事の行は入れたときに数える）。PDF の合計の
-- 上限は、確保する文の中で確かめる
CREATE TRIGGER `content_sizes_feed_storage_admission` BEFORE INSERT ON `content_sizes`
WHEN NEW.feed_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + ((256 + coalesce(NEW.bytes, 0)) + (SELECT coalesce(sum(max(p.article_bytes - 512 * (SELECT count(*) FROM subscriptions
      WHERE feed_id = NEW.feed_id AND deleted_at IS NULL), 0)), 0)
      FROM content_sizes p WHERE p.feed_id = NEW.feed_id AND p.article_bytes > 0)
    + max(NEW.article_bytes - 512 * (SELECT count(*) FROM subscriptions
      WHERE feed_id = NEW.feed_id AND deleted_at IS NULL), 0)) > s.feed_limit_bytes FROM feed_storage_usage u, storage_usage s
    WHERE u.feed_id = NEW.feed_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER `content_sizes_feed_storage_insert` AFTER INSERT ON `content_sizes`
WHEN NEW.feed_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((256 + coalesce(NEW.bytes, 0))) WHERE feed_id = NEW.feed_id;
END;
--> statement-breakpoint
-- 既存の本文を測ったとき
CREATE TRIGGER `content_sizes_feed_storage_update` AFTER UPDATE OF `bytes` ON `content_sizes`
WHEN NEW.bytes IS NOT OLD.bytes AND NEW.feed_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (coalesce(NEW.bytes, 0) - coalesce(OLD.bytes, 0)) WHERE feed_id = NEW.feed_id;
END;
--> statement-breakpoint
CREATE TRIGGER `content_sizes_feed_storage_delete` AFTER DELETE ON `content_sizes`
WHEN OLD.feed_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-(256 + coalesce(OLD.bytes, 0))) WHERE feed_id = OLD.feed_id;
END;
--> statement-breakpoint
-- ページの本文。待ちの行と見た記録も同じく、本文を確保して記事の行をまだ入れていない記事の、記事の行の見積もりを足して
-- 確かめ、その分の空きを使わない
CREATE TRIGGER `page_contents_feed_storage_admission` BEFORE INSERT ON `page_contents`
WHEN NOT EXISTS (SELECT 1 FROM page_contents WHERE article_id = NEW.article_id)
  AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + ((256 + coalesce(length(cast(NEW.html as blob)), 0)) + (SELECT coalesce(sum(max(p.article_bytes - 512 * (SELECT count(*) FROM subscriptions
      WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id) AND deleted_at IS NULL), 0)), 0)
      FROM content_sizes p WHERE p.feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id) AND p.article_bytes > 0)) > s.feed_limit_bytes FROM feed_storage_usage u, storage_usage s
    WHERE u.feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id) AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER `page_contents_feed_storage_update_admission` BEFORE UPDATE ON `page_contents`
WHEN (256 + coalesce(length(cast(NEW.html as blob)), 0)) > (256 + coalesce(length(cast(OLD.html as blob)), 0)) AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + ((256 + coalesce(length(cast(NEW.html as blob)), 0)) - (256 + coalesce(length(cast(OLD.html as blob)), 0)) + (SELECT coalesce(sum(max(p.article_bytes - 512 * (SELECT count(*) FROM subscriptions
      WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id) AND deleted_at IS NULL), 0)), 0)
      FROM content_sizes p WHERE p.feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id) AND p.article_bytes > 0)) > s.feed_limit_bytes FROM feed_storage_usage u, storage_usage s
    WHERE u.feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id) AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER `page_contents_feed_storage_insert` AFTER INSERT ON `page_contents`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((256 + coalesce(length(cast(NEW.html as blob)), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `page_contents_feed_storage_update` AFTER UPDATE ON `page_contents`
WHEN (256 + coalesce(length(cast(NEW.html as blob)), 0)) != (256 + coalesce(length(cast(OLD.html as blob)), 0)) AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((256 + coalesce(length(cast(NEW.html as blob)), 0)) - (256 + coalesce(length(cast(OLD.html as blob)), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `page_contents_feed_storage_delete` AFTER DELETE ON `page_contents`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-(256 + coalesce(length(cast(OLD.html as blob)), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = OLD.article_id);
END;
--> statement-breakpoint
-- あとから付く行は数えるだけで、予算では断らない（sendo-feed/sendo#743）
CREATE TRIGGER `article_languages_feed_storage_insert` AFTER INSERT ON `article_languages`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (512) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `article_languages_feed_storage_delete` AFTER DELETE ON `article_languages`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-512) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = OLD.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `article_search_documents_feed_storage_insert` AFTER INSERT ON `article_search_documents`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (coalesce(NEW.bytes, 0)) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `article_search_documents_feed_storage_update` AFTER UPDATE OF `bytes` ON `article_search_documents`
WHEN coalesce(NEW.bytes, 0) != coalesce(OLD.bytes, 0) AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (coalesce(NEW.bytes, 0) - coalesce(OLD.bytes, 0)) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `article_search_documents_feed_storage_delete` AFTER DELETE ON `article_search_documents`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-coalesce(OLD.bytes, 0)) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = OLD.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `article_analyses_feed_storage_insert` AFTER INSERT ON `article_analyses`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((256 + coalesce(length(NEW.embedding), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `article_analyses_feed_storage_update` AFTER UPDATE OF `embedding` ON `article_analyses`
WHEN (256 + coalesce(length(NEW.embedding), 0)) != (256 + coalesce(length(OLD.embedding), 0)) AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((256 + coalesce(length(NEW.embedding), 0)) - (256 + coalesce(length(OLD.embedding), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `article_analyses_feed_storage_delete` AFTER DELETE ON `article_analyses`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-(256 + coalesce(length(OLD.embedding), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = OLD.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `article_candidates_feed_storage_insert` AFTER INSERT ON `article_candidates`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((128 + coalesce(length(cast(NEW.key as blob)), 0) + coalesce(length(cast(NEW.surface as blob)), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `article_candidates_feed_storage_delete` AFTER DELETE ON `article_candidates`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-(128 + coalesce(length(cast(OLD.key as blob)), 0) + coalesce(length(cast(OLD.surface as blob)), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = OLD.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `article_categories_feed_storage_insert` AFTER INSERT ON `article_categories`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((128 + coalesce(length(cast(NEW.name as blob)), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `article_categories_feed_storage_delete` AFTER DELETE ON `article_categories`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-(128 + coalesce(length(cast(OLD.name as blob)), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = OLD.article_id);
END;
--> statement-breakpoint
-- 待ちの行。サイトマップの方式では、行と一緒にトリガーが入れる見た記録の分も含めて確かめる
CREATE TRIGGER `page_article_queue_feed_storage_admission` BEFORE INSERT ON `page_article_queue`
WHEN (SELECT u.bytes + ((256 + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0)) + (CASE WHEN EXISTS (SELECT 1 FROM feeds WHERE id = NEW.feed_id AND sitemap_prefixes IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM sitemap_seen WHERE feed_id = NEW.feed_id AND guid = NEW.guid)
    THEN (128 + coalesce(length(cast(NEW.guid as blob)), 0)) ELSE 0 END) + (SELECT coalesce(sum(max(p.article_bytes - 512 * (SELECT count(*) FROM subscriptions
      WHERE feed_id = NEW.feed_id AND deleted_at IS NULL), 0)), 0)
      FROM content_sizes p WHERE p.feed_id = NEW.feed_id AND p.article_bytes > 0)) > s.feed_limit_bytes FROM feed_storage_usage u, storage_usage s
    WHERE u.feed_id = NEW.feed_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER `page_article_queue_feed_storage_insert` AFTER INSERT ON `page_article_queue`
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((256 + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0))) WHERE feed_id = NEW.feed_id;
END;
--> statement-breakpoint
CREATE TRIGGER `page_article_queue_feed_storage_delete` AFTER DELETE ON `page_article_queue`
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-(256 + coalesce(length(cast(OLD.url as blob)), 0) + coalesce(length(cast(OLD.guid as blob)), 0) + coalesce(length(cast(OLD.title as blob)), 0))) WHERE feed_id = OLD.feed_id;
END;
--> statement-breakpoint
-- 見た記録。待ちの行と一緒に入るものは、待ちの行で確かめた
CREATE TRIGGER `sitemap_seen_feed_storage_admission` BEFORE INSERT ON `sitemap_seen`
WHEN (SELECT u.bytes + ((128 + coalesce(length(cast(NEW.guid as blob)), 0)) + (SELECT coalesce(sum(max(p.article_bytes - 512 * (SELECT count(*) FROM subscriptions
      WHERE feed_id = NEW.feed_id AND deleted_at IS NULL), 0)), 0)
      FROM content_sizes p WHERE p.feed_id = NEW.feed_id AND p.article_bytes > 0)) > s.feed_limit_bytes FROM feed_storage_usage u, storage_usage s
    WHERE u.feed_id = NEW.feed_id AND s.id = 1)
  AND NOT EXISTS (SELECT 1 FROM page_article_queue WHERE feed_id = NEW.feed_id AND guid = NEW.guid)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER `sitemap_seen_feed_storage_insert` AFTER INSERT ON `sitemap_seen`
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((128 + coalesce(length(cast(NEW.guid as blob)), 0))) WHERE feed_id = NEW.feed_id;
END;
--> statement-breakpoint
CREATE TRIGGER `sitemap_seen_feed_storage_delete` AFTER DELETE ON `sitemap_seen`
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-(128 + coalesce(length(cast(OLD.guid as blob)), 0))) WHERE feed_id = OLD.feed_id;
END;
--> statement-breakpoint
-- スター：記事に最初のスターが付いたら、記事とそれに付くものの分を引き、最後のスターが外れたら足す
CREATE TRIGGER `user_articles_feed_storage_star` AFTER UPDATE OF `starred_at` ON `user_articles`
WHEN OLD.starred_at IS NULL AND NEW.starred_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND user_id != NEW.user_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-coalesce((SELECT attached_bytes + content_bytes FROM article_feed_storage WHERE article_id = NEW.article_id), 0)) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `user_articles_feed_storage_unstar` AFTER UPDATE OF `starred_at` ON `user_articles`
WHEN OLD.starred_at IS NOT NULL AND NEW.starred_at IS NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (coalesce((SELECT attached_bytes + content_bytes FROM article_feed_storage WHERE article_id = NEW.article_id), 0)) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `user_articles_feed_storage_star_insert` AFTER INSERT ON `user_articles`
WHEN NEW.starred_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND user_id != NEW.user_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-coalesce((SELECT attached_bytes + content_bytes FROM article_feed_storage WHERE article_id = NEW.article_id), 0)) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;
--> statement-breakpoint
CREATE TRIGGER `user_articles_feed_storage_star_delete` AFTER DELETE ON `user_articles`
WHEN OLD.starred_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (coalesce((SELECT attached_bytes + content_bytes FROM article_feed_storage WHERE article_id = OLD.article_id), 0)) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = OLD.article_id);
END;
