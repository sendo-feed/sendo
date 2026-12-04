CREATE TABLE `pdf_fetch_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`feed_id` text NOT NULL,
	`attempted_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `pdf_fetch_attempts_feed_idx` ON `pdf_fetch_attempts` (`feed_id`,`attempted_at`);--> statement-breakpoint
CREATE INDEX `pdf_fetch_attempts_time_idx` ON `pdf_fetch_attempts` (`attempted_at`);