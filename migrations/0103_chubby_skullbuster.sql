CREATE TABLE `health_events` (
	`id` text PRIMARY KEY NOT NULL,
	`metric` text NOT NULL,
	`target` text NOT NULL,
	`state` text NOT NULL,
	`last_state` text NOT NULL,
	`started_at` integer NOT NULL,
	`last_bad_at` integer NOT NULL,
	`ended_at` integer,
	`worst_value` integer,
	`unit` text,
	`critical_streak` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `health_events_ongoing_idx` ON `health_events` (`metric`,`target`) WHERE "health_events"."ended_at" is null;--> statement-breakpoint
CREATE INDEX `health_events_started_idx` ON `health_events` (`started_at`,`id`);--> statement-breakpoint
CREATE INDEX `health_events_ended_idx` ON `health_events` (`ended_at`) WHERE "health_events"."ended_at" is not null;