CREATE TABLE `article_pdfs` (
	`article_id` text PRIMARY KEY NOT NULL,
	`key` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`article_id`) REFERENCES `articles`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `article_pdfs_key_unique` ON `article_pdfs` (`key`);--> statement-breakpoint
CREATE TABLE `pdf_fetch_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`feed_id` text NOT NULL,
	`attempted_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `pdf_fetch_attempts_feed_idx` ON `pdf_fetch_attempts` (`feed_id`,`attempted_at`);--> statement-breakpoint
CREATE INDEX `pdf_fetch_attempts_time_idx` ON `pdf_fetch_attempts` (`attempted_at`);