-- drizzle-kit が扱わない SQL を、手で書いている（drizzle-kit generate --custom で作った枠）。

-- 検索の索引の 1 日の件数の上限をやめる（docs/decisions/article-search.md の 3）。索引の行を書くトリガーから、
-- 日ごとの回数（article_search_state の day と writes）を数える文を外す。列は次のマイグレーションで消す
-- （列を参照するトリガーがあると、列を消せない）
DROP TRIGGER IF EXISTS article_search_insert;
--> statement-breakpoint
CREATE TRIGGER article_search_insert AFTER INSERT ON article_search_documents BEGIN
  INSERT INTO article_search_fts(rowid, content) VALUES (NEW.id, NEW.content);
  UPDATE storage_usage SET bytes = bytes + NEW.bytes WHERE id = 1;
  DELETE FROM article_search_pending WHERE article_id = NEW.article_id;
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS article_search_update;
--> statement-breakpoint
CREATE TRIGGER article_search_update AFTER UPDATE ON article_search_documents BEGIN
  INSERT INTO article_search_fts(article_search_fts, rowid, content)
    VALUES ('delete', OLD.id, OLD.content);
  INSERT INTO article_search_fts(rowid, content) VALUES (NEW.id, NEW.content);
  UPDATE storage_usage SET bytes = bytes + NEW.bytes - OLD.bytes WHERE id = 1;
  DELETE FROM article_search_pending WHERE article_id = NEW.article_id;
END;
--> statement-breakpoint
-- 前の版は、索引の仕事を枠なしで積んでいた。枠なしの未着手の仕事を消し、同時に 1 本の枠（article-search）の
-- 外で動かないようにする。積み残しは、定期実行（裏の区切り）が枠のある仕事を積んで拾う
DELETE FROM job_queue
WHERE slot IS NULL AND attempts = 0 AND json_extract(job, '$.type') = 'index-article-search';
