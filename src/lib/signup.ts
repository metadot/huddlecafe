import { and, count, eq, gte, sql } from "drizzle-orm";
import type { db as database } from "@/lib/db";
import { mailOutbox, users, workspaces } from "@/lib/db/schema";
import { activeMemberCount } from "./access";
import { isEnvInstanceAdmin } from "./instance-admins";
import { parseLimit } from "./instance.mjs";
import type { InstanceSettings } from "./instance-settings";

type Store = Pick<typeof database, "select">;
type Env = Record<string, string | undefined>;

/**
 * Who may create an account on this install. `decideSignup` is the whole rule,
 * a pure function; `readSignupFacts` gathers what it needs from the database,
 * inside the redeeming transaction when the answer decides a write. The rule
 * applies to creating a new account only: an existing account signs in whatever
 * the policy says (deactivating it is how to stop it).
 */

export type SignupSource = "open" | "domain" | "allowed" | "invite" | "env_admin";

export type RefusalReason =
  | "policy"
  | "domain_not_allowed"
  | "blocked_domain"
  | "daily_limit"
  | "domain_cap"
  | "invite_invalid";

/** What a refusal answers when a link is redeemed. */
export type RefusalCode = "SIGNUP_CLOSED" | "SIGNUP_CLOSED_INVITE" | "SIGNUP_FULL_TODAY" | "WORKSPACE_FULL";

export type SignupDecision =
  | {
    allowed: true;
    source: SignupSource;
    workspaceId: string | null;
    /** Whether this account counts against SIGNUP_DAILY_LIMIT; stored with it as `signup_counted`. */
    counted: boolean;
  }
  | { allowed: false; reason: RefusalReason; code: RefusalCode };

/** The workspace an invite code points at now, as the rule needs it. */
export type InviteFacts = {
  workspaceId: string;
  suspended: boolean;
  closed: boolean;
  /** Free seats: null when the workspace has no member limit. */
  freeSeats: number | null;
  /** The workspace's own cap on sign-ups through its invite, and how many it had today. */
  signupsPerDay: number | null;
  signupsToday: number;
};

export type SignupCounts = {
  /** New accounts today that count against SIGNUP_DAILY_LIMIT. */
  today: number;
  /** Of those, how many share this address's domain. */
  todayInDomain: number;
};

export type SignupFacts = {
  /** The code the request carried, when it came from an invite link. */
  inviteCode: string | null;
  /** That code's workspace, or null when no workspace has that code now. */
  invite: InviteFacts | null;
  counts: SignupCounts;
};

/**
 * Large consumer mail providers: many unrelated people share them, so no one of
 * them can be "a domain taking the day's sign-ups".
 */
export const CONSUMER_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com",
  "icloud.com", "me.com", "yahoo.com", "proton.me", "protonmail.com",
]);

/** The share of SIGNUP_DAILY_LIMIT one domain may take under `open`. */
export const DOMAIN_SHARE = 0.2;

/** The part after the last `@`, lowercased: domains match exactly, never by subdomain. */
export function emailDomain(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1).trim().toLowerCase();
}

/** SIGNUP_DAILY_LIMIT, or null for none (unset, empty, or refused at start as invalid). */
export function signupDailyLimit(env: Env = process.env): number | null {
  const limit = parseLimit(env.SIGNUP_DAILY_LIMIT);
  return limit === null || Number.isNaN(limit) ? null : limit;
}

/** REFUSAL_EMAIL_HOURLY_CAP: refusal emails queued per hour, 100 unless set. */
export function refusalEmailHourlyCap(env: Env = process.env): number {
  const cap = parseLimit(env.REFUSAL_EMAIL_HOURLY_CAP);
  return cap === null || Number.isNaN(cap) ? 100 : cap;
}

/** Refusal emails queued since `since`, sent or not. */
export function refusalsSince(store: Store, since: Date): number {
  return store.select({ n: count() }).from(mailOutbox)
    .where(and(eq(mailOutbox.kind, "refusal"), gte(mailOutbox.createdAt, since))).get()?.n ?? 0;
}

/** How many accounts one domain may open in a day under `open`; at least one. */
export function domainCap(dailyLimit: number): number {
  return Math.max(1, Math.floor(dailyLimit * DOMAIN_SHARE));
}

type Settings = Pick<InstanceSettings, "signupPolicy" | "allowedDomains" | "allowedEmails" | "blockedDomains">;

/**
 * Whether a new account may be created for `email`, and under which rule. In
 * order: an INSTANCE_ADMINS address always may and skips every counter; an
 * `allowed_emails` address may; a blocked domain may not, invite or not; an
 * invite (a code the request carried) decides on its own, whatever the policy;
 * then the policy. The day's counters apply to every allowed path but the first,
 * and to an invite only when its workspace sets `invite_signups_per_day`.
 */
