import { and, asc, desc, eq, isNull, lt, lte, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { logDigestDiagnostic } from "@/lib/stage5-feedback";
import type { db as database } from "@/lib/db";
import { mailOutbox, digestNotifications } from "@/lib/db/schema";

/**
 * Request-time mail goes through the `mail_outbox` table: a request writes a
 * row (inside its own transaction when it has one) and returns, and a sender in
 * the server process delivers it. A restart loses nothing, and a slow or
 * unreachable mail server changes neither what a request answers nor how long
 * it takes.
 *
 * Delivery: each attempt is claimed with a conditional update, so two senders
 * (two processes, or a wake landing during a timed run) never send one row
 * twice. A failure is retried after a growing pause until the mail is too old
 * to help (MAIL_USEFUL_FOR_MS: 12 minutes for a sign-in link), then given up;
 * a recipient the server refuses as an address is given up at once. Sent or
 * given up, a row's bodies are blanked: a sign-in link must not
 * sit in the database or its backups after it has done its job. Rows are
 * deleted a week after they settle.
 */

export type MailKind = "signin" | "refusal" | "invite" | "notification";

export type Mail = {
  kind: MailKind;
  to: string;
  subject: string;
  text: string;
  html?: string | null;
  replyTo?: string | null;
  deliveryPolicy?: "standard" | "owner_refusals";
  digestId?: string;
};

type Store = Pick<typeof database, "select" | "insert" | "update" | "delete" | "transaction">;
export type DeliveryPayload = Parameters<Transport>[0];
export type DeliveryPolicy = (store: Store, row: typeof mailOutbox.$inferSelect, at: Date, log: (line: string) => void) =>
  { decision: "send"; payload: DeliveryPayload } | { decision: "defer" | "drop" };

/** How long a kind of mail is still worth sending. */
// Mail is given up by age alone, retried until then. A sign-in link lives 15
// minutes; it stops 3 minutes early, so the mail never arrives already dead.
export const MAIL_USEFUL_FOR_MS: Record<MailKind, number> = {
  signin: 12 * 60 * 1000,
  refusal: 60 * 60 * 1000,
  invite: 24 * 60 * 60 * 1000,
  notification: 24 * 60 * 60 * 1000,
};
/**
 * The pause before attempt n + 1, after n failed attempts: from 2 minutes,
 * doubling, to 30. It starts above SEND_DEADLINE_MS, and a send that reaches
 * the deadline has its connection closed, so a row is not tried again while
 * an earlier try of it is still talking to the server.
 */
export const retryDelayMs = (attempts: number) => Math.min(120_000 * 2 ** (attempts - 1), 30 * 60 * 1000);
export const SETTLED_KEPT_MS = 7 * 24 * 60 * 60 * 1000;
const BATCH = 20;

// On globalThis, not in this module: Next.js bundles the server's start-up
// code and its server actions separately, each with its own copy of this
// module, and the wake set by one must be seen by the other.
const WAKE = Symbol.for("huddlecafe.mail-outbox.wake");
type WakeHolder = { [WAKE]?: (() => void) | null };
const holder = globalThis as WakeHolder;

/** Called by the sender when it starts, so a new row is sent at once rather than on the next tick. */
export function onMailQueued(listener: (() => void) | null) {
  holder[WAKE] = listener;
}

/** Write one message to the outbox. Synchronous, so it can run inside a caller's transaction. */
export function queueMail(store: Pick<typeof database, "insert">, mail: Mail, now = new Date()): string {
  const id = nanoid();
  store.insert(mailOutbox).values({
    id,
    kind: mail.kind,
    deliveryPolicy: mail.deliveryPolicy ?? "standard",
    digestId: mail.digestId ?? null,
    toAddress: mail.to,
    replyTo: mail.replyTo ?? null,
    subject: mail.subject,
    textBody: mail.text,
    htmlBody: mail.html ?? null,
    createdAt: now,
  }).run();
  // After the caller's synchronous transaction has finished: a run started
  // inside it would read and update rows on the same connection mid-write.
  if (holder[WAKE]) setImmediate(() => holder[WAKE]?.());
  return id;
}

/** Sends one message. When `signal` aborts, the send must stop and close its connection. */
export type Transport = (
  mail: { to: string; replyTo: string | null; subject: string; text: string; html: string | null },
  signal: AbortSignal,
) => Promise<void>;

export type DrainResult = { sent: number; failed: number; givenUp: number; deleted: number };

/** One line per sent or failed message for the log: the kind, never the address or the body. */
const logLine = (event: string, kind: string, extra = "") => `mail: ${event} kind=${kind}${extra}`;

type MailError = { code?: unknown; responseCode?: unknown; message?: unknown; response?: unknown };

/**
 * What the log may say about a failure: the error's code and the server's
 * reply code, never its text. A mail server's reply quotes the recipient
 * ("550 5.1.1 <someone@example.org>: Recipient address rejected"). A bad SMTP
 * setting is logged by its own code (SMTP_AUTH, SMTP_SECURE: src/lib/email/
 * smtp-settings.mjs). An error with neither has nothing else to say, so its
 * message goes in, with any address taken out.
 */
function errorCode(error: unknown): string {
  const { code, responseCode } = (error ?? {}) as MailError;
  const codes = [typeof code === "string" ? code : null, typeof responseCode === "number" ? String(responseCode) : null]
    .filter(Boolean).join(" ");
  return codes || `unknown (${shortError(error)})`;
}

/** For the row's own record: the first line, bounded, with any address taken out. */
function shortError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0].replace(/<?[^\s<>@]+@[^\s<>@]+>?/g, "<address>").slice(0, 200);
}

