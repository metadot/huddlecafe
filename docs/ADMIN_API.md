# Private operator API

This API lets whoever runs an install inspect accounts and workspaces, apply desired limits,
close or suspend a workspace, transfer ownership and deactivate accounts. It does not implement
billing, a hosted dashboard or the consumer of an external settings handoff.

Use the [OpenAPI contract](admin-api.openapi.json) for exact routes and response fields.
The base path is `/api/admin/v1`. IDs are database IDs, not workspace slugs.

## Connect privately

The full `ADMIN_API_TOKEN` enables the API. With it empty, **every method** under `/api/admin`,
including the bare path, returns an empty 404. `ADMIN_API_READ_TOKEN` alone does not enable it.
Both credentials need at least 32 characters and must differ. Generate each with
`openssl rand -hex 32`, store it privately and recreate the app container. Never commit it.
The start log reports only `admin api:on/off (read token:yes/no)`.

The shipped Caddy configuration blocks the entire operator namespace before proxying.
The app is published on loopback `127.0.0.1:3000`; use an SSH tunnel or a trusted process on
the Compose network (`http://app:3000`). Keep this boundary in custom proxies too. Possession
of the full token grants installation-wide destructive authority; browser cookies grant none.
See [security boundaries](../SECURITY.md#private-operator-api).

GET and HEAD accept either credential. Writes require the full credential, JSON and an
`X-Actor` header containing an email address or `worker:name` (single line, at most 320 UTF-8
bytes). This is an **asserted audit label**, never proof of the person's identity. OPTIONS is
also authenticated. A read-only write receives 403; missing/invalid bearer receives 401 with
`WWW-Authenticate: Bearer`. All responses use `Cache-Control: no-store`.

## First local journey

Use a disposable seeded local database and sign in as its workspace owner. Set a private token
in the app process and restart it. For Compose, changing the environment requires recreation,
not `restart`: use the documented [start command](MANUAL-INSTALL.md#start), whose
`up -d --wait` recreates changed containers. The read credential is optional and cannot enable
the API by itself. From outside the private network, the public Caddy origin must still return
404 for `/api/admin/v1/install`; inside Compose use `http://app:3000/api/admin/v1`.

The following **Bash** journey uses loopback only, Node and curl. Supply `HUDDLE_ADMIN_TOKEN`
from your secret manager without printing it or putting its value in shell history. The
private header file also keeps the bearer value out of curl's process arguments. Stop on any
failed command. The cleanup removes local credential/response files; it does not undo a write.

```sh
umask 077
export HUDDLE_TMP="$(mktemp -d)"
trap 'rm -rf -- "$HUDDLE_TMP"; unset HUDDLE_ADMIN_TOKEN HUDDLE_TMP HUDDLE_WORKSPACE_ID' EXIT
printf 'Authorization: Bearer %s\n' "$HUDDLE_ADMIN_TOKEN" > "$HUDDLE_TMP/headers"
operator() {
  curl --fail-with-body -sS -H @"$HUDDLE_TMP/headers" \
    -H 'X-Actor: worker:local-check' -H 'Content-Type: application/json' "$@"
}
operator http://127.0.0.1:3000/api/admin/v1/install > "$HUDDLE_TMP/install.json"
operator 'http://127.0.0.1:3000/api/admin/v1/workspaces?limit=50' > "$HUDDLE_TMP/workspaces.json"
node -e 'const f=require("fs");const p=process.env.HUDDLE_TMP;console.log(JSON.parse(f.readFileSync(p+"/workspaces.json")).items.map(w=>({id:w.id,name:w.name,owner:w.owner.email})))'
```

Choose the disposable workspace owned by the account you are viewing in the browser. Substitute
its returned ID below. Save all existing desired state; apply only a harmless notice with the
next generation. No limits, room state or ownership change in this journey.

```sh
export HUDDLE_WORKSPACE_ID=fixture-workspace
export HUDDLE_RESOURCE="http://127.0.0.1:3000/api/admin/v1/workspaces/$HUDDLE_WORKSPACE_ID"
operator "$HUDDLE_RESOURCE" > "$HUDDLE_TMP/before.json"
node <<'NODE'
const fs=require('fs'), p=process.env.HUDDLE_TMP;
const w=JSON.parse(fs.readFileSync(p+'/before.json'));
if(w.suspended_at || w.entitlement_generation > Number.MAX_SAFE_INTEGER-2) throw Error('Use a healthy disposable workspace with room for two generations');
const desired={generation:w.entitlement_generation+1,member_limit:w.member_limit,notice:w.notice,rooms_closed:w.rooms_closed_at!==null,max_participants:w.max_participants,upload_quota_mb:w.upload_quota_mb,invite_signups_per_day:w.invite_signups_per_day};
fs.writeFileSync(p+'/restore.json',JSON.stringify({...desired,generation:desired.generation+1}));
fs.writeFileSync(p+'/notice.json',JSON.stringify({...desired,notice:{text:'Local operator check'}}));
NODE
operator -X PUT --data-binary @"$HUDDLE_TMP/notice.json" "$HUDDLE_RESOURCE/entitlement" > "$HUDDLE_TMP/applied.json"
operator "$HUDDLE_RESOURCE" > "$HUDDLE_TMP/readback.json"
node -e 'const f=require("fs"),p=process.env.HUDDLE_TMP;const w=JSON.parse(f.readFileSync(p+"/readback.json"));const d=JSON.parse(f.readFileSync(p+"/notice.json"));if(w.entitlement_generation!==d.generation||w.notice?.text!==d.notice.text)throw Error("Notice did not converge");console.log("Notice stored; check the owner view, then restore below")'
```

Reload the workspace as its owner and confirm “Local operator check” beneath its heading.
Then restore the saved state using a strictly higher generation. If another operator has
written in the meantime, stop and reconcile their intent rather than overwriting it.

```sh
operator "$HUDDLE_RESOURCE" > "$HUDDLE_TMP/current.json"
node -e 'const f=require("fs"),p=process.env.HUDDLE_TMP;const w=JSON.parse(f.readFileSync(p+"/current.json"));const d=JSON.parse(f.readFileSync(p+"/notice.json"));if(w.entitlement_generation!==d.generation)throw Error("Another write occurred; reconcile before restoring")'
operator -X PUT --data-binary @"$HUDDLE_TMP/restore.json" "$HUDDLE_RESOURCE/entitlement" > "$HUDDLE_TMP/restored.json"
operator "$HUDDLE_RESOURCE" > "$HUDDLE_TMP/final.json"
node -e 'const a=require("node:assert/strict"),f=require("fs"),p=process.env.HUDDLE_TMP;const w=JSON.parse(f.readFileSync(p+"/final.json"));const d=JSON.parse(f.readFileSync(p+"/restore.json"));a.equal(w.entitlement_generation,d.generation);for(const k of ["member_limit","notice","max_participants","upload_quota_mb","invite_signups_per_day"])a.deepEqual(w[k],d[k]);a.equal(w.rooms_closed_at!==null,d.rooms_closed);console.log("Prior state restored")'
rm -rf -- "$HUDDLE_TMP"
unset HUDDLE_ADMIN_TOKEN HUDDLE_TMP HUDDLE_WORKSPACE_ID HUDDLE_RESOURCE
trap - EXIT
```

The local first-journey target is five minutes after tools and the app are ready; cold setup
time is separate. These steps do not authorize mutations on a production install.

## Additional disposable-fixture checks

Set `rooms_closed:true` with a higher generation and confirm
that history remains readable while sending, editing, attachments and calls stop. Authorized
message deletion remains available. Reopen with the next generation; the existing room poll
and focus/manual recovery resume the affected workspace. An equal or lower generation returns
`applied:false` and the current stored state. It never reapplies an old request.

Test suspension with `POST /workspaces/{id}/suspend` and `{"reason":"Local operator check"}`.
An active member sees only a minimal recovery page; a nonmember receives no workspace metadata.
`POST /workspaces/{id}/unsuspend` with `{}` restores access. To test account deactivation, first
transfer any owned workspaces via `POST /workspaces/{id}/owner` with `{"user_id":"fixture-member"}`.
The successor must already be an active member; the transaction gives them a personal office
and makes the previous owner an admin. Deactivate/reactivate with the account POST routes and
`{}`. Environment admins and the last active stored admin are protected. Deactivation refuses
an account that still owns workspaces, invalidates sessions/push subscriptions and revokes calls.
Reactivation does not resurrect old sessions.

Deletion uses `DELETE /workspaces/{id}` with `{"reason":"Local fixture cleanup"}`. An optional
strict `if_match` checks entitlement generation, non-null closure time and current owner in
the deleting transaction; changed state returns `412 WORKSPACE_CHANGED`. Read and reconcile
before another intent, rather than removing the condition to force a retry. See the
[workspace history and conditional-deletion contract](WORKSPACE_HISTORY.md) for replay,
exact count evidence, explicit history gaps and the complete conditional request shape. It is
irreversible for that workspace and its attached history. Repeating it returns the same
`tombstone` (`id`, `deleted_at`) while present. Confirm it in `/deleted-workspaces?since=...`.

## Desired state and batching

`generation` is a positive safe integer. `member_limit`, `max_participants` and
`invite_signups_per_day` are positive integers or null (unlimited). `upload_quota_mb` is a
positive integer up to 8589934591 or null (inherit the install's `WORKSPACE_UPLOAD_QUOTA_MB`;
no quota when that too is empty). `rooms_closed` is a boolean. The first closure timestamp
is retained across repeat closures; reopening clears it. `notice:null` removes the notice.
A notice has 1–140 Unicode characters, optional HTTPS `link_url` without credentials and
optional `link_label` (default `Open`). Owners receive its link, admins its text with “Ask the
owner”, and ordinary members no custom notice. Everyone sees a generic closed-room notice.

`PUT /entitlements` accepts `{"items":[{"workspace_id":"...", ...complete entitlement...}]}`.
The request is limited to 500 items and 2 MiB, including streamed bodies. Process 2000 workspaces
in four chunks. Items commit independently **in input order**, including duplicate workspace
IDs. HTTP 200 means every item succeeded; **HTTP 207 means inspect every item**. The response
has `items` (each with `status`, plus `workspace`/`applied` or `problem`) and `has_errors`.
Retry failed items after reconciliation; successful items need no rollback. Both entitlement
PUT routes are exempt from the full credential's 60-writes-per-rolling-minute budget.
Other writes return 429 and `Retry-After` when that budget is used; changing X-Actor does not
create a new budget.

## Paging and activity

Lists default to 50 and allow at most 100 items. Follow `next_cursor` until null, keeping the
same filters. Cursors are opaque validated keysets over `(created_at,id)`, so tied timestamps
are safe. Account `q` is a literal email substring: `%`, `_` and `\` are not wildcards.
Owned-workspace summaries include at most 100 entries per account with a count and truncation
flag. Tombstones order by `(deleted_at,id)` and accept an inclusive UTC `since` ending in Z.
Activity pages order by UTC day. Timestamps are UTC strings; absent timestamps are null.

`last_active_at` records authorized, unredacted provider observations, at most once per hour.
A call day records at least two distinct authorized people observed in the **same room**.
Two tabs of one person or people in separate rooms do not count. These are observations,
not proof that an unobserved workspace was inactive. Install ID comes from the existing
persistent instance settings row and survives restart/backup restore.

## Enforcement and recovery

The supported deployment has one app process. Write budgets, five-second capacity evidence,
coalescing and follow-up timers live in process memory and reset on restart; persistent database
authority and deleted-room recovery survive it. Multiple independent app processes do not share
those budgets or caches. Healthy targeted revocation aims for the next minute sweep; outages or
backlog can extend it. Inspect value-free `workspace_call_enforcement`/provider diagnostics and restore
provider access rather than interpreting a committed HTTP response as a completed disconnect.

For a mocked stale-consumer example, suppose its last issued generation was 42, then a backup
restores stored generation 39. A GET returning 39 does not authorize replaying old intent blindly.
Compare stored fields with the operator's intended state and issue the complete reconciled state
at generation 43 (or greater than every generation either side has seen). Read it back. Equal or
lower generations still return the stored state with `applied:false`; there is no reset/force
bypass. Recheck install ID continuity too: missing/recreated instance settings are degraded and
require explicit operator restoration or acknowledgment before a future consumer resumes. This
example demonstrates the protocol, not a tested stage-6 consumer.

Call capacity deduplicates an account across tabs, rooms and workspaces. Existing observed
callers can reconnect/move without taking a new seat; access and doors are still checked.
A new caller at either participant limit gets `503 AT_CAPACITY`, `Retry-After: 5`.
Capacity is cached for five seconds, so a short overshoot is accepted. Provider failures admit
rather than locking out everyone, with a value-free server diagnostic. A denial is based on
complete current provider evidence, never a redacted room display.

Upload quota counts attached bytes across room chat and workspace DMs, including soft-deleted
message images that remain retained. Exact quota fits. A refused send preserves its draft and
unattached images and creates no partial thread/message/send key. It is not a physical-disk
quota, an unsent-upload quota or an orphan-reclamation guarantee.

Writes return committed state without waiting for LiveKit. A bounded shared worker revokes
known application users, rechecks authority after waits and retries after 10 and 60 seconds.
A startup/minute sweep repairs retained-token reconnects. Deletion triggers retain trusted
room/previous-owner targets for the one-hour JWT lifetime plus five minutes of skew, even
when the whole users table was removed. An empty/not-found provider result cannot settle a
target early; after the deadline a successful pass settles it. Unknown provider identities
are left alone. Database state is authoritative while provider effects catch up.

Errors are `application/problem+json` with `code`, `status`, `detail`, `fix`, `request_id`
and optional `field`/`retry_after`. Match request_id to the structured server log. Logs omit
bearer credentials, request bodies, account queries and signed settings URLs. A failed network
request has no invented server ID. On an unexpected 500, read the resource/tombstone and
reconcile before one same-intent retry; the outcome may already be committed.
See the [error catalog](#operator-api-errors), [rotation](OPERATIONS.md#rotate-secrets),
[upgrade checklist](MANUAL-INSTALL.md#upgrade-checklist) and [configuration reference](CONFIGURATION.md).

## Owner external settings handoff

Pair `WORKSPACE_SETTINGS_LINK_LABEL` with an HTTPS `WORKSPACE_SETTINGS_LINK_URL` containing
exactly one `{workspaceId}` as a whole path segment or query value, no credentials/fragment.
Only the current active owner can activate it; session, ownership and suspension are rechecked
at activation. It opens in the same tab without a referrer, and no expiring URL is rendered
in page HTML. Closed workspaces allow owner recovery; suspended workspaces do not.

Optional `WORKSPACE_SETTINGS_LINK_SECRET` (at least 32 characters) adds query parameter
`h=v1.<payload>.<signature>`. Payload is base64url without padding of UTF-8 canonical JSON,
in this exact key order: `{"w":workspaceId,"e":currentOwnerEmail,"exp":floor(now/1000)+300,"n":nonce}`.
Nonce is 16 random bytes encoded base64url. Signature is base64url HMAC-SHA256 with the UTF-8
secret over the ASCII bytes `v1.<payload>`. The fixed independent vector is pinned in
`tests/workspace-settings-link.test.mjs`. This repository implements the producer only;
consumer signature/expiry/nonce enforcement remains the external application's responsibility.
The payload is signed, **not encrypted**: it reveals the owner's email and workspace ID to
anyone holding the URL. Treat the whole URL as a short-lived capability, redact `h` in support
material and downstream logs, and keep it out of browser analytics. Never log the URL or handoff.

## Verify changes

Run `make check`, then `make test-admin-api-edge` (Docker required). The second command uses
a real Caddy container and an upstream hit counter, and is also required in the existing CI
check job. Native schemas in `src/lib/admin-api/wire.ts` validate actual route responses;
the same schemas generate OpenAPI and a test refuses committed drift. Regenerate it with
`pnpm exec tsx scripts/generate-admin-api.mts` (or add `--check` to check without writing).
Use a disposable
local instance for the operator journey, browser role/state/320px/zoom checks and real LiveKit
revocation tests. Deployment and production mutation are separate operator actions.

## Private operator API operations

This guide contains the private-network setup, exact request
examples, paging/batch rules and first local operator journey. The machine contract is
[OpenAPI](admin-api.openapi.json). No cloud billing consumer is included.

Before upgrading, take an off-server backup and rehearse migration 0028 against a copy.
It adds durable room cleanup targets and BEFORE-delete triggers for workspace/account cascades,
plus paging indexes. Keep the existing `workspaces_tombstone` trigger. The production entrypoint
creates the usual pre-migration backup. Restore database, image and configuration together for
rollback; do not attempt down migrations or infer safety from an old image merely starting.

Caddy must deny the entire `/api/admin` namespace before proxying. Keep the app's published
port on `127.0.0.1` or `::1`; Compose preflight refuses public/wildcard bindings. Container
startup validates shared environment settings but cannot inspect host bindings. A full token
enables the API; a read token alone leaves it off. A value-free startup line reports this.
Use `make test-admin-api-edge` with Docker to verify the real Caddy normalization and upstream
hit-counter boundary; this command is in the required CI check job alongside `make check`.

Rotate full and read tokens separately with new random values of at least 32 characters,
update private callers and recreate the app container. There is no overlap window: the old
credential immediately stops authenticating when the replacement process starts. To disable
the API, remove the full token and recreate the app. Rotate the optional handoff secret with
the external consumer; previously issued five-minute handoffs then fail its new key. Never
record a signed URL in logs, screenshots, shell history or support reports.

Committed workspace/account state takes effect before asynchronous LiveKit cleanup. The worker
uses four concurrent workspace jobs, eight shared room operations, bounded/coalesced queues,
five-second SDK deadlines and 10/60-second retries. Startup/minute recovery scans retained
room targets and live calls. A provider outage leaves state enforced on new tokens while
already connected calls may lag. Restore provider connectivity and inspect the value-free
`workspace_call_enforcement` diagnostic; avoid repeating successful destructive writes just
to disconnect calls. Deleted targets remain through JWT lifetime plus skew (3900 seconds),
including room-not-found responses, and settle only on a successful pass after that deadline.

## Operator API errors

All enabled API refusals use `application/problem+json`, a stable code and request_id.
Look up the matching structured log; provide its ID without bearer/body/query/handoff values.
Off mode is an intentionally empty 404. A transport failure has no server request_id.

| Code | HTTP / channel | Recovery |
| --- | --- | --- |
| <a id="ADMIN_API_UNAUTHORIZED"></a>`ADMIN_API_UNAUTHORIZED` | 401, Bearer challenge | Configure the full/read credential privately; no mutation. |
| <a id="ADMIN_API_READ_ONLY"></a>`ADMIN_API_READ_ONLY` | 403 | Use the full credential for writes; no mutation. |
| <a id="X_ACTOR_MISSING"></a>`X_ACTOR_MISSING` | 400 | Supply a single-line asserted email or worker:name. |
| <a id="INVALID_FIELD"></a>`INVALID_FIELD`, <a id="NOTICE_TOO_LONG"></a>`NOTICE_TOO_LONG` | 400 | Correct field/type/range; notice max 140 Unicode characters; no mutation for that item. |
| <a id="INVALID_CURSOR"></a>`INVALID_CURSOR` | 400 | Keep list filters; ordinary lists may restart. History reads require their retained checkpoint and must not silently reset it. |
| <a id="HISTORY_DIVERGED"></a>`HISTORY_DIVERGED` | 409 | Stop replay; reconcile install identity, epoch and retained event anchors with external durable state. |
| <a id="HISTORY_GAP"></a>`HISTORY_GAP`, <a id="HISTORY_BOUNDARY_UNCERTAIN"></a>`HISTORY_BOUNDARY_UNCERTAIN` | 409 | Hold dependent operations. Missing or overlapping commit evidence is not an exact count; never substitute today's count. |
| <a id="HISTORY_UNAVAILABLE"></a>`HISTORY_UNAVAILABLE` | 503 | Restore trusted install/history metadata and reconcile before resuming. GET never repairs it. |
| <a id="HISTORY_NOT_YET_CREATED"></a>`HISTORY_NOT_YET_CREATED` | 404 | No committed existence is known at this past boundary; this does not assert the workspace is currently absent. |
| <a id="WORKSPACE_CHANGED"></a>`WORKSPACE_CHANGED` | 412 | Conditional deletion did not commit. Read and reconcile current generation, closure and owner before proposing another deletion. |
| <a id="INVALID_JSON"></a>`INVALID_JSON` | 400 | Send valid JSON; no mutation. |
| <a id="UNSUPPORTED_MEDIA_TYPE"></a>`UNSUPPORTED_MEDIA_TYPE` | 415 | Send application/json; no mutation. |
| <a id="REQUEST_TOO_LARGE"></a>`REQUEST_TOO_LARGE` | 413 | Chunk below 2 MiB and 500 items; no mutation. |
| <a id="METHOD_NOT_ALLOWED"></a>`METHOD_NOT_ALLOWED` | 405 | Use the method in Allow. |
| <a id="ADMIN_API_NOT_FOUND"></a>`ADMIN_API_NOT_FOUND` | 404 | Use a documented endpoint. |
| <a id="WORKSPACE_NOT_FOUND"></a>`WORKSPACE_NOT_FOUND`, <a id="ACCOUNT_NOT_FOUND"></a>`ACCOUNT_NOT_FOUND` | 404 | Read current IDs/deletion list; resources may be gone. Member state conceals outsiders identically. |
| <a id="OWNER_PROTECTED"></a>`OWNER_PROTECTED` | 409 / action | Choose a current active member; transfer owned workspaces before deactivation. Owner-only handoff remains owner-only. |
| <a id="ADMIN_PROTECTED"></a>`ADMIN_PROTECTED`, <a id="LAST_ADMIN"></a>`LAST_ADMIN` | 409 | Keep the environment admin and one active stored admin; no mutation. |
| <a id="RATE_LIMITED"></a>`RATE_LIMITED` | 429 | Wait Retry-After. One full-token budget, 60 writes/minute; both entitlement PUTs exempt. |
| <a id="ADMIN_API_INTERNAL_ERROR"></a>`ADMIN_API_INTERNAL_ERROR` | 500 | Outcome may be committed. Read resource/tombstone, reconcile, then one same-intent retry. Contact operator with request_id. |
| <a id="UNAUTHENTICATED"></a>`UNAUTHENTICATED` | 401 / action | Sign in again using the safe local return path. |
| <a id="ROOM_REQUIRED"></a>`ROOM_REQUIRED` | 400 token | Request the selected room. |
| <a id="WORKSPACE_ACCESS_DENIED"></a>`WORKSPACE_ACCESS_DENIED`, <a id="DOOR_CLOSED"></a>`DOOR_CLOSED`, <a id="KNOCK_REQUIRED"></a>`KNOCK_REQUIRED` | 403 token | Choose an authorized room, wait for its door or knock. Existing call is preserved on a new-room refusal. |
| <a id="WORKSPACE_SUSPENDED"></a>`WORKSPACE_SUSPENDED`, <a id="ROOMS_CLOSED"></a>`ROOMS_CLOSED` | 403 token / action | Read the scoped recovery notice, contact operator/owner, then focus or Check again. |
| <a id="AT_CAPACITY"></a>`AT_CAPACITY` | 503 token | Retry after five seconds. Existing authorized callers may reconnect; provider failure admits with a diagnostic. |
| <a id="LIVEKIT_NOT_CONFIGURED"></a>`LIVEKIT_NOT_CONFIGURED`, <a id="LIVEKIT_REQUEST_FAILED"></a>`LIVEKIT_REQUEST_FAILED`, <a id="TOKEN_GENERATION_FAILED"></a>`TOKEN_GENERATION_FAILED`, <a id="PARTICIPANTS_READ_FAILED"></a>`PARTICIPANTS_READ_FAILED` | 500 token/participants | Operator repairs provider configuration/connectivity; retry manually. |
| <a id="WORKSPACE_STATE_UNAVAILABLE"></a>`WORKSPACE_STATE_UNAVAILABLE` | 500 state | Keep the previous view and retry; contact operator with request_id. |
| <a id="UPLOAD_QUOTA_EXCEEDED"></a>`UPLOAD_QUOTA_EXCEEDED` | chat action | Draft/images remain. Ask owner to increase attached-image quota; deleting a message does not immediately free retained bytes. |
| <a id="SETTINGS_HANDOFF_FAILED"></a>`SETTINGS_HANDOFF_FAILED` | action | One manual retry, then operator reference requestId. No workspace mutation. |
| <a id="SIGNIN_VERIFY_FAILED"></a>`SIGNIN_VERIFY_FAILED` | 500 verify | Session outcome may be incomplete; request a fresh sign-in link, then operator reference request_id. |

Configuration errors stop before the database opens/build starts and never print secret values:
`PROD_ENV_ADMIN_API_TOKEN`, `PROD_ENV_ADMIN_API_READ_TOKEN` (minimum 32 characters),
`PROD_ENV_ADMIN_API_TOKEN_CONFLICT` (credentials must differ),
`PROD_ENV_WORKSPACE_SETTINGS_LINK_PAIR` (label/URL together, secret requires them),
`PROD_ENV_WORKSPACE_SETTINGS_LINK_URL` (HTTPS, one whole placeholder, no credentials/fragment),
`PROD_ENV_WORKSPACE_SETTINGS_LINK_SECRET` (minimum 32), `PROD_ENV_LIMIT` (positive integer or
empty), and preflight-only `PROD_ENV_ADMIN_API_BIND_ADDRESS` (loopback published app ports).
Fix the named configuration and recreate/check again; no database mutation occurred.
