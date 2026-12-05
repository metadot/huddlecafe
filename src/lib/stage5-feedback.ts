import { nanoid } from "nanoid";

export type EntryOperation = "issue-invite-request" | "send-invites" | "check-invites" | "replace-invite-link" | "save-new-member-tenancy" | "join-workspace" | "read-invite-settings" | "read-onboarding" | "dismiss-notice";
export type FailureContext = {
  code: string; operation: EntryOperation; fix: string; docs: string;
  result: "none" | "partial" | "complete" | "unknown";
  recovery: "retry" | "read-first" | "ask-human";
  reference?: string; retryAfter?: number;
};
export type EntryFailure = FailureContext & { success: false; error: string; data?: never };
const docs = "CONTRIBUTING.md#invitation-and-notice-errors";

/** Diagnostic references are not credentials, dedupe identities or authority. */
export function feedbackReference(candidate?: string): string {
  return candidate && /^[A-Za-z0-9_-]{8,32}$/.test(candidate) ? candidate : nanoid(12);
}

export function entryFailure(operation: EntryOperation, code: string, error: string, options: Partial<Omit<FailureContext, "operation" | "code">> = {}): EntryFailure {
  return { success: false, code, operation, error,
    fix: options.fix ?? "Check your current access, then try again. Ask whoever runs this install if it persists.",
    docs, result: options.result ?? "none", recovery: options.recovery ?? "retry",
    ...(options.reference ? { reference: feedbackReference(options.reference) } : {}),
    ...(options.retryAfter !== undefined && Number.isFinite(options.retryAfter) ? { retryAfter: Math.max(0, Math.min(86400, Math.ceil(options.retryAfter))) } : {}),
  };
}

/** Keep only error class/code and source frame locations, never error messages or SQL. */
export function sanitizedCause(cause: unknown) {
  const error = cause as { name?: unknown; code?: unknown; stack?: unknown } | null;
  const name = typeof error?.name === "string" && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "Error";
  const code = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,40}$/.test(error.code) ? error.code : undefined;
  const frames = typeof error?.stack === "string" ? error.stack.split("\n").filter((line) => /^\s*at\s/.test(line))
    .map((line) => (line.match(/(?:\/|\b)(src\/[A-Za-z0-9_./[\]()-]+\.[cm]?[jt]sx?:\d+:\d+)/) ?? line.match(/\/([A-Za-z0-9_.[\]-]{1,96}\.[cm]?[jt]sx?:\d+:\d+)\)?$/))?.[1]).filter(Boolean).slice(0, 3) : [];
  return { name, ...(code ? { code } : {}), frames };
}

export function unexpectedEntryFailure(operation: EntryOperation, code: string, error: string, cause: unknown, reference = feedbackReference(), options: Partial<FailureContext> = {}): EntryFailure {
  const failure = entryFailure(operation, code, error, { ...options, reference });
  console.error(JSON.stringify({ service: "workspace_entry", operation, code, reference: failure.reference, result: failure.result, recovery: failure.recovery, cause: sanitizedCause(cause) }));
  return failure;
}

export function withEntryFeedback<T extends { success: boolean; error?: string; code?: string }>(operation: EntryOperation, outcome: T, options: Partial<FailureContext> = {}): T & Partial<FailureContext> {
  if (outcome.success) return outcome;
  if ("operation" in outcome && outcome.operation === operation) return outcome as T & Partial<FailureContext>;
  return { ...outcome, ...entryFailure(operation, outcome.code ?? options.code ?? "ENTRY_REFUSED", outcome.error ?? "This change is unavailable.", options) };
}

export function logDigestDiagnostic(log: (line: string) => void, operation: "digest-coordination" | "digest-admission" | "digest-transport", code: string, reference: string, classification: "defer" | "retry" | "settled" | "unknown", at: Date, count = 0, cause?: unknown, eligibleAt = at) {
  log(JSON.stringify({ service: "owner_refusals", operation, code, reference, classification,
    recovery: classification === "settled" ? "none" : "automatic", count, utc_day: at.toISOString().slice(0, 10), eligible_utc_day: eligibleAt.toISOString().slice(0, 10),
    ...(cause === undefined ? {} : { correlation: feedbackReference(), cause: sanitizedCause(cause) }),
  }));
}
