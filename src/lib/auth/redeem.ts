import { timingSafeEqual } from "node:crypto";
import { and, count, desc, eq, gt, isNotNull, lt } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { db as database } from "@/lib/db";
import { magicLinks, signInCodeFailures, users, workspaceMembers, workspaces } from "@/lib/db/schema";
import { inboxKey } from "@/lib/auth/inbox";
import { ensureTenantOffice } from "@/lib/db/tenancy";
import { readInstanceSettings } from "@/lib/instance-settings";
import { decideSignup, inviteCodeFromRedirect, readSignupFacts, type RefusalCode, type SignupSource } from "@/lib/signup";

type Db = Pick<typeof database, "transaction">;

export type RedemptionCode = "LINK_EXPIRED" | "CODE_INVALID" | "CODE_LOCKED" | "ACCOUNT_DEACTIVATED" | RefusalCode;

/** Wrong codes a link takes before its code stops working (the link itself still does). */
export const MAX_CODE_ATTEMPTS = 5;
/**
 * Wrong codes an inbox takes in a day, however many links are asked for, and
 * whether or not it was sent any (so the cap does not say which addresses can
 * sign in). Kept in the database, so a restart does not reset it: at this
 * rate a code is guessed with less than a 1% chance in a year.
 */
export const MAX_CODE_ATTEMPTS_PER_DAY = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

export type Redemption =
  | {
    ok: true;
    userId: string;
    redirect: string | null;
    /** How the account was created by this redemption, or null when it already existed. */
    created: SignupSource | "bootstrap" | null;
    /** The workspace an invite sign-up joined, or null. */
    joinedWorkspaceId: string | null;
  }
  | { ok: false; code: RedemptionCode };

/**
 * Redeem a sign-in link in one immediate transaction, with nothing awaited
 * inside it: consume the link, then sign in the account it names, or create
 * one if this install takes the address now. The link is consumed even when
 * the answer is a refusal, so it cannot be replayed until the rules change.
 * The decision reads the settings uncached and counts today's sign-ups inside
 * the transaction, so two links redeemed at once cannot both take the last
 * place. An invite sign-up joins its workspace here, its seat checked in the
 * same transaction. The caller creates the session after it commits.
 *
 * In development the first account on an empty install is created whatever
 * the policy and becomes an instance admin (`bootstrap`), so a new checkout
 * can sign in at all. Production names its admins in INSTANCE_ADMINS instead.
 */
export function redeemMagicLink(
  store: Db,
  token: string,
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env,
): Redemption {
  return store.transaction((tx): Redemption => {
    const link = tx.select().from(magicLinks)
      .where(and(eq(magicLinks.token, token), eq(magicLinks.used, false), gt(magicLinks.expiresAt, now)))
      .get();
    if (!link) return { ok: false, code: "LINK_EXPIRED" };
    return redeemLink(tx, link, now, env);
  }, { behavior: "immediate" });
}

const sameCode = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Redeem the six-digit code from a sign-in email, typed with the address it
 * went to. It is checked against every live link for that address (a person
 * may type the code from an earlier email), and a match is redeemed exactly
 * as its link would be. A wrong code counts against each of them; a link that
 * has taken MAX_CODE_ATTEMPTS loses its code, but its link still works, so a
 * stranger guessing cannot spend the email in someone's inbox. Past
 * MAX_CODE_ATTEMPTS_PER_DAY wrong codes for the address, no code is checked
 * (CODE_LOCKED). A wrong code, an expired one and an address with no link all
 * answer CODE_INVALID, so the answer does not say whether a link was asked for.
 */
