ALTER TABLE `content_sizes` ADD `feed_id` text;--> statement-breakpoint
ALTER TABLE `content_sizes` ADD `article_id` text;--> statement-breakpoint
ALTER TABLE `content_sizes` ADD `reserved_at` integer;--> statement-breakpoint
CREATE INDEX `content_sizes_pdf_feed_idx` ON `content_sizes` (`feed_id`,`reserved_at`) WHERE feed_id is not null;