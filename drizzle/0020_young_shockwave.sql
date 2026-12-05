CREATE TABLE `office_extensions` (
	`office_id` text NOT NULL,
	`extension_id` text NOT NULL,
	`display_name` text NOT NULL,
	`config_version` integer NOT NULL,
	`config` text DEFAULT '{}' NOT NULL,
	`sort_order` integer NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`instance_revision` integer NOT NULL,
	PRIMARY KEY(`office_id`, `extension_id`),
	FOREIGN KEY (`office_id`) REFERENCES `offices`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "extension_revisions" CHECK("office_extensions"."revision" >= 0 AND "office_extensions"."instance_revision" >= 0 AND "office_extensions"."config_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE `office_stopwatches` (
	`office_id` text PRIMARY KEY NOT NULL,
	`extension_id` text DEFAULT 'stopwatch' NOT NULL,
	`accumulated_ms` integer DEFAULT 0 NOT NULL,
	`started_at_ms` integer,
	`revision` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`office_id`,`extension_id`) REFERENCES `office_extensions`(`office_id`,`extension_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "stopwatch_only" CHECK("office_stopwatches"."extension_id" = 'stopwatch'),
	CONSTRAINT "stopwatch_nonnegative" CHECK("office_stopwatches"."accumulated_ms" >= 0 AND "office_stopwatches"."revision" >= 0 AND ("office_stopwatches"."started_at_ms" IS NULL OR "office_stopwatches"."started_at_ms" >= 0))
);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_offices` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`owner_id` text,
	`name` text NOT NULL,
	`description` text,
	`place_word` text,
	`name_revision` integer DEFAULT 0 NOT NULL,
	`description_revision` integer DEFAULT 0 NOT NULL,
	`place_word_revision` integer DEFAULT 0 NOT NULL,
	`extensions_revision` integer DEFAULT 0 NOT NULL,
	`door_state` text DEFAULT 'open' NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "office_field_revisions" CHECK("__new_offices"."name_revision" >= 0 AND "__new_offices"."description_revision" >= 0 AND "__new_offices"."place_word_revision" >= 0 AND "__new_offices"."extensions_revision" >= 0)
);
--> statement-breakpoint
INSERT INTO `__new_offices`("id", "workspace_id", "owner_id", "name", "description", "place_word", "name_revision", "description_revision", "place_word_revision", "extensions_revision", "door_state", "sort_order", "created_at") SELECT "id", "workspace_id", "owner_id", "name", "description", "place_word", 0, 0, 0, 0, "door_state", "sort_order", "created_at" FROM `offices`;--> statement-breakpoint
DROP TABLE `offices`;--> statement-breakpoint
ALTER TABLE `__new_offices` RENAME TO `offices`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `offices_one_per_owner` ON `offices` (`workspace_id`,`owner_id`);--> statement-breakpoint
CREATE INDEX `offices_owner` ON `offices` (`owner_id`);