DROP INDEX `conversations_participant1_recent`;--> statement-breakpoint
DROP INDEX `conversations_participant2_recent`;--> statement-breakpoint
CREATE INDEX `conversations_participant1_recent` ON `conversations` (`participant1_id`,`last_message_sequence`,`id`,`workspace_id`);--> statement-breakpoint
CREATE INDEX `conversations_participant2_recent` ON `conversations` (`participant2_id`,`last_message_sequence`,`id`,`workspace_id`);