CREATE TABLE `page_article_budget_deferrals` (
	`feed_id` text PRIMARY KEY NOT NULL,
	FOREIGN KEY (`feed_id`) REFERENCES `feeds`(`id`) ON UPDATE no action ON DELETE cascade
);
