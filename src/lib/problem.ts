import { nanoid } from "nanoid";
import type { FailureContext } from "./stage5-feedback";

export type ProblemExtensions = {
  field?: string;
  contact?: string;
  waitlist_url?: string;
  reason?: "knock" | "closed";
};

export type Problem = {
  entry?: Pick<FailureContext, "operation" | "result" | "recovery" | "docs">;
  status: number;
  code: string;
  title: string;
  detail: string;
  /** What the person can do about it. */
  fix?: string;
  /** Seconds before trying again helps, when it does. */
  retryAfter?: number;
  /** Extension members a caller needs to word the answer (RFC 9457 allows them). */
  extra?: ProblemExtensions;
  /** Reuse the ID created by the request boundary so its log and response match. */
  requestId?: string;
};

/**
 * An API refusal as `application/problem+json` (RFC 9457): HTTP status, a
 * stable `code` callers branch on, plain `title`/`detail`/`fix`, and a
 * `request_id` to find the matching log line. Never a secret or a stack.
 */
export function problemResponse(problem: Problem, instance?: string): Response {
  // Pick only public string extensions, including at untyped/runtime boundaries.
  // Never spread arbitrary nested data or let it overwrite a core problem member.
  const extra = Object.fromEntries(Object.entries(problem.extra ?? {}).filter(([key, value]) =>
    (["field", "contact", "waitlist_url"].includes(key) && typeof value === "string") ||
    (key === "reason" && (value === "knock" || value === "closed"))));
  const body = {
    ...extra,
    type: "about:blank",
    title: problem.title,
    status: problem.status,
    detail: problem.detail,
    ...(instance ? { instance } : {}),
    code: problem.code,
    ...(problem.entry ? { operation: problem.entry.operation, result: problem.entry.result, recovery: problem.entry.recovery, docs: problem.entry.docs } : {}),
    ...(problem.fix ? { fix: problem.fix } : {}),
    request_id: problem.requestId ?? nanoid(12),
    ...(problem.retryAfter !== undefined ? { retry_after: problem.retryAfter } : {}),
  };
  const headers: Record<string, string> = { "Content-Type": "application/problem+json", "Cache-Control": "no-store" };
  if (problem.retryAfter !== undefined) headers["Retry-After"] = String(problem.retryAfter);
  return new Response(JSON.stringify(body), { status: problem.status, headers });
}
