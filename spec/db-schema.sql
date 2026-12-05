-- マイグレーション（migrations/）をすべて当てたあとのスキーマ。pnpm db:schema で書き出す。手で直さない
-- 並べ方は種類と名前の順。正本はマイグレーションで、このファイルからマイグレーションは作らない

CREATE UNIQUE INDEX `access_tokens_token_hash_unique` ON `access_tokens` (`token_hash`);

CREATE INDEX `access_tokens_user_id_idx` ON `access_tokens` (`user_id`);

CREATE INDEX `article_activity_time_idx` ON `article_activity` (`occurred_at`);

CREATE INDEX `article_activity_user_time_idx` ON `article_activity` (`user_id`,`occurred_at`,`id`);

CREATE INDEX `article_analyses_feed_id_summary_hash_idx` ON `article_analyses` (`feed_id`,`summary_hash`) WHERE "article_analyses"."summary_hash" is not null;

CREATE INDEX `article_candidates_created_at_idx` ON `article_candidates` (`created_at`);

CREATE UNIQUE INDEX `article_pdfs_key_unique` ON `article_pdfs` (`key`);

CREATE UNIQUE INDEX `article_search_documents_article_id_unique` ON `article_search_documents` (`article_id`);

CREATE INDEX `article_search_pending_order_idx` ON `article_search_pending` (`retry_at`,"queued_at" desc,`article_id`);

CREATE INDEX `article_search_pending_queue_idx` ON `article_search_pending` (`queued_at`,`article_id`,`retry_at`);

CREATE INDEX `article_tags_deleted_at_idx` ON `article_tags` (`deleted_at`) WHERE "article_tags"."deleted_at" is not null;

CREATE INDEX `article_tags_seq_idx` ON `article_tags` (`seq`);

CREATE UNIQUE INDEX `article_tags_tag_id_article_id_idx` ON `article_tags` (`tag_id`,`article_id`);

CREATE INDEX `article_tags_user_id_article_id_idx` ON `article_tags` (`user_id`,`article_id`);

CREATE INDEX `article_tags_user_id_seq_idx` ON `article_tags` (`user_id`,`seq`);

CREATE INDEX `article_translations_batch_id_idx` ON `article_translations` (`batch_id`) WHERE batch_id is not null;

CREATE INDEX `article_translations_batch_idx` ON `article_translations` (`batch_marked_at`) WHERE batch_key is not null;

CREATE INDEX `article_translations_batch_queue_idx` ON `article_translations` (`decided_at`,`article_id`) WHERE status = 'queued' and batch_key is null;

CREATE INDEX `article_translations_retranslated_idx` ON `article_translations` (`url_key`,`body_hash`) WHERE retranslated = 1;

CREATE INDEX `article_translations_translating_idx` ON `article_translations` (`started_at`) WHERE status = 'translating';

CREATE INDEX `article_translations_url_key_idx` ON `article_translations` (`url_key`,`status`) WHERE url_key is not null;

CREATE UNIQUE INDEX `articles_content_key_idx` ON `articles` (`content_key`) WHERE content_key is not null;

CREATE INDEX `articles_created_at_id_idx` ON `articles` (`created_at`,`id`);

CREATE INDEX `articles_feed_id_created_at_idx` ON `articles` (`feed_id`,`created_at`);

CREATE INDEX `articles_feed_id_current_idx` ON `articles` (`feed_id`,`in_current_feed`);

CREATE UNIQUE INDEX `articles_feed_id_guid_idx` ON `articles` (`feed_id`,`guid`);

CREATE INDEX `articles_feed_id_published_at_idx` ON `articles` (`feed_id`,`published_at`);

CREATE INDEX `articles_pending_delivery_idx` ON `articles` (`feed_id`,`created_at`) WHERE reserved_inbox_bytes > 0;

CREATE UNIQUE INDEX `bell_notifications_article_id_user_id_idx` ON `bell_notifications` (`article_id`,`user_id`);

CREATE INDEX `bell_notifications_bell_id_window_start_idx` ON `bell_notifications` (`bell_id`,`window_start`);

CREATE UNIQUE INDEX `bell_notifications_bundle_idx` ON `bell_notifications` (`user_id`,`bell_id`,`window_start`) WHERE "bell_notifications"."article_id" is null;

CREATE INDEX `bell_notifications_created_at_idx` ON `bell_notifications` (`created_at`);

CREATE INDEX `bell_notifications_user_id_created_at_idx` ON `bell_notifications` (`user_id`,`created_at`);

CREATE INDEX `bells_deleted_at_idx` ON `bells` (`deleted_at`) WHERE "bells"."deleted_at" is not null;

CREATE INDEX `bells_seq_idx` ON `bells` (`seq`);

CREATE INDEX `bells_subscription_id_idx` ON `bells` (`subscription_id`);

CREATE INDEX `bells_user_id_seq_idx` ON `bells` (`user_id`,`seq`);

CREATE UNIQUE INDEX `bells_user_id_subscription_id_match_key_idx` ON `bells` (`user_id`,(case when "subscription_id" is null then '' else "subscription_id" end),(case when "match_key" is null then '' else "match_key" end)) WHERE "bells"."deleted_at" is null;

CREATE UNIQUE INDEX `client_settings_user_id_device_type_name_idx` ON `client_settings` (`user_id`,`device_type`,`name`);

CREATE INDEX `client_settings_user_id_seq_idx` ON `client_settings` (`user_id`,`seq`);

CREATE INDEX `content_sizes_article_id_idx` ON `content_sizes` (`article_id`);

CREATE INDEX `content_sizes_pending_idx` ON `content_sizes` (`feed_id`) WHERE feed_article_bytes > 0;

CREATE INDEX `content_sizes_unmeasured_idx` ON `content_sizes` (`bytes`) WHERE bytes is null;

CREATE UNIQUE INDEX `discord_connections_user_id_unique` ON `discord_connections` (`user_id`);

CREATE UNIQUE INDEX `feeds_discord_connection_url_idx` ON `feeds` (`discord_connection_id`,`url`);

CREATE INDEX `feeds_discord_url_idx` ON `feeds` (`url`,`id`) WHERE "feeds"."discord_connection_id" is not null;

CREATE INDEX `feeds_next_fetch_at_idx` ON `feeds` (`next_fetch_at`);

CREATE UNIQUE INDEX `feeds_page_key_idx` ON `feeds` (`page_key`) WHERE "feeds"."page_key" is not null and "feeds"."sitemap_prefixes" is null;

CREATE UNIQUE INDEX `feeds_public_url_idx` ON `feeds` (`url`) WHERE "feeds"."discord_cursor" is null and "feeds"."page_key" is null;

CREATE UNIQUE INDEX `feeds_sitemap_key_idx` ON `feeds` (`page_key`,`sitemap_prefixes`) WHERE "feeds"."sitemap_prefixes" is not null;

CREATE INDEX `folders_seq_idx` ON `folders` (`seq`);

CREATE UNIQUE INDEX `folders_user_id_name_idx` ON `folders` (`user_id`,`name`) WHERE "folders"."deleted_at" is null;

CREATE INDEX `folders_user_id_seq_idx` ON `folders` (`user_id`,`seq`);

CREATE INDEX `health_events_ended_idx` ON `health_events` (`ended_at`) WHERE "health_events"."ended_at" is not null;

CREATE UNIQUE INDEX `health_events_ongoing_idx` ON `health_events` (`metric`,`target`) WHERE "health_events"."ended_at" is null;

CREATE INDEX `health_events_started_idx` ON `health_events` (`started_at`,`id`);

CREATE UNIQUE INDEX `identities_issuer_subject_idx` ON `identities` (`issuer`,`subject`);

CREATE INDEX `identities_user_id_idx` ON `identities` (`user_id`);

CREATE UNIQUE INDEX `job_queue_discord_slot_idx` ON `job_queue` (`discord_feed_id`,("attempts" > 0));

CREATE INDEX `job_queue_run_at_idx` ON `job_queue` (`run_at`);

CREATE UNIQUE INDEX `job_queue_slot_idx` ON `job_queue` (`slot`,("attempts" > 0));

CREATE INDEX `job_runs_finished_idx` ON `job_runs` (`finished_at`,`id`);

CREATE UNIQUE INDEX `job_runs_job_attempt_idx` ON `job_runs` (`job_id`,`attempt`);

CREATE INDEX `job_runs_result_finished_idx` ON `job_runs` (`result`,`finished_at`,`id`);

CREATE INDEX `job_runs_type_finished_idx` ON `job_runs` (`type`,`finished_at`,`id`);

CREATE INDEX `job_runs_type_result_finished_idx` ON `job_runs` (`type`,`result`,`finished_at`,`id`);

CREATE INDEX `oauth_codes_grant_id_idx` ON `oauth_codes` (`grant_id`);

CREATE INDEX `oauth_grants_user_id_idx` ON `oauth_grants` (`user_id`);

CREATE INDEX `oauth_tokens_grant_id_idx` ON `oauth_tokens` (`grant_id`);

CREATE UNIQUE INDEX `oauth_tokens_token_hash_unique` ON `oauth_tokens` (`token_hash`);

CREATE UNIQUE INDEX `page_article_queue_feed_id_guid_idx` ON `page_article_queue` (`feed_id`,`guid`);

CREATE INDEX `page_article_queue_feed_id_next_attempt_at_idx` ON `page_article_queue` (`feed_id`,`next_attempt_at`) WHERE "page_article_queue"."given_up_at" is null;

CREATE INDEX `page_article_queue_given_up_at_idx` ON `page_article_queue` (`given_up_at`) WHERE "page_article_queue"."given_up_at" is not null;

CREATE INDEX `page_article_queue_next_attempt_at_idx` ON `page_article_queue` (`next_attempt_at`,`feed_id`) WHERE "page_article_queue"."given_up_at" is null;

CREATE INDEX `pdf_fetch_attempts_feed_idx` ON `pdf_fetch_attempts` (`feed_id`,`attempted_at`);

CREATE INDEX `pdf_fetch_attempts_time_idx` ON `pdf_fetch_attempts` (`attempted_at`);

CREATE UNIQUE INDEX `push_registrations_endpoint_idx` ON `push_registrations` (`endpoint`);

CREATE UNIQUE INDEX `push_registrations_session_id_idx` ON `push_registrations` (`session_id`);

CREATE INDEX `push_registrations_user_id_idx` ON `push_registrations` (`user_id`);

CREATE INDEX `saved_pages_deleted_at_idx` ON `saved_pages` (`deleted_at`) WHERE "saved_pages"."deleted_at" is not null;

CREATE INDEX `saved_pages_seq_idx` ON `saved_pages` (`seq`);

CREATE INDEX `saved_pages_user_saved_at_idx` ON `saved_pages` (`user_id`,`saved_at`,`id`) WHERE "saved_pages"."deleted_at" is null;

CREATE INDEX `saved_pages_user_seq_idx` ON `saved_pages` (`user_id`,`seq`,`id`);

CREATE UNIQUE INDEX `sessions_token_hash_unique` ON `sessions` (`token_hash`);

CREATE INDEX `sessions_user_id_idx` ON `sessions` (`user_id`);

CREATE INDEX `subscriptions_active_workspace_idx` ON `subscriptions` (`user_id`,`workspace_id`) WHERE "subscriptions"."deleted_at" is null;

CREATE INDEX `subscriptions_feed_id_idx` ON `subscriptions` (`feed_id`);

CREATE INDEX `subscriptions_seq_idx` ON `subscriptions` (`seq`);

CREATE UNIQUE INDEX `subscriptions_user_id_feed_id_idx` ON `subscriptions` (`user_id`,`feed_id`) WHERE "subscriptions"."deleted_at" is null;

CREATE INDEX `subscriptions_user_id_seq_idx` ON `subscriptions` (`user_id`,`seq`);

CREATE INDEX `tag_judge_queue_article_id_idx` ON `tag_judge_queue` (`article_id`);

CREATE UNIQUE INDEX `tag_judge_queue_user_id_article_id_idx` ON `tag_judge_queue` (`user_id`,`article_id`);

CREATE INDEX `tag_judge_queue_user_id_id_idx` ON `tag_judge_queue` (`user_id`,`id`);

CREATE INDEX `tag_rejections_user_id_rejected_at_idx` ON `tag_rejections` (`user_id`,`rejected_at`);

CREATE INDEX `tag_similarities_article_id_idx` ON `tag_similarities` (`article_id`);

CREATE INDEX `tag_similarities_user_id_article_id_idx` ON `tag_similarities` (`user_id`,`article_id`);

