"use server";

import { db } from "@/lib/db";
import { seedDevelopmentData } from "@/lib/db/seed";
import { users, magicLinks, userPresence } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { randomInt } from "node:crypto";
import { nanoid } from "nanoid";
import { z } from "zod";
import { queueMagicLinkEmail, queueSignupRefusalEmail, type SignupRefusalKind } from "@/lib/email";
import { readInstanceSettings } from "@/lib/instance-settings";
import {
  decideSignup,
  emailDomain,
  inviteCodeFromRedirect,
  readSignupFacts,
  refusalEmailHourlyCap,
  refusalsSince,
  type RefusalCode,
} from "@/lib/signup";
import { createSession, deleteSession, getCurrentUser, renewSession } from "@/lib/auth/session";
import { redeemSignInCode, type RedemptionCode } from "@/lib/auth/redeem";
import { inviteLanding } from "@/lib/invite-landing";
import { inboxKey } from "@/lib/auth/inbox";
import { redirect } from "next/navigation";
import { cookies, headers } from "next/headers";
import { safeRedirectPath } from "@/lib/redirect";
import { clientIp, createRateLimiter, takeAll } from "@/lib/rate-limit";
import { countSignupRefusal } from "@/lib/signup-refusals";

const emailSchema = z.string().email("Please enter a valid email address");

const MAGIC_LINK_EXPIRY_MS = 15 * 60 * 1000; // 15 minutes

// Sign-in mail goes out from our sending domain to whatever address is typed,
// so cap it per address (nobody's inbox can be flooded) and per client (one
// client cannot spread a flood over many addresses).
const MAGIC_LINK_WINDOW_MS = 15 * 60 * 1000;
const linksPerEmail = createRateLimiter({ limit: 3, windowMs: MAGIC_LINK_WINDOW_MS });
const linksPerClient = createRateLimiter({ limit: 10, windowMs: MAGIC_LINK_WINDOW_MS });
// Typed codes, on top of the wrong codes each link takes (redeem.ts): one
// client cannot try codes for many addresses, nor many clients for one.
const codesPerClient = createRateLimiter({ limit: 20, windowMs: MAGIC_LINK_WINDOW_MS });
const codesPerEmail = createRateLimiter({ limit: 10, windowMs: MAGIC_LINK_WINDOW_MS });

/** The one answer to every request that gets past validation. */
const REQUEST_ANSWERED = "Check your email. We've sent you what to do next.";
/** Every answer takes at least this long, so its timing does not tell a sign-in link from a refusal. */
const MIN_ANSWER_MS = 400;
const HOUR_MS = 60 * 60 * 1000;

/** When the refusal-mail cap was last logged as reached; it is logged at most once an hour. */
let refusalCapLoggedAt = -Infinity;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/**
 * The first account on an empty development install is created whatever the
 * policy (src/lib/auth/redeem.ts), so its request gets a link too: a new
 * checkout can sign in at all. Production names its admins in INSTANCE_ADMINS.
 */
function developmentBootstrap(store: Pick<typeof db, "select">): boolean {
  return process.env.NODE_ENV === "development" && !store.select({ id: users.id }).from(users).limit(1).get();
}

/** Which refusal email answers a refused sign-up. */
const REFUSAL_KIND: Record<RefusalCode, SignupRefusalKind> = {
  SIGNUP_CLOSED: "closed",
  SIGNUP_CLOSED_INVITE: "invite",
  WORKSPACE_FULL: "workspace_full",
  SIGNUP_FULL_TODAY: "full_today",
};

export type AuthActionResult = {
  success: boolean;
  message?: string;
  error?: string;
};

/**
 * The seed accounts a development login may sign in as, and nothing else. The
 * exported logins take no arguments, so no client can ask for another email:
 * a server action is callable from any browser, and one that took an address
 * would let anyone in development sign in as anyone.
 */
const DEV_ACCOUNTS = {
  admin: { id: "dev-admin", email: "admin@huddlecafe.local", previousEmail: "admin@dropin.local", name: "Admin" },
  secondAdmin: { id: "dev-alex", email: "alex@huddlecafe.local", previousEmail: "alex@dropin.local", name: "Alex" },
} as const;

