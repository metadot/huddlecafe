CREATE TABLE `pending_deleted_workspace_rooms` (
	`office_id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`deleted_owner_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`retain_until` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `pending_deleted_rooms_workspace` ON `pending_deleted_workspace_rooms` (`workspace_id`);--> statement-breakpoint
DROP INDEX `users_created_at`;--> statement-breakpoint
CREATE INDEX `users_created_at` ON `users` (`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `deleted_workspaces_deleted_id` ON `deleted_workspaces` (`deleted_at`,`id`);--> statement-breakpoint
CREATE INDEX `workspaces_created_id` ON `workspaces` (`created_at`,`id`);
--> statement-breakpoint
-- Capture before cascades remove the offices. 3900 = maximum JWT TTL 3600 + skew 300.
CREATE TRIGGER `workspaces_deleted_room_targets` BEFORE DELETE ON `workspaces`
BEGIN
  INSERT INTO pending_deleted_workspace_rooms(office_id, workspace_id, deleted_owner_id, created_at, retain_until)
  SELECT id, OLD.id, OLD.owner_id, unixepoch(), unixepoch() + 3900 FROM offices WHERE workspace_id = OLD.id
  ON CONFLICT(office_id) DO UPDATE SET retain_until = max(retain_until, excluded.retain_until);
END;
--> statement-breakpoint
-- An owner's personal office may cascade before their workspace does. Record both first.
CREATE TRIGGER `users_deleted_workspace_room_targets` BEFORE DELETE ON `users`
BEGIN
  INSERT INTO pending_deleted_workspace_rooms(office_id, workspace_id, deleted_owner_id, created_at, retain_until)
  SELECT o.id, w.id, OLD.id, unixepoch(), unixepoch() + 3900
  FROM offices o INNER JOIN workspaces w ON w.id = o.workspace_id WHERE w.owner_id = OLD.id
  ON CONFLICT(office_id) DO UPDATE SET retain_until = max(retain_until, excluded.retain_until);
END;