export function decideSignup(
  settings: Settings,
  email: string,
  facts: SignupFacts,
  env: Env = process.env,
): SignupDecision {
  const address = email.trim().toLowerCase();
  const domain = emailDomain(address);
  if (isEnvInstanceAdmin(address, env)) return { allowed: true, source: "env_admin", workspaceId: null, counted: false };

  const limit = signupDailyLimit(env);
  const full = (): SignupDecision | null =>
    limit !== null && facts.counts.today >= limit ? { allowed: false, reason: "daily_limit", code: "SIGNUP_FULL_TODAY" } : null;

  if (settings.allowedEmails.includes(address)) return full() ?? { allowed: true, source: "allowed", workspaceId: null, counted: true };
  if (settings.blockedDomains.includes(domain)) return { allowed: false, reason: "blocked_domain", code: "SIGNUP_CLOSED" };

  if (facts.inviteCode !== null) {
    const invite = facts.invite;
    if (!invite || invite.suspended || invite.closed) {
      return { allowed: false, reason: "invite_invalid", code: "SIGNUP_CLOSED_INVITE" };
    }
    if (invite.freeSeats !== null && invite.freeSeats <= 0) {
      return { allowed: false, reason: "invite_invalid", code: "WORKSPACE_FULL" };
    }
    if (invite.signupsPerDay !== null) {
      // The operator's mark for an unpaid workspace: its own cap, and the install's.
      if (invite.signupsToday >= invite.signupsPerDay) {
        return { allowed: false, reason: "invite_invalid", code: "SIGNUP_CLOSED_INVITE" };
      }
      const refused = full();
      if (refused) return refused;
    }
    return { allowed: true, source: "invite", workspaceId: invite.workspaceId, counted: invite.signupsPerDay !== null };
  }

  if (settings.signupPolicy === "domains") {
    if (!settings.allowedDomains.includes(domain)) return { allowed: false, reason: "domain_not_allowed", code: "SIGNUP_CLOSED" };
    return full() ?? { allowed: true, source: "domain", workspaceId: null, counted: true };
  }
  if (settings.signupPolicy === "open") {
    const refused = full();
    if (refused) return refused;
    const exempt = CONSUMER_DOMAINS.has(domain) || settings.allowedDomains.includes(domain);
    if (limit !== null && !exempt && facts.counts.todayInDomain >= domainCap(limit)) {
      return { allowed: false, reason: "domain_cap", code: "SIGNUP_FULL_TODAY" };
    }
    return { allowed: true, source: "open", workspaceId: null, counted: true };
  }
  return { allowed: false, reason: "policy", code: "SIGNUP_CLOSED" };
}

/**
 * `text` for a LIKE pattern with `ESCAPE '\\'`: its `%`, `_` and backslashes
 * escaped, so it matches only itself. The instance accounts search uses it too.
 */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Midnight UTC at the start of `now`'s day: sign-up counters reset there. */
export function utcDayStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * What `decideSignup` needs, read now. Run it inside the transaction whose
 * write depends on the answer. Today's count is the accounts created since
 * midnight UTC that counted when they were created (`signup_counted`, set from
 * the decision): not joining through an invite, or joining through a workspace
 * with `invite_signups_per_day` set. It is fixed then, so deleting a workspace
 * or changing its cap later changes nothing; instance admins never count.
 */
export function readSignupFacts(store: Store, email: string, inviteCode: string | null, now: Date = new Date()): SignupFacts {
  const since = utcDayStart(now);
  const domain = emailDomain(email);

  const counted = and(gte(users.createdAt, since), eq(users.signupCounted, true));
  const today = store.select({ n: count() }).from(users).where(counted).get()?.n ?? 0;
  // The address's own domain: a LIKE on the stored, lowercased address, its
  // wildcards escaped so a domain is matched exactly.
  const pattern = `%@${escapeLike(domain)}`;
  const todayInDomain = store.select({ n: count() }).from(users)
    .where(and(counted, sql`${users.email} LIKE ${pattern} ESCAPE '\\'`)).get()?.n ?? 0;

  let invite: InviteFacts | null = null;
  if (inviteCode !== null) {
    const workspace = store.select().from(workspaces).where(eq(workspaces.inviteCode, inviteCode)).get();
    if (workspace) {
      const signupsToday = store.select({ n: count() }).from(users).where(and(
        eq(users.signupSource, "invite"),
        eq(users.signupWorkspaceId, workspace.id),
        gte(users.createdAt, since),
      )).get()?.n ?? 0;
      invite = {
        workspaceId: workspace.id,
        suspended: workspace.suspendedAt !== null,
        closed: workspace.roomsClosedAt !== null,
        freeSeats: workspace.memberLimit === null ? null : workspace.memberLimit - activeMemberCount(store, workspace.id),
        signupsPerDay: workspace.inviteSignupsPerDay,
        signupsToday,
      };
    }
  }
  return { inviteCode, invite, counts: { today, todayInDomain } };
}

/** The invite code in a `/join/<code>` destination, or null for any other. */
export function inviteCodeFromRedirect(redirect: string | null | undefined): string | null {
  const match = /^\/join\/([^/?#]+)\/?(?:[?#].*)?$/.exec(redirect ?? "");
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}
