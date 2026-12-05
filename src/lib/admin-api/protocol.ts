import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { entitlementSchema, workspaceDeletionSchema } from "./wire";

export function parseWorkspaceDeletion(input: unknown) {
  const parsed = workspaceDeletionSchema.safeParse(input);
  if (!parsed.success) throw new AdminApiError(400, "INVALID_FIELD", "Supply a reason and, when conditional, all documented if_match fields.", parsed.error.issues[0]?.path.join("."));
  return parsed.data;
}

/** Errors carry public, fixed wording, never an underlying exception or input. */
export class AdminApiError extends Error {
  constructor(public status: number, public code: string, public fix = "Check the documented request fields and try again.", public field?: string) {
    super(code.toLowerCase().replaceAll("_", " "));
  }
}

export type Entitlement = z.infer<typeof entitlementSchema>;

export function parseEntitlement(input: unknown): Entitlement {
  const parsed = entitlementSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  const field = parsed.error.issues[0]?.path.join(".");
  const text = (input as { notice?: { text?: unknown } } | null)?.notice?.text;
  if (typeof text === "string" && [...text].length > 140) throw new AdminApiError(400, "NOTICE_TOO_LONG", "Use at most 140 characters for notice.text.", "notice.text");
  throw new AdminApiError(400, "INVALID_FIELD", "Supply every entitlement field with its documented type and range.", field);
}

export function objectBody(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !keys.includes(key)) || keys.some((key) => !Object.hasOwn(input, key))) {
    throw new AdminApiError(400, "INVALID_FIELD");
  }
  return input as Record<string, unknown>;
}

export function identifier(input: unknown): string {
  if (typeof input !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(input)) throw new AdminApiError(400, "INVALID_FIELD", "Use a resource ID, not its slug or URL.");
  return input;
}

export function reason(input: unknown): string {
  if (typeof input !== "string") throw new AdminApiError(400, "INVALID_FIELD", "Supply a reason.", "reason");
  const value = input.replace(/\s+/gu, " ").trim();
  if (!value || [...value].length > 280) throw new AdminApiError(400, "INVALID_FIELD", "Use a reason of 1–280 characters.", "reason");
  return value;
}

type Environment = Record<string, string | undefined>;
const digest = (value: string) => createHash("sha256").update(value).digest();
export function authorize(request: Request, env: Environment = process.env): { readOnly: boolean; actor: string | null } {
  const full = env.ADMIN_API_TOKEN, read = env.ADMIN_API_READ_TOKEN;
  if (!full || [...full].length < 32 || (read && ([...read].length < 32 || timingSafeEqual(digest(full), digest(read))))) throw new AdminApiError(404, "ADMIN_API_OFF");
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([^\s]+)$/i.exec(header);
  const supplied = digest(match?.[1] ?? "");
  // Always compare fixed-size digests; token length is not an oracle.
  const isFull = timingSafeEqual(supplied, digest(full));
  const isRead = timingSafeEqual(supplied, digest(read ?? ""));
  if (!match || (!isFull && !(read && isRead))) throw new AdminApiError(401, "ADMIN_API_UNAUTHORIZED", "Configure a valid Admin API bearer credential privately.");
  const write = !["GET", "HEAD", "OPTIONS"].includes(request.method);
  if (write && !isFull) throw new AdminApiError(403, "ADMIN_API_READ_ONLY", "Use the full credential for writes.");
  const actor = request.headers.get("x-actor");
  if (write && !actor) throw new AdminApiError(400, "X_ACTOR_MISSING", "Set X-Actor to an asserted email or worker:name.");
  if (actor && (Buffer.byteLength(actor) > 320 || /[\r\n\x00-\x1f\x7f]/.test(actor) || !/^(?:worker:[A-Za-z0-9_.-]{1,100}|[^\s@]+@[^\s@]+\.[^\s@]+)$/.test(actor))) throw new AdminApiError(400, "INVALID_FIELD", "Use a single-line asserted email or worker:name.", "X-Actor");
  return { readOnly: !isFull, actor };
}

export const MAX_BODY_BYTES = 2_097_152;
export async function readJson(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") throw new AdminApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Send application/json.");
  const length = request.headers.get("content-length");
  if (length && Number(length) > MAX_BODY_BYTES) throw new AdminApiError(413, "REQUEST_TOO_LARGE", "Chunk requests below 2 MiB and 500 items.");
  const reader = request.body?.getReader();
  if (!reader) throw new AdminApiError(400, "INVALID_JSON", "Send a JSON object.");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) { await reader.cancel(); throw new AdminApiError(413, "REQUEST_TOO_LARGE", "Chunk requests below 2 MiB and 500 items."); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks, size).toString("utf8")); } catch { throw new AdminApiError(400, "INVALID_JSON", "Send valid JSON."); }
}

export type CursorTuple = [number | string, string];
export function encodeCursor(kind: string, filter: string, tuple: CursorTuple): string {
  return Buffer.from(JSON.stringify({ v: 1, kind, filter, tuple })).toString("base64url");
}
export function decodeCursor(value: string, kind: string, filter: string): CursorTuple {
  try {
    if (!/^[A-Za-z0-9_-]{1,2048}$/.test(value)) throw new Error();
    const raw = Buffer.from(value, "base64url"); if (raw.toString("base64url") !== value) throw new Error();
    const parsed = JSON.parse(raw.toString("utf8"));
    if (parsed.v !== 1 || parsed.kind !== kind || parsed.filter !== filter || !Array.isArray(parsed.tuple) || parsed.tuple.length !== 2 || !["number", "string"].includes(typeof parsed.tuple[0]) || (typeof parsed.tuple[0] === "number" && (!Number.isSafeInteger(parsed.tuple[0]) || parsed.tuple[0] < 0)) || typeof parsed.tuple[1] !== "string" || parsed.tuple[1].length > 100) throw new Error();
    return parsed.tuple;
  } catch { throw new AdminApiError(400, "INVALID_CURSOR", "Restart this list with the same filters and no cursor."); }
}

export function pageLimit(url: URL): number {
  const text = url.searchParams.get("limit") ?? "50";
  if (!/^\d+$/.test(text) || Number(text) < 1 || Number(text) > 100) throw new AdminApiError(400, "INVALID_FIELD", "Use limit 1–100.", "limit");
  return Number(text);
}
