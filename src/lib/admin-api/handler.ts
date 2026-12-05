import { nanoid } from "nanoid";
import { problemResponse } from "@/lib/problem";
import { scheduleWorkspaceCallEnforcement } from "@/lib/livekit/workspace-effects";
import { AdminApiError, authorize, identifier, objectBody, readJson } from "./protocol";
import { readAdminResource, writeAdminResource, type AdminResult } from "./service";

const LIMIT = Symbol.for("huddlecafe.admin-write-window");
type WindowHolder = { [LIMIT]?: number[] };
function reserveWrite(now: number): number {
  const holder = globalThis as WindowHolder;
  const times = (holder[LIMIT] ?? []).filter((at) => at > now - 60_000);
  holder[LIMIT] = times;
  if (times.length >= 60) return Math.max(1, Math.ceil((times[0] + 60_000 - now) / 1000));
  times.push(now); return 0;
}

function routeMethods(parts: string[]): string[] | null {
  if (parts.length === 1 && ["install", "deleted-workspaces"].includes(parts[0])) return ["GET"];
  if (parts[0] === "workspace-history" && parts.length <= 2) return ["GET"];
  if (parts.length === 1 && parts[0] === "entitlements") return ["PUT"];
  if (parts[0] === "workspaces") {
    if (parts.length === 1) return ["GET"];
    if (parts.length === 2) return ["GET", "DELETE"];
    if (parts.length === 3) {
      if (parts[2] === "activity") return ["GET"];
      if (parts[2] === "entitlement") return ["PUT"];
      if (["owner", "suspend", "unsuspend"].includes(parts[2])) return ["POST"];
    }
  }
  if (parts[0] === "accounts") {
    if (parts.length <= 2) return ["GET"];
    if (parts.length === 3 && ["deactivate", "reactivate"].includes(parts[2])) return ["POST"];
  }
  return null;
}

function errorResponse(error: unknown, instance: string, requestId: string): Response {
  const known = error instanceof AdminApiError ? error : new AdminApiError(500, "ADMIN_API_INTERNAL_ERROR", "Read the resource or tombstone and reconcile the stored state before one same-intent retry. Contact the operator with request_id if it persists.");
  if (known.code === "ADMIN_API_OFF") return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  const response = problemResponse({ status: known.status, code: known.code, title: known.message, detail: known.message,
    fix: known.fix, requestId, ...(known.field ? { extra: { field: known.field } } : {}) }, instance);
  if (known.status === 401) response.headers.set("WWW-Authenticate", "Bearer");
  return response;
}

