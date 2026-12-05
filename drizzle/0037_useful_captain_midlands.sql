ALTER TABLE `workspace_history_state` ADD `active_batch_id` text;--> statement-breakpoint
ALTER TABLE `workspace_history_state` ADD `active_batch_started_ms` integer;
--> statement-breakpoint
DROP TRIGGER IF EXISTS workspace_history_user_created;
--> statement-breakpoint
DROP TRIGGER IF EXISTS workspace_history_no_reuse;
--> statement-breakpoint
DROP TRIGGER IF EXISTS workspace_history_created;
--> statement-breakpoint
DROP TRIGGER IF EXISTS workspace_history_deleted;
--> statement-breakpoint
DROP TRIGGER IF EXISTS workspace_history_member_joined;
--> statement-breakpoint
DROP TRIGGER IF EXISTS workspace_history_member_left;
--> statement-breakpoint
DROP TRIGGER IF EXISTS workspace_history_member_moved;
--> statement-breakpoint
DROP TRIGGER IF EXISTS workspace_history_account_status;
--> statement-breakpoint
CREATE TRIGGER workspace_history_user_created AFTER INSERT ON users BEGIN INSERT OR IGNORE INTO workspace_history_creators(creator_id,complete) VALUES(NEW.id,1); END;
--> statement-breakpoint
CREATE TRIGGER workspace_history_no_reuse BEFORE INSERT ON workspaces WHEN EXISTS(SELECT 1 FROM workspace_history_events WHERE workspace_id=NEW.id) AND NOT EXISTS(SELECT 1 FROM workspaces WHERE id=NEW.id) BEGIN SELECT RAISE(ABORT,'WORKSPACE_ID_REUSED'); END;
--> statement-breakpoint
CREATE TRIGGER workspace_history_created AFTER INSERT ON workspaces BEGIN
INSERT OR IGNORE INTO workspace_history_batches(id,started_at_ms) SELECT (SELECT active_batch_id FROM workspace_history_state WHERE id=1),(SELECT active_batch_started_ms FROM workspace_history_state WHERE id=1) WHERE (SELECT active_batch_id FROM workspace_history_state WHERE id=1) IS NOT NULL;
INSERT INTO workspace_history_events(event_id,workspace_id,created_by,created_at,kind,active_member_count,recorded_at_ms,batch_id) SELECT lower(hex(randomblob(16))),NEW.id,NEW.created_by,NEW.created_at,'created',(SELECT count(*) FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=NEW.id AND u.status='active'),CAST(unixepoch('subsec') * 1000 AS INTEGER),(SELECT active_batch_id FROM workspace_history_state WHERE id=1);
UPDATE workspace_history_creators SET first_workspace_id=NEW.id WHERE creator_id=NEW.created_by AND first_workspace_id IS NULL;
END;
--> statement-breakpoint
CREATE TRIGGER workspace_history_deleted BEFORE DELETE ON workspaces BEGIN
INSERT OR IGNORE INTO workspace_history_batches(id,started_at_ms) SELECT (SELECT active_batch_id FROM workspace_history_state WHERE id=1),(SELECT active_batch_started_ms FROM workspace_history_state WHERE id=1) WHERE (SELECT active_batch_id FROM workspace_history_state WHERE id=1) IS NOT NULL;
INSERT INTO workspace_history_events(event_id,workspace_id,created_by,created_at,kind,active_member_count,recorded_at_ms,batch_id) SELECT lower(hex(randomblob(16))),OLD.id,(SELECT created_by FROM workspace_history_events WHERE workspace_id=OLD.id ORDER BY sequence LIMIT 1),(SELECT created_at FROM workspace_history_events WHERE workspace_id=OLD.id ORDER BY sequence LIMIT 1),'deleted',0,CAST(unixepoch('subsec') * 1000 AS INTEGER),(SELECT active_batch_id FROM workspace_history_state WHERE id=1);
END;
--> statement-breakpoint
CREATE TRIGGER workspace_history_member_joined AFTER INSERT ON workspace_members BEGIN
INSERT OR IGNORE INTO workspace_history_batches(id,started_at_ms) SELECT (SELECT active_batch_id FROM workspace_history_state WHERE id=1),(SELECT active_batch_started_ms FROM workspace_history_state WHERE id=1) WHERE (SELECT active_batch_id FROM workspace_history_state WHERE id=1) IS NOT NULL;
INSERT INTO workspace_history_events(event_id,workspace_id,created_by,created_at,kind,active_member_count,recorded_at_ms,batch_id) SELECT lower(hex(randomblob(16))),NEW.workspace_id,(SELECT created_by FROM workspace_history_events WHERE workspace_id=NEW.workspace_id ORDER BY sequence LIMIT 1),(SELECT created_at FROM workspace_history_events WHERE workspace_id=NEW.workspace_id ORDER BY sequence LIMIT 1),'members',(SELECT count(*) FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=NEW.workspace_id AND u.status='active'),CAST(unixepoch('subsec') * 1000 AS INTEGER),(SELECT active_batch_id FROM workspace_history_state WHERE id=1) WHERE EXISTS(SELECT 1 FROM workspaces WHERE id=NEW.workspace_id);
END;
--> statement-breakpoint
CREATE TRIGGER workspace_history_member_left AFTER DELETE ON workspace_members BEGIN
INSERT OR IGNORE INTO workspace_history_batches(id,started_at_ms) SELECT (SELECT active_batch_id FROM workspace_history_state WHERE id=1),(SELECT active_batch_started_ms FROM workspace_history_state WHERE id=1) WHERE (SELECT active_batch_id FROM workspace_history_state WHERE id=1) IS NOT NULL;
INSERT INTO workspace_history_events(event_id,workspace_id,created_by,created_at,kind,active_member_count,recorded_at_ms,batch_id) SELECT lower(hex(randomblob(16))),OLD.workspace_id,(SELECT created_by FROM workspace_history_events WHERE workspace_id=OLD.workspace_id ORDER BY sequence LIMIT 1),(SELECT created_at FROM workspace_history_events WHERE workspace_id=OLD.workspace_id ORDER BY sequence LIMIT 1),'members',(SELECT count(*) FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=OLD.workspace_id AND u.status='active'),CAST(unixepoch('subsec') * 1000 AS INTEGER),(SELECT active_batch_id FROM workspace_history_state WHERE id=1) WHERE EXISTS(SELECT 1 FROM workspaces WHERE id=OLD.workspace_id);
END;
--> statement-breakpoint
CREATE TRIGGER workspace_history_member_moved AFTER UPDATE OF workspace_id,user_id ON workspace_members WHEN OLD.workspace_id IS NOT NEW.workspace_id OR OLD.user_id IS NOT NEW.user_id BEGIN
INSERT OR IGNORE INTO workspace_history_batches(id,started_at_ms) SELECT (SELECT active_batch_id FROM workspace_history_state WHERE id=1),(SELECT active_batch_started_ms FROM workspace_history_state WHERE id=1) WHERE (SELECT active_batch_id FROM workspace_history_state WHERE id=1) IS NOT NULL;
INSERT INTO workspace_history_events(event_id,workspace_id,created_by,created_at,kind,active_member_count,recorded_at_ms,batch_id) SELECT lower(hex(randomblob(16))),OLD.workspace_id,(SELECT created_by FROM workspace_history_events WHERE workspace_id=OLD.workspace_id ORDER BY sequence LIMIT 1),(SELECT created_at FROM workspace_history_events WHERE workspace_id=OLD.workspace_id ORDER BY sequence LIMIT 1),'members',(SELECT count(*) FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=OLD.workspace_id AND u.status='active'),CAST(unixepoch('subsec') * 1000 AS INTEGER),(SELECT active_batch_id FROM workspace_history_state WHERE id=1) WHERE EXISTS(SELECT 1 FROM workspaces WHERE id=OLD.workspace_id);
INSERT OR IGNORE INTO workspace_history_batches(id,started_at_ms) SELECT (SELECT active_batch_id FROM workspace_history_state WHERE id=1),(SELECT active_batch_started_ms FROM workspace_history_state WHERE id=1) WHERE (SELECT active_batch_id FROM workspace_history_state WHERE id=1) IS NOT NULL;
INSERT INTO workspace_history_events(event_id,workspace_id,created_by,created_at,kind,active_member_count,recorded_at_ms,batch_id) SELECT lower(hex(randomblob(16))),NEW.workspace_id,(SELECT created_by FROM workspace_history_events WHERE workspace_id=NEW.workspace_id ORDER BY sequence LIMIT 1),(SELECT created_at FROM workspace_history_events WHERE workspace_id=NEW.workspace_id ORDER BY sequence LIMIT 1),'members',(SELECT count(*) FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=NEW.workspace_id AND u.status='active'),CAST(unixepoch('subsec') * 1000 AS INTEGER),(SELECT active_batch_id FROM workspace_history_state WHERE id=1) WHERE EXISTS(SELECT 1 FROM workspaces WHERE id=NEW.workspace_id);
END;
--> statement-breakpoint
CREATE TRIGGER workspace_history_account_status AFTER UPDATE OF status ON users WHEN OLD.status IS NOT NEW.status BEGIN
INSERT OR IGNORE INTO workspace_history_batches(id,started_at_ms) SELECT (SELECT active_batch_id FROM workspace_history_state WHERE id=1),(SELECT active_batch_started_ms FROM workspace_history_state WHERE id=1) WHERE (SELECT active_batch_id FROM workspace_history_state WHERE id=1) IS NOT NULL;
INSERT INTO workspace_history_events(event_id,workspace_id,created_by,created_at,kind,active_member_count,recorded_at_ms,batch_id) SELECT lower(hex(randomblob(16))),w.id,(SELECT created_by FROM workspace_history_events WHERE workspace_id=w.id ORDER BY sequence LIMIT 1),(SELECT created_at FROM workspace_history_events WHERE workspace_id=w.id ORDER BY sequence LIMIT 1),'account',(SELECT count(*) FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=w.id AND u.status='active'),CAST(unixepoch('subsec') * 1000 AS INTEGER),(SELECT active_batch_id FROM workspace_history_state WHERE id=1) FROM workspaces w WHERE EXISTS(SELECT 1 FROM workspace_members m WHERE m.workspace_id=w.id AND m.user_id=NEW.id);
END;
