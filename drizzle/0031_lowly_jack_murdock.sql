CREATE TABLE `digest_owner_schedule` (
	`owner_id` text PRIMARY KEY NOT NULL,
	`next_eligible_at` integer NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `digest_owner_schedule_due` ON `digest_owner_schedule` (`next_eligible_at`);