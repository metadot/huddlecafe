CREATE TABLE `user_presence` (
	`user_id` text PRIMARY KEY NOT NULL,
	`status` text DEFAULT 'online' NOT NULL,
	`last_seen_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `magic_links` ADD `redirect` text;--> statement-breakpoint
-- Workspace URLs become slugs. SQLite cannot add a NOT NULL column without a
-- default, so the column lands empty and is backfilled below before the unique
-- index exists. The schema has no default: every insert supplies a slug.
ALTER TABLE `workspaces` ADD `slug` text DEFAULT '' NOT NULL;--> statement-breakpoint
-- Slugify the name with the characters sanitizeName() allows through. SQLite
-- has no regex, so the separators are replaced one by one.
UPDATE `workspaces` SET `slug` = replace(replace(replace(replace(replace(replace(replace(
  lower(`name`), ' ', '-'), '_', '-'), '&', '-'), '.', '-'), ',', '-'), '!', '-'), '''', '');--> statement-breakpoint
-- Collapse runs of hyphens. Each pass halves a run, so six passes reduce any
-- run a 50-character name can hold to one. That no slug contains "--" is what
-- makes "--" a safe disambiguation separator at the end of this migration.
UPDATE `workspaces` SET `slug` = replace(replace(replace(replace(replace(replace(
  `slug`, '--', '-'), '--', '-'), '--', '-'), '--', '-'), '--', '-'), '--', '-');--> statement-breakpoint
UPDATE `workspaces` SET `slug` = trim(substr(trim(`slug`, '-'), 1, 48), '-');--> statement-breakpoint
-- The seeded development workspace keeps the URL the docs and README name.
UPDATE `workspaces` SET `slug` = 'dev-workspace' WHERE `id` = 'dev-workspace';--> statement-breakpoint
-- Anything the replacements could not reduce to [a-z0-9-] (emoji, accented
-- letters) falls back to the id. Ids have always been URL-safe, but not
-- necessarily slug-safe, so scrub them the same way rather than assuming the
-- "0x" + hex shape that generateWorkspaceId happens to produce today, and
-- truncate first so the collapse below has a bounded run to work on.
UPDATE `workspaces` SET `slug` = substr(replace(replace(replace(replace(replace(
  lower(`id`), '0x', ''), '_', '-'), '.', '-'), '/', '-'), ':', '-'), 1, 48)
  WHERE `slug` = '' OR `slug` GLOB '*[^a-z0-9-]*';--> statement-breakpoint
-- Collapse every slug once more and trim the ends. replace() does not overlap,
-- so one pass turns "a---b" into "a--b"; each pass halves a run, and six
-- passes reduce any run inside 48 characters to a single hyphen. That no slug
-- can now contain "--" is what makes "--" a separator the disambiguation below
-- can rely on.
UPDATE `workspaces` SET `slug` = trim(replace(replace(replace(replace(replace(replace(
  `slug`, '--', '-'), '--', '-'), '--', '-'), '--', '-'), '--', '-'), '--', '-'), '-');--> statement-breakpoint
-- A row whose id was not slug-safe either still needs something to live at.
UPDATE `workspaces` SET `slug` = 'workspace-' || rowid
  WHERE `slug` = '' OR `slug` GLOB '*[^a-z0-9-]*';--> statement-breakpoint
-- One pass settles both ways a slug can be wrong: another row already has it,
-- or it is exactly another row's id, which `resolveWorkspace` would resolve
-- first and so capture every old link to that workspace. The comparison is
-- exact rather than case-insensitive because URL resolution is: a lowercase
-- slug can only ever capture a lowercase id. Ids are unique, so at most one
-- row owns a given legacy URL and it is the one that keeps the plain form.
--
-- The replacement ends in "--<rowid>". Every slug above was truncated to 48
-- characters and then collapsed six times, so none can contain "--", and rowid
-- is unique: one application therefore makes every slug unique, which is what
-- the index below requires. It does not prove the result avoids the id
-- namespace as well, because an id is arbitrary text and could be written to
-- spell out the generated form. Repeating this statement would not close that
-- either, since an id can always be one link further along the chain. Ids this
-- app generates are "0x" + uppercase hex and can never equal a lowercase slug,
-- so the residue needs a hand-written id of the shape "name--7": such a row
-- keeps a captured legacy link, and renaming either workspace frees it.
UPDATE `workspaces` SET `slug` = rtrim(substr(`slug`, 1, 36), '-') || '--' || rowid
  WHERE rowid NOT IN (
    -- Whoever owns the matching legacy id keeps the plain slug, so an old
    -- /workspace/<id> link still reaches the workspace it always did; failing
    -- that, the oldest row keeps it.
    SELECT coalesce(min(CASE WHEN keep.`id` = keep.`slug` THEN keep.rowid END), min(keep.rowid))
    FROM `workspaces` AS keep GROUP BY keep.`slug`
  )
  OR EXISTS (
    SELECT 1 FROM `workspaces` AS other
    WHERE other.`id` = `workspaces`.`slug` AND other.rowid <> `workspaces`.rowid
  );--> statement-breakpoint
CREATE UNIQUE INDEX `workspaces_slug_unique` ON `workspaces` (`slug`);
