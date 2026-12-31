CREATE TABLE `meeting_recording_audio` (
	`recording_id` text PRIMARY KEY NOT NULL,
	`audio` blob NOT NULL,
	FOREIGN KEY (`recording_id`) REFERENCES `meeting_recordings`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `meeting_recording_participants` (
	`recording_id` text NOT NULL,
	`participant_sid` text NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	PRIMARY KEY(`recording_id`, `participant_sid`),
	FOREIGN KEY (`recording_id`) REFERENCES `meeting_recordings`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `meeting_recording_participants_user` ON `meeting_recording_participants` (`user_id`,`recording_id`);--> statement-breakpoint
CREATE TABLE `meeting_recordings` (
	`id` text PRIMARY KEY NOT NULL,
	`office_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`title` text NOT NULL,
	`room_sid` text NOT NULL,
	`starter_id` text,
	`state` text NOT NULL,
	`lease` text,
	`deadline` integer,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`duration_ms` integer,
	`transcript` text,
	`recap` text,
	FOREIGN KEY (`office_id`) REFERENCES `offices`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`starter_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `meeting_recordings_active` ON `meeting_recordings` ((1)) WHERE "meeting_recordings"."state" in ('queued', 'recording', 'stopping', 'processing');--> statement-breakpoint
CREATE INDEX `meeting_recordings_office` ON `meeting_recordings` (`office_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `meeting_recordings_workspace` ON `meeting_recordings` (`workspace_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `meeting_recordings_expiry` ON `meeting_recordings` (`expires_at`);