/** Every exported HTTP method goes through the same disabled and bearer boundary. */
export async function handleAdminRequest(request: Request, options: { env?: Record<string, string | undefined> } = {}): Promise<Response> {
  const requestId = nanoid(12);
  let actor: string | null = null, readOnly = false, outcome = "error", action = "unknown", target: string | null = null;
  let response: Response;
  let itemOutcomes: { workspace_id: string | null; status: number }[] | undefined;
  const url = new URL(request.url);
  const match = /^\/api\/admin\/v1(?:\/(.*?))?\/?$/.exec(url.pathname);
  const parts = match?.[1]?.split("/") ?? [];
  const instance = match ? `/api/admin/v1/${parts.filter((part) => /^[\w-]{1,100}$/.test(part)).join("/")}` : "/api/admin";
  try {
    ({ actor, readOnly } = authorize(request, options.env));
    const methods = match ? routeMethods(parts) : null;
    if (!methods) throw new AdminApiError(404, "ADMIN_API_NOT_FOUND", "Use a documented Admin API route.");
    const allow = [...methods, ...(methods.includes("GET") ? ["HEAD"] : []), "OPTIONS"].join(", ");
    if (request.method === "OPTIONS") response = new Response(null, { status: 204, headers: { Allow: allow, "Cache-Control": "no-store" } });
    else if (!methods.includes(request.method === "HEAD" ? "GET" : request.method)) {
      response = errorResponse(new AdminApiError(405, "METHOD_NOT_ALLOWED", "Use the method listed in Allow."), instance, requestId); response.headers.set("Allow", allow);
    } else {
      if (parts[1]) target = identifier(parts[1]);
      action = `${request.method === "HEAD" ? "GET" : request.method} ${parts[0]}${parts.length === 3 ? `/${parts[2]}` : ""}`;
      const write = !["GET", "HEAD"].includes(request.method);
      if (write && !(request.method === "PUT" && ["entitlements", "entitlement"].includes(parts.at(-1)!))) {
        const retryAfter = reserveWrite(Date.now());
        if (retryAfter) {
          response = problemResponse({ status: 429, code: "RATE_LIMITED", title: "Write rate exceeded", detail: "The full credential allows 60 writes per minute.", fix: "Wait for Retry-After before retrying.", retryAfter, requestId }, instance);
          outcome = "RATE_LIMITED";
          return request.method === "HEAD" ? new Response(null, response) : response;
        }
      }
      const effects = new Set<string>();
      let result: AdminResult;
      if (!write) result = readAdminResource(parts, url);
      else {
        const body = await readJson(request);
        if (parts.join("/") === "entitlements") {
          const { items } = objectBody(body, ["items"]);
          if (!Array.isArray(items) || items.length > 500) throw new AdminApiError(400, "INVALID_FIELD", "Send at most 500 items.", "items");
          itemOutcomes = [];
          const results: Record<string, unknown>[] = [];
          for (let index = 0; index < items.length; index++) {
            const item: unknown = items[index];
            let id: string | null = null;
            try {
              if (!item || typeof item !== "object" || Array.isArray(item)) throw new AdminApiError(400, "INVALID_FIELD");
              const { workspace_id, ...entitlement } = item as Record<string, unknown>;
              id = identifier(workspace_id);
              const written = writeAdminResource("PUT", ["workspaces", id, "entitlement"], entitlement);
              written.effects.forEach((key) => effects.add(key));
              itemOutcomes!.push({ workspace_id: id, status: written.status });
              results.push({ workspace_id: id, status: written.status, ...(written.data as object) });
            } catch (error) {
              const failure = errorResponse(error, "/api/admin/v1/entitlements", `${requestId}.${index}`);
              itemOutcomes!.push({ workspace_id: id, status: failure.status });
              results.push({ workspace_id: id, status: failure.status, problem: await failure.json() });
            }
          }

          const hasErrors = results.some((item) => Number(item.status) >= 400);
          result = { status: hasErrors ? 207 : 200, data: { items: results, has_errors: hasErrors }, effects: [] };
        } else result = writeAdminResource(request.method, parts, body);
      }
      result.effects.forEach((key) => effects.add(key));
      // Committed state is authoritative even if scheduling fails. Worker/sweep retries it.
      for (const id of effects) {
        try { scheduleWorkspaceCallEnforcement(id); } catch { console.error(JSON.stringify({ service: "admin_api_effects", request_id: requestId, outcome: "scheduling_failed" })); }
      }
      response = Response.json(result.data, { status: result.status, headers: { "Cache-Control": "no-store", "X-Request-Id": requestId } });
    }
    outcome = response.status < 400 ? "ok" : `http_${response.status}`;
  } catch (error) {
    response = errorResponse(error, instance, requestId);
    outcome = error instanceof AdminApiError ? error.code : "ADMIN_API_INTERNAL_ERROR";
  } finally {
    console.info(JSON.stringify({ timestamp: new Date().toISOString(), request_id: requestId,
      service: readOnly ? "admin_api_read_token" : "admin_api_token", actor_asserted: actor,
      action, target, outcome, ...(itemOutcomes ? { items: itemOutcomes } : {}) }));
  }
  return request.method === "HEAD" ? new Response(null, response) : response;
}
