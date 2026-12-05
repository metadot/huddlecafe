import type Database from "better-sqlite3";
import { AdminApiError, identifier, pageLimit } from "./protocol";

type Event = { sequence: number; event_id: string; workspace_id: string; created_by: string | null; created_at: number | null; kind: string; active_member_count: number; recorded_at_ms: number; batch_id: string | null; started_at_ms: number | null; before_commit_at_ms: number | null; observed_commit_at_ms: number | null; clock_valid: number | null };
type Anchor = { epoch: string; sequence: number; event_id: string | null };
const fields = "e.*,b.started_at_ms,b.before_commit_at_ms,b.observed_commit_at_ms,b.clock_valid";
const from = "workspace_history_events e LEFT JOIN workspace_history_batches b ON b.id=e.batch_id";
const iso = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();
const unavailable = () => new AdminApiError(503, "HISTORY_UNAVAILABLE", "Restore trusted install/history metadata and reconcile external checkpoints before continuing.");
const diverged = () => new AdminApiError(409, "HISTORY_DIVERGED", "Stop replay and reconcile the database epoch and anchored checkpoint; do not silently restart.");
const gap = () => new AdminApiError(409, "HISTORY_GAP", "This boundary has no complete evidence. Hold the dependent operation and reconcile history; never substitute the current count.");
function token(anchor: Anchor) { return Buffer.from(JSON.stringify(anchor)).toString("base64url"); }
function decode(value: string, epoch: string, sqlite: Database.Database): Anchor {
  let item: Anchor;
  try {
    if (!/^[A-Za-z0-9_-]{1,2048}$/.test(value)) throw Error();
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) throw Error();
    item = JSON.parse(bytes.toString("utf8"));
    if (!item || Object.keys(item).sort().join() !== "epoch,event_id,sequence" || typeof item.epoch !== "string" || !/^[a-f0-9]{32}$/.test(item.epoch)
      || !Number.isSafeInteger(item.sequence) || item.sequence < 0 || (item.sequence === 0 ? item.event_id !== null : typeof item.event_id !== "string" || !/^[a-f0-9]{32}$/.test(item.event_id))) throw Error();
  } catch { throw new AdminApiError(400, "INVALID_CURSOR", "Use the exact opaque history cursor and upper bound returned by this install."); }
  if (item.epoch !== epoch) throw diverged();
  const stored = item.sequence ? sqlite.prepare("SELECT event_id FROM workspace_history_events WHERE sequence=?").get(item.sequence) as { event_id: string } | undefined : undefined;
  if (item.sequence && stored?.event_id !== item.event_id) throw diverged();
  return item;
}
function wire(row: Event) {
  return { sequence: row.sequence, event_id: row.event_id, workspace_id: row.workspace_id, created_by: row.created_by,
    created_at: row.created_at === null ? null : iso(row.created_at * 1000), kind: row.kind, active_member_count: row.active_member_count,
    captured_at: iso(row.recorded_at_ms), transaction: row.batch_id === null ? null : {
      id: row.batch_id, started_at: iso(row.started_at_ms), before_commit_at: iso(row.before_commit_at_ms),
      observed_commit_at: iso(row.observed_commit_at_ms), clock_valid: row.clock_valid === 1,
    } };
}

