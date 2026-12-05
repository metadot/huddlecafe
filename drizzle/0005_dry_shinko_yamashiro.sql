ALTER TABLE `messages` ADD `delivery_sequence` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `office_messages` ADD `delivery_sequence` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Public ordering is local to its audience. Keep global storage counters private.
WITH ranked AS (
  SELECT sequence, row_number() OVER (PARTITION BY conversation_id ORDER BY sequence) AS local_sequence
  FROM messages
)
UPDATE messages SET delivery_sequence = (
  SELECT local_sequence FROM ranked WHERE ranked.sequence = messages.sequence
);
--> statement-breakpoint
WITH ranked AS (
  SELECT sequence, row_number() OVER (PARTITION BY office_id ORDER BY sequence) AS local_sequence
  FROM office_messages
)
UPDATE office_messages SET delivery_sequence = (
  SELECT local_sequence FROM ranked WHERE ranked.sequence = office_messages.sequence
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_local_delivery` ON `messages` (`conversation_id`,`delivery_sequence`);--> statement-breakpoint
CREATE UNIQUE INDEX `office_messages_local_delivery` ON `office_messages` (`office_id`,`delivery_sequence`);