CREATE INDEX `tags_deleted_at_idx` ON `tags` (`deleted_at`) WHERE "tags"."deleted_at" is not null;

CREATE INDEX `tags_seq_idx` ON `tags` (`seq`);

CREATE UNIQUE INDEX `tags_user_id_match_key_idx` ON `tags` (`user_id`,`match_key`) WHERE "tags"."deleted_at" is null;

CREATE INDEX `tags_user_id_seq_idx` ON `tags` (`user_id`,`seq`);

CREATE INDEX `user_article_removals_user_id_seq_idx` ON `user_article_removals` (`user_id`,`seq`);

CREATE INDEX `user_articles_article_id_idx` ON `user_articles` (`article_id`);

CREATE INDEX `user_articles_seq_idx` ON `user_articles` (`seq`);

CREATE INDEX `user_articles_starred_idx` ON `user_articles` (`user_id`,`starred_at`) WHERE "user_articles"."starred_at" is not null;

CREATE INDEX `user_articles_unread_idx` ON `user_articles` (`user_id`,`feed_id`) WHERE "user_articles"."read_at" is null;

CREATE INDEX `user_articles_user_id_created_at_idx` ON `user_articles` (`user_id`,`created_at`,`article_id`);

CREATE INDEX `user_articles_user_id_feed_id_published_at_idx` ON `user_articles` (`user_id`,`feed_id`,`published_at`);

CREATE INDEX `user_articles_user_id_published_at_idx` ON `user_articles` (`user_id`,`published_at`,`article_id`);

CREATE INDEX `user_articles_user_id_read_at_idx` ON `user_articles` (`user_id`,`read_at`,`article_id`) WHERE "user_articles"."read_at" is not null;

CREATE INDEX `user_articles_user_id_seq_idx` ON `user_articles` (`user_id`,`seq`);

CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);

CREATE INDEX `workspaces_seq_idx` ON `workspaces` (`seq`);

CREATE UNIQUE INDEX `workspaces_user_id_default_idx` ON `workspaces` (`user_id`) WHERE "workspaces"."is_default" = 1 and "workspaces"."deleted_at" is null;

CREATE UNIQUE INDEX `workspaces_user_id_name_idx` ON `workspaces` (`user_id`,`name`) WHERE "workspaces"."deleted_at" is null;

CREATE INDEX `workspaces_user_id_seq_idx` ON `workspaces` (`user_id`,`seq`);

