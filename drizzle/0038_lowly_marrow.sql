ALTER TABLE `workspace_history_state` ADD `clock_high_water_ms` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE workspace_history_state SET clock_high_water_ms=max(coalesce(confirmed_at_ms,0),coalesce((SELECT max(before_commit_at_ms) FROM workspace_history_batches),0),coalesce((SELECT max(observed_commit_at_ms) FROM workspace_history_batches),0)) WHERE id=1;
