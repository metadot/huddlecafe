CREATE TABLE `chat_images` (
	`id` text PRIMARY KEY NOT NULL,
	`uploader_id` text NOT NULL,
	`mime` text NOT NULL,
	`size` integer NOT NULL,
	`width` integer NOT NULL,
	`height` integer NOT NULL,
	`dm_message_id` text,
	`office_message_id` text,
	`position` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`uploader_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`dm_message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`office_message_id`) REFERENCES `office_messages`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "chat_images_one_message" CHECK(dm_message_id IS NULL OR office_message_id IS NULL)
);
--> statement-breakpoint
CREATE INDEX `chat_images_dm` ON `chat_images` (`dm_message_id`);--> statement-breakpoint
CREATE INDEX `chat_images_office` ON `chat_images` (`office_message_id`);--> statement-breakpoint
CREATE INDEX `chat_images_uploader` ON `chat_images` (`uploader_id`,`created_at`);