CREATE TABLE `access_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer, `purpose` text DEFAULT 'reader' NOT NULL, `scopes` text DEFAULT '' NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `app_secrets` (
	`name` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`created_at` integer NOT NULL
);

CREATE TABLE `article_activity` (
	`user_id` text NOT NULL,
	`id` text NOT NULL,
	`article_id` text NOT NULL,
	`article_title` text,
	`article_url` text,
	`occurred_at` integer NOT NULL,
	`type` text NOT NULL,
	`source` text NOT NULL, `feed_id` text, `feed_title` text, `active_seconds` integer, `depth` integer, `link_kind` text, `link_url` text,
	PRIMARY KEY(`user_id`, `id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `article_analyses` (
	`article_id` text PRIMARY KEY NOT NULL,
	`feed_id` text NOT NULL,
	`summary_hash` text,
	`candidate_revision` integer,
	`candidate_status` text,
	`candidate_generation` text,
	`embedding_revision` integer,
	`embedding_status` text,
	`embedding` blob,
	`analyzed_at` integer NOT NULL,
	FOREIGN KEY (`article_id`) REFERENCES `articles`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `article_analysis_backfill` (
	`id` integer PRIMARY KEY NOT NULL,
	`cursor_created_at` integer,
	`cursor_id` text,
	`candidate_revision` integer NOT NULL,
	`embedding_revision` integer NOT NULL,
	`finished` integer NOT NULL,
	`epoch` integer DEFAULT 0 NOT NULL,
	`completed_embedding_revision` integer,
	`completed_at` integer,
	CONSTRAINT "article_analysis_backfill_single" CHECK("article_analysis_backfill"."id" = 1)
);

CREATE TABLE `article_candidates` (
	`article_id` text NOT NULL,
	`generation` text NOT NULL,
	`key` text NOT NULL,
	`surface` text NOT NULL,
	`source` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`article_id`, `generation`, `key`),
	FOREIGN KEY (`article_id`) REFERENCES `articles`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `article_categories` (
	`article_id` text NOT NULL,
	`position` integer NOT NULL,
	`name` text NOT NULL,
	PRIMARY KEY(`article_id`, `position`),
	FOREIGN KEY (`article_id`) REFERENCES `articles`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `article_languages` (
	`article_id` text NOT NULL,
	`source` text NOT NULL,
	`language` text NOT NULL,
	`status` text NOT NULL,
	`score` real NOT NULL,
	`margin` real NOT NULL,
	`input_hash` text NOT NULL,
	`detector` text NOT NULL,
	`pipeline_revision` integer NOT NULL,
	PRIMARY KEY(`article_id`, `source`),
	FOREIGN KEY (`article_id`) REFERENCES `articles`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `article_pdfs` (
	`article_id` text PRIMARY KEY NOT NULL,
	`key` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`article_id`) REFERENCES `articles`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `article_search_documents` (
	`id` integer PRIMARY KEY NOT NULL,
	`article_id` text NOT NULL,
	`revision` text NOT NULL,
	`content` text NOT NULL,
	`bytes` integer NOT NULL,
	FOREIGN KEY (`article_id`) REFERENCES `articles`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE VIRTUAL TABLE article_search_fts USING fts5(
  content, content='article_search_documents', content_rowid='id', tokenize='trigram'
);

CREATE TABLE 'article_search_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID;

CREATE TABLE 'article_search_fts_data'(id INTEGER PRIMARY KEY, block BLOB);

CREATE TABLE 'article_search_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB);

CREATE TABLE 'article_search_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID;

CREATE TABLE `article_search_pending` (
	`article_id` text PRIMARY KEY NOT NULL,
	`retry_at` integer DEFAULT 0 NOT NULL,
	`queued_at` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`article_id`) REFERENCES `articles`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `article_search_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`backfill_after` text,
	`backfill_done` integer DEFAULT false NOT NULL
);

CREATE TABLE `article_tag_horizons` (
	`user_id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `article_tags` (
	`id` text PRIMARY KEY NOT NULL,
	`tag_id` text NOT NULL,
	`user_id` text NOT NULL,
	`article_id` text NOT NULL,
	`kind` text NOT NULL,
	`on` integer NOT NULL,
	`deleted_at` integer,
	`seq` integer NOT NULL,
	FOREIGN KEY (`tag_id`) REFERENCES `tags`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `article_translations` (
	`article_id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`language` text NOT NULL,
	`title` text,
	`summary` text,
	`model` text,
	`translated_at` integer,
	`started_at` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`decided_at` integer NOT NULL, `content` text, `content_source` text, `batch_key` text, `batch_marked_at` integer, `batch_id` text, `batch_content_source` text, `batch_body_hash` text, `batch_attempts` integer DEFAULT 0 NOT NULL, `retranslated` integer DEFAULT false NOT NULL, `url_key` text, `body_hash` text, `batch_copies` integer DEFAULT 0 NOT NULL, `failure_kind` text, `failure_category` text, `failure_stage` text, `effort` text, `tier` text, `prompt_version` integer, `input_tokens` integer, `output_tokens` integer, `call_model` text, `title_copied_from` text, `summary_copied_from` text, `content_copied_from` text, `batch_tier` text, `batch_effort` text, `batch_prompt_version` integer, `batch_body_repair_started_at` integer,
	FOREIGN KEY (`article_id`) REFERENCES `articles`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `articles` (
	`id` text PRIMARY KEY NOT NULL,
	`feed_id` text NOT NULL,
	`guid` text NOT NULL,
	`url` text,
	`title` text,
	`summary` text,
	`author` text,
	`published_at` integer NOT NULL,
	`created_at` integer NOT NULL, `thumbnail_url` text, `content_key` text, `in_current_feed` integer DEFAULT true NOT NULL, `reserved_inbox_bytes` integer DEFAULT 0 NOT NULL, `published_time_known` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`feed_id`) REFERENCES `feeds`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `backlog_progress` (
	`name` text PRIMARY KEY NOT NULL,
	`progressed_at` integer NOT NULL
);

CREATE TABLE `bell_horizons` (
	`user_id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `bell_notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`bell_id` text NOT NULL,
	`article_id` text,
	`window_start` integer NOT NULL,
	`created_at` integer NOT NULL,
	`state` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`bell_id`) REFERENCES `bells`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`article_id`) REFERENCES `articles`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "bell_notifications_state_check" CHECK("bell_notifications"."state" in ('sent', 'limited', 'bundled')
        and ("bell_notifications"."state" <> 'bundled' or "bell_notifications"."article_id" is not null))
);

CREATE TABLE `bells` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`subscription_id` text,
	`created_at` integer NOT NULL,
	`deleted_at` integer,
	`seq` integer NOT NULL, `words` text, `match_key` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`subscription_id`) REFERENCES `subscriptions`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `client_settings` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`device_type` text NOT NULL,
	`name` text NOT NULL,
	`value` text,
	`size` integer NOT NULL,
	`seq` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `content_notes` (
	`key` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL
);

CREATE TABLE `content_sizes` (
	`key` text PRIMARY KEY NOT NULL,
	`bytes` integer,
	`article_bytes` integer DEFAULT 0 NOT NULL
, `feed_article_bytes` integer DEFAULT 0 NOT NULL, `feed_id` text, `article_id` text);

CREATE TABLE `discord_connections` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`discord_user_id` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `feed_budget_deferrals` (
	`article_id` text NOT NULL,
	`kind` text NOT NULL,
	`retry_at` integer NOT NULL,
	PRIMARY KEY(`article_id`, `kind`),
	FOREIGN KEY (`article_id`) REFERENCES `articles`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `feed_storage_reclaims` (
	`feed_id` text PRIMARY KEY NOT NULL,
	`reclaiming` integer DEFAULT false NOT NULL,
	`eviction_day` integer DEFAULT -1 NOT NULL,
	`eviction_batches` integer DEFAULT 0 NOT NULL,
	`reclaim_token` text,
	`reclaim_until` integer DEFAULT 0 NOT NULL
);

CREATE TABLE `feed_storage_usage` (
	`feed_id` text PRIMARY KEY NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`feed_id`) REFERENCES `feeds`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `feeds` (
	`id` text PRIMARY KEY NOT NULL,
	`url` text NOT NULL,
	`title` text,
	`site_url` text,
	`etag` text,
	`last_modified` text,
	`last_fetched_at` integer,
	`next_fetch_at` integer NOT NULL,
	`error_count` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`delivered_until` integer,
	`created_at` integer NOT NULL
, `icon_url` text, `icon_checked_at` integer, `fetch_interval_ms` integer, `last_error_code` text, `failure_started_at` integer, `fetch_stalled` integer DEFAULT false NOT NULL, `relocation_candidate` text, `discord_connection_id` text REFERENCES discord_connections(id), `discord_cursor` text, `last_successful_fetch_at` integer, `discord_retry_at` integer, `page_key` text, `page_baseline` blob, `page_pending` blob, `page_hold_count` integer DEFAULT 0 NOT NULL, `page_accepted_at` integer, `sitemap_prefixes` text, `sitemap_baseline_at` integer, `sitemap_accepting_at` integer, `sitemap_validators` text, `sitemap_url_count` integer);

CREATE TABLE `folders` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`deleted_at` integer,
	`seq` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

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
, `alerted_at` integer);

CREATE TABLE `identities` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`issuer` text NOT NULL,
	`subject` text NOT NULL,
	`email` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `job_queue` (
	`id` text PRIMARY KEY NOT NULL,
	`job` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`run_at` integer NOT NULL
, `discord_feed_id` text, `slot` text, `first_run_at` integer);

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

CREATE TABLE `oauth_clients` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text,
	`redirect_uris` text NOT NULL,
	`created_at` integer NOT NULL,
	`authorized_at` integer
);

CREATE TABLE `oauth_codes` (
	`code_hash` text PRIMARY KEY NOT NULL,
	`grant_id` text NOT NULL,
	`redirect_uri` text NOT NULL,
	`code_challenge` text NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	FOREIGN KEY (`grant_id`) REFERENCES `oauth_grants`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `oauth_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`client_id` text NOT NULL,
	`client_name` text,
	`scopes` text NOT NULL,
	`resource` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `oauth_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`grant_id` text NOT NULL,
	`kind` text NOT NULL,
	`token_hash` text NOT NULL,
	`scopes` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`rotated_at` integer,
	FOREIGN KEY (`grant_id`) REFERENCES `oauth_grants`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `page_article_queue` (
	`id` text PRIMARY KEY NOT NULL,
	`feed_id` text NOT NULL,
	`guid` text NOT NULL,
	`url` text NOT NULL,
	`title` text,
	`listed_at` integer,
	`found_at` integer NOT NULL,
	`previous_success_at` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`given_up_at` integer,
	FOREIGN KEY (`feed_id`) REFERENCES `feeds`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `page_contents` (
	`article_id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`html` text,
	`attempted_at` integer NOT NULL,
	FOREIGN KEY (`article_id`) REFERENCES `articles`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `pdf_fetch_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`feed_id` text NOT NULL,
	`attempted_at` integer NOT NULL
);

CREATE TABLE `push_registrations` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`session_id` text NOT NULL,
	`endpoint` text NOT NULL,
	`p256dh` text NOT NULL,
	`auth` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `removal_horizons` (
	`user_id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `saved_page_horizons` (
	`user_id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `saved_pages` (
	`user_id` text NOT NULL,
	`id` text NOT NULL,
	`url` text,
	`title` text,
	`saved_at` integer,
	`deleted_at` integer,
	`seq` integer NOT NULL,
	PRIMARY KEY(`user_id`, `id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "saved_pages_state_check" CHECK(("saved_pages"."deleted_at" is null and "saved_pages"."url" is not null and "saved_pages"."saved_at" is not null)
        or ("saved_pages"."deleted_at" is not null and "saved_pages"."url" is null and "saved_pages"."title" is null and "saved_pages"."saved_at" is null))
);

CREATE TABLE `seq_floors` (
	`table_name` text PRIMARY KEY NOT NULL,
	`floor` integer NOT NULL
);

CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `setting_horizons` (
	`user_id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `sitemap_seen` (
	`feed_id` text NOT NULL,
	`guid` text NOT NULL,
	PRIMARY KEY(`feed_id`, `guid`),
	FOREIGN KEY (`feed_id`) REFERENCES `feeds`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `storage_usage` (
	`id` integer PRIMARY KEY NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL,
	`limit_bytes` integer DEFAULT 268435456 NOT NULL,
	`reclaiming` integer DEFAULT false NOT NULL,
	`eviction_day` integer DEFAULT -1 NOT NULL,
	`eviction_batches` integer DEFAULT 0 NOT NULL,
	`reclaim_token` text,
	`reclaim_until` integer DEFAULT 0 NOT NULL
, `feed_limit_bytes` integer DEFAULT 13421772 NOT NULL);

CREATE TABLE `subscriptions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`feed_id` text NOT NULL,
	`folder_id` text,
	`created_at` integer NOT NULL,
	`backfilled_at` integer,
	`deleted_at` integer,
	`seq` integer NOT NULL, `display_name` text, `workspace_id` text REFERENCES workspaces(id), `auto_tagging` integer DEFAULT true NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`feed_id`) REFERENCES `feeds`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`folder_id`) REFERENCES `folders`(`id`) ON UPDATE no action ON DELETE no action
);

CREATE TABLE `system_samples` (
	`taken_at` integer PRIMARY KEY NOT NULL,
	`backlogs` text NOT NULL,
	`job_queue` text NOT NULL,
	`storage_used_bytes` integer NOT NULL,
	`storage_limit_bytes` integer NOT NULL,
	`database_bytes` integer NOT NULL,
	`rss_bytes` integer NOT NULL,
	`heap_used_bytes` integer NOT NULL
, `storage_measured` integer, `gave_up_runs` text, `last_article_at` integer, `subscribed_feeds` integer, `fetch_attempted` integer, `fetch_failed` integer, `external_calls` text);

CREATE TABLE `tag_horizons` (
	`user_id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `tag_judge_queue` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`article_id` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `tag_judging` (
	`user_id` text PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`revised_at` integer NOT NULL,
	`cursor_created_at` integer,
	`cursor_article_id` text,
	`finished` integer NOT NULL,
	`cursor_moved_at` integer NOT NULL, `stats_pending` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `tag_judging_revisions` (
	`id` integer PRIMARY KEY NOT NULL,
	`judge_revision` integer NOT NULL,
	`embedding_revision` integer NOT NULL
);

CREATE TABLE `tag_rejections` (
	`user_id` text NOT NULL,
	`key` text NOT NULL,
	`rejected_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `key`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `tag_similarities` (
	`tag_id` text NOT NULL,
	`user_id` text NOT NULL,
	`article_id` text NOT NULL,
	`similarity` real NOT NULL,
	PRIMARY KEY(`tag_id`, `article_id`),
	FOREIGN KEY (`tag_id`) REFERENCES `tags`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `tags` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`match_key` text NOT NULL,
	`description` text NOT NULL,
	`created_at` integer NOT NULL,
	`deleted_at` integer,
	`seq` integer NOT NULL, `name_embedding_input` text, `name_embedding` blob, `vector` blob, `vector_tag_revision` integer, `vector_embedding_revision` integer, `vector_judge_revision` integer, `vector_started_at` integer, `stats_mean` real, `stats_std_dev` real, `stats_count` integer, `vector_source_hash` text, `vector_hash` text, `judged_hash` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `user_article_removals` (
	`user_id` text NOT NULL,
	`article_id` text NOT NULL,
	`seq` integer NOT NULL,
	`removed_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `article_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `user_articles` (
	`user_id` text NOT NULL,
	`article_id` text NOT NULL,
	`feed_id` text NOT NULL,
	`published_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`read_at` integer,
	`starred_at` integer,
	`seq` integer NOT NULL, "read_seq" integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`user_id`, `article_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`article_id`) REFERENCES `articles`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`created_at` integer NOT NULL
);

CREATE TABLE `workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`deleted_at` integer,
	`seq` integer NOT NULL, `is_default` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TRIGGER `article_analyses_feed_budget_admission` BEFORE INSERT ON `article_analyses`
WHEN NOT EXISTS (SELECT 1 FROM article_analyses WHERE article_id = NEW.article_id)
  AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + 256 + coalesce(length(NEW.embedding), 0) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = u.feed_id AND p.feed_article_bytes > 0) > s.feed_limit_bytes
    FROM articles a JOIN feed_storage_usage u ON u.feed_id = a.feed_id, storage_usage s
    WHERE a.id = NEW.article_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `article_analyses_feed_budget_update_admission` BEFORE UPDATE OF `embedding` ON `article_analyses`
WHEN coalesce(length(NEW.embedding), 0) > coalesce(length(OLD.embedding), 0)
  AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + coalesce(length(NEW.embedding), 0) - coalesce(length(OLD.embedding), 0) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = u.feed_id AND p.feed_article_bytes > 0) > s.feed_limit_bytes
    FROM articles a JOIN feed_storage_usage u ON u.feed_id = a.feed_id, storage_usage s
    WHERE a.id = NEW.article_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `article_analyses_feed_storage_delete` AFTER DELETE ON `article_analyses`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-(256 + coalesce(length(OLD.embedding), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = OLD.article_id);
END;

CREATE TRIGGER `article_analyses_feed_storage_insert` AFTER INSERT ON `article_analyses`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((256 + coalesce(length(NEW.embedding), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;

CREATE TRIGGER `article_analyses_feed_storage_update` AFTER UPDATE OF `embedding` ON `article_analyses`
WHEN (256 + coalesce(length(NEW.embedding), 0)) != (256 + coalesce(length(OLD.embedding), 0)) AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((256 + coalesce(length(NEW.embedding), 0)) - (256 + coalesce(length(OLD.embedding), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;

CREATE TRIGGER `article_analyses_judge_queue_insert` AFTER INSERT ON `article_analyses`
WHEN NEW.`embedding_revision` IS NOT NULL
BEGIN
  DELETE FROM `tag_judge_queue` WHERE `article_id` = NEW.`article_id` AND `user_id` IN (
    SELECT ua.`user_id` FROM `user_articles` ua WHERE ua.`article_id` = NEW.`article_id`
  );
  INSERT INTO `tag_judge_queue` (`user_id`, `article_id`)
    SELECT ua.`user_id`, NEW.`article_id` FROM `user_articles` ua
    WHERE ua.`article_id` = NEW.`article_id`
      AND EXISTS (SELECT 1 FROM `tags` t WHERE t.`user_id` = ua.`user_id` AND t.`deleted_at` IS NULL);
END;

CREATE TRIGGER `article_analyses_judge_queue_update` AFTER UPDATE OF `embedding_revision`, `candidate_generation` ON `article_analyses`
WHEN NEW.`embedding_revision` IS NOT NULL
  AND (NEW.`embedding_revision` IS NOT OLD.`embedding_revision`
    OR NEW.`candidate_generation` IS NOT OLD.`candidate_generation`)
BEGIN
  DELETE FROM `tag_judge_queue` WHERE `article_id` = NEW.`article_id` AND `user_id` IN (
    SELECT ua.`user_id` FROM `user_articles` ua WHERE ua.`article_id` = NEW.`article_id`
  );
  INSERT INTO `tag_judge_queue` (`user_id`, `article_id`)
    SELECT ua.`user_id`, NEW.`article_id` FROM `user_articles` ua
    WHERE ua.`article_id` = NEW.`article_id`
      AND EXISTS (SELECT 1 FROM `tags` t WHERE t.`user_id` = ua.`user_id` AND t.`deleted_at` IS NULL);
END;

CREATE TRIGGER `article_analyses_judging_insert` AFTER INSERT ON `article_analyses`
WHEN NEW.`embedding` IS NOT NULL
BEGIN
  INSERT INTO `tag_judging` (`user_id`, `revision`, `revised_at`, `cursor_created_at`, `cursor_article_id`, `finished`, `cursor_moved_at`)
    SELECT DISTINCT g.`user_id`, 1, cast(unixepoch('subsec') * 1000 as integer), NULL, NULL, 0, cast(unixepoch('subsec') * 1000 as integer)
    FROM `user_articles` ua
    JOIN `article_tags` g ON g.`user_id` = ua.`user_id` AND g.`article_id` = ua.`article_id`
    WHERE ua.`article_id` = NEW.`article_id` AND g.`kind` = 'manual' AND g.`on` = 1 AND g.`deleted_at` IS NULL
      AND EXISTS (SELECT 1 FROM `tags` t WHERE t.`id` = g.`tag_id` AND t.`deleted_at` IS NULL)
    ON CONFLICT (`user_id`) DO UPDATE SET
      `revision` = `revision` + 1, `revised_at` = excluded.`revised_at`,
      `cursor_created_at` = NULL, `cursor_article_id` = NULL, `finished` = 0,
      `cursor_moved_at` = excluded.`cursor_moved_at`;
END;

CREATE TRIGGER `article_analyses_judging_update` AFTER UPDATE OF `embedding` ON `article_analyses`
WHEN OLD.`embedding` IS NULL AND NEW.`embedding` IS NOT NULL
BEGIN
  INSERT INTO `tag_judging` (`user_id`, `revision`, `revised_at`, `cursor_created_at`, `cursor_article_id`, `finished`, `cursor_moved_at`)
    SELECT DISTINCT g.`user_id`, 1, cast(unixepoch('subsec') * 1000 as integer), NULL, NULL, 0, cast(unixepoch('subsec') * 1000 as integer)
    FROM `user_articles` ua
    JOIN `article_tags` g ON g.`user_id` = ua.`user_id` AND g.`article_id` = ua.`article_id`
    WHERE ua.`article_id` = NEW.`article_id` AND g.`kind` = 'manual' AND g.`on` = 1 AND g.`deleted_at` IS NULL
      AND EXISTS (SELECT 1 FROM `tags` t WHERE t.`id` = g.`tag_id` AND t.`deleted_at` IS NULL)
    ON CONFLICT (`user_id`) DO UPDATE SET
      `revision` = `revision` + 1, `revised_at` = excluded.`revised_at`,
      `cursor_created_at` = NULL, `cursor_article_id` = NULL, `finished` = 0,
      `cursor_moved_at` = excluded.`cursor_moved_at`;
END;

CREATE TRIGGER `article_analyses_storage_admission` BEFORE INSERT ON `article_analyses`
WHEN NOT EXISTS (SELECT 1 FROM `article_analyses` WHERE `article_id` = NEW.`article_id`)
  AND (SELECT `bytes` + 256 + coalesce(length(NEW.`embedding`), 0) > `limit_bytes` FROM `storage_usage` WHERE `id` = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `article_analyses_storage_delete` AFTER DELETE ON `article_analyses` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` - 256 - coalesce(length(OLD.`embedding`), 0) WHERE `id` = 1;
END;

CREATE TRIGGER `article_analyses_storage_insert` AFTER INSERT ON `article_analyses` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` + 256 + coalesce(length(NEW.`embedding`), 0) WHERE `id` = 1;
END;

CREATE TRIGGER `article_analyses_storage_update` AFTER UPDATE OF `embedding` ON `article_analyses` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` + coalesce(length(NEW.`embedding`), 0) - coalesce(length(OLD.`embedding`), 0)
  WHERE `id` = 1;
END;

CREATE TRIGGER `article_candidates_feed_budget_admission` BEFORE INSERT ON `article_candidates`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + 128 + coalesce(length(cast(NEW.key as blob)), 0) + coalesce(length(cast(NEW.surface as blob)), 0)
      + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = u.feed_id AND p.feed_article_bytes > 0) > s.feed_limit_bytes
    FROM articles a JOIN feed_storage_usage u ON u.feed_id = a.feed_id, storage_usage s
    WHERE a.id = NEW.article_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `article_candidates_feed_storage_delete` AFTER DELETE ON `article_candidates`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-(128 + coalesce(length(cast(OLD.key as blob)), 0) + coalesce(length(cast(OLD.surface as blob)), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = OLD.article_id);
END;

CREATE TRIGGER `article_candidates_feed_storage_insert` AFTER INSERT ON `article_candidates`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((128 + coalesce(length(cast(NEW.key as blob)), 0) + coalesce(length(cast(NEW.surface as blob)), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;

CREATE TRIGGER `article_candidates_storage_admission` BEFORE INSERT ON `article_candidates`
WHEN (SELECT `bytes` + 128 + length(cast(NEW.`key` AS blob)) + length(cast(NEW.`surface` AS blob)) > `limit_bytes`
  FROM `storage_usage` WHERE `id` = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `article_candidates_storage_delete` AFTER DELETE ON `article_candidates` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` - 128
    - length(cast(OLD.`key` AS blob)) - length(cast(OLD.`surface` AS blob)) WHERE `id` = 1;
END;

CREATE TRIGGER `article_candidates_storage_insert` AFTER INSERT ON `article_candidates` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` + 128
    + length(cast(NEW.`key` AS blob)) + length(cast(NEW.`surface` AS blob)) WHERE `id` = 1;
END;

CREATE TRIGGER `article_categories_feed_budget_admission` BEFORE INSERT ON `article_categories`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + 128 + coalesce(length(cast(NEW.name as blob)), 0) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = u.feed_id AND p.feed_article_bytes > 0) > s.feed_limit_bytes
    FROM articles a JOIN feed_storage_usage u ON u.feed_id = a.feed_id, storage_usage s
    WHERE a.id = NEW.article_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `article_categories_feed_storage_delete` AFTER DELETE ON `article_categories`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-(128 + coalesce(length(cast(OLD.name as blob)), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = OLD.article_id);
END;

CREATE TRIGGER `article_categories_feed_storage_insert` AFTER INSERT ON `article_categories`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((128 + coalesce(length(cast(NEW.name as blob)), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;

CREATE TRIGGER `article_categories_storage_admission` BEFORE INSERT ON `article_categories`
WHEN (SELECT `bytes` + 128 + length(cast(NEW.`name` AS blob)) > `limit_bytes` FROM `storage_usage` WHERE `id` = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `article_categories_storage_delete` AFTER DELETE ON `article_categories` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` - 128 - length(cast(OLD.`name` AS blob)) WHERE `id` = 1;
END;

CREATE TRIGGER `article_categories_storage_insert` AFTER INSERT ON `article_categories` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` + 128 + length(cast(NEW.`name` AS blob)) WHERE `id` = 1;
END;

CREATE TRIGGER `article_languages_feed_budget_admission` BEFORE INSERT ON `article_languages`
WHEN NOT EXISTS (SELECT 1 FROM article_languages WHERE article_id = NEW.article_id AND source = NEW.source)
  AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + 512 + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = u.feed_id AND p.feed_article_bytes > 0) > s.feed_limit_bytes
    FROM articles a JOIN feed_storage_usage u ON u.feed_id = a.feed_id, storage_usage s
    WHERE a.id = NEW.article_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `article_languages_feed_storage_delete` AFTER DELETE ON `article_languages`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-512) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = OLD.article_id);
END;

CREATE TRIGGER `article_languages_feed_storage_insert` AFTER INSERT ON `article_languages`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (512) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;

CREATE TRIGGER article_languages_storage_admission BEFORE INSERT ON article_languages
WHEN NOT EXISTS (
  SELECT 1 FROM article_languages WHERE article_id = NEW.article_id AND source = NEW.source
) AND (SELECT bytes + 512 > limit_bytes FROM storage_usage WHERE id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER article_languages_storage_delete AFTER DELETE ON article_languages BEGIN
  UPDATE storage_usage SET bytes = bytes - 512 WHERE id = 1;
END;

CREATE TRIGGER article_languages_storage_insert AFTER INSERT ON article_languages BEGIN
  UPDATE storage_usage SET bytes = bytes + 512 WHERE id = 1;
END;

CREATE TRIGGER `article_pdfs_content_note` AFTER DELETE ON `article_pdfs` BEGIN
  INSERT INTO `content_notes` (`key`, `created_at`)
  VALUES (OLD.`key`, cast(unixepoch('subsec') * 1000 as integer))
  ON CONFLICT (`key`) DO NOTHING;
END;

CREATE TRIGGER article_search_delete AFTER DELETE ON article_search_documents BEGIN
  INSERT INTO article_search_fts(article_search_fts, rowid, content)
    VALUES ('delete', OLD.id, OLD.content);
  UPDATE storage_usage SET bytes = bytes - OLD.bytes WHERE id = 1;
END;

CREATE TRIGGER `article_search_documents_feed_budget_admission` BEFORE INSERT ON `article_search_documents`
WHEN NOT EXISTS (SELECT 1 FROM article_search_documents WHERE article_id = NEW.article_id)
  AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + coalesce(NEW.bytes, 0) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = u.feed_id AND p.feed_article_bytes > 0) > s.feed_limit_bytes
    FROM articles a JOIN feed_storage_usage u ON u.feed_id = a.feed_id, storage_usage s
    WHERE a.id = NEW.article_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `article_search_documents_feed_budget_update_admission` BEFORE UPDATE OF `bytes` ON `article_search_documents`
WHEN coalesce(NEW.bytes, 0) > coalesce(OLD.bytes, 0)
  AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + coalesce(NEW.bytes, 0) - coalesce(OLD.bytes, 0) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = u.feed_id AND p.feed_article_bytes > 0) > s.feed_limit_bytes
    FROM articles a JOIN feed_storage_usage u ON u.feed_id = a.feed_id, storage_usage s
    WHERE a.id = NEW.article_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `article_search_documents_feed_storage_delete` AFTER DELETE ON `article_search_documents`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-coalesce(OLD.bytes, 0)) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = OLD.article_id);
END;

CREATE TRIGGER `article_search_documents_feed_storage_insert` AFTER INSERT ON `article_search_documents`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (coalesce(NEW.bytes, 0)) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;

CREATE TRIGGER `article_search_documents_feed_storage_update` AFTER UPDATE OF `bytes` ON `article_search_documents`
WHEN coalesce(NEW.bytes, 0) != coalesce(OLD.bytes, 0) AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (coalesce(NEW.bytes, 0) - coalesce(OLD.bytes, 0)) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;

CREATE TRIGGER article_search_insert AFTER INSERT ON article_search_documents BEGIN
  INSERT INTO article_search_fts(rowid, content) VALUES (NEW.id, NEW.content);
  UPDATE storage_usage SET bytes = bytes + NEW.bytes WHERE id = 1;
  DELETE FROM article_search_pending WHERE article_id = NEW.article_id;
END;

CREATE TRIGGER `article_search_pending_feed_budget_delete` AFTER DELETE ON `article_search_pending`
BEGIN
  DELETE FROM feed_budget_deferrals WHERE article_id = OLD.article_id AND kind = 'search';
END;

CREATE TRIGGER `article_search_pending_feed_budget_requeue` AFTER UPDATE OF `retry_at` ON `article_search_pending`
WHEN NEW.retry_at = 0
BEGIN
  DELETE FROM feed_budget_deferrals WHERE article_id = NEW.article_id AND kind = 'search';
END;

CREATE TRIGGER article_search_queue_feed AFTER UPDATE OF content_key ON articles
WHEN OLD.content_key IS NOT NEW.content_key BEGIN
  INSERT INTO article_search_pending(article_id, queued_at)
    SELECT NEW.id, unixepoch() WHERE 1
    ON CONFLICT(article_id) DO UPDATE SET retry_at = 0, queued_at = excluded.queued_at;
END;

CREATE TRIGGER article_search_queue_new AFTER INSERT ON articles BEGIN
  INSERT INTO article_search_pending(article_id, queued_at)
    SELECT NEW.id, unixepoch() WHERE 1
    ON CONFLICT(article_id) DO UPDATE SET retry_at = 0, queued_at = excluded.queued_at;
END;

CREATE TRIGGER article_search_queue_page AFTER INSERT ON page_contents
WHEN NEW.status = 'extracted' AND NEW.html IS NOT NULL BEGIN
  INSERT INTO article_search_pending(article_id, queued_at)
    SELECT NEW.article_id, unixepoch() WHERE 1
    ON CONFLICT(article_id) DO UPDATE SET retry_at = 0, queued_at = excluded.queued_at;
END;

CREATE TRIGGER article_search_queue_page_delete AFTER DELETE ON page_contents
WHEN OLD.status = 'extracted' BEGIN
  INSERT INTO article_search_pending(article_id, queued_at)
    SELECT OLD.article_id, unixepoch() WHERE EXISTS (SELECT 1 FROM articles WHERE id = OLD.article_id)
    ON CONFLICT(article_id) DO UPDATE SET retry_at = 0, queued_at = excluded.queued_at;
END;

CREATE TRIGGER article_search_queue_page_update AFTER UPDATE OF status, html ON page_contents
WHEN (OLD.status = 'extracted' OR NEW.status = 'extracted') AND OLD.html IS NOT NEW.html BEGIN
  INSERT INTO article_search_pending(article_id, queued_at)
    SELECT NEW.article_id, unixepoch() WHERE 1
    ON CONFLICT(article_id) DO UPDATE SET retry_at = 0, queued_at = excluded.queued_at;
END;

CREATE TRIGGER article_search_update AFTER UPDATE ON article_search_documents BEGIN
  INSERT INTO article_search_fts(article_search_fts, rowid, content)
    VALUES ('delete', OLD.id, OLD.content);
  INSERT INTO article_search_fts(rowid, content) VALUES (NEW.id, NEW.content);
  UPDATE storage_usage SET bytes = bytes + NEW.bytes - OLD.bytes WHERE id = 1;
  DELETE FROM article_search_pending WHERE article_id = NEW.article_id;
END;

CREATE TRIGGER `article_tags_judge_queue_clear` AFTER UPDATE ON `article_tags`
WHEN OLD.`kind` = 'manual' AND OLD.`deleted_at` IS NULL AND NEW.`kind` = 'auto' AND NEW.`deleted_at` IS NOT NULL
  AND EXISTS (SELECT 1 FROM `tags` t WHERE t.`id` = NEW.`tag_id` AND t.`deleted_at` IS NULL)
  AND EXISTS (SELECT 1 FROM `user_articles` ua WHERE ua.`user_id` = NEW.`user_id` AND ua.`article_id` = NEW.`article_id`)
BEGIN
  DELETE FROM `tag_judge_queue` WHERE `user_id` = NEW.`user_id` AND `article_id` = NEW.`article_id`;
  INSERT INTO `tag_judge_queue` (`user_id`, `article_id`) VALUES (NEW.`user_id`, NEW.`article_id`);
END;

CREATE TRIGGER `article_tags_judging_insert` AFTER INSERT ON `article_tags`
WHEN NEW.`kind` = 'manual' AND NEW.`on` = 1 AND NEW.`deleted_at` IS NULL
BEGIN
  INSERT INTO `tag_judging` (`user_id`, `revision`, `revised_at`, `cursor_created_at`, `cursor_article_id`, `finished`, `cursor_moved_at`)
    VALUES (NEW.`user_id`, 1, cast(unixepoch('subsec') * 1000 as integer), NULL, NULL, 0, cast(unixepoch('subsec') * 1000 as integer))
    ON CONFLICT (`user_id`) DO UPDATE SET
      `revision` = `revision` + 1, `revised_at` = excluded.`revised_at`,
      `cursor_created_at` = NULL, `cursor_article_id` = NULL, `finished` = 0,
      `cursor_moved_at` = excluded.`cursor_moved_at`;
END;

CREATE TRIGGER `article_tags_judging_update` AFTER UPDATE ON `article_tags`
WHEN (OLD.`kind` = 'manual' AND OLD.`on` = 1 AND OLD.`deleted_at` IS NULL)
  != (NEW.`kind` = 'manual' AND NEW.`on` = 1 AND NEW.`deleted_at` IS NULL)
AND EXISTS (SELECT 1 FROM `tags` WHERE `id` = NEW.`tag_id` AND `deleted_at` IS NULL)
AND EXISTS (SELECT 1 FROM `user_articles` WHERE `user_id` = NEW.`user_id` AND `article_id` = NEW.`article_id`)
BEGIN
  INSERT INTO `tag_judging` (`user_id`, `revision`, `revised_at`, `cursor_created_at`, `cursor_article_id`, `finished`, `cursor_moved_at`)
    VALUES (NEW.`user_id`, 1, cast(unixepoch('subsec') * 1000 as integer), NULL, NULL, 0, cast(unixepoch('subsec') * 1000 as integer))
    ON CONFLICT (`user_id`) DO UPDATE SET
      `revision` = `revision` + 1, `revised_at` = excluded.`revised_at`,
      `cursor_created_at` = NULL, `cursor_article_id` = NULL, `finished` = 0,
      `cursor_moved_at` = excluded.`cursor_moved_at`;
END;

CREATE TRIGGER `article_tags_seq_floor` AFTER DELETE ON `article_tags` BEGIN
  INSERT INTO `seq_floors` (`table_name`, `floor`) VALUES ('article_tags', OLD.`seq`)
    ON CONFLICT (`table_name`) DO UPDATE SET `floor` = max(`floor`, excluded.`floor`);
  INSERT INTO `article_tag_horizons` (`user_id`, `seq`)
    SELECT OLD.`user_id`, OLD.`seq`
    WHERE OLD.`deleted_at` IS NOT NULL
      AND EXISTS (SELECT 1 FROM `users` WHERE `id` = OLD.`user_id`)
    ON CONFLICT (`user_id`) DO UPDATE SET `seq` = max(`seq`, excluded.`seq`);
END;

CREATE TRIGGER `article_tags_storage_delete` AFTER DELETE ON `article_tags` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` - 256 WHERE `id` = 1;
END;

CREATE TRIGGER `article_tags_storage_insert` AFTER INSERT ON `article_tags` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` + 256 WHERE `id` = 1;
END;

CREATE TRIGGER article_translations_storage_admission BEFORE INSERT ON article_translations
WHEN NOT EXISTS (SELECT 1 FROM article_translations WHERE article_id = NEW.article_id)
  AND (SELECT bytes + (512 + coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.model as blob)), 0) + coalesce(length(cast(NEW.content as blob)), 0)) > limit_bytes FROM storage_usage WHERE id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER article_translations_storage_delete AFTER DELETE ON article_translations BEGIN
  UPDATE storage_usage SET bytes = bytes - (512 + coalesce(length(cast(OLD.title as blob)), 0) + coalesce(length(cast(OLD.summary as blob)), 0) + coalesce(length(cast(OLD.model as blob)), 0) + coalesce(length(cast(OLD.content as blob)), 0)) WHERE id = 1;
END;

CREATE TRIGGER article_translations_storage_insert AFTER INSERT ON article_translations BEGIN
  UPDATE storage_usage SET bytes = bytes + (512 + coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.model as blob)), 0) + coalesce(length(cast(NEW.content as blob)), 0)) WHERE id = 1;
END;

CREATE TRIGGER article_translations_storage_update AFTER UPDATE OF title, summary, model, content ON article_translations BEGIN
  UPDATE storage_usage SET bytes = bytes + (coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.model as blob)), 0) + coalesce(length(cast(NEW.content as blob)), 0)) - (coalesce(length(cast(OLD.title as blob)), 0) + coalesce(length(cast(OLD.summary as blob)), 0) + coalesce(length(cast(OLD.model as blob)), 0) + coalesce(length(cast(OLD.content as blob)), 0)) WHERE id = 1;
