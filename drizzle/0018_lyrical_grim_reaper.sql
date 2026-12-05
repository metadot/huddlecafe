PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_conversations` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text REFERENCES `workspaces`(`id`) ON DELETE CASCADE,
	`participant1_id` text NOT NULL,
	`participant2_id` text NOT NULL,
	`last_message_at` integer,
	`last_message_sequence` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`participant1_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`participant2_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT `conversations_canonical_order` CHECK(`participant1_id` <= `participant2_id`)
);
--> statement-breakpoint
INSERT INTO `__new_conversations`(`id`, `workspace_id`, `participant1_id`, `participant2_id`, `last_message_at`, `last_message_sequence`, `created_at`) SELECT `id`, `workspace_id`, `participant1_id`, `participant2_id`, `last_message_at`, `last_message_sequence`, `created_at` FROM `conversations`;--> statement-breakpoint
DROP TABLE `conversations`;--> statement-breakpoint
ALTER TABLE `__new_conversations` RENAME TO `conversations`;--> statement-breakpoint
CREATE UNIQUE INDEX `conversations_pair_unique` ON `conversations` (`workspace_id`,`participant1_id`,`participant2_id`);--> statement-breakpoint
CREATE INDEX `conversations_participant1_recent` ON `conversations` (`participant1_id`,`last_message_sequence`,`id`);--> statement-breakpoint
CREATE INDEX `conversations_participant2_recent` ON `conversations` (`participant2_id`,`last_message_sequence`,`id`);--> statement-breakpoint
PRAGMA foreign_keys=ON;
