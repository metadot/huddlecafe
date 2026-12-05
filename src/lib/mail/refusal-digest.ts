import { and, asc, eq, gt, inArray, isNull, lte, lt, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { createHash } from "node:crypto";
import { nanoid } from "nanoid";
import type { db as database } from "@/lib/db";
import { digestAllowances, digestMeta, digestNotifications, digestOwnerSchedule, inviteReceipts, mailOutbox, refusalEvents, users, workspaces } from "@/lib/db/schema";
import { membershipRow, workspaceAccess } from "@/lib/access";
import { budgetedMailSince, emailHourlyBudget } from "@/lib/limits";
import { inviteDisplayName } from "@/lib/email";
import { queueMail, SEND_LEASE_MS, type DeliveryPolicy } from "./outbox";
import { workspacePath } from "@/lib/slug";
import { appUrl } from "@/lib/public-urls";
import { logDigestDiagnostic } from "@/lib/stage5-feedback";

type Store = Pick<typeof database, "select" | "insert" | "update" | "delete" | "transaction">;
type Event = typeof refusalEvents.$inferSelect;
type Group = { event: Event; workspace: typeof workspaces.$inferSelect; requester: typeof users.$inferSelect };
const DAY = 86_400_000;
export const DIGEST_MAX_EVENTS = 1000;
export const DIGEST_MAX_BYTES = 128 * 1024;
const BACKOFF = 60_000;
const utcDay = (at: Date) => at.toISOString().slice(0, 10);
const escape = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
const diagnostic = (log: (line: string) => void, code: string, reference: string, count = 0, at = new Date(), classification: "defer" | "retry" | "settled" = "defer", cause?: unknown) =>
  logDigestDiagnostic(log, "digest-coordination", code, reference, classification, at, count, cause);

function validClock(store: Store, at: Date): boolean {
  const meta = store.select().from(digestMeta).where(eq(digestMeta.id, 1)).get();
  if (!meta || !/^\d{4}-\d{2}-\d{2}$/.test(meta.admittedUtcDay) || meta.admittedUtcDay < "1970-01-01") return false;
  const parsed = new Date(`${meta.admittedUtcDay}T00:00:00Z`);
  return Number.isFinite(+parsed) && utcDay(parsed) === meta.admittedUtcDay && utcDay(at) >= meta.admittedUtcDay;
}

function freshGroup(store: Store, event: Event, ownerId: string, at: Date): { group: Group | null; transient: boolean } {
  const unavailable = (transient = false) => ({ group: null, transient });
  if (event.expiresAt <= at) return unavailable();
  const workspace = store.select().from(workspaces).where(eq(workspaces.id, event.workspaceId)).get();
  const requester = store.select().from(users).where(eq(users.id, event.requesterId)).get();
  if (!workspace || workspace.ownerId !== ownerId || !requester || membershipRow(store, workspace.id, requester.id)
    || event.inviteFingerprint !== createHash("sha256").update(workspace.inviteCode).digest("hex")) return unavailable();
  if (workspace.suspendedAt || requester.status !== "active") return unavailable(true);
  const access = workspaceAccess(store, ownerId, workspace.id);
  if (!access.ok) return unavailable(access.reason === "deactivated" || access.reason === "suspended");
  return { group: { event, workspace, requester }, transient: false };
}

function renderGroups(groups: Group[]) {
  const base = appUrl();
  const lines = groups.map(({ event, workspace, requester }) => {
    const name = inviteDisplayName(requester.name, "A teammate");
    const team = inviteDisplayName(workspace.name, "Your workspace");
    return `On ${event.utcDay} UTC, ${name} (${requester.email}) could not join ${team}. Manage access: ${new URL(workspacePath(workspace.slug, "settings", "access"), base).href}`;
  });
  return {
    text: `People could not join your full workspaces:\n\n${lines.join("\n\n")}\n\nThese are historical attempts; access may since have changed.`,
    html: `<p>People could not join your full workspaces:</p>${lines.map((line) => `<p>${escape(line)}</p>`).join("")}<p>These are historical attempts; access may since have changed.</p>`,
  };
}
const fitsBody = (body: ReturnType<typeof renderGroups>) => Buffer.byteLength(body.text) + Buffer.byteLength(body.html) <= DIGEST_MAX_BYTES;

function ownerBackoff(store: Store, ownerId: string, until: Date) {
  store.insert(digestOwnerSchedule).values({ ownerId, nextEligibleAt: until })
    .onConflictDoUpdate({ target: digestOwnerSchedule.ownerId, set: { nextEligibleAt: until } }).run();
}

function ownerEvents(store: Store, ownerId: string, at: Date, jobId?: string) {
  const midnight = +new Date(`${utcDay(at)}T00:00:00Z`);
  const cutoff = utcDay(new Date(+at < midnight + 5 * 60000 ? midnight - DAY : midnight));
  return store.select({ event: refusalEvents }).from(refusalEvents).innerJoin(workspaces, eq(workspaces.id, refusalEvents.workspaceId))
    .where(and(eq(workspaces.ownerId, ownerId), jobId ? or(isNull(refusalEvents.notificationId), eq(refusalEvents.notificationId, jobId)) : isNull(refusalEvents.notificationId),
      gt(refusalEvents.expiresAt, at), lt(refusalEvents.utcDay, cutoff), lte(refusalEvents.nextEligibleAt, at)))
    .orderBy(refusalEvents.attemptedAt, refusalEvents.id).limit(DIGEST_MAX_EVENTS + 1).all().map(({ event }) => event);
}

/** Identity and authority are reconstructed on every SMTP admission, never from queued prose. */
export const refusalDigestPolicy: DeliveryPolicy = (store, row, at, log) => {
  const job = row.digestId && store.select().from(digestNotifications).where(eq(digestNotifications.id, row.digestId)).get();
  if (!job || job.settledAt) return { decision: "drop" };
  const defer = (code: string, until = new Date(+at + BACKOFF), count = 0) => {
    store.update(digestNotifications).set({ nextEligibleAt: until }).where(eq(digestNotifications.id, job.id)).run();
    logDigestDiagnostic(log, "digest-admission", code, job.id, "defer", at, count, undefined, until);
    return { decision: "defer" as const };
  };
  if (!validClock(store, at)) return defer("DIGEST_STORAGE_FAILED");
  if (job.nextEligibleAt > at) return { decision: "defer" };
  if (!job.sealedAt) {
    // Transfer unattempted groups with one bounded update, without extending their expiry.
    store.update(refusalEvents).set({ notificationId: null, nextEligibleAt: new Date(+at + BACKOFF) })
      .where(and(eq(refusalEvents.notificationId, job.id), sql`${refusalEvents.workspaceId} IN (SELECT ${workspaces.id} FROM ${workspaces} WHERE ${workspaces.ownerId} != ${job.ownerId})`)).run();
  }
  const events = job.sealedAt
    ? store.select().from(refusalEvents).where(eq(refusalEvents.notificationId, job.id)).orderBy(refusalEvents.attemptedAt, refusalEvents.id).limit(DIGEST_MAX_EVENTS + 1).all()
    : ownerEvents(store, job.ownerId, at, job.id);
  const groups: Group[] = [];
  let invalid = 0;
  for (const event of events) {
    const { group, transient } = freshGroup(store, event, job.ownerId, at);
    if (group) groups.push(group);
    else {
      invalid++;
      if (!job.sealedAt) store.update(refusalEvents).set({ notificationId: null, nextEligibleAt: transient ? new Date(+at + BACKOFF) : event.expiresAt }).where(eq(refusalEvents.id, event.id)).run();
    }
  }
  if (!job.sealedAt && events.length > DIGEST_MAX_EVENTS && invalid) return defer("DIGEST_AUTHORITY_DROPPED");
  const owner = store.select().from(users).where(eq(users.id, job.ownerId)).get();
  const expiresAt = job.sealedAt ? job.expiresAt : new Date(Math.max(...groups.map(({ event }) => +event.expiresAt)));
  if (!groups.length || owner?.status !== "active" || expiresAt <= at) {
    store.update(digestNotifications).set({ settledAt: at }).where(eq(digestNotifications.id, job.id)).run();
    logDigestDiagnostic(log, "digest-admission", job.expiresAt <= at ? "DIGEST_EXPIRED" : "DIGEST_AUTHORITY_DROPPED", job.id, "settled", at);
    return { decision: "drop" };
  }
  const reconsiderAt = new Date(Math.min(+at + BACKOFF, ...groups.map(({ event }) => +event.expiresAt)));
  if (events.length > DIGEST_MAX_EVENTS) return defer("DIGEST_TOO_LARGE", reconsiderAt, events.length);
  const body = renderGroups(groups);
  if (!fitsBody(body)) return defer("DIGEST_TOO_LARGE", reconsiderAt, groups.length);
  if (!job.sealedAt) {
    // An unattempted owner aggregate may grow, but only after the WHOLE aggregate fits.
    store.update(refusalEvents).set({ notificationId: job.id }).where(inArray(refusalEvents.id, groups.map(({ event }) => event.id))).run();
    store.update(digestNotifications).set({ expiresAt }).where(eq(digestNotifications.id, job.id)).run();
  }
  // Bounds and current eligibility precede the claim. A deferral consumes no daily allowance.
  const day = utcDay(at);
  const allowance = store.select().from(digestAllowances).where(and(eq(digestAllowances.ownerId, job.ownerId), eq(digestAllowances.utcDay, day))).get();
  if (allowance && allowance.notificationId !== job.id) return defer("DAILY_ALLOWANCE_DEFERRED", new Date(+new Date(`${day}T00:00:00Z`) + DAY));
  if (!allowance) store.insert(digestAllowances).values({ ownerId: job.ownerId, utcDay: day, notificationId: job.id }).run();
  store.update(digestMeta).set({ admittedUtcDay: day }).where(eq(digestMeta.id, 1)).run();
  if (!job.sealedAt) store.update(digestNotifications).set({ sealedAt: at }).where(eq(digestNotifications.id, job.id)).run();
  return { decision: "send", payload: { to: owner.email, replyTo: null, subject: "People could not join your Huddle Cafe workspaces", ...body } };
};

/** Two indexed pages, 1000 physical worker-owned deletes total, including children. */
export async function cleanupRefusalDigests(store: Store, at: Date, log: (line: string) => void = console.log): Promise<number> {
  let deleted = 0;
  const seconds = Math.floor(+at / 1000);
  const leaseFree = sql`NOT EXISTS (SELECT 1 FROM ${mailOutbox} WHERE ${mailOutbox.digestId} = ${refusalEvents.notificationId} AND ${mailOutbox.sentAt} IS NULL AND ${mailOutbox.givenUpAt} IS NULL AND ${mailOutbox.lastAttemptAt} > ${seconds - SEND_LEASE_MS / 1000})`;
  for (let page = 0; page < 2; page++) {
    let expired = 0;
    store.transaction((tx) => {
      // A cleanup clock can remove historical claims even without dispatching mail.
      // Advance its durable safety floor in the same transaction before any deletion.
      if (validClock(tx, at)) tx.update(digestMeta).set({ admittedUtcDay: utcDay(at) }).where(eq(digestMeta.id, 1)).run();
      let remaining = 500;
      const remove = <T extends { id: string }>(rows: T[], table: typeof refusalEvents | typeof mailOutbox | typeof digestNotifications) => {
        if (!rows.length) return;
        const count = tx.delete(table).where(inArray(table.id, rows.map(({ id }) => id))).run().changes;
        remaining -= count; deleted += count;
        if (table === refusalEvents) expired += count;
      };
      remove(tx.select({ id: refusalEvents.id }).from(refusalEvents).where(and(lte(refusalEvents.expiresAt, at), leaseFree)).orderBy(refusalEvents.expiresAt).limit(remaining).all(), refusalEvents);
      if (remaining) {
        const receipts = tx.select().from(inviteReceipts).where(lte(inviteReceipts.expiresAt, at)).orderBy(inviteReceipts.expiresAt).limit(remaining).all();
        for (const receipt of receipts) { tx.delete(inviteReceipts).where(and(eq(inviteReceipts.senderId, receipt.senderId), eq(inviteReceipts.workspaceId, receipt.workspaceId), eq(inviteReceipts.operationId, receipt.operationId))).run(); remaining--; deleted++; }
      }
      if (remaining) remove(tx.select({ id: mailOutbox.id }).from(mailOutbox).where(and(eq(mailOutbox.deliveryPolicy, "owner_refusals"),
        sql`NOT EXISTS (SELECT 1 FROM ${refusalEvents} WHERE ${refusalEvents.notificationId} = ${mailOutbox.digestId})`,
        sql`(${mailOutbox.sentAt} IS NOT NULL OR ${mailOutbox.givenUpAt} IS NOT NULL OR ${mailOutbox.lastAttemptAt} IS NULL OR ${mailOutbox.lastAttemptAt} <= ${seconds - SEND_LEASE_MS / 1000})`)).limit(remaining).all(), mailOutbox);
      if (remaining) remove(tx.select({ id: digestNotifications.id }).from(digestNotifications).where(and(lte(digestNotifications.expiresAt, at),
        sql`NOT EXISTS (SELECT 1 FROM ${refusalEvents} WHERE ${refusalEvents.notificationId} = ${digestNotifications.id})`,
        sql`NOT EXISTS (SELECT 1 FROM ${mailOutbox} WHERE ${mailOutbox.digestId} = ${digestNotifications.id})`)).limit(remaining).all(), digestNotifications);
      if (remaining && validClock(tx, at)) {
        const old = tx.select().from(digestAllowances).where(lt(digestAllowances.utcDay, utcDay(new Date(+at - 8 * DAY)))).orderBy(digestAllowances.utcDay).limit(remaining).all();
        for (const claim of old) { tx.delete(digestAllowances).where(and(eq(digestAllowances.ownerId, claim.ownerId), eq(digestAllowances.utcDay, claim.utcDay))).run(); remaining--; deleted++; }
      }
    }, { behavior: "immediate" });
    if (expired) diagnostic(log, "DIGEST_EXPIRED", nanoid(), expired, at, "settled");
    if (page === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return deleted;
}

/** At most 20 owners/pass; due age gives deferred owners their place behind untouched work. */
export async function coordinateRefusalDigests(store: Store, at = new Date(), log: (line: string) => void = console.log) {
  const deleted = await cleanupRefusalDigests(store, at, log);
  const day = utcDay(at);
  if (+at < +new Date(`${day}T00:05:00Z`)) return { considered: 0, deleted };
  const owner = alias(users, "digest_owner");
  const candidates = store.select({ ownerId: workspaces.ownerId }).from(refusalEvents)
    .innerJoin(workspaces, eq(workspaces.id, refusalEvents.workspaceId))
    .innerJoin(owner, and(eq(owner.id, workspaces.ownerId), eq(owner.status, "active")))
    .leftJoin(digestOwnerSchedule, eq(digestOwnerSchedule.ownerId, workspaces.ownerId))
    .where(and(isNull(refusalEvents.notificationId), isNull(workspaces.suspendedAt), gt(refusalEvents.expiresAt, at), lt(refusalEvents.utcDay, day), lte(refusalEvents.nextEligibleAt, at),
      or(isNull(digestOwnerSchedule.ownerId), lte(digestOwnerSchedule.nextEligibleAt, at))))
    .groupBy(workspaces.ownerId).orderBy(asc(sql`coalesce(${digestOwnerSchedule.nextEligibleAt}, 0)`), asc(sql`min(${refusalEvents.nextEligibleAt})`), asc(sql`min(${refusalEvents.attemptedAt})`), workspaces.ownerId).limit(20).all();
  for (const { ownerId } of candidates) {
    try {
      store.transaction((tx) => {
        if (!validClock(tx, at)) { diagnostic(log, "DIGEST_STORAGE_FAILED", nanoid(), 0, at); return; }
        const unattempted = tx.select({ id: digestNotifications.id }).from(digestNotifications)
          .innerJoin(mailOutbox, eq(mailOutbox.digestId, digestNotifications.id))
          .where(and(eq(digestNotifications.ownerId, ownerId), isNull(digestNotifications.sealedAt), isNull(digestNotifications.settledAt), isNull(mailOutbox.sentAt), isNull(mailOutbox.givenUpAt))).limit(1).get();
        if (unattempted) { ownerBackoff(tx, ownerId, new Date(+at + BACKOFF)); return; }
        const events = ownerEvents(tx, ownerId, at);
        if (!events.length) return;
        const checks = events.map((event) => ({ event, ...freshGroup(tx, event, ownerId, at) }));
        const records = checks.flatMap(({ group }) => group ? [group] : []);
        const groups = records.map(({ event }) => event);
        const qualified = new Set(groups.map(({ id }) => id));
        const invalid = events.filter((event) => !qualified.has(event.id));
        // Exclude ineligible rows until expiry. Only the bounded cleanup owns deletion.
        for (const { event, transient } of checks.filter(({ group }) => !group)) tx.update(refusalEvents).set({ nextEligibleAt: transient ? new Date(+at + BACKOFF) : event.expiresAt }).where(eq(refusalEvents.id, event.id)).run();
        const defer = (code: string) => {
          const until = new Date(Math.min(+at + BACKOFF, ...groups.map((event) => +event.expiresAt)));
          ownerBackoff(tx, ownerId, until);
          logDigestDiagnostic(log, "digest-coordination", code, nanoid(), "defer", at, groups.length, undefined, until);
        };
        // A full page with filtered rows may hide more valid identities behind it.
        // Do not mistake that bounded prefix for a complete, smaller aggregate.
        if (events.length > DIGEST_MAX_EVENTS && invalid.length) { defer("DIGEST_AUTHORITY_DROPPED"); return; }
        if (!groups.length) return;
        if (groups.length > DIGEST_MAX_EVENTS) { defer("DIGEST_TOO_LARGE"); return; }
        if (!fitsBody(renderGroups(records))) { defer("DIGEST_TOO_LARGE"); return; }
        if (budgetedMailSince(tx, new Date(+at - 3600000)).length >= emailHourlyBudget()) { defer("DIGEST_BUDGET_DEFERRED"); return; }
        const id = nanoid();
        const expiresAt = new Date(Math.max(...groups.map((event) => +event.expiresAt)));
        tx.insert(digestNotifications).values({ id, ownerId, nextEligibleAt: at, expiresAt, createdAt: at }).run();
        tx.update(refusalEvents).set({ notificationId: id }).where(inArray(refusalEvents.id, groups.map(({ id }) => id))).run();
        queueMail(tx, { kind: "notification", deliveryPolicy: "owner_refusals", digestId: id, to: "", subject: "", text: "" }, at);
      }, { behavior: "immediate" });
    } catch (cause) { diagnostic(log, "DIGEST_STORAGE_FAILED", nanoid(), 0, at, "retry", cause); }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return { considered: candidates.length, deleted };
}

let started = false;
export function startRefusalDigestWorker(store: Store): () => void {
  if (started) return () => {};
  started = true;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await coordinateRefusalDigests(store); }
    catch (cause) { diagnostic(console.error, "DIGEST_STORAGE_FAILED", nanoid(), 0, new Date(), "retry", cause); }
    finally { running = false; }
  };
  const timer = setInterval(() => void run(), BACKOFF); timer.unref?.(); void run();
  return () => { clearInterval(timer); started = false; };
}
