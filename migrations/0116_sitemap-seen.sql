CREATE TABLE `sitemap_seen` (
	`feed_id` text NOT NULL,
	`guid` text NOT NULL,
	PRIMARY KEY(`feed_id`, `guid`),
	FOREIGN KEY (`feed_id`) REFERENCES `feeds`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
DROP INDEX `feeds_page_key_idx`;--> statement-breakpoint
ALTER TABLE `feeds` ADD `sitemap_prefixes` text;--> statement-breakpoint
ALTER TABLE `feeds` ADD `sitemap_baseline_at` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `feeds_sitemap_key_idx` ON `feeds` (`page_key`,`sitemap_prefixes`) WHERE "feeds"."sitemap_prefixes" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX `feeds_page_key_idx` ON `feeds` (`page_key`) WHERE "feeds"."page_key" is not null and "feeds"."sitemap_prefixes" is null;