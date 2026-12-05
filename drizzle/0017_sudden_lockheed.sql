DROP INDEX `conversations_pair_unique`;--> statement-breakpoint
ALTER TABLE `conversations` ADD `workspace_id` text REFERENCES workspaces(id);--> statement-breakpoint
CREATE UNIQUE INDEX `conversations_pair_unique` ON `conversations` (`workspace_id`,`participant1_id`,`participant2_id`);--> statement-breakpoint
-- Place threads from before scoping in a workspace both people belong to
-- (the first by id, deterministically). Threads with no common workspace
-- keep a null workspace_id and stay reachable by their old links.
UPDATE `conversations` SET `workspace_id` = (
  SELECT min(m1.workspace_id) FROM `workspace_members` m1
  INNER JOIN `workspace_members` m2 ON m2.workspace_id = m1.workspace_id
  WHERE m1.user_id = `conversations`.participant1_id AND m2.user_id = `conversations`.participant2_id
) WHERE `workspace_id` IS NULL;