END;

CREATE TRIGGER article_translations_storage_update_admission BEFORE UPDATE OF title, summary, model, content ON article_translations
WHEN (coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.model as blob)), 0) + coalesce(length(cast(NEW.content as blob)), 0)) > (coalesce(length(cast(OLD.title as blob)), 0) + coalesce(length(cast(OLD.summary as blob)), 0) + coalesce(length(cast(OLD.model as blob)), 0) + coalesce(length(cast(OLD.content as blob)), 0))
  AND (SELECT bytes + (coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.model as blob)), 0) + coalesce(length(cast(NEW.content as blob)), 0)) - (coalesce(length(cast(OLD.title as blob)), 0) + coalesce(length(cast(OLD.summary as blob)), 0) + coalesce(length(cast(OLD.model as blob)), 0) + coalesce(length(cast(OLD.content as blob)), 0)) > limit_bytes FROM storage_usage WHERE id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER article_translations_sync_insert AFTER INSERT ON article_translations
WHEN NEW.status <> 'skipped'
BEGIN
  UPDATE user_articles SET seq = (SELECT max(
    coalesce((SELECT max(seq) FROM user_articles), 0),
    coalesce((SELECT `floor` FROM `seq_floors` WHERE `table_name` = 'user_articles'), 0)
  ) + 1)
  WHERE article_id = NEW.article_id;
