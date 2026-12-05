CREATE TABLE `knocks` (
	`id` text PRIMARY KEY NOT NULL,
	`office_id` text NOT NULL,
	`knocker_id` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	`responded_at` integer,
	FOREIGN KEY (`office_id`) REFERENCES `offices`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`knocker_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `knocks_office_status` ON `knocks` (`office_id`,`status`);--> statement-breakpoint
CREATE INDEX `knocks_knocker_office_created` ON `knocks` (`knocker_id`,`office_id`,`created_at`);