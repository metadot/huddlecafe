CREATE TABLE `digest_allowances` (
	`owner_id` text NOT NULL,
	`utc_day` text NOT NULL,
	`notification_id` text NOT NULL,
	PRIMARY KEY(`owner_id`, `utc_day`),
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `digest_allowances_day` ON `digest_allowances` (`utc_day`);--> statement-breakpoint
CREATE TABLE `digest_meta` (
	`id` integer PRIMARY KEY NOT NULL,
	`admitted_utc_day` text DEFAULT '1970-01-01' NOT NULL,
	CONSTRAINT "digest_meta_single_row" CHECK("digest_meta"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE `digest_notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`sealed_at` integer,
	`settled_at` integer,
	`next_eligible_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `digest_notifications_due` ON `digest_notifications` (`settled_at`,`next_eligible_at`);--> statement-breakpoint
CREATE INDEX `digest_notifications_owner` ON `digest_notifications` (`owner_id`);--> statement-breakpoint
CREATE TABLE `invite_receipts` (
	`sender_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`operation_id` text NOT NULL,
	`payload_hash` text NOT NULL,
	`result_json` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	PRIMARY KEY(`sender_id`, `workspace_id`, `operation_id`),
	FOREIGN KEY (`sender_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `invite_receipts_expiry` ON `invite_receipts` (`expires_at`);--> statement-breakpoint
CREATE TABLE `refusal_events` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`requester_id` text NOT NULL,
	`utc_day` text NOT NULL,
	`attempted_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`notification_id` text,
	`next_eligible_at` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`requester_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`notification_id`) REFERENCES `digest_notifications`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `refusal_events_once` ON `refusal_events` (`workspace_id`,`requester_id`,`utc_day`);--> statement-breakpoint
CREATE INDEX `refusal_events_ready` ON `refusal_events` (`notification_id`,`next_eligible_at`,`utc_day`);--> statement-breakpoint
CREATE INDEX `refusal_events_expiry` ON `refusal_events` (`expires_at`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_mail_outbox` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`delivery_policy` text DEFAULT 'standard' NOT NULL,
	`digest_id` text,
	`to_address` text NOT NULL,
	`reply_to` text,
	`subject` text NOT NULL,
	`text_body` text NOT NULL,
	`html_body` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_attempt_at` integer,
	`sent_at` integer,
	`given_up_at` integer,
	`last_error` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`digest_id`) REFERENCES `digest_notifications`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "mail_outbox_delivery_policy" CHECK(("__new_mail_outbox"."delivery_policy" = 'standard' AND "__new_mail_outbox"."digest_id" IS NULL) OR ("__new_mail_outbox"."delivery_policy" = 'owner_refusals' AND "__new_mail_outbox"."kind" = 'notification' AND "__new_mail_outbox"."digest_id" IS NOT NULL)),
	CONSTRAINT "mail_outbox_kind" CHECK("__new_mail_outbox"."kind" IN ('signin', 'refusal', 'invite', 'notification'))
);
--> statement-breakpoint
INSERT INTO `__new_mail_outbox`("id", "kind", "delivery_policy", "digest_id", "to_address", "reply_to", "subject", "text_body", "html_body", "attempts", "last_attempt_at", "sent_at", "given_up_at", "last_error", "created_at") SELECT "id", "kind", 'standard', NULL, "to_address", "reply_to", "subject", "text_body", "html_body", "attempts", "last_attempt_at", "sent_at", "given_up_at", "last_error", "created_at" FROM `mail_outbox`;--> statement-breakpoint
DROP TABLE `mail_outbox`;--> statement-breakpoint
ALTER TABLE `__new_mail_outbox` RENAME TO `mail_outbox`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `mail_outbox_unsent` ON `mail_outbox` (`sent_at`,`created_at`);--> statement-breakpoint
CREATE INDEX `mail_outbox_kind_created` ON `mail_outbox` (`kind`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `mail_outbox_digest` ON `mail_outbox` (`digest_id`);--> statement-breakpoint
ALTER TABLE `user_notices` ADD `workspace_id` text REFERENCES workspaces(id) ON DELETE cascade;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `public_conversion_version` integer;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `first_team_pending` integer DEFAULT false NOT NULL;
--> statement-breakpoint
-- Record conversion before changing access. No table rebuild or membership write.
UPDATE workspaces SET public_conversion_version = 1, access_mode = 'invite_only' WHERE access_mode = 'public';
--> statement-breakpoint
INSERT INTO digest_meta(id, admitted_utc_day) VALUES (1, '1970-01-01');

--> statement-breakpoint
-- Every membership writer participates, including redemption and development seeds.
-- INSERT OR IGNORE replays do not fire this trigger. Leaving never resets the flag.
CREATE TRIGGER workspace_first_teammate AFTER INSERT ON workspace_members
WHEN NEW.user_id != (SELECT owner_id FROM workspaces WHERE id = NEW.workspace_id)
BEGIN
  UPDATE workspaces SET first_team_pending = 0 WHERE id = NEW.workspace_id AND first_team_pending = 1;
END;
