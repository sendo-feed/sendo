CREATE TABLE `feed_storage_reclaims` (
	`feed_id` text PRIMARY KEY NOT NULL,
	`reclaiming` integer DEFAULT false NOT NULL,
	`eviction_day` integer DEFAULT -1 NOT NULL,
	`eviction_batches` integer DEFAULT 0 NOT NULL,
	`reclaim_token` text,
	`reclaim_until` integer DEFAULT 0 NOT NULL
);
