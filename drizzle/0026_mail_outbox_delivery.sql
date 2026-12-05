-- The outbox learns to deliver: a reply-to address (invites answer to the
-- inviter), when it last tried, when it gave up, and a CHECK on the kind of
-- mail. Nothing has written to mail_outbox before this, but any row is kept;
-- the new columns start empty.
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_mail_outbox` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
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
	CONSTRAINT "mail_outbox_kind" CHECK("__new_mail_outbox"."kind" IN ('signin', 'refusal', 'invite', 'notification'))
);
--> statement-breakpoint
INSERT INTO `__new_mail_outbox`("id", "kind", "to_address", "reply_to", "subject", "text_body", "html_body", "attempts", "last_attempt_at", "sent_at", "given_up_at", "last_error", "created_at") SELECT "id", "kind", "to_address", NULL, "subject", "text_body", "html_body", "attempts", NULL, "sent_at", NULL, "last_error", "created_at" FROM `mail_outbox`;--> statement-breakpoint
DROP TABLE `mail_outbox`;--> statement-breakpoint
ALTER TABLE `__new_mail_outbox` RENAME TO `mail_outbox`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `mail_outbox_unsent` ON `mail_outbox` (`sent_at`,`created_at`);