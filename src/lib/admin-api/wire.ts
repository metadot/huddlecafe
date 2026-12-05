import { z } from "zod";

const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const timestamp = z.iso.datetime().nullable();
const httpsUrl = z.string().max(2048).refine((value) => {
  try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password; } catch { return false; }
}).meta({ format: "uri", description: "HTTPS only; user information is forbidden." });
const noticeText = z.string().trim().min(1).refine((value) => [...value].length <= 140).meta({ maxLength: 140 });
const label = z.string().trim().min(1).max(80);
const noticeInput = z.strictObject({ text: noticeText, link_url: httpsUrl.nullable().optional().default(null), link_label: label.optional().default("Open") });
const noticeOutput = z.strictObject({ text: noticeText, link_url: httpsUrl.nullable(), link_label: label });

/** Shared by the actual request parser and the generated input contract. */
export const entitlementSchema = z.strictObject({
  generation: positive, member_limit: positive.nullable(), notice: noticeInput.nullable(), rooms_closed: z.boolean(),
  max_participants: positive.nullable(), upload_quota_mb: positive.max(8589934591).nullable(), invite_signups_per_day: positive.nullable(),
});
const Workspace = z.strictObject({
  id: z.string(), name: z.string(), slug: z.string(), owner: z.strictObject({ id: z.string(), name: z.string(), email: z.string() }),
  created_by: z.string().nullable(), created_at: timestamp, active_member_count: count, last_active_at: timestamp,
  default_office_id: z.string().nullable(), member_limit: positive.nullable(), max_participants: positive.nullable(),
  upload_quota_mb: positive.max(8589934591).nullable(), invite_signups_per_day: positive.nullable(), notice: noticeOutput.nullable(),
  rooms_closed_at: timestamp, suspended_at: timestamp, suspended_reason: z.string().nullable(), entitlement_generation: count,
});
const Account = z.strictObject({
  id: z.string(), email: z.string(), name: z.string(), status: z.enum(["active", "deactivated"]), instance_admin_source: z.string().nullable(),
  created_at: timestamp, deactivated_at: timestamp, owned_workspace_count: count,
  owned_workspaces: z.array(z.strictObject({ id: z.string(), name: z.string() })).max(100), owned_workspaces_truncated: z.boolean(),
});
const Problem = z.strictObject({
  type: z.string(), title: z.string(), status: z.number().int().min(400).max(599), detail: z.string(),
  instance: z.string().optional(), code: z.string(), fix: z.string().optional(), request_id: z.string(),
  retry_after: z.number().int().nonnegative().optional(), field: z.string().optional(),
});
const Tombstone = z.strictObject({ id: z.string(), deleted_at: timestamp });
const page = <T extends z.ZodType>(item: T) => z.strictObject({ items: z.array(item).max(100), next_cursor: z.string().nullable() });
const Applied = z.strictObject({ workspace: Workspace, applied: z.boolean() });
const Batch = z.strictObject({ items: z.array(z.union([
  z.strictObject({ workspace_id: z.string(), status: z.literal(200), workspace: Workspace, applied: z.boolean() }),
  z.strictObject({ workspace_id: z.string().nullable(), status: z.number().int().min(400).max(599), problem: Problem }),
])).max(500), has_errors: z.boolean() });
const Empty = z.strictObject({});
const Reason = z.strictObject({ reason: z.string().refine((value) => {
  const cleaned = value.replace(/\s+/gu, " ").trim(); return cleaned.length > 0 && [...cleaned].length <= 280;
}).meta({ description: "Whitespace is collapsed; the resulting reason has 1–280 Unicode characters." }) });
const Owner = z.strictObject({ user_id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/) });
export const workspaceDeletionSchema = Reason.extend({
  if_match: z.strictObject({
    entitlement_generation: count,
    rooms_closed_at: z.iso.datetime({ offset: false }),
    owner_id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  }).optional(),
});
const HistoryMetadata = z.strictObject({ install_id: z.string(), epoch: z.string(), complete_since: timestamp });
const HistoryEvent = z.strictObject({
  sequence: positive, event_id: z.string(), workspace_id: z.string(), created_by: z.string().nullable(), created_at: timestamp,
  kind: z.enum(["baseline", "deleted_baseline", "created", "members", "account", "deleted"]), active_member_count: count,
  captured_at: z.iso.datetime(), transaction: z.strictObject({
    id: z.string(), started_at: timestamp, before_commit_at: timestamp, observed_commit_at: timestamp, clock_valid: z.boolean(),
  }).nullable(),
});
const HistoryPage = HistoryMetadata.extend({ retention: z.literal("unbounded"), high_watermark: z.string(), checkpoint: z.string(), items: z.array(HistoryEvent).max(100), next_cursor: z.string().nullable() });
const HistorySnapshot = HistoryMetadata.extend({
  id: z.string(), created_by: z.string().nullable(), created_at: timestamp, creator_history_complete: z.boolean(),
  first_workspace_id: z.string().nullable(), lifecycle_complete: z.boolean(), as_of: z.union([z.literal("creation"), z.iso.datetime()]),
  active_member_count: count, deleted: z.boolean(), evidence: z.strictObject({ sequence: positive, event_id: z.string() }),
});