END;

CREATE TRIGGER article_translations_sync_update
AFTER UPDATE OF status, language, title, summary, translated_at, retranslated, failure_kind, failure_category, failure_stage, model, effort ON article_translations
WHEN NEW.status <> 'skipped' AND (
  OLD.status IS NOT NEW.status
  OR OLD.language IS NOT NEW.language
  OR OLD.title IS NOT NEW.title
  OR OLD.summary IS NOT NEW.summary
  OR OLD.translated_at IS NOT NEW.translated_at
  OR OLD.retranslated IS NOT NEW.retranslated
  OR OLD.failure_kind IS NOT NEW.failure_kind
  OR OLD.failure_category IS NOT NEW.failure_category
  OR OLD.failure_stage IS NOT NEW.failure_stage
  OR OLD.model IS NOT NEW.model
  OR OLD.effort IS NOT NEW.effort
)
BEGIN
  UPDATE user_articles SET seq = (SELECT max(
    coalesce((SELECT max(seq) FROM user_articles), 0),
    coalesce((SELECT `floor` FROM `seq_floors` WHERE `table_name` = 'user_articles'), 0)
  ) + 1)
  WHERE article_id = NEW.article_id;
END;

CREATE TRIGGER `articles_content_note` AFTER DELETE ON `articles`
WHEN OLD.`content_key` IS NOT NULL BEGIN
  INSERT INTO `content_notes` (`key`, `created_at`)
  VALUES (OLD.`content_key`, cast(unixepoch('subsec') * 1000 as integer))
  ON CONFLICT (`key`) DO NOTHING;
END;

CREATE TRIGGER `articles_feed_storage_admission` BEFORE INSERT ON `articles`
WHEN NOT EXISTS (SELECT 1 FROM articles WHERE feed_id = NEW.feed_id AND guid = NEW.guid)
  AND (SELECT u.bytes + ((2048 + coalesce(length(cast(NEW.id as blob)), 0) + coalesce(length(cast(NEW.feed_id as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.author as blob)), 0) + coalesce(length(cast(NEW.thumbnail_url as blob)), 0) + coalesce(length(cast(NEW.content_key as blob)), 0)) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = NEW.feed_id AND p.feed_article_bytes > 0
        AND p.key IS NOT NEW.content_key)) > s.feed_limit_bytes FROM feed_storage_usage u, storage_usage s
    WHERE u.feed_id = NEW.feed_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `articles_feed_storage_delete` BEFORE DELETE ON `articles`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-coalesce((SELECT attached_bytes FROM article_feed_storage WHERE article_id = OLD.id), 0)) WHERE feed_id = OLD.feed_id;
END;

CREATE TRIGGER `articles_feed_storage_delete_starred` BEFORE DELETE ON `articles`
WHEN EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (coalesce((SELECT content_bytes FROM article_feed_storage WHERE article_id = OLD.id), 0)) WHERE feed_id = OLD.feed_id;
END;

CREATE TRIGGER `articles_feed_storage_insert` AFTER INSERT ON `articles`
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((2048 + coalesce(length(cast(NEW.id as blob)), 0) + coalesce(length(cast(NEW.feed_id as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.author as blob)), 0) + coalesce(length(cast(NEW.thumbnail_url as blob)), 0) + coalesce(length(cast(NEW.content_key as blob)), 0))) WHERE feed_id = NEW.feed_id;
  UPDATE content_sizes SET feed_article_bytes = 0 WHERE key = NEW.content_key AND feed_article_bytes > 0;
END;

CREATE TRIGGER `articles_feed_storage_update` AFTER UPDATE ON `articles`
WHEN (2048 + coalesce(length(cast(NEW.id as blob)), 0) + coalesce(length(cast(NEW.feed_id as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.author as blob)), 0) + coalesce(length(cast(NEW.thumbnail_url as blob)), 0) + coalesce(length(cast(NEW.content_key as blob)), 0)) != (2048 + coalesce(length(cast(OLD.id as blob)), 0) + coalesce(length(cast(OLD.feed_id as blob)), 0) + coalesce(length(cast(OLD.guid as blob)), 0) + coalesce(length(cast(OLD.url as blob)), 0) + coalesce(length(cast(OLD.title as blob)), 0) + coalesce(length(cast(OLD.summary as blob)), 0) + coalesce(length(cast(OLD.author as blob)), 0) + coalesce(length(cast(OLD.thumbnail_url as blob)), 0) + coalesce(length(cast(OLD.content_key as blob)), 0))
  AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((2048 + coalesce(length(cast(NEW.id as blob)), 0) + coalesce(length(cast(NEW.feed_id as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.author as blob)), 0) + coalesce(length(cast(NEW.thumbnail_url as blob)), 0) + coalesce(length(cast(NEW.content_key as blob)), 0)) - (2048 + coalesce(length(cast(OLD.id as blob)), 0) + coalesce(length(cast(OLD.feed_id as blob)), 0) + coalesce(length(cast(OLD.guid as blob)), 0) + coalesce(length(cast(OLD.url as blob)), 0) + coalesce(length(cast(OLD.title as blob)), 0) + coalesce(length(cast(OLD.summary as blob)), 0) + coalesce(length(cast(OLD.author as blob)), 0) + coalesce(length(cast(OLD.thumbnail_url as blob)), 0) + coalesce(length(cast(OLD.content_key as blob)), 0))) WHERE feed_id = NEW.feed_id;
END;

CREATE TRIGGER articles_reserve_delivery AFTER INSERT ON articles
WHEN EXISTS (SELECT 1 FROM subscriptions WHERE feed_id = NEW.feed_id AND deleted_at IS NULL)
BEGIN
  UPDATE articles SET reserved_inbox_bytes = 512 * (
    SELECT count(*) FROM subscriptions WHERE feed_id = NEW.feed_id AND deleted_at IS NULL
  ) WHERE id = NEW.id;
END;

CREATE TRIGGER articles_storage_admission BEFORE INSERT ON articles
WHEN NOT EXISTS (SELECT 1 FROM articles WHERE feed_id = NEW.feed_id AND guid = NEW.guid)
BEGIN
  UPDATE content_sizes SET article_bytes = 0 WHERE key = NEW.content_key AND article_bytes > 0;
  SELECT CASE WHEN (SELECT bytes + (2048 + coalesce(length(cast(NEW.id as blob)), 0) + coalesce(length(cast(NEW.feed_id as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.author as blob)), 0) + coalesce(length(cast(NEW.thumbnail_url as blob)), 0) + coalesce(length(cast(NEW.content_key as blob)), 0) + NEW.reserved_inbox_bytes)
    + 512 * (SELECT count(*) FROM subscriptions WHERE feed_id = NEW.feed_id AND deleted_at IS NULL)
    > limit_bytes FROM storage_usage WHERE id = 1) THEN RAISE(IGNORE) END;
END;

