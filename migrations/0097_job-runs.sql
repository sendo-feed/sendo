CREATE TABLE `job_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`type` text NOT NULL,
	`attempt` integer NOT NULL,
	`result` text NOT NULL,
	`error_kind` text,
	`started_at` integer NOT NULL,
	`finished_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `job_runs_job_attempt_idx` ON `job_runs` (`job_id`,`attempt`);--> statement-breakpoint
CREATE INDEX `job_runs_finished_idx` ON `job_runs` (`finished_at`,`id`);--> statement-breakpoint
CREATE INDEX `job_runs_type_finished_idx` ON `job_runs` (`type`,`finished_at`,`id`);--> statement-breakpoint
CREATE INDEX `job_runs_result_finished_idx` ON `job_runs` (`result`,`finished_at`,`id`);--> statement-breakpoint
CREATE INDEX `job_runs_type_result_finished_idx` ON `job_runs` (`type`,`result`,`finished_at`,`id`);