-- Personal offices and tenancy.
--
-- Hand-corrected after `pnpm db:generate` in two places; regenerating will
-- reintroduce both, so edit this file rather than replacing it.
--
--   1. The owner_id foreign key needs ON DELETE CASCADE. An office belongs to
--      its tenant, so it must not outlive them or block their removal. The
--      generator emitted a bare REFERENCES.
--   2. The workspace_members rebuild selected "tenancy" FROM the old table,
--      which does not have that column yet, so it failed with "no such
--      column: tenancy". Existing members predate the distinction and are all
--      real team members, so they become tenants.
--
-- And one addition the generator cannot know about: every tenant is
-- guaranteed a personal office, so the existing members who just became
-- tenants each get one here. Without it, a deployed workspace would be full of
-- tenants with nowhere to sit.
ALTER TABLE `offices` ADD `owner_id` text REFERENCES users(id) ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE `offices` ADD `door_state` text DEFAULT 'open' NOT NULL;--> statement-breakpoint
-- NULL owner_id means a shared room. SQLite treats NULLs as distinct in a
-- unique index, so any number of shared rooms coexist while each tenant is
-- limited to one office per workspace.
CREATE UNIQUE INDEX `offices_one_per_owner` ON `offices` (`workspace_id`,`owner_id`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_workspace_members` (
	`workspace_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text DEFAULT 'user' NOT NULL,
	`tenancy` text DEFAULT 'tenant' NOT NULL,
	`joined_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `user_id`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "workspace_members_privileged_are_tenants" CHECK("__new_workspace_members"."role" = 'user' OR "__new_workspace_members"."tenancy" = 'tenant')
);
--> statement-breakpoint
INSERT INTO `__new_workspace_members`("workspace_id", "user_id", "role", "tenancy", "joined_at") SELECT "workspace_id", "user_id", "role", 'tenant', "joined_at" FROM `workspace_members`;--> statement-breakpoint
DROP TABLE `workspace_members`;--> statement-breakpoint
ALTER TABLE `__new_workspace_members` RENAME TO `workspace_members`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
-- Ids are random hex rather than nanoid, which SQL cannot call; they are only
-- ever used as opaque keys and in the LiveKit room name office-<id>, and hex is
-- safe in both. Sort orders continue after the workspace's existing rooms in
-- join order, so the floor keeps a stable arrangement.
INSERT INTO `offices` (`id`, `workspace_id`, `owner_id`, `name`, `door_state`, `sort_order`, `created_at`)
SELECT
	lower(hex(randomblob(12))),
	wm.`workspace_id`,
	wm.`user_id`,
	u.`name`,
	'open',
	(SELECT COALESCE(MAX(o.`sort_order`), -1) FROM `offices` o WHERE o.`workspace_id` = wm.`workspace_id`)
		+ ROW_NUMBER() OVER (PARTITION BY wm.`workspace_id` ORDER BY wm.`joined_at`, wm.`user_id`),
	CAST(strftime('%s', 'now') AS INTEGER)
FROM `workspace_members` wm
JOIN `users` u ON u.`id` = wm.`user_id`
WHERE wm.`tenancy` = 'tenant'
	AND NOT EXISTS (
		SELECT 1 FROM `offices` x WHERE x.`workspace_id` = wm.`workspace_id` AND x.`owner_id` = wm.`user_id`
	);
