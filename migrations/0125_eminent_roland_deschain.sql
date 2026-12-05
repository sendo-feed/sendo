CREATE TABLE `feed_storage_usage` (
	`feed_id` text PRIMARY KEY NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`feed_id`) REFERENCES `feeds`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `content_sizes` ADD `feed_article_bytes` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `content_sizes` ADD `feed_id` text;--> statement-breakpoint
ALTER TABLE `content_sizes` ADD `article_id` text;--> statement-breakpoint
CREATE INDEX `content_sizes_article_id_idx` ON `content_sizes` (`article_id`);--> statement-breakpoint
CREATE INDEX `content_sizes_pending_idx` ON `content_sizes` (`feed_id`) WHERE feed_article_bytes > 0;--> statement-breakpoint
ALTER TABLE `storage_usage` ADD `feed_limit_bytes` integer DEFAULT 13421772 NOT NULL;