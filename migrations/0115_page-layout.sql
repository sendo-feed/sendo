ALTER TABLE `feeds` ADD `page_baseline` blob;--> statement-breakpoint
ALTER TABLE `feeds` ADD `page_pending` blob;--> statement-breakpoint
ALTER TABLE `feeds` ADD `page_hold_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `feeds` ADD `page_accepted_at` integer;