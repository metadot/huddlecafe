import {createHash} from "node:crypto";
import {onboardingFixture} from "./onboarding-fixture.mjs";

export const at = (value) => new Date(`2026-11-${value}`);
export const eventDay = at("16T12:00:00Z");
export const due = at("17T00:05:00Z");
export function digestFixture(t) {
  const f = onboardingFixture(t);
  const load = f.load();
  const digest = load("src/lib/mail/refusal-digest.ts");
  const outbox = load("src/lib/mail/outbox.ts");
  const lines = [], delivered = [];
  const log = (line) => lines.push(line);
  const add = (id, when = eventDay, workspaceId = "ws", requesterId = "member") => f.db.insert(f.schema.refusalEvents).values({ id, workspaceId, requesterId,
    inviteFingerprint: createHash("sha256").update(f.sqlite.prepare("SELECT invite_code FROM workspaces WHERE id=?").get(workspaceId).invite_code).digest("hex"),
    utcDay: when.toISOString().slice(0, 10), attemptedAt: when, expiresAt: new Date(+when + 7 * 86400000) }).run();
  const tick = (now = due) => digest.coordinateRefusalDigests(f.db, now, log);
  const drain = (now = due, transport = async (mail) => { delivered.push(mail); }, policy = digest.refusalDigestPolicy) => outbox.drainOutbox(f.db, transport, now, log, policy);
  return { ...f, digest, outbox, add, tick, drain, lines, delivered };
}

