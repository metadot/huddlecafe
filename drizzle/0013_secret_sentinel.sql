ALTER TABLE `messages` ADD `edited_at` integer;--> statement-breakpoint
ALTER TABLE `messages` ADD `deleted_at` integer;--> statement-breakpoint
ALTER TABLE `messages` ADD `deleted_by` text REFERENCES users(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `messages` ADD `revision` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `messages_conversation_revision` ON `messages` (`conversation_id`,`revision`) WHERE revision > 0;--> statement-breakpoint
ALTER TABLE `office_messages` ADD `edited_at` integer;--> statement-breakpoint
ALTER TABLE `office_messages` ADD `deleted_at` integer;--> statement-breakpoint
ALTER TABLE `office_messages` ADD `deleted_by` text REFERENCES users(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `office_messages` ADD `revision` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `office_messages_office_revision` ON `office_messages` (`office_id`,`revision`) WHERE revision > 0;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `default_tenancy` text DEFAULT 'tenant' NOT NULL;