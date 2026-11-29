CREATE TABLE `system_samples` (
	`taken_at` integer PRIMARY KEY NOT NULL,
	`backlogs` text NOT NULL,
	`job_queue` text NOT NULL,
	`storage_used_bytes` integer NOT NULL,
	`storage_limit_bytes` integer NOT NULL,
	`database_bytes` integer NOT NULL,
	`rss_bytes` integer NOT NULL,
	`heap_used_bytes` integer NOT NULL
);