/**
 * The server refused this recipient's address for good: a 5xx reply to RCPT TO
 * whose status code says the destination address is wrong (RFC 3463: 5.1.1 no
 * such mailbox, 5.1.2 no such domain, 5.1.3 bad address syntax, 5.1.6 moved,
 * 5.1.10 domain accepts no mail). Trying again cannot help. Every other
 * refusal is retried until the mail is too old: a relay refuses at RCPT TO for
 * its own reasons too ("550 5.7.1 Relay access denied" when it wants a login),
 * Postfix reports a rejected sender there by default (5.1.7, 5.1.8: our
 * SMTP_FROM, not the recipient), a reply without a status code says nothing
 * about the address, and nodemailer also tags a refused sender (MAIL FROM) or
 * body (DATA) EENVELOPE. An operator can fix those before the mail is given up.
 */
const isPermanent = (error: unknown) => {
  const { code, responseCode, command, response } = (error ?? {}) as MailError & { command?: unknown };
  return code === "EENVELOPE" && command === "RCPT TO" &&
    typeof responseCode === "number" && responseCode >= 500 && responseCode < 600 &&
    typeof response === "string" && /^\d{3}[ -]5\.1\.(?:1|2|3|6|10)\b/.test(response);
};

/** How long one send may take in all, however slowly the server answers each step. */
export const SEND_DEADLINE_MS = 60_000;
// Persisted timestamps round down to seconds. Cleanup must outlive the real timer.
export const SEND_LEASE_MS = SEND_DEADLINE_MS + 1000;

/** Run `work` with a signal that aborts after `ms`, and stop waiting for it then. */
function withDeadline<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error("send took too long"), { code: "ESENDDEADLINE" }));
    }, ms);
  });
  return Promise.race([work(controller.signal), deadline]).finally(() => clearTimeout(timer));
}

/**
 * Deliver what is due, give up what can no longer help, and delete what has
 * settled long enough. Safe to run from several places at once.
 *
 * One message at a time: the next one is chosen afresh before every send, so
 * a sign-in link queued while a slow invite is going out is the very next
 * thing sent, and each message's age is checked, and its times recorded, by
 * the clock at that moment. `now` is a clock (tests pass a fixed date).
 */
