CREATE TABLE `feed_budget_deferrals` (
	`article_id` text NOT NULL,
	`kind` text NOT NULL,
	`retry_at` integer NOT NULL,
	PRIMARY KEY(`article_id`, `kind`),
	FOREIGN KEY (`article_id`) REFERENCES `articles`(`id`) ON UPDATE no action ON DELETE cascade
);
