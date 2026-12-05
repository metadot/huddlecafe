CREATE TABLE `workspace_history_batches` (
	`id` text PRIMARY KEY NOT NULL,
	`started_at_ms` integer NOT NULL,
	`before_commit_at_ms` integer,
	`observed_commit_at_ms` integer,
	`clock_valid` integer DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE `workspace_history_creators` (
	`creator_id` text PRIMARY KEY NOT NULL,
	`complete` integer NOT NULL,
	`first_workspace_id` text
);
--> statement-breakpoint
CREATE TABLE `workspace_history_events` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`event_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`created_by` text,
	`created_at` integer,
	`kind` text NOT NULL,
	`active_member_count` integer NOT NULL,
	`recorded_at_ms` integer NOT NULL,
	`batch_id` text,
	CONSTRAINT "workspace_history_count" CHECK("workspace_history_events"."active_member_count" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_history_events_event_id_unique` ON `workspace_history_events` (`event_id`);--> statement-breakpoint
CREATE INDEX `workspace_history_workspace_sequence` ON `workspace_history_events` (`workspace_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `workspace_history_batch_sequence` ON `workspace_history_events` (`batch_id`,`sequence`);--> statement-breakpoint
CREATE TABLE `workspace_history_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`epoch` text NOT NULL,
	`started_at_ms` integer NOT NULL,
	`confirmed_at_ms` integer,
	CONSTRAINT "workspace_history_singleton" CHECK("workspace_history_state"."id" = 1)
);