export const adminWireSchemas = {
  Workspace, Account, Entitlement: entitlementSchema, Applied, Problem, Tombstone,
  WorkspacePage: page(Workspace), AccountPage: page(Account), DeletedPage: page(Tombstone),
  Activity: z.strictObject({ last_active_at: timestamp, observed_activity_only: z.literal(true), items: z.array(z.strictObject({ day: z.iso.date() })).max(100), next_cursor: z.string().nullable() }),
  Install: z.strictObject({ api_version: z.literal(1), install_id: z.string().nullable(), version: z.string(), commit: z.string(), status: z.enum(["ok", "degraded"]), policy: z.strictObject({ signup_policy: z.string(), workspace_creation: z.string() }) }),
  Batch, Empty, Reason, Owner, WorkspaceDeletion: workspaceDeletionSchema, HistoryEvent, HistoryPage, HistorySnapshot,
  // Only the envelope is validated as a whole: malformed items get independent problems.
  BatchInput: z.strictObject({ items: z.array(z.unknown()).max(500) }).meta({ description: "Each item should contain workspace_id and a complete Entitlement. Invalid items produce ordered item problems; they do not invalidate other items." }),
};
type SchemaName = keyof typeof adminWireSchemas;
type Operation = { method: "get" | "put" | "post" | "delete"; path: string; response: SchemaName; input?: SchemaName; list?: boolean };
/** Explicit operation/status matrix; HEAD and OPTIONS inherit the authenticated route boundary. */
export const adminOperations: Operation[] = [
  { method: "get", path: "/install", response: "Install" },
  { method: "get", path: "/workspace-history", response: "HistoryPage", list: true },
  { method: "get", path: "/workspace-history/{id}", response: "HistorySnapshot" },
  { method: "get", path: "/workspaces", response: "WorkspacePage", list: true },
  { method: "get", path: "/workspaces/{id}", response: "Workspace" },
  { method: "delete", path: "/workspaces/{id}", response: "Tombstone", input: "WorkspaceDeletion" },
  { method: "get", path: "/workspaces/{id}/activity", response: "Activity", list: true },
  { method: "put", path: "/workspaces/{id}/entitlement", response: "Applied", input: "Entitlement" },
  { method: "put", path: "/entitlements", response: "Batch", input: "BatchInput" },
  { method: "post", path: "/workspaces/{id}/suspend", response: "Workspace", input: "Reason" },
  { method: "post", path: "/workspaces/{id}/unsuspend", response: "Workspace", input: "Empty" },
  { method: "post", path: "/workspaces/{id}/owner", response: "Workspace", input: "Owner" },
  { method: "get", path: "/deleted-workspaces", response: "DeletedPage", list: true },
  { method: "get", path: "/accounts", response: "AccountPage", list: true },
  { method: "get", path: "/accounts/{id}", response: "Account" },
  { method: "post", path: "/accounts/{id}/deactivate", response: "Account", input: "Empty" },
  { method: "post", path: "/accounts/{id}/reactivate", response: "Account", input: "Empty" },
];

