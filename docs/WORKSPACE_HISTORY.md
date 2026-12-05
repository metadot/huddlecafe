# Workspace history operator contract

Workspace history is an append-only record of workspace creation/deletion and active-account membership counts. It contains resource IDs, original creator IDs, timestamps and counts, never member lists, addresses or messages. It is available only through the existing private bearer-authenticated operator API. Both read credentials may read it; GET/HEAD never write.

## Replay and bootstrap

`GET /api/admin/v1/workspace-history?limit=50&cursor=…&until=…` returns `install_id`, `epoch`, `complete_since`, `retention: "unbounded"`, `high_watermark`, `checkpoint`, `items`, and `next_cursor`. Limits are 1–100. Items contain an immutable sequence, random event ID, workspace ID, original creator/creation time, kind, active-member count, captured time and transaction evidence. Deleted workspaces remain in this stream, including creation followed by deletion between reads. Original creator facts survive account deletion and ownership transfer.

Start without a cursor. Keep the first response's high_watermark as `until` while paging. Commit page processing and checkpoint advancement together in the consumer. Once next_cursor is null, resume a later poll from checkpoint without until. Every opaque token binds the epoch, sequence and random anchor ID. Validate both cursor and until; an absent or changed anchor returns 409 HISTORY_DIVERGED, including sequence reuse after restoring an older backup. No response silently starts over. A new epoch requires explicit reconciliation.

Migration emits current-count baselines and existing deletion IDs. It does not manufacture earlier creators or counts. Accounts present at bootstrap have incomplete creator history; accounts created subsequently have a durable first-workspace marker. Creator history and event records have no cascading foreign keys. History is retained indefinitely in this version; removing a retained row invalidates its cursor rather than hiding a gap. Restore reconciliation compares install identity, epoch, anchored checkpoints and external durable state; no local record alone detects loss of facts a consumer never observed.

An incomplete creator history always returns a null first_workspace_id, even after a new workspace is observed. A first observed workspace is not evidence of the first-ever workspace.

## Count snapshots

`GET /api/admin/v1/workspace-history/{id}?at=<UTC timestamp or creation>&cursor=<durable checkpoint>` returns workspace ID, creator, created_at, creator_history_complete, first_workspace_id, lifecycle_complete, as_of, active_member_count, deleted, and the evidence event ID/sequence. A missing at or checkpoint is refused. The checkpoint is validated in the same read transaction, fencing a restore between replay and snapshot lookup. A count includes tenants and visitors whose account is active, regardless of suspension, room closure or ownership.

`at=creation` returns the final count of the transaction that created the workspace. It is unavailable for pre-history workspaces or untracked external writes. UTC snapshots reconstruct from complete captured evidence; they never substitute the present count. Before complete_since, unknown external writes, clock regression or a transaction whose commit interval overlaps the requested boundary returns 409 HISTORY_GAP or HISTORY_BOUNDARY_UNCERTAIN. A future boundary is refused. Unknown resource IDs return 404. Already-deleted IDs are readable.

SQLite row triggers capture every count-affecting insert/delete/move and account activation/deactivation, with rollback removing their events. Supported application transactions share a capture group. The group stores a timestamp immediately before COMMIT and an observation immediately after it. A UTC boundary strictly after the observation includes the group's final state; one strictly before the pre-commit marker excludes it. Boundaries inside that inclusive interval are explicitly uncertain. Pending commit observations after a crash remain uncertain, never guessed. This is conservative evidence of committed state, not a claim that a row-trigger timestamp is the physical commit time. Non-history transactions create no capture rows. Direct external SQL still records lifecycle facts, but supplies no exact commit/count proof.

The supported Drizzle connection starts capture lazily when a mutating prepared statement executes. Read-only prepared statements add no history writes or writer lock. Nested global transactions and savepoints inherit the outer commit; rollback discards their facts. Native fluent statement methods retain their execution observer. Multi-statement exec is a write-intent API; use prepared statements for reads.

New facts with earlier clocks cannot establish UTC count evidence until a later trustworthy count snapshot supplies a new baseline. Missing/recreated install settings or unconfirmed bootstrap history refuses reads with 503 HISTORY_UNAVAILABLE. Reads do not repair metadata or acknowledge restoration.

A durable monotonic clock watermark includes both pre-commit evidence and post-commit observations, including transactions whose observation failed. Updating an observation and its watermark is atomic. Clock validity checks retained evidence; it does not claim to detect an external clock change that occurred entirely between observations.

## Conditional deletion

The existing DELETE /api/admin/v1/workspaces/{id} accepts its existing reason-only body, or a strict optional `if_match` object:

```json
{
  "reason": "Retire a disposable workspace",
  "if_match": {
    "entitlement_generation": 12,
    "rooms_closed_at": "2026-01-01T00:00:00.000Z",
    "owner_id": "account-id"
  }
}
```

The three preconditions are checked in the deleting SQLite transaction. A mismatch returns 412 WORKSPACE_CHANGED and produces no deletion, tombstone or call effect. rooms_closed_at must be a non-null UTC timestamp. A successful retry after deletion returns the original tombstone, as before. Unknown IDs without a tombstone return 404. The existing full-credential, X-Actor, request-size and write-budget rules apply.

These preconditions guard application state only. They do not authorize deletion, establish external payment state or cancel operations in another system. A consumer must separately prove admission and external-operation safety before irreversible deletion.

## Compatibility and verification

Existing routes and reason-only deletion remain compatible. New operations and strict schemas are included in generated OpenAPI. Consumers must verify the actual deployed version/contract before using them. Caddy continues denying the entire operator namespace publicly.

Required evidence covers migration baselines, immutable creator history, creation/deletion between polls, cross-workspace membership moves, account deletion cascades, rollback, tied event times, consistent replay pages, backup regression/sequence reuse, count boundaries across transactions and unknown writes, read-only GETs, stale conditional deletes and preserved deletion/first-teammate triggers.