/** One read transaction pins metadata, anchors and page/snapshot evidence. Never repairs storage. */
export function readWorkspaceHistory(sqlite: Database.Database, parts: string[], url: URL, now = Date.now()) {
  return sqlite.transaction(() => {
    const state = sqlite.prepare("SELECT * FROM workspace_history_state WHERE id=1").get() as { epoch: string; confirmed_at_ms: number | null } | undefined;
    const install = sqlite.prepare("SELECT install_id,recreated_at FROM instance_settings WHERE id=1").get() as { install_id: string; recreated_at: number | null } | undefined;
    if (!state || state.confirmed_at_ms === null || !install || install.recreated_at !== null) throw unavailable();
    const metadata = { install_id: install.install_id, epoch: state.epoch, complete_since: iso(state.confirmed_at_ms) };
    if (parts.length === 1) {
      const limit = pageLimit(url);
      const last = sqlite.prepare("SELECT sequence,event_id FROM workspace_history_events ORDER BY sequence DESC LIMIT 1").get() as { sequence: number; event_id: string } | undefined;
      const counter = sqlite.prepare("SELECT seq FROM sqlite_sequence WHERE name='workspace_history_events'").get() as { seq: number } | undefined;
      if ((counter?.seq ?? 0) !== (last?.sequence ?? 0)) throw diverged();
      const anchor = { epoch: state.epoch, sequence: last?.sequence ?? 0, event_id: last?.event_id ?? null };
      const after = url.searchParams.has("cursor") ? decode(url.searchParams.get("cursor")!, state.epoch, sqlite) : { epoch: state.epoch, sequence: 0, event_id: null };
      const until = url.searchParams.has("until") ? decode(url.searchParams.get("until")!, state.epoch, sqlite) : anchor;
      if (after.sequence > until.sequence) throw new AdminApiError(400, "INVALID_CURSOR", "The checkpoint cannot follow the pinned upper bound.");
      const rows = sqlite.prepare(`SELECT ${fields} FROM ${from} WHERE e.sequence>? AND e.sequence<=? ORDER BY e.sequence LIMIT ?`).all(after.sequence, until.sequence, limit + 1) as Event[];
      let previous = after.sequence;
      for (const row of rows) { if (row.sequence !== previous + 1) throw diverged(); previous = row.sequence; }
      if (rows.length === 0 && after.sequence < until.sequence) throw diverged();
      const visible = rows.slice(0, limit), end = visible.at(-1);
      const checkpoint = token(end ? { epoch: state.epoch, sequence: end.sequence, event_id: end.event_id } : after);
      return { ...metadata, retention: "unbounded", high_watermark: token(until), checkpoint, items: visible.map(wire), next_cursor: rows.length > limit ? checkpoint : null };
    }
    const id = identifier(parts[1]);
    const checkpoint = url.searchParams.get("cursor");
    if (!checkpoint) throw new AdminApiError(400, "INVALID_CURSOR", "Supply the last durably recorded history checkpoint with this snapshot.", "cursor");
    decode(checkpoint, state.epoch, sqlite);
    const first = sqlite.prepare(`SELECT ${fields} FROM ${from} WHERE e.workspace_id=? ORDER BY e.sequence LIMIT 1`).get(id) as Event | undefined;
    if (!first) throw new AdminApiError(404, "WORKSPACE_NOT_FOUND", "Read current workspace or history IDs before retrying.");
    const at = url.searchParams.get("at");
    let selected: Event | undefined;
    if (at === "creation") {
      if (first.kind !== "created" || first.batch_id === null) throw gap();
      selected = sqlite.prepare(`SELECT ${fields} FROM ${from} WHERE e.workspace_id=? AND e.batch_id=? ORDER BY e.sequence DESC LIMIT 1`).get(id, first.batch_id) as Event;
      if (selected.kind === "deleted") throw gap();
    } else {
      if (!at || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(at)) throw new AdminApiError(400, "INVALID_FIELD", "Supply at=creation or an ISO UTC timestamp ending in Z.", "at");
      const boundary = Date.parse(at);
      if (!Number.isFinite(boundary) || new Date(boundary).toISOString().slice(0, 19) !== at.slice(0, 19) || boundary > now) throw new AdminApiError(400, "INVALID_FIELD", "Use a valid boundary that is not in the future.", "at");
      if (boundary <= state.confirmed_at_ms) throw gap();
      selected = sqlite.prepare(`SELECT ${fields} FROM ${from} WHERE e.workspace_id=? AND (b.observed_commit_at_ms<? OR (e.batch_id IS NULL AND e.recorded_at_ms<?)) ORDER BY e.sequence DESC LIMIT 1`).get(id, boundary, boundary) as Event | undefined;
      const later = sqlite.prepare(`SELECT ${fields} FROM ${from} WHERE e.workspace_id=? AND e.sequence>? AND (e.recorded_at_ms<=? OR b.started_at_ms<=? OR b.before_commit_at_ms<=?) ORDER BY e.sequence`).all(id, selected?.sequence ?? 0, boundary, boundary, boundary) as Event[];
      for (const row of later) {
        if (row.batch_id === null || row.clock_valid === 0) throw gap();
        if (row.before_commit_at_ms === null || row.before_commit_at_ms <= boundary) throw new AdminApiError(409, "HISTORY_BOUNDARY_UNCERTAIN", "The boundary overlaps a commit interval. Hold the dependent operation for explicit reconciliation.");
      }
      if (!selected) throw new AdminApiError(404, "HISTORY_NOT_YET_CREATED", "The workspace has no committed existence at this boundary.");
      if (selected.clock_valid === 0 || (selected.batch_id === null && !["baseline", "deleted_baseline"].includes(selected.kind))) throw gap();
    }
    const creator = first.created_by === null ? undefined : sqlite.prepare("SELECT complete,first_workspace_id FROM workspace_history_creators WHERE creator_id=?").get(first.created_by) as { complete: number; first_workspace_id: string | null } | undefined;
    return { ...metadata, id, created_by: first.created_by, created_at: first.created_at === null ? null : iso(first.created_at * 1000),
      creator_history_complete: creator?.complete === 1, first_workspace_id: creator?.complete === 1 ? creator.first_workspace_id : null,
      lifecycle_complete: first.kind === "created", as_of: at, active_member_count: selected.active_member_count,
      deleted: ["deleted", "deleted_baseline"].includes(selected.kind), evidence: { sequence: selected.sequence, event_id: selected.event_id } };
  })();
}