export async function drainOutbox(
  store: Store,
  send: Transport,
  now: Date | (() => Date) = () => new Date(),
  log: (line: string) => void = console.log,
  digestPolicy?: DeliveryPolicy,
): Promise<DrainResult> {
  const clock = typeof now === "function" ? now : () => now;
  const result: DrainResult = { sent: 0, failed: 0, givenUp: 0, deleted: 0 };
  const blank = { textBody: "", htmlBody: null } as const;
  const privateBlank = (row: typeof mailOutbox.$inferSelect) => row.deliveryPolicy === "owner_refusals" ? { toAddress: "", replyTo: null } : {};

  const giveUp = (row: { id: string; kind: MailKind }, at: Date, reason: string) => {
    const changed = store.update(mailOutbox).set({ givenUpAt: at, ...blank })
      .where(and(eq(mailOutbox.id, row.id), isNull(mailOutbox.sentAt), isNull(mailOutbox.givenUpAt))).run().changes;
    if (changed) {
      result.givenUp++;
      log(logLine("given up", row.kind, ` reason=${reason}`));
    }
  };
  const tooOld = (row: { kind: MailKind; createdAt: Date; deliveryPolicy?: string }, at: Date) =>
    row.deliveryPolicy !== "owner_refusals" && at.getTime() - row.createdAt.getTime() > MAIL_USEFUL_FOR_MS[row.kind];

  // Too old to help: stop, and drop the bodies. A row
  // tried within the send deadline may still be going out, so it waits.
  const start = clock();
  const waiting = store.select().from(mailOutbox)
    .where(and(eq(mailOutbox.deliveryPolicy, "standard"), isNull(mailOutbox.sentAt), isNull(mailOutbox.givenUpAt),
      sql`${mailOutbox.createdAt} < ${Math.floor(start.getTime() / 1000)} - CASE ${mailOutbox.kind} WHEN 'signin' THEN 720 WHEN 'refusal' THEN 3600 ELSE 86400 END`))
    .orderBy(mailOutbox.createdAt).limit(500).all();
  for (const row of waiting) {
    // Tried within the deadline: possibly still going out. A try stamped in
    // the future (the clock stepped back) is not in flight.
    const sinceTry = row.lastAttemptAt ? start.getTime() - row.lastAttemptAt.getTime() : Infinity;
    if (sinceTry >= 0 && sinceTry < SEND_LEASE_MS) continue;
    if (tooOld(row, start)) giveUp(row, start, `expired attempts=${row.attempts}`);
  }

  for (let picked = 0; picked < BATCH; picked++) {
    const at = clock();
    // The next due row, in SQL: untried, or its pause (retryDelayMs, in
    // seconds here) has passed. Sign-in links first; they expire soonest.
    const atSeconds = Math.floor(at.getTime() / 1000);
    const [row] = store.select().from(mailOutbox)
      // A last try stamped beyond the deadline into the future means the
      // clock stepped back: it does not hold the row.
      .where(and(isNull(mailOutbox.sentAt), isNull(mailOutbox.givenUpAt), sql`(${mailOutbox.attempts} = 0 OR ${mailOutbox.lastAttemptAt} IS NULL OR
        ${mailOutbox.lastAttemptAt} + min(120 * (1 << min(${mailOutbox.attempts} - 1, 4)), 1800) <= ${atSeconds} OR
        (${mailOutbox.deliveryPolicy} = 'standard' AND ${mailOutbox.lastAttemptAt} > ${atSeconds + SEND_DEADLINE_MS / 1000}))`,
        sql`(${mailOutbox.deliveryPolicy} != 'owner_refusals' OR NOT EXISTS (SELECT 1 FROM ${digestNotifications} WHERE ${digestNotifications.id} = ${mailOutbox.digestId}) OR EXISTS (SELECT 1 FROM ${digestNotifications} WHERE ${digestNotifications.id} = ${mailOutbox.digestId} AND ${digestNotifications.nextEligibleAt} <= ${atSeconds}))`))
      .orderBy(desc(sql`${mailOutbox.kind} = 'signin'`), asc(mailOutbox.createdAt)).limit(1).all();
    if (!row) break;
    if (tooOld(row, at)) {
      giveUp(row, at, `expired attempts=${row.attempts}`);
      continue;
    }
    // Current policy and the conditional attempt claim share one immediate transaction.
    // Nothing is awaited between its commit and invoking the transport below.
    let admitted: { payload: DeliveryPayload; attempts: number } | null;
    try {
      admitted = store.transaction((tx) => {
        const admissionAt = clock();
        const fresh = tx.select().from(mailOutbox).where(eq(mailOutbox.id, row.id)).get();
        if (!fresh || fresh.sentAt || fresh.givenUpAt || fresh.attempts !== row.attempts) return null;
        if (tooOld(fresh, admissionAt)) {
          tx.update(mailOutbox).set({ givenUpAt: admissionAt, ...blank }).where(eq(mailOutbox.id, fresh.id)).run();
          result.givenUp++; return null;
        }
        let payload: DeliveryPayload = { to: fresh.toAddress, replyTo: fresh.replyTo, subject: fresh.subject, text: fresh.textBody, html: fresh.htmlBody };
        if (fresh.deliveryPolicy !== "standard") {
          if (fresh.deliveryPolicy === "owner_refusals" && fresh.digestId && !digestPolicy) {
            tx.update(digestNotifications).set({ nextEligibleAt: new Date(+admissionAt + 60000) }).where(eq(digestNotifications.id, fresh.digestId)).run();
            logDigestDiagnostic(log, "digest-admission", "DIGEST_STORAGE_FAILED", fresh.digestId, "defer", admissionAt);
            return null;
          }
          const policy = fresh.deliveryPolicy === "owner_refusals" && fresh.digestId && digestPolicy
            ? digestPolicy(tx, fresh, admissionAt, log) : { decision: "drop" as const };
          if (policy.decision !== "send") {
            if (policy.decision === "drop") {
              tx.update(mailOutbox).set({ givenUpAt: admissionAt, toAddress: "", replyTo: null, ...blank }).where(eq(mailOutbox.id, fresh.id)).run();
              result.givenUp++;
            }
            return null;
          }
          payload = policy.payload;
        }
        const claimAt = fresh.deliveryPolicy === "owner_refusals" ? clock() : admissionAt;
        // Rendering under the lock can cross midnight. Roll the transaction back,
        // including its allowance, rather than hand an old-day claim to SMTP.
        if (fresh.deliveryPolicy === "owner_refusals" && claimAt.toISOString().slice(0, 10) !== admissionAt.toISOString().slice(0, 10)) throw new Error("DIGEST_CLOCK_CHANGED");
        const claimed = store.update(mailOutbox).set({ attempts: fresh.attempts + 1, lastAttemptAt: claimAt })
          .where(and(eq(mailOutbox.id, fresh.id), eq(mailOutbox.attempts, fresh.attempts), isNull(mailOutbox.sentAt), isNull(mailOutbox.givenUpAt))).run().changes;
        return claimed ? { payload, attempts: fresh.attempts + 1 } : null;
      }, { behavior: "immediate" });
    } catch (cause) {
      if (row.deliveryPolicy === "owner_refusals" && row.digestId) {
        logDigestDiagnostic(log, "digest-admission", "DIGEST_STORAGE_FAILED", row.digestId, "retry", clock(), row.attempts, cause);
        try {
          store.update(digestNotifications).set({ nextEligibleAt: new Date(+clock() + 60000) }).where(eq(digestNotifications.id, row.digestId)).run();
          continue;
        } catch { /* Storage itself is unavailable; leave this run for its next normal tick. */ }
      } else log("mail: admission failed code=MAIL_STORAGE_FAILED");
      break;
    }
    if (!admitted) continue;
    try {
      await withDeadline((signal) => send(admitted.payload, signal), SEND_DEADLINE_MS);
    } catch (error) {
      result.failed++;
      if (isPermanent(error)) {
        store.update(mailOutbox).set({ lastError: row.deliveryPolicy === "owner_refusals" ? "DIGEST_SMTP_FAILED" : shortError(error), givenUpAt: clock(), ...blank, ...privateBlank(row) }).where(eq(mailOutbox.id, row.id)).run();
        result.givenUp++;
        if (row.deliveryPolicy === "owner_refusals") logDigestDiagnostic(log, "digest-transport", "DIGEST_SMTP_FAILED", row.digestId!, "settled", clock(), admitted.attempts, error);
        else log(logLine("given up", row.kind, ` reason=rejected error=${errorCode(error)}`));
      } else {
        store.update(mailOutbox).set({ lastError: row.deliveryPolicy === "owner_refusals" ? "DIGEST_SMTP_FAILED" : shortError(error) }).where(eq(mailOutbox.id, row.id)).run();
        if (row.deliveryPolicy === "owner_refusals") logDigestDiagnostic(log, "digest-transport", "DIGEST_SMTP_FAILED", row.digestId!, "retry", clock(), admitted.attempts, error);
        else log(logLine("send failed", row.kind, ` attempt=${row.attempts + 1} error=${errorCode(error)}`));
        if (process.env.NODE_ENV === "development" && !hintedNoMailServer && /ESOCKET|ECONNECTION/.test(errorCode(error))) {
          hintedNoMailServer = true;
          log("mail: no mail server answered (is Mailpit running? make dev starts it). Sign-in links are printed above; the outbox keeps trying.");
        }
      }
      continue;
    }
    // Sent. Marking it is separate from sending, so a failed write is not
    // logged as a failed send. The row stays unmarked, though, and is tried
    // again after its pause: delivery is at least once in that rare case.
    result.sent++;
    log(`metric=email_sent kind=${row.kind}`);
    try {
      store.update(mailOutbox).set({ sentAt: clock(), lastError: null, ...blank, ...privateBlank(row) }).where(eq(mailOutbox.id, row.id)).run();
    } catch (error) {
      if (row.deliveryPolicy === "owner_refusals") logDigestDiagnostic(log, "digest-transport", "DIGEST_OUTCOME_UNKNOWN", row.digestId!, "unknown", clock(), admitted.attempts, error);
      else log(logLine("sent but not marked", row.kind, ` error=${errorCode(error)}`));
    }
  }

  const settledBefore = new Date(clock().getTime() - SETTLED_KEPT_MS);
  const old = store.select({ id: mailOutbox.id }).from(mailOutbox)
    .where(and(eq(mailOutbox.deliveryPolicy, "standard"), or(lte(mailOutbox.sentAt, settledBefore), lt(mailOutbox.givenUpAt, settledBefore)))).limit(500).all();
  if (old.length) result.deleted = store.delete(mailOutbox).where(sql`${mailOutbox.id} IN (${sql.join(old.map(({ id }) => sql`${id}`), sql`, `)})`).run().changes;
  return result;
}

let hintedNoMailServer = false;

const TICK_MS = 2_000;
let started = false;

/**
 * Start delivering: a run every 2 seconds and one as soon as mail is queued,
 * never two at once in this process. Called once from src/instrumentation.ts.
 */
export function startMailSender(store: Store, send: Transport, digestPolicy?: DeliveryPolicy): () => void {
  if (started) return () => {};
  started = true;
  let running = false;
  let again = false;
  const run = async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        await drainOutbox(store, send, () => new Date(), console.log, digestPolicy);
      } while (again);
    } catch (error) {
      console.error(`mail: the outbox could not be read: ${shortError(error)}`);
    } finally {
      running = false;
    }
  };
  onMailQueued(() => void run());
  const timer = setInterval(() => void run(), TICK_MS);
  timer.unref?.();
  void run();
  return () => {
    clearInterval(timer);
    onMailQueued(null);
    started = false;
  };
}
