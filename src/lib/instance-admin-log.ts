import { nanoid } from "nanoid";

/** What an instance admin did, on the Instance settings page or to someone in a call. */
export type InstanceAdminAction =
  | "save_signup_access"
  | "save_workspace_creation"
  | "deactivate_account"
  | "reactivate_account"
  | "grant_admin"
  | "revoke_admin"
  | "mute_person"
  | "disconnect_person";

export type InstanceAdminLogEntry = {
  /** Who asked: an account id, or null when nobody was signed in. */
  actorId: string | null;
  action: InstanceAdminAction;
  /** An account id, or `instance_settings`. Never an address. */
  target: string;
  from: unknown;
  to: unknown;
  /** `ok`, `invalid`, or `refused:<CODE>`. */
  outcome: string;
};

/**
 * One instance-admin action as one line of JSON: timestamp, request_id,
 * service, actor, action, target, from, to and outcome. JSON.stringify escapes
 * newlines and quotes inside values, and the two Unicode line separators are
 * escaped too, so a value can never start a second line that reads like a log
 * entry of its own.
 */
export function instanceAdminLogLine(
  entry: InstanceAdminLogEntry,
  { at = new Date(), requestId = nanoid(12) }: { at?: Date; requestId?: string } = {},
): string {
  return JSON.stringify({
    timestamp: at.toISOString(),
    request_id: requestId,
    service: "instance_admin",
    actor_id: entry.actorId,
    action: entry.action,
    target: entry.target,
    from: entry.from ?? null,
    to: entry.to ?? null,
    outcome: entry.outcome,
  }).replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
}

/** Write the line to the server log. Never throws: the action it records has already happened. */
export function logInstanceAdminAction(entry: InstanceAdminLogEntry, write: (line: string) => void = (line) => console.info(line)): void {
  try {
    write(instanceAdminLogLine(entry));
  } catch (error) {
    console.error("Failed to write an instance admin log line:", error);
  }
}