async function loginAsDevAccount(account: keyof typeof DEV_ACCOUNTS): Promise<AuthActionResult> {
  // Before anything touches the database.
  if (process.env.NODE_ENV !== "development") {
    return {
      success: false,
      error: "Development login is only available in development.",
    };
  }

  const { id, email, previousEmail, name } = DEV_ACCOUNTS[account];
  try {
    // pnpm dev can start with migrations but without make setup's seed step.
    // A session alone leaves the home page with nowhere to send this person.
    seedDevelopmentData(db);
    // The seeded person first, by the seed's fixed id, then by email, current and
    // then previous: the seed keeps an existing account's email, and the old login
    // created accounts with a random id, so a database from before the rename
    // holds the old address. Creating a new account here would leave an empty one.
    let [user] = await db.select().from(users).where(eq(users.id, id)).limit(1);
    [user] = user ? [user] : await db.select().from(users).where(eq(users.email, email)).limit(1);
    [user] = user ? [user] : await db.select().from(users).where(eq(users.email, previousEmail)).limit(1);
    if (!user) throw new Error("Development seed account is missing.");

    await createSession(user.id);
    return { success: true };
  } catch (error) {
    console.error(`Failed to log in as ${name}:`, error);
    return { success: false, error: `Failed to log in as ${name}. Please try again.` };
  }
}

/**
 * Sign in to the local Admin account without email during development.
 */
export async function loginAsAdmin(): Promise<AuthActionResult> {
  return loginAsDevAccount("admin");
}

/**
 * Sign in to the second seeded admin, Alex, without email during development,
 * so two browsers can be two people without a trip through Mailpit.
 */
export async function loginAsSecondAdmin(): Promise<AuthActionResult> {
  return loginAsDevAccount("secondAdmin");
}

/**
 * Request a magic link. Every request that gets this far answers the same,
 * after the same minimum time, whatever happens to the address: a sign-in link
 * for an account or an address this install takes, otherwise an email saying
 * why not (sign-up limited, the invite no longer works, full today, the account
 * deactivated). The answer on screen never tells whether an address has an
 * account here.
 */
export async function requestMagicLink(
  formData: FormData
): Promise<AuthActionResult> {
  const started = Date.now();
  const email = formData.get("email") as string;

  // Validate email
  const parsed = emailSchema.safeParse(email);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }

  const normalizedEmail = email.toLowerCase().trim();
  // Where the link should land. Stored with the link rather than only in a
  // cookie, because mail is often opened in another browser, where the login
  // page's cookie does not exist.
  const redirect = safeRedirectPath(formData.get("redirect"));
  // A request from an invite link carries its code, checked again on redemption.
  const inviteCode = inviteCodeFromRedirect(redirect);
  const answer = async (): Promise<AuthActionResult> => {
    await sleep(started + MIN_ANSWER_MS - Date.now());
    return { success: true, message: REQUEST_ANSWERED };
  };

  // Held back, the request answers exactly as a sent one does: a different
  // answer would tell the caller that this address had just been asked for.
  const client = clientIp(await headers()) ?? "unknown";
  if (!takeAll([[linksPerEmail, inboxKey(normalizedEmail)], [linksPerClient, client]])) {
    console.warn("Magic link request held back by the rate limit");
    return answer();
  }

  try {
    const token = nanoid(32);
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const now = new Date();
    const expiresAt = new Date(now.getTime() + MAGIC_LINK_EXPIRY_MS);

    // The decision, the link and the mail are written together; the outbox
    // sends the mail, so a slow mail server does not hold up this answer.
    const refused = db.transaction((tx): string | null => {
      // One row, read here rather than from the page cache, so the answer and
      // the link it writes agree.
      const settings = readInstanceSettings(tx);
      const existing = tx.select({ status: users.status }).from(users).where(eq(users.email, normalizedEmail)).get();
      let refusal: { kind: SignupRefusalKind; reason: string } | null = null;
      if (existing?.status === "deactivated") {
        refusal = { kind: "deactivated", reason: "deactivated" };
      } else if (!existing && !developmentBootstrap(tx)) {
        const decision = decideSignup(settings, normalizedEmail, readSignupFacts(tx, normalizedEmail, inviteCode, now));
        if (!decision.allowed) refusal = { kind: REFUSAL_KIND[decision.code], reason: decision.reason };
      }

      if (refusal) {
        console.warn(`signup_refused reason=${refusal.reason} email_domain=${emailDomain(normalizedEmail)}`);
        // Refusal mail goes to whatever address is typed, so the install caps it
        // per hour; past the cap the answer on screen is unchanged.
        if (refusalsSince(tx, new Date(now.getTime() - HOUR_MS)) < refusalEmailHourlyCap()) {
          queueSignupRefusalEmail({
            email: normalizedEmail,
            kind: refusal.kind,
            contact: settings.signupContact,
            waitlistUrl: settings.waitlistUrl,
          }, tx);
        } else if (now.getTime() - refusalCapLoggedAt >= HOUR_MS) {
          // Once an hour, so an operator can see refused people getting no email.
          refusalCapLoggedAt = now.getTime();
          console.warn(`signup_refusal_mail_capped cap=${refusalEmailHourlyCap()} per hour; refused requests get no email until it frees`);
        }
        return refusal.reason;
      }

      tx.insert(magicLinks).values({
        id: nanoid(),
        email: normalizedEmail,
        token,
        redirect,
        inviteCode,
        code,
        expiresAt,
      }).run();
      queueMagicLinkEmail({ email: normalizedEmail, token, code }, tx);
      return null;
    });
    // The Instance settings page shows the last 24 hours of these, by reason.
    // Counted once committed: a refusal rolled back did not happen.
    if (refused) countSignupRefusal(refused);

    return answer();
  } catch (error) {
    console.error("Failed to send magic link:", error);
    return {
      success: false,
      error: "Failed to send magic link. Please try again.",
    };
  }
}