CREATE TRIGGER articles_storage_delete AFTER DELETE ON articles BEGIN
  UPDATE storage_usage SET bytes = bytes - (2048 + coalesce(length(cast(OLD.id as blob)), 0) + coalesce(length(cast(OLD.feed_id as blob)), 0) + coalesce(length(cast(OLD.guid as blob)), 0) + coalesce(length(cast(OLD.url as blob)), 0) + coalesce(length(cast(OLD.title as blob)), 0) + coalesce(length(cast(OLD.summary as blob)), 0) + coalesce(length(cast(OLD.author as blob)), 0) + coalesce(length(cast(OLD.thumbnail_url as blob)), 0) + coalesce(length(cast(OLD.content_key as blob)), 0) + OLD.reserved_inbox_bytes) WHERE id = 1;
END;

CREATE TRIGGER articles_storage_insert AFTER INSERT ON articles BEGIN
  UPDATE storage_usage SET bytes = bytes + (2048 + coalesce(length(cast(NEW.id as blob)), 0) + coalesce(length(cast(NEW.feed_id as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.author as blob)), 0) + coalesce(length(cast(NEW.thumbnail_url as blob)), 0) + coalesce(length(cast(NEW.content_key as blob)), 0) + NEW.reserved_inbox_bytes) WHERE id = 1;
END;

CREATE TRIGGER articles_storage_update AFTER UPDATE ON articles
WHEN (2048 + coalesce(length(cast(NEW.id as blob)), 0) + coalesce(length(cast(NEW.feed_id as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.author as blob)), 0) + coalesce(length(cast(NEW.thumbnail_url as blob)), 0) + coalesce(length(cast(NEW.content_key as blob)), 0) + NEW.reserved_inbox_bytes) != (2048 + coalesce(length(cast(OLD.id as blob)), 0) + coalesce(length(cast(OLD.feed_id as blob)), 0) + coalesce(length(cast(OLD.guid as blob)), 0) + coalesce(length(cast(OLD.url as blob)), 0) + coalesce(length(cast(OLD.title as blob)), 0) + coalesce(length(cast(OLD.summary as blob)), 0) + coalesce(length(cast(OLD.author as blob)), 0) + coalesce(length(cast(OLD.thumbnail_url as blob)), 0) + coalesce(length(cast(OLD.content_key as blob)), 0) + OLD.reserved_inbox_bytes) BEGIN
  UPDATE storage_usage SET bytes = bytes + (2048 + coalesce(length(cast(NEW.id as blob)), 0) + coalesce(length(cast(NEW.feed_id as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0) + coalesce(length(cast(NEW.summary as blob)), 0) + coalesce(length(cast(NEW.author as blob)), 0) + coalesce(length(cast(NEW.thumbnail_url as blob)), 0) + coalesce(length(cast(NEW.content_key as blob)), 0) + NEW.reserved_inbox_bytes) - (2048 + coalesce(length(cast(OLD.id as blob)), 0) + coalesce(length(cast(OLD.feed_id as blob)), 0) + coalesce(length(cast(OLD.guid as blob)), 0) + coalesce(length(cast(OLD.url as blob)), 0) + coalesce(length(cast(OLD.title as blob)), 0) + coalesce(length(cast(OLD.summary as blob)), 0) + coalesce(length(cast(OLD.author as blob)), 0) + coalesce(length(cast(OLD.thumbnail_url as blob)), 0) + coalesce(length(cast(OLD.content_key as blob)), 0) + OLD.reserved_inbox_bytes) WHERE id = 1;
END;

CREATE TRIGGER `bells_seq_floor` AFTER DELETE ON `bells` BEGIN
  INSERT INTO `seq_floors` (`table_name`, `floor`) VALUES ('bells', OLD.`seq`)
    ON CONFLICT (`table_name`) DO UPDATE SET `floor` = max(`floor`, excluded.`floor`);
  INSERT INTO `bell_horizons` (`user_id`, `seq`)
    SELECT OLD.`user_id`, OLD.`seq`
    WHERE OLD.`deleted_at` IS NOT NULL
      AND EXISTS (SELECT 1 FROM `users` WHERE `id` = OLD.`user_id`)
    ON CONFLICT (`user_id`) DO UPDATE SET `seq` = max(`seq`, excluded.`seq`);
END;

CREATE TRIGGER `client_settings_seq_floor` AFTER DELETE ON `client_settings` BEGIN
  INSERT INTO `seq_floors` (`table_name`, `floor`) VALUES ('client_settings', OLD.`seq`)
    ON CONFLICT (`table_name`) DO UPDATE SET `floor` = max(`floor`, excluded.`floor`);
END;

CREATE TRIGGER `content_sizes_feed_storage_admission` BEFORE INSERT ON `content_sizes`
WHEN NEW.feed_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + ((256 + coalesce(NEW.bytes, 0)) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = NEW.feed_id AND p.feed_article_bytes > 0) + NEW.feed_article_bytes) > s.feed_limit_bytes FROM feed_storage_usage u, storage_usage s
    WHERE u.feed_id = NEW.feed_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `content_sizes_feed_storage_delete` AFTER DELETE ON `content_sizes`
WHEN OLD.feed_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-(256 + coalesce(OLD.bytes, 0))) WHERE feed_id = OLD.feed_id;
END;

CREATE TRIGGER `content_sizes_feed_storage_insert` AFTER INSERT ON `content_sizes`
WHEN NEW.feed_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((256 + coalesce(NEW.bytes, 0))) WHERE feed_id = NEW.feed_id;
END;

CREATE TRIGGER `content_sizes_feed_storage_update` AFTER UPDATE OF `bytes` ON `content_sizes`
WHEN NEW.bytes IS NOT OLD.bytes AND NEW.feed_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (coalesce(NEW.bytes, 0) - coalesce(OLD.bytes, 0)) WHERE feed_id = NEW.feed_id;
END;

CREATE TRIGGER content_sizes_storage_admission BEFORE INSERT ON content_sizes
WHEN (SELECT bytes + (256 + coalesce(NEW.bytes, 0) + NEW.article_bytes) > limit_bytes FROM storage_usage WHERE id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER content_sizes_storage_delete AFTER DELETE ON content_sizes BEGIN
  UPDATE storage_usage SET bytes = bytes - (256 + coalesce(OLD.bytes, 0) + OLD.article_bytes) WHERE id = 1;
END;

CREATE TRIGGER content_sizes_storage_insert AFTER INSERT ON content_sizes BEGIN
  UPDATE storage_usage SET bytes = bytes + (256 + coalesce(NEW.bytes, 0) + NEW.article_bytes) WHERE id = 1;
END;

CREATE TRIGGER content_sizes_storage_update AFTER UPDATE ON content_sizes
WHEN (256 + coalesce(NEW.bytes, 0) + NEW.article_bytes) != (256 + coalesce(OLD.bytes, 0) + OLD.article_bytes) BEGIN
  UPDATE storage_usage SET bytes = bytes + (256 + coalesce(NEW.bytes, 0) + NEW.article_bytes) - (256 + coalesce(OLD.bytes, 0) + OLD.article_bytes) WHERE id = 1;
END;

CREATE TRIGGER `discord_connection_detach` BEFORE DELETE ON `discord_connections` BEGIN
  UPDATE `feeds` SET `discord_connection_id` = NULL WHERE `discord_connection_id` = OLD.`id`;
END;

CREATE TRIGGER `discord_feed_detach` AFTER UPDATE OF `discord_connection_id` ON `feeds`
WHEN OLD.`discord_connection_id` IS NOT NULL AND NEW.`discord_connection_id` IS NULL
BEGIN
  UPDATE `subscriptions` SET
    `deleted_at` = CAST(unixepoch('subsec') * 1000 AS INTEGER),
    `display_name` = NULL,
    `seq` = max(
      coalesce((SELECT max(`seq`) FROM `subscriptions`), 0),
      coalesce((SELECT `floor` FROM `seq_floors` WHERE `table_name` = 'subscriptions'), 0)
    ) + 1
  WHERE `feed_id` = NEW.`id` AND `deleted_at` IS NULL;

  UPDATE `feeds` SET `url` = '', `site_url` = NULL, `title` = NULL, `icon_url` = NULL,
    `icon_checked_at` = NULL, `discord_cursor` = '0', `last_error` = NULL, `last_error_code` = NULL,
    `error_count` = 0, `failure_started_at` = NULL, `fetch_stalled` = 0, `relocation_candidate` = NULL
  WHERE `id` = NEW.`id`;

  DELETE FROM `articles` WHERE `feed_id` = NEW.`id`;
END;

CREATE TRIGGER `discord_retry_detach` AFTER UPDATE OF `discord_connection_id` ON `feeds`
WHEN NEW.`discord_connection_id` IS NULL AND NEW.`discord_retry_at` IS NOT NULL
BEGIN
  UPDATE `feeds` SET `discord_retry_at` = NULL WHERE `id` = NEW.`id`;
END;

CREATE TRIGGER `discord_subscription_owner` BEFORE INSERT ON `subscriptions`
WHEN EXISTS (
  SELECT 1 FROM `feeds` LEFT JOIN `discord_connections`
    ON `discord_connections`.`id` = `feeds`.`discord_connection_id`
  WHERE `feeds`.`id` = NEW.`feed_id` AND `feeds`.`discord_cursor` IS NOT NULL
    AND (`discord_connections`.`user_id` IS NULL OR `discord_connections`.`user_id` <> NEW.`user_id`)
)
BEGIN
  SELECT RAISE(ABORT, 'discord subscription owner mismatch');
END;

CREATE TRIGGER `feeds_feed_storage_usage` AFTER INSERT ON `feeds`
BEGIN
  INSERT INTO feed_storage_usage (feed_id) VALUES (NEW.id) ON CONFLICT (feed_id) DO NOTHING;
END;

CREATE TRIGGER feeds_release_delivery AFTER UPDATE OF delivered_until ON feeds
WHEN NEW.delivered_until IS NOT NULL
BEGIN
  UPDATE articles SET reserved_inbox_bytes = 0
  WHERE feed_id = NEW.id AND reserved_inbox_bytes > 0 AND created_at <= NEW.delivered_until + 1
    AND NOT EXISTS (
      SELECT 1 FROM subscriptions s WHERE s.feed_id = NEW.id AND s.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM user_articles u
          WHERE u.article_id = articles.id AND u.user_id = s.user_id)
    );
END;

CREATE TRIGGER `feeds_touch_subscriptions` AFTER UPDATE OF `title`, `site_url`, `icon_url`, `fetch_stalled`, `error_count`, `last_error_code`, `relocation_candidate` ON `feeds`
WHEN OLD.`title` IS NOT NEW.`title` OR OLD.`site_url` IS NOT NEW.`site_url`
  OR OLD.`icon_url` IS NOT NEW.`icon_url`
  OR OLD.`fetch_stalled` IS NOT NEW.`fetch_stalled`
  OR (OLD.`fetch_stalled` = 0 AND NEW.`fetch_stalled` = 0
    AND (OLD.`error_count` > 0) IS NOT (NEW.`error_count` > 0))
  OR OLD.`last_error_code` IS NOT NEW.`last_error_code`
  OR OLD.`relocation_candidate` IS NOT NEW.`relocation_candidate`
BEGIN
  UPDATE `subscriptions`
  SET `seq` = (SELECT max(
    coalesce((SELECT max(`seq`) FROM `subscriptions`), 0),
    coalesce((SELECT `floor` FROM `seq_floors` WHERE `table_name` = 'subscriptions'), 0)
  ) + 1)
  WHERE `feed_id` = NEW.`id` AND `deleted_at` IS NULL;
END;

CREATE TRIGGER `folders_seq_floor` AFTER DELETE ON `folders` BEGIN
  INSERT INTO `seq_floors` (`table_name`, `floor`) VALUES ('folders', OLD.`seq`)
    ON CONFLICT (`table_name`) DO UPDATE SET `floor` = max(`floor`, excluded.`floor`);
END;

CREATE TRIGGER `page_article_queue_feed_storage_admission` BEFORE INSERT ON `page_article_queue`
WHEN (SELECT u.bytes + ((256 + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0)) + (CASE WHEN EXISTS (SELECT 1 FROM feeds WHERE id = NEW.feed_id AND sitemap_prefixes IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM sitemap_seen WHERE feed_id = NEW.feed_id AND guid = NEW.guid)
    THEN (128 + coalesce(length(cast(NEW.guid as blob)), 0)) ELSE 0 END) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = NEW.feed_id AND p.feed_article_bytes > 0)) > s.feed_limit_bytes FROM feed_storage_usage u, storage_usage s
    WHERE u.feed_id = NEW.feed_id AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `page_article_queue_feed_storage_delete` AFTER DELETE ON `page_article_queue`
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-(256 + coalesce(length(cast(OLD.url as blob)), 0) + coalesce(length(cast(OLD.guid as blob)), 0) + coalesce(length(cast(OLD.title as blob)), 0))) WHERE feed_id = OLD.feed_id;
END;

