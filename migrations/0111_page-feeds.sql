CREATE TABLE `page_article_queue` (
	`id` text PRIMARY KEY NOT NULL,
	`feed_id` text NOT NULL,
	`guid` text NOT NULL,
	`url` text NOT NULL,
	`title` text,
	`listed_at` integer,
	`found_at` integer NOT NULL,
	`previous_success_at` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`given_up_at` integer,
	FOREIGN KEY (`feed_id`) REFERENCES `feeds`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `page_article_queue_feed_id_guid_idx` ON `page_article_queue` (`feed_id`,`guid`);--> statement-breakpoint
CREATE INDEX `page_article_queue_next_attempt_at_idx` ON `page_article_queue` (`next_attempt_at`,`feed_id`) WHERE "page_article_queue"."given_up_at" is null;--> statement-breakpoint
CREATE INDEX `page_article_queue_feed_id_next_attempt_at_idx` ON `page_article_queue` (`feed_id`,`next_attempt_at`) WHERE "page_article_queue"."given_up_at" is null;--> statement-breakpoint
CREATE INDEX `page_article_queue_given_up_at_idx` ON `page_article_queue` (`given_up_at`) WHERE "page_article_queue"."given_up_at" is not null;--> statement-breakpoint
DROP INDEX `feeds_public_url_idx`;--> statement-breakpoint
ALTER TABLE `feeds` ADD `page_key` text;--> statement-breakpoint
CREATE UNIQUE INDEX `feeds_page_key_idx` ON `feeds` (`page_key`) WHERE "feeds"."page_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX `feeds_public_url_idx` ON `feeds` (`url`) WHERE "feeds"."discord_cursor" is null and "feeds"."page_key" is null;