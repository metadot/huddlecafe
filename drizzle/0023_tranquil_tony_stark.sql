PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_offices` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`owner_id` text,
	`name` text NOT NULL,
	`description` text,
	`place_word` text,
	`occupancy_visibility` text DEFAULT 'people' NOT NULL,
	`occupancy_visibility_revision` integer DEFAULT 0 NOT NULL,
	`name_revision` integer DEFAULT 0 NOT NULL,
	`description_revision` integer DEFAULT 0 NOT NULL,
	`place_word_revision` integer DEFAULT 0 NOT NULL,
	`extensions_revision` integer DEFAULT 0 NOT NULL,
	`door_state` text DEFAULT 'open' NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "office_occupancy_visibility" CHECK("__new_offices"."occupancy_visibility" IN ('people', 'count', 'presence') AND "__new_offices"."occupancy_visibility_revision" >= 0),
	CONSTRAINT "office_field_revisions" CHECK("__new_offices"."name_revision" >= 0 AND "__new_offices"."description_revision" >= 0 AND "__new_offices"."place_word_revision" >= 0 AND "__new_offices"."extensions_revision" >= 0)
);
--> statement-breakpoint
INSERT INTO `__new_offices`("id", "workspace_id", "owner_id", "name", "description", "place_word", "occupancy_visibility", "occupancy_visibility_revision", "name_revision", "description_revision", "place_word_revision", "extensions_revision", "door_state", "sort_order", "created_at") SELECT "id", "workspace_id", "owner_id", "name", "description", "place_word", 'people', 0, "name_revision", "description_revision", "place_word_revision", "extensions_revision", "door_state", "sort_order", "created_at" FROM `offices`;--> statement-breakpoint
DROP TABLE `offices`;--> statement-breakpoint
ALTER TABLE `__new_offices` RENAME TO `offices`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `offices_one_per_owner` ON `offices` (`workspace_id`,`owner_id`);--> statement-breakpoint
CREATE INDEX `offices_owner` ON `offices` (`owner_id`);