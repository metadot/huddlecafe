CREATE TABLE `conversation_aliases` (
	`old_id` text PRIMARY KEY NOT NULL,
	`conversation_id` text NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `conversation_aliases_target` ON `conversation_aliases` (`conversation_id`);--> statement-breakpoint
-- Preserve old URLs before merging reversed/duplicate DM pairs. The outer
-- migration runner holds one write transaction with foreign keys disabled.
WITH pairs AS (
  SELECT id, min(participant1_id, participant2_id) AS p1,
    max(participant1_id, participant2_id) AS p2 FROM conversations
), survivors AS (
  SELECT p1, p2, min(id) AS id FROM pairs GROUP BY p1, p2
)
INSERT INTO conversation_aliases (old_id, conversation_id)
SELECT pairs.id, survivors.id FROM pairs JOIN survivors USING (p1, p2)
WHERE pairs.id <> survivors.id;
--> statement-breakpoint
UPDATE messages SET conversation_id = (
  SELECT conversation_id FROM conversation_aliases WHERE old_id = messages.conversation_id
) WHERE conversation_id IN (SELECT old_id FROM conversation_aliases);
--> statement-breakpoint
DELETE FROM conversations WHERE id IN (SELECT old_id FROM conversation_aliases);
--> statement-breakpoint
CREATE TABLE `message_send_keys` (
	`sender_id` text NOT NULL,
	`client_send_id` text NOT NULL,
	`dm_message_id` text,
	`office_message_id` text,
	PRIMARY KEY(`sender_id`, `client_send_id`),
	FOREIGN KEY (`sender_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`dm_message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`office_message_id`) REFERENCES `office_messages`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "message_send_keys_one_message" CHECK((dm_message_id IS NOT NULL) <> (office_message_id IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX `message_send_keys_dm` ON `message_send_keys` (`dm_message_id`);--> statement-breakpoint
CREATE INDEX `message_send_keys_office` ON `message_send_keys` (`office_message_id`);--> statement-breakpoint
CREATE TABLE `office_message_reads` (
	`user_id` text NOT NULL,
	`message_id` text NOT NULL,
	`read_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `message_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`message_id`) REFERENCES `office_messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `office_message_reads_message` ON `office_message_reads` (`message_id`);--> statement-breakpoint
CREATE TABLE `office_messages` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`office_id` text NOT NULL,
	`sender_id` text NOT NULL,
	`content` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`office_id`) REFERENCES `offices`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`sender_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `office_messages_id_unique` ON `office_messages` (`id`);--> statement-breakpoint
CREATE INDEX `office_messages_office_delivery` ON `office_messages` (`office_id`,`sequence`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_messages` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`sender_id` text NOT NULL,
	`content` text NOT NULL,
	`read_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`sender_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- Allocate private delivery sequences deterministically; retain public IDs,
-- original timestamps, content and read state.
INSERT INTO `__new_messages`("id", "conversation_id", "sender_id", "content", "read_at", "created_at")
SELECT "id", "conversation_id", "sender_id", "content", "read_at", "created_at"
FROM `messages` ORDER BY created_at, id;--> statement-breakpoint
DROP TABLE `messages`;--> statement-breakpoint
ALTER TABLE `__new_messages` RENAME TO `messages`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `messages_id_unique` ON `messages` (`id`);--> statement-breakpoint
CREATE INDEX `messages_conversation_delivery` ON `messages` (`conversation_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `messages_incoming_unread` ON `messages` (`conversation_id`,`sender_id`) WHERE read_at IS NULL;--> statement-breakpoint
CREATE TABLE `__new_conversations` (
	`id` text PRIMARY KEY NOT NULL,
	`participant1_id` text NOT NULL,
	`participant2_id` text NOT NULL,
	`last_message_at` integer,
	`last_message_sequence` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`participant1_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`participant2_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "conversations_canonical_order" CHECK(participant1_id <= participant2_id)
);
--> statement-breakpoint
INSERT INTO `__new_conversations`("id", "participant1_id", "participant2_id", "last_message_at", "last_message_sequence", "created_at")
SELECT id, min(participant1_id, participant2_id), max(participant1_id, participant2_id),
  (SELECT max(created_at) FROM messages WHERE conversation_id = conversations.id),
  (SELECT max(sequence) FROM messages WHERE conversation_id = conversations.id), created_at
FROM conversations;--> statement-breakpoint
DROP TABLE `conversations`;--> statement-breakpoint
ALTER TABLE `__new_conversations` RENAME TO `conversations`;--> statement-breakpoint
CREATE UNIQUE INDEX `conversations_pair_unique` ON `conversations` (`participant1_id`,`participant2_id`);--> statement-breakpoint
CREATE INDEX `conversations_participant1_recent` ON `conversations` (`participant1_id`,`last_message_sequence`,`id`);--> statement-breakpoint
CREATE INDEX `conversations_participant2_recent` ON `conversations` (`participant2_id`,`last_message_sequence`,`id`);