export function redeemSignInCode(
  store: Db,
  email: string,
  code: string,
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env,
): Redemption {
  const address = email.toLowerCase().trim();
  const typed = code.replace(/\s+/g, "");
  // Not six digits is not a guess: refused without counting it against anything.
  if (!/^\d{6}$/.test(typed)) return { ok: false, code: "CODE_INVALID" };
  return store.transaction((tx): Redemption => {
    const inbox = inboxKey(address);
    const dayAgo = new Date(now.getTime() - DAY_MS);
    const today = tx.select({ wrong: count() }).from(signInCodeFailures)
      .where(and(eq(signInCodeFailures.inbox, inbox), gt(signInCodeFailures.createdAt, dayAgo)))
      .get();
    if ((today?.wrong ?? 0) >= MAX_CODE_ATTEMPTS_PER_DAY) return { ok: false, code: "CODE_LOCKED" };
    const live = tx.select().from(magicLinks)
      .where(and(eq(magicLinks.email, address), eq(magicLinks.used, false), gt(magicLinks.expiresAt, now), isNotNull(magicLinks.code)))
      .orderBy(desc(magicLinks.createdAt))
      .all();
    const match = live.find((link) => link.code !== null && sameCode(link.code, typed));
    if (match) return redeemLink(tx, match, now, env);
    tx.delete(signInCodeFailures).where(lt(signInCodeFailures.createdAt, dayAgo)).run();
    tx.insert(signInCodeFailures).values({ inbox, createdAt: now }).run();
    for (const link of live) {
      const attempts = link.codeAttempts + 1;
      tx.update(magicLinks).set({ codeAttempts: attempts, ...(attempts >= MAX_CODE_ATTEMPTS ? { code: null } : {}) }).where(eq(magicLinks.id, link.id)).run();
    }
    return { ok: false, code: "CODE_INVALID" };
  }, { behavior: "immediate" });
}

/** Spend `link` and sign in the account it names, or create one if this install takes the address now. */
function redeemLink(
  tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
  link: typeof magicLinks.$inferSelect,
  now: Date,
  env: Record<string, string | undefined>,
): Redemption {
  tx.update(magicLinks).set({ used: true }).where(eq(magicLinks.id, link.id)).run();

  const existing = tx.select().from(users).where(eq(users.email, link.email)).get();
  if (existing) {
    if (existing.status === "deactivated") return { ok: false, code: "ACCOUNT_DEACTIVATED" };
    return { ok: true, userId: existing.id, redirect: link.redirect, created: null, joinedWorkspaceId: null };
  }

  const bootstrap = env.NODE_ENV === "development" && !tx.select({ id: users.id }).from(users).limit(1).get();
  let source: SignupSource | "bootstrap" = "bootstrap";
  let workspaceId: string | null = null;
  let counted = false;
  if (!bootstrap) {
    // A link asked for before invite codes were stored with it carries its
    // invite only in its destination.
    const inviteCode = link.inviteCode ?? inviteCodeFromRedirect(link.redirect);
    const decision = decideSignup(readInstanceSettings(tx), link.email, readSignupFacts(tx, link.email, inviteCode, now), env);
    if (!decision.allowed) return { ok: false, code: decision.code };
    source = decision.source;
    workspaceId = decision.workspaceId;
    counted = decision.counted;
  }

  const userId = nanoid();
  const name = link.email.split("@")[0];
  tx.insert(users).values({
    id: userId,
    email: link.email,
    name,
    signupSource: source,
    signupWorkspaceId: workspaceId,
    signupCounted: counted,
    instanceAdminSource: bootstrap ? "bootstrap" : null,
    createdAt: now,
  }).run();

  if (workspaceId) {
    const workspace = tx.select({ defaultTenancy: workspaces.defaultTenancy }).from(workspaces)
      .where(eq(workspaces.id, workspaceId)).get();
    const tenancy = workspace?.defaultTenancy ?? "tenant";
    tx.insert(workspaceMembers).values({ workspaceId, userId, role: "user", tenancy }).run();
    if (tenancy === "tenant") ensureTenantOffice(tx, { workspaceId, userId, name });
    console.log(`signup_invite workspace=${workspaceId}`);
  }
  return { ok: true, userId, redirect: link.redirect, created: source, joinedWorkspaceId: workspaceId };
}
