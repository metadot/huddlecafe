CREATE TABLE `sign_in_code_failures` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`inbox` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `sign_in_code_failures_inbox_created` ON `sign_in_code_failures` (`inbox`,`created_at`);--> statement-breakpoint
ALTER TABLE `magic_links` ADD `code` text;--> statement-breakpoint
ALTER TABLE `magic_links` ADD `code_attempts` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `magic_links_email_created` ON `magic_links` (`email`,`created_at`);