export type CodeSignInResult =
  | { success: true; redirect: string | null }
  | { success: false; error: string };

/** What each refusal says on the sign-in screen. */
const CODE_REFUSAL: Record<Exclude<RedemptionCode, "LINK_EXPIRED">, string> = {
  CODE_INVALID: "That code did not work. Check the newest sign-in email, or send another.",
  CODE_LOCKED: "Too many wrong codes for this address today. Open the link in the sign-in email instead.",
  ACCOUNT_DEACTIVATED: "This account is deactivated. Ask whoever runs this install.",
  SIGNUP_CLOSED: "Sign-up on this install is limited. Ask someone who uses it for an invite.",
  SIGNUP_CLOSED_INVITE: "That invite no longer works. Ask whoever sent it for a new one.",
  WORKSPACE_FULL: "That workspace has no free seats right now. Ask whoever invited you to make room.",
  SIGNUP_FULL_TODAY: "Sign-up is full for today. Try again tomorrow.",
};

/**
 * Sign in with the six-digit code from a sign-in email, in this browser or
 * app: an installed app on an iPhone keeps its own sign-in, apart from the
 * browser the email's link opens in.
 */
export async function signInWithCode(formData: FormData): Promise<CodeSignInResult> {
  const email = String(formData.get("email") ?? "").toLowerCase().trim();
  const code = String(formData.get("code") ?? "");
  if (!emailSchema.safeParse(email).success) return { success: false, error: "Send yourself a new code first." };
  if (!/^\d{6}$/.test(code.replace(/\s+/g, ""))) return { success: false, error: "Type the six digits from the email." };

  // Counted with no await between the check and the hit, so tries that arrive together are counted one by one.
  const client = clientIp(await headers()) ?? "unknown";
  if (!takeAll([[codesPerEmail, inboxKey(email)], [codesPerClient, client]])) {
    return { success: false, error: "Too many tries. Wait a few minutes, then send yourself a new code." };
  }

  try {
    const result = redeemSignInCode(db, email, code);
    if (!result.ok) {
      if (result.code !== "CODE_INVALID") console.warn(`signin_refused code=${result.code}`);
      return { success: false, error: result.code === "LINK_EXPIRED" ? CODE_REFUSAL.CODE_INVALID : CODE_REFUSAL[result.code] };
    }
    await createSession(result.userId);
    return {
      success: true,
      redirect: result.joinedWorkspaceId ? inviteLanding(db, result.userId, result.joinedWorkspaceId) : safeRedirectPath(result.redirect),
    };
  } catch (error) {
    console.error("Failed to sign in with a code:", error);
    return { success: false, error: "Couldn’t finish signing in. Please try again." };
  }
}

/**
 * Sign out the current user
 */
export async function signOut(): Promise<void> {
  const user = await getCurrentUser();
  // Session first, then presence: a heartbeat that already passed its own auth
  // check can still land after the delete and put the row back, but dropping
  // the session first makes that window as small as two statements.
  await deleteSession();
  if (user) {
    try {
      await db.delete(userPresence).where(eq(userPresence.userId, user.id));
    } catch (error) {
      console.error("Failed to clear presence on sign out:", error);
    }
  }
  redirect("/login");
}

/**
 * Check if the current user is authenticated, and as whom
 * This also clears stale session cookies if the session is invalid in the database
 */
export async function checkAuthStatus(): Promise<{ authenticated: boolean; userId?: string }> {
  const cookieStore = await cookies();
  const sessionCookie = cookieStore.get("session");

  // No cookie means not authenticated
  if (!sessionCookie) {
    return { authenticated: false };
  }

  // Check if session is valid in database
  const user = await getCurrentUser();

  if (user) {
    // Opening the app keeps the sign-in going (at most one write a day).
    try {
      await renewSession();
    } catch (error) {
      console.error("Failed to renew the session:", error);
    }
    return { authenticated: true, userId: user.id };
  }

  // Session cookie exists but session is invalid in database
  // Clear the stale cookie to prevent redirect loops
  cookieStore.delete("session");

  return { authenticated: false };
}

