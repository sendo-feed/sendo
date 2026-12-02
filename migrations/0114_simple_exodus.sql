CREATE INDEX `article_search_pending_queue_idx` ON `article_search_pending` (`queued_at`,`article_id`,`retry_at`);--> statement-breakpoint
ALTER TABLE `article_search_state` DROP COLUMN `day`;--> statement-breakpoint
ALTER TABLE `article_search_state` DROP COLUMN `writes`;