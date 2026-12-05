CREATE INDEX `workspace_history_commit_observed` ON `workspace_history_batches` (`observed_commit_at_ms`);
--> statement-breakpoint
DROP TRIGGER workspace_history_no_reuse;
--> statement-breakpoint
CREATE TRIGGER workspace_history_no_reuse BEFORE INSERT ON workspaces WHEN EXISTS(SELECT 1 FROM workspace_history_events WHERE workspace_id=NEW.id) AND NOT EXISTS(SELECT 1 FROM workspaces WHERE id=NEW.id) BEGIN SELECT RAISE(ABORT,'WORKSPACE_ID_REUSED'); END;
