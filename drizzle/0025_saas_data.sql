-- Data for the sign-up policy and workspace state added in 0024.
--
-- The one settings row. Invite only until an instance admin opens sign-up.
-- An install that already has accounts keeps letting everyone create
-- workspaces, as it did before; a new one starts with admins only.
INSERT INTO `instance_settings` (`id`, `install_id`, `signup_policy`, `workspace_creation`, `updated_at`)
SELECT 1, lower(hex(randomblob(16))), 'invite_only',
  CASE WHEN EXISTS (SELECT 1 FROM `users`) THEN 'everyone' ELSE 'admins' END,
  CAST(strftime('%s', 'now') AS integer)
WHERE NOT EXISTS (SELECT 1 FROM `instance_settings`);
--> statement-breakpoint
-- The owner is the best record of who created a workspace before this column
-- existed. An owner whose account is already gone (an old orphan row) is not
-- copied, so the upgrade adds no new dangling reference.
UPDATE `workspaces` SET `created_by` = `owner_id`
WHERE `created_by` IS NULL AND `owner_id` IN (SELECT `id` FROM `users`);
--> statement-breakpoint
-- Invitees land in the shared Common Room every workspace was created with.
UPDATE `workspaces` SET `default_office_id` = (
  SELECT `offices`.`id` FROM `offices`
  WHERE `offices`.`workspace_id` = `workspaces`.`id` AND `offices`.`owner_id` IS NULL AND `offices`.`name` = 'Common Room'
  ORDER BY `offices`.`sort_order`, `offices`.`created_at` LIMIT 1
) WHERE `default_office_id` IS NULL;
--> statement-breakpoint
-- Each sent image counts against the workspace its message belongs to. Direct
-- messages from before workspaces scoped them belong to none, and so does an
-- old orphan whose room or thread points at a workspace that is gone.
UPDATE `chat_images` SET `workspace_id` = (
  SELECT `offices`.`workspace_id` FROM `office_messages`
  JOIN `offices` ON `offices`.`id` = `office_messages`.`office_id`
  WHERE `office_messages`.`id` = `chat_images`.`office_message_id`
    AND `offices`.`workspace_id` IN (SELECT `id` FROM `workspaces`)
) WHERE `office_message_id` IS NOT NULL;
--> statement-breakpoint
UPDATE `chat_images` SET `workspace_id` = (
  SELECT `conversations`.`workspace_id` FROM `messages`
  JOIN `conversations` ON `conversations`.`id` = `messages`.`conversation_id`
  WHERE `messages`.`id` = `chat_images`.`dm_message_id`
    AND `conversations`.`workspace_id` IN (SELECT `id` FROM `workspaces`)
) WHERE `dm_message_id` IS NOT NULL;
--> statement-breakpoint
-- Every deleted workspace leaves a tombstone, including deletes by cascade
-- (an owner's account removed). drizzle-kit cannot declare triggers, and a
-- generated rebuild of `workspaces` drops this one: recreate it after any
-- such migration (tests/saas-schema.test.mjs checks it exists).
CREATE TRIGGER `workspaces_tombstone` AFTER DELETE ON `workspaces`
BEGIN
  INSERT OR REPLACE INTO `deleted_workspaces` (`id`, `deleted_at`) VALUES (OLD.`id`, CAST(strftime('%s', 'now') AS integer));
END;