CREATE TRIGGER `page_article_queue_feed_storage_insert` AFTER INSERT ON `page_article_queue`
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((256 + coalesce(length(cast(NEW.url as blob)), 0) + coalesce(length(cast(NEW.guid as blob)), 0) + coalesce(length(cast(NEW.title as blob)), 0))) WHERE feed_id = NEW.feed_id;
END;

CREATE TRIGGER `page_article_queue_sitemap_seen` AFTER INSERT ON `page_article_queue`
WHEN EXISTS (SELECT 1 FROM `feeds` WHERE `id` = NEW.`feed_id` AND `sitemap_prefixes` IS NOT NULL)
BEGIN
  INSERT INTO `sitemap_seen` (`feed_id`, `guid`)
  SELECT NEW.`feed_id`, NEW.`guid`
  WHERE NOT EXISTS (
    SELECT 1 FROM `sitemap_seen` WHERE `feed_id` = NEW.`feed_id` AND `guid` = NEW.`guid`
  );
END;

CREATE TRIGGER `page_article_queue_storage_admission` BEFORE INSERT ON `page_article_queue`
WHEN (SELECT `bytes` + (256 + coalesce(length(cast(NEW.`url` as blob)), 0) + coalesce(length(cast(NEW.`guid` as blob)), 0) + coalesce(length(cast(NEW.`title` as blob)), 0)) > `limit_bytes` FROM `storage_usage` WHERE `id` = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `page_article_queue_storage_delete` AFTER DELETE ON `page_article_queue` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` - (256 + coalesce(length(cast(OLD.`url` as blob)), 0) + coalesce(length(cast(OLD.`guid` as blob)), 0) + coalesce(length(cast(OLD.`title` as blob)), 0)) WHERE `id` = 1;
END;

CREATE TRIGGER `page_article_queue_storage_insert` AFTER INSERT ON `page_article_queue` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` + (256 + coalesce(length(cast(NEW.`url` as blob)), 0) + coalesce(length(cast(NEW.`guid` as blob)), 0) + coalesce(length(cast(NEW.`title` as blob)), 0)) WHERE `id` = 1;
END;

CREATE TRIGGER `page_contents_feed_storage_admission` BEFORE INSERT ON `page_contents`
WHEN NOT EXISTS (SELECT 1 FROM page_contents WHERE article_id = NEW.article_id)
  AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + ((256 + coalesce(length(cast(NEW.html as blob)), 0)) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id) AND p.feed_article_bytes > 0)) > s.feed_limit_bytes FROM feed_storage_usage u, storage_usage s
    WHERE u.feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id) AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `page_contents_feed_storage_delete` AFTER DELETE ON `page_contents`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-(256 + coalesce(length(cast(OLD.html as blob)), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = OLD.article_id);
END;

CREATE TRIGGER `page_contents_feed_storage_insert` AFTER INSERT ON `page_contents`
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((256 + coalesce(length(cast(NEW.html as blob)), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;

CREATE TRIGGER `page_contents_feed_storage_update` AFTER UPDATE ON `page_contents`
WHEN (256 + coalesce(length(cast(NEW.html as blob)), 0)) != (256 + coalesce(length(cast(OLD.html as blob)), 0)) AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((256 + coalesce(length(cast(NEW.html as blob)), 0)) - (256 + coalesce(length(cast(OLD.html as blob)), 0))) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;

CREATE TRIGGER `page_contents_feed_storage_update_admission` BEFORE UPDATE ON `page_contents`
WHEN (256 + coalesce(length(cast(NEW.html as blob)), 0)) > (256 + coalesce(length(cast(OLD.html as blob)), 0)) AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
  AND (SELECT u.bytes + ((256 + coalesce(length(cast(NEW.html as blob)), 0)) - (256 + coalesce(length(cast(OLD.html as blob)), 0)) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id) AND p.feed_article_bytes > 0)) > s.feed_limit_bytes FROM feed_storage_usage u, storage_usage s
    WHERE u.feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id) AND s.id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER page_contents_storage_admission BEFORE INSERT ON page_contents
WHEN NOT EXISTS (SELECT 1 FROM page_contents WHERE article_id = NEW.article_id)
  AND (SELECT bytes + (256 + coalesce(length(cast(NEW.html as blob)), 0)) > limit_bytes FROM storage_usage WHERE id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER page_contents_storage_delete AFTER DELETE ON page_contents BEGIN
  UPDATE storage_usage SET bytes = bytes + (-(256 + coalesce(length(cast(OLD.html as blob)), 0))) WHERE id = 1;
END;

CREATE TRIGGER page_contents_storage_insert AFTER INSERT ON page_contents BEGIN
  UPDATE storage_usage SET bytes = bytes + (256 + coalesce(length(cast(NEW.html as blob)), 0)) WHERE id = 1;
END;

CREATE TRIGGER page_contents_storage_update AFTER UPDATE ON page_contents
WHEN ((256 + coalesce(length(cast(NEW.html as blob)), 0)) - (256 + coalesce(length(cast(OLD.html as blob)), 0))) != 0 BEGIN
  UPDATE storage_usage SET bytes = bytes + ((256 + coalesce(length(cast(NEW.html as blob)), 0)) - (256 + coalesce(length(cast(OLD.html as blob)), 0))) WHERE id = 1;
END;

CREATE TRIGGER page_contents_storage_update_admission BEFORE UPDATE ON page_contents
WHEN (SELECT bytes + coalesce(length(cast(NEW.html as blob)), 0) - coalesce(length(cast(OLD.html as blob)), 0) > limit_bytes FROM storage_usage WHERE id = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `saved_pages_seq_floor` AFTER DELETE ON `saved_pages` BEGIN
  INSERT INTO `seq_floors` (`table_name`, `floor`) VALUES ('saved_pages', OLD.`seq`)
    ON CONFLICT (`table_name`) DO UPDATE SET `floor` = max(`floor`, excluded.`floor`);
  INSERT INTO `saved_page_horizons` (`user_id`, `seq`)
    SELECT OLD.`user_id`, OLD.`seq`
    WHERE OLD.`deleted_at` IS NOT NULL
      AND EXISTS (SELECT 1 FROM `users` WHERE `id` = OLD.`user_id`)
    ON CONFLICT (`user_id`) DO UPDATE SET `seq` = max(`seq`, excluded.`seq`);
END;

CREATE TRIGGER `sitemap_seen_feed_storage_admission` BEFORE INSERT ON `sitemap_seen`
WHEN (SELECT u.bytes + ((128 + coalesce(length(cast(NEW.guid as blob)), 0)) + (SELECT coalesce(sum(p.feed_article_bytes), 0)
      FROM content_sizes p WHERE p.feed_id = NEW.feed_id AND p.feed_article_bytes > 0)) > s.feed_limit_bytes FROM feed_storage_usage u, storage_usage s
    WHERE u.feed_id = NEW.feed_id AND s.id = 1)
  AND NOT EXISTS (SELECT 1 FROM page_article_queue WHERE feed_id = NEW.feed_id AND guid = NEW.guid)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `sitemap_seen_feed_storage_delete` AFTER DELETE ON `sitemap_seen`
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-(128 + coalesce(length(cast(OLD.guid as blob)), 0))) WHERE feed_id = OLD.feed_id;
END;

CREATE TRIGGER `sitemap_seen_feed_storage_insert` AFTER INSERT ON `sitemap_seen`
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + ((128 + coalesce(length(cast(NEW.guid as blob)), 0))) WHERE feed_id = NEW.feed_id;
END;

CREATE TRIGGER `sitemap_seen_storage_admission` BEFORE INSERT ON `sitemap_seen`
WHEN (SELECT `bytes` + (128 + coalesce(length(cast(NEW.`guid` as blob)), 0)) > `limit_bytes` FROM `storage_usage` WHERE `id` = 1)
  AND NOT EXISTS (
    SELECT 1 FROM `page_article_queue` WHERE `feed_id` = NEW.`feed_id` AND `guid` = NEW.`guid`
  )
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `sitemap_seen_storage_delete` AFTER DELETE ON `sitemap_seen` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` - (128 + coalesce(length(cast(OLD.`guid` as blob)), 0)) WHERE `id` = 1;
END;

CREATE TRIGGER `sitemap_seen_storage_insert` AFTER INSERT ON `sitemap_seen` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` + (128 + coalesce(length(cast(NEW.`guid` as blob)), 0)) WHERE `id` = 1;
END;

CREATE TRIGGER `subscriptions_end_bells` AFTER UPDATE OF `deleted_at` ON `subscriptions`
WHEN OLD.`deleted_at` IS NULL AND NEW.`deleted_at` IS NOT NULL
BEGIN
  UPDATE `bells` SET
    `deleted_at` = NEW.`deleted_at`,
    `seq` = (SELECT max(
      coalesce((SELECT max(`seq`) FROM `bells`), 0),
      coalesce((SELECT `floor` FROM `seq_floors` WHERE `table_name` = 'bells'), 0)
    ) + 1)
  WHERE `subscription_id` = NEW.`id` AND `deleted_at` IS NULL;
END;

CREATE TRIGGER `subscriptions_judging_auto_tagging` AFTER UPDATE OF `auto_tagging`, `deleted_at` ON `subscriptions`
WHEN (
  (NEW.`deleted_at` IS NULL AND OLD.`deleted_at` IS NULL AND OLD.`auto_tagging` IS NOT NEW.`auto_tagging`)
  OR (OLD.`deleted_at` IS NULL AND NEW.`deleted_at` IS NOT NULL AND OLD.`auto_tagging` = 0)
)
AND EXISTS (SELECT 1 FROM `tags` t WHERE t.`user_id` = NEW.`user_id` AND t.`deleted_at` IS NULL)
BEGIN
  INSERT INTO `tag_judging` (`user_id`, `revision`, `revised_at`, `cursor_created_at`, `cursor_article_id`, `finished`, `cursor_moved_at`)
    VALUES (NEW.`user_id`, 1, cast(unixepoch('subsec') * 1000 as integer), NULL, NULL, 0, cast(unixepoch('subsec') * 1000 as integer))
    ON CONFLICT (`user_id`) DO UPDATE SET
      `revision` = `revision` + 1, `revised_at` = excluded.`revised_at`,
      `cursor_created_at` = NULL, `cursor_article_id` = NULL, `finished` = 0,
      `cursor_moved_at` = excluded.`cursor_moved_at`;
END;

CREATE TRIGGER `subscriptions_seq_floor` AFTER DELETE ON `subscriptions` BEGIN
  INSERT INTO `seq_floors` (`table_name`, `floor`) VALUES ('subscriptions', OLD.`seq`)
    ON CONFLICT (`table_name`) DO UPDATE SET `floor` = max(`floor`, excluded.`floor`);
END;

CREATE TRIGGER `tag_similarities_storage_admission` BEFORE INSERT ON `tag_similarities`
WHEN (SELECT `bytes` + 256 > `limit_bytes` FROM `storage_usage` WHERE `id` = 1)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER `tag_similarities_storage_delete` AFTER DELETE ON `tag_similarities` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` - 256 WHERE `id` = 1;
END;

CREATE TRIGGER `tag_similarities_storage_insert` AFTER INSERT ON `tag_similarities` BEGIN
  UPDATE `storage_usage` SET `bytes` = `bytes` + 256 WHERE `id` = 1;
END;

CREATE TRIGGER `tags_end_article_tags` AFTER UPDATE OF `deleted_at` ON `tags`
WHEN OLD.`deleted_at` IS NULL AND NEW.`deleted_at` IS NOT NULL
BEGIN
  UPDATE `article_tags` SET
    `deleted_at` = NEW.`deleted_at`,
    `seq` = (SELECT max(
      coalesce((SELECT max(`seq`) FROM `article_tags`), 0),
      coalesce((SELECT `floor` FROM `seq_floors` WHERE `table_name` = 'article_tags'), 0)
    ) + 1)
  WHERE `tag_id` = NEW.`id` AND `deleted_at` IS NULL;
END;

CREATE TRIGGER `tags_end_similarities` AFTER UPDATE OF `deleted_at` ON `tags`
WHEN OLD.`deleted_at` IS NULL AND NEW.`deleted_at` IS NOT NULL
BEGIN
  DELETE FROM `tag_similarities` WHERE `tag_id` = NEW.`id`;
END;

CREATE TRIGGER `tags_judging_clear_vector` AFTER UPDATE OF `deleted_at` ON `tags`
WHEN OLD.`deleted_at` IS NULL AND NEW.`deleted_at` IS NOT NULL
BEGIN
  UPDATE `tags` SET `name_embedding_input` = NULL, `name_embedding` = NULL, `vector` = NULL
  WHERE `id` = NEW.`id`;
END;

CREATE TRIGGER `tags_judging_insert` AFTER INSERT ON `tags`
WHEN NEW.`deleted_at` IS NULL
BEGIN
  INSERT INTO `tag_judging` (`user_id`, `revision`, `revised_at`, `cursor_created_at`, `cursor_article_id`, `finished`, `cursor_moved_at`)
    VALUES (NEW.`user_id`, 1, cast(unixepoch('subsec') * 1000 as integer), NULL, NULL, 0, cast(unixepoch('subsec') * 1000 as integer))
    ON CONFLICT (`user_id`) DO UPDATE SET
      `revision` = `revision` + 1, `revised_at` = excluded.`revised_at`,
      `cursor_created_at` = NULL, `cursor_article_id` = NULL, `finished` = 0,
      `cursor_moved_at` = excluded.`cursor_moved_at`;
END;

CREATE TRIGGER `tags_judging_update` AFTER UPDATE OF `name`, `description`, `deleted_at` ON `tags`
WHEN OLD.`deleted_at` IS NULL AND (
  NEW.`deleted_at` IS NOT NULL OR OLD.`name` IS NOT NEW.`name` OR OLD.`description` IS NOT NEW.`description`
)
BEGIN
  INSERT INTO `tag_judging` (`user_id`, `revision`, `revised_at`, `cursor_created_at`, `cursor_article_id`, `finished`, `cursor_moved_at`)
    VALUES (NEW.`user_id`, 1, cast(unixepoch('subsec') * 1000 as integer), NULL, NULL, 0, cast(unixepoch('subsec') * 1000 as integer))
    ON CONFLICT (`user_id`) DO UPDATE SET
      `revision` = `revision` + 1, `revised_at` = excluded.`revised_at`,
      `cursor_created_at` = NULL, `cursor_article_id` = NULL, `finished` = 0,
      `cursor_moved_at` = excluded.`cursor_moved_at`;
END;

CREATE TRIGGER `tags_seq_floor` AFTER DELETE ON `tags` BEGIN
  INSERT INTO `seq_floors` (`table_name`, `floor`) VALUES ('tags', OLD.`seq`)
    ON CONFLICT (`table_name`) DO UPDATE SET `floor` = max(`floor`, excluded.`floor`);
  INSERT INTO `tag_horizons` (`user_id`, `seq`)
    SELECT OLD.`user_id`, OLD.`seq`
    WHERE OLD.`deleted_at` IS NOT NULL
      AND EXISTS (SELECT 1 FROM `users` WHERE `id` = OLD.`user_id`)
    ON CONFLICT (`user_id`) DO UPDATE SET `seq` = max(`seq`, excluded.`seq`);
END;

CREATE TRIGGER user_article_removals_storage_delete AFTER DELETE ON user_article_removals BEGIN
  UPDATE storage_usage SET bytes = bytes + (-(256)) WHERE id = 1;
END;

CREATE TRIGGER user_article_removals_storage_insert AFTER INSERT ON user_article_removals BEGIN
  UPDATE storage_usage SET bytes = bytes + (256) WHERE id = 1;
END;

CREATE TRIGGER user_article_removals_storage_update AFTER UPDATE ON user_article_removals
WHEN ((256) - (256)) != 0 BEGIN
  UPDATE storage_usage SET bytes = bytes + ((256) - (256)) WHERE id = 1;
END;

CREATE TRIGGER `user_articles_end_article_tags` AFTER DELETE ON `user_articles` BEGIN
  UPDATE `article_tags` SET
    `deleted_at` = cast(unixepoch('subsec') * 1000 as integer),
    `seq` = (SELECT max(
      coalesce((SELECT max(`seq`) FROM `article_tags`), 0),
      coalesce((SELECT `floor` FROM `seq_floors` WHERE `table_name` = 'article_tags'), 0)
    ) + 1)
  WHERE `user_id` = OLD.`user_id` AND `article_id` = OLD.`article_id` AND `deleted_at` IS NULL;
END;

CREATE TRIGGER `user_articles_end_similarities` AFTER DELETE ON `user_articles` BEGIN
  DELETE FROM `tag_similarities` WHERE `user_id` = OLD.`user_id` AND `article_id` = OLD.`article_id`;
END;

CREATE TRIGGER `user_articles_feed_storage_star` AFTER UPDATE OF `starred_at` ON `user_articles`
WHEN OLD.starred_at IS NULL AND NEW.starred_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND user_id != NEW.user_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-coalesce((SELECT attached_bytes + content_bytes FROM article_feed_storage WHERE article_id = NEW.article_id), 0)) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;

CREATE TRIGGER `user_articles_feed_storage_star_delete` AFTER DELETE ON `user_articles`
WHEN OLD.starred_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = OLD.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (coalesce((SELECT attached_bytes + content_bytes FROM article_feed_storage WHERE article_id = OLD.article_id), 0)) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = OLD.article_id);
END;

CREATE TRIGGER `user_articles_feed_storage_star_insert` AFTER INSERT ON `user_articles`
WHEN NEW.starred_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND user_id != NEW.user_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (-coalesce((SELECT attached_bytes + content_bytes FROM article_feed_storage WHERE article_id = NEW.article_id), 0)) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;

CREATE TRIGGER `user_articles_feed_storage_unstar` AFTER UPDATE OF `starred_at` ON `user_articles`
WHEN OLD.starred_at IS NOT NULL AND NEW.starred_at IS NULL AND NOT EXISTS (SELECT 1 FROM user_articles WHERE article_id = NEW.article_id AND starred_at IS NOT NULL)
BEGIN
  UPDATE feed_storage_usage SET bytes = bytes + (coalesce((SELECT attached_bytes + content_bytes FROM article_feed_storage WHERE article_id = NEW.article_id), 0)) WHERE feed_id = (SELECT feed_id FROM articles WHERE id = NEW.article_id);
END;

CREATE TRIGGER `user_articles_judge_queue_delete` AFTER DELETE ON `user_articles` BEGIN
  DELETE FROM `tag_judge_queue` WHERE `user_id` = OLD.`user_id` AND `article_id` = OLD.`article_id`;
END;

CREATE TRIGGER `user_articles_judge_queue_insert` AFTER INSERT ON `user_articles`
WHEN EXISTS (SELECT 1 FROM `tags` t WHERE t.`user_id` = NEW.`user_id` AND t.`deleted_at` IS NULL)
  AND EXISTS (
    SELECT 1 FROM `article_analyses` x JOIN `tag_judging_revisions` r ON r.`id` = 1
    WHERE x.`article_id` = NEW.`article_id` AND x.`embedding_revision` = r.`embedding_revision`
      AND x.`embedding` IS NOT NULL
  )
BEGIN
  DELETE FROM `tag_judge_queue` WHERE `user_id` = NEW.`user_id` AND `article_id` = NEW.`article_id`;
  INSERT INTO `tag_judge_queue` (`user_id`, `article_id`) VALUES (NEW.`user_id`, NEW.`article_id`);
END;

CREATE TRIGGER `user_articles_removed` AFTER DELETE ON `user_articles` BEGIN
  INSERT INTO `seq_floors` (`table_name`, `floor`)
  VALUES ('user_articles', max(
    coalesce((SELECT max(`seq`) FROM `user_articles`), 0),
    coalesce((SELECT `floor` FROM `seq_floors` WHERE `table_name` = 'user_articles'), 0),
    OLD.`seq`
  ) + 1)
  ON CONFLICT (`table_name`) DO UPDATE SET `floor` = max(`floor`, excluded.`floor`);

  INSERT INTO `user_article_removals` (`user_id`, `article_id`, `seq`, `removed_at`)
  SELECT
    OLD.`user_id`,
    OLD.`article_id`,
    (SELECT `floor` FROM `seq_floors` WHERE `table_name` = 'user_articles'),
    cast(unixepoch('subsec') * 1000 as integer)
  WHERE EXISTS (SELECT 1 FROM `users` WHERE `id` = OLD.`user_id`)
  ON CONFLICT (`user_id`, `article_id`) DO UPDATE
    SET `seq` = excluded.`seq`, `removed_at` = excluded.`removed_at`;
END;

CREATE TRIGGER user_articles_storage_admission BEFORE INSERT ON user_articles
WHEN NOT EXISTS (SELECT 1 FROM user_articles WHERE user_id = NEW.user_id AND article_id = NEW.article_id)
BEGIN
  UPDATE articles SET reserved_inbox_bytes = reserved_inbox_bytes - 512
    WHERE id = NEW.article_id AND reserved_inbox_bytes >= 512;
  SELECT CASE WHEN (SELECT bytes + 512 > limit_bytes FROM storage_usage WHERE id = 1)
    THEN RAISE(ABORT, 'SENDO_STORAGE_LIMIT') END;
END;

CREATE TRIGGER user_articles_storage_delete AFTER DELETE ON user_articles BEGIN
  UPDATE storage_usage SET bytes = bytes + (-(512)) WHERE id = 1;
END;

CREATE TRIGGER user_articles_storage_insert AFTER INSERT ON user_articles BEGIN
  UPDATE storage_usage SET bytes = bytes + (512) WHERE id = 1;
END;

CREATE TRIGGER user_articles_storage_update AFTER UPDATE ON user_articles
WHEN ((512) - (512)) != 0 BEGIN
  UPDATE storage_usage SET bytes = bytes + ((512) - (512)) WHERE id = 1;
END;

CREATE TRIGGER users_create_default_workspace AFTER INSERT ON users BEGIN
  INSERT INTO workspaces (id, user_id, name, created_at, is_default, seq)
  VALUES (lower(hex(randomblob(16))), NEW.id, 'default', NEW.created_at, 1, (SELECT max(
    coalesce((SELECT max(seq) FROM workspaces), 0),
    coalesce((SELECT floor FROM seq_floors WHERE table_name = 'workspaces'), 0)
  ) + 1));
END;

CREATE TRIGGER workspaces_seq_floor AFTER DELETE ON workspaces BEGIN
  INSERT INTO seq_floors (table_name, floor) VALUES ('workspaces', OLD.seq)
    ON CONFLICT (table_name) DO UPDATE SET floor = max(floor, excluded.floor);
END;

CREATE TRIGGER workspaces_switch_default BEFORE UPDATE OF is_default ON workspaces
WHEN OLD.is_default = 0 AND NEW.is_default = 1 AND NEW.deleted_at IS NULL
BEGIN
  UPDATE workspaces
  SET is_default = 0, seq = NEW.seq
  WHERE user_id = NEW.user_id AND is_default = 1 AND deleted_at IS NULL;
END;

CREATE VIEW `article_feed_storage` AS
SELECT a.id AS article_id, a.feed_id AS feed_id,
  (2048 + coalesce(length(cast(a.id as blob)), 0) + coalesce(length(cast(a.feed_id as blob)), 0) + coalesce(length(cast(a.guid as blob)), 0) + coalesce(length(cast(a.url as blob)), 0) + coalesce(length(cast(a.title as blob)), 0) + coalesce(length(cast(a.summary as blob)), 0) + coalesce(length(cast(a.author as blob)), 0) + coalesce(length(cast(a.thumbnail_url as blob)), 0) + coalesce(length(cast(a.content_key as blob)), 0))
  + coalesce((SELECT (256 + coalesce(length(cast(p.html as blob)), 0)) FROM page_contents p WHERE p.article_id = a.id), 0)
  + (SELECT count(*) * 512 FROM article_languages l WHERE l.article_id = a.id)
  + coalesce((SELECT sum(coalesce(d.bytes, 0)) FROM article_search_documents d WHERE d.article_id = a.id), 0)
  + coalesce((SELECT (256 + coalesce(length(n.embedding), 0)) FROM article_analyses n WHERE n.article_id = a.id), 0)
  + coalesce((SELECT sum((128 + coalesce(length(cast(c.key as blob)), 0) + coalesce(length(cast(c.surface as blob)), 0))) FROM article_candidates c WHERE c.article_id = a.id), 0)
  + coalesce((SELECT sum((128 + coalesce(length(cast(g.name as blob)), 0))) FROM article_categories g WHERE g.article_id = a.id), 0)
  AS attached_bytes,
  coalesce((SELECT sum((256 + coalesce(s.bytes, 0))) FROM content_sizes s WHERE s.article_id = a.id), 0) AS content_bytes
FROM articles a;