export function generateAdminApiContract() {
  const registry = z.registry<{ id: string }>();
  for (const [id, schema] of Object.entries(adminWireSchemas)) registry.add(schema, { id });
  const schemas = z.toJSONSchema(registry, { io: "input", uri: (id) => `#/components/schemas/${id}` }).schemas;
  // Component anchors already identify these resources; a fragment $id is not a base URI.
  for (const schema of Object.values(schemas)) { delete schema.$id; delete schema.$schema; }
  const ref = (name: SchemaName) => ({ $ref: `#/components/schemas/${name}` });
  const json = (name: SchemaName) => ({ "application/json": { schema: ref(name) } });
  const paths: Record<string, Record<string, unknown>> = {};
  for (const operation of adminOperations) {
    const { method, path, response, input, list } = operation;
    const parameters: Record<string, unknown>[] = [];
    if (path.includes("{id}")) parameters.push({ name: "id", in: "path", required: true, schema: { type: "string", pattern: "^[A-Za-z0-9_-]{1,100}$" } });
    if (input) parameters.push({ name: "X-Actor", in: "header", required: true, schema: { type: "string", maxLength: 320 }, description: "Asserted email or worker:name, at most 320 UTF-8 bytes; provenance only, not authenticated identity." });
    if (list) parameters.push({ name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } }, { name: "cursor", in: "query", schema: { type: "string", maxLength: 2048 }, description: "Opaque keyset cursor; retain the same filters." });
    if (path === "/accounts") parameters.push({ name: "q", in: "query", schema: { type: "string", maxLength: 254 }, description: "Literal email substring; percent and underscore are not wildcards." });
    if (path === "/deleted-workspaces") parameters.push({ name: "since", in: "query", schema: { type: "string", format: "date-time", default: "1970-01-01T00:00:00.000Z" }, description: "Inclusive UTC timestamp ending in Z." });
    if (path === "/workspace-history") parameters.push({ name: "until", in: "query", schema: { type: "string", maxLength: 2048 }, description: "Pin the first page's opaque high_watermark while paging. Resume later without until." });
    if (path === "/workspace-history/{id}") parameters.push({ name: "at", in: "query", required: true, schema: { type: "string" }, description: "creation or a past ISO UTC boundary. Missing, uncertain or incomplete evidence is refused; current count is never substituted." }, { name: "cursor", in: "query", required: true, schema: { type: "string", maxLength: 2048 }, description: "Last durably recorded history checkpoint; validates continuity in the same snapshot transaction." });
    const responses = {
      "200": { description: "Stored state. Writes commit before call effects.", content: json(response) },
      ...(response === "Batch" ? { "207": { description: "One or more items failed; inspect every item.", content: json(response) } } : {}),
      default: { description: "Typed refusal or failure. Disabled API returns an empty 404. Read back unknown outcomes before retrying.", headers: { "Retry-After": { schema: { type: "integer" } }, "WWW-Authenticate": { schema: { type: "string" } } }, content: { "application/problem+json": { schema: ref("Problem") } } },
    };
    (paths[path] ??= {})[method] = { operationId: `${method}_${path.slice(1).replaceAll("/", "_").replaceAll(/[{}]/g, "")}`, summary: `${method.toUpperCase()} ${path}`, parameters, responses, ...(input ? { requestBody: { required: true, content: json(input) } } : {}) };
  }
  return {
    openapi: "3.1.0",
    info: { title: "Huddle Cafe private operator API", version: "1.0.0", description: "Private network only. Full token enables the API; read token alone leaves every method off (empty 404). GET supports authenticated HEAD; authenticated OPTIONS returns 204 and Allow. JSON writes require X-Actor and at most 2097152 bytes. Full credential permits 60 writes per rolling minute except both entitlement PUT paths. Every response is no-store. Dates are UTC; null limits mean unlimited except upload_quota_mb inherits the install default. Notice null removes it; rooms_closed false reopens. Generations only advance. No billing or external consumer is implemented." },
    servers: [{ url: "http://127.0.0.1:3000/api/admin/v1" }], security: [{ operatorBearer: [] }], paths,
    components: { securitySchemes: { operatorBearer: { type: "http", scheme: "bearer", description: "Full or distinct read-only credential, minimum 32 characters." } }, schemas },
  };
}
