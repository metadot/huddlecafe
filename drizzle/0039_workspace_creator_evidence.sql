UPDATE workspace_history_creators SET first_workspace_id=NULL WHERE complete=0;
--> statement-breakpoint
DROP TRIGGER workspace_history_created;
--> statement-breakpoint
CREATE TRIGGER workspace_history_created AFTER INSERT ON workspaces BEGIN
INSERT OR IGNORE INTO workspace_history_batches(id,started_at_ms) SELECT (SELECT active_batch_id FROM workspace_history_state WHERE id=1),(SELECT active_batch_started_ms FROM workspace_history_state WHERE id=1) WHERE (SELECT active_batch_id FROM workspace_history_state WHERE id=1) IS NOT NULL;
INSERT INTO workspace_history_events(event_id,workspace_id,created_by,created_at,kind,active_member_count,recorded_at_ms,batch_id) SELECT lower(hex(randomblob(16))),NEW.id,NEW.created_by,NEW.created_at,'created',(SELECT count(*) FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=NEW.id AND u.status='active'),CAST(unixepoch('subsec') * 1000 AS INTEGER),(SELECT active_batch_id FROM workspace_history_state WHERE id=1);
UPDATE workspace_history_creators SET first_workspace_id=NEW.id WHERE creator_id=NEW.created_by AND complete=1 AND first_workspace_id IS NULL;
END;
