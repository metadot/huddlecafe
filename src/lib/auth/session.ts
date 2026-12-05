import { cookies } from "next/headers";
import { db } from "@/lib/db";
import { sessions, users, type User } from "@/lib/db/schema";
import { eq, and, gt, lt, inArray } from "drizzle-orm";
import { nanoid } from "nanoid";

const SESSION_COOKIE_NAME = "session";
/**
 * A sign-in lasts until the person signs out (or their account is
 * deactivated): 400 days, the longest a browser keeps a cookie, started again
 * whenever the app is opened (renewSession). Only a year without opening it
 * at all signs someone out.
 */
const SESSION_DURATION_MS = 400 * 24 * 60 * 60 * 1000;
/** A session is renewed at most this often, so using the app keeps it going. */
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Create a new session for a user
 */
export async function createSession(userId: string): Promise<string> {
  const sessionId = nanoid(32);
  const expiresAt = new Date(Date.now() + SESSION_DURATION_MS);

  await db.insert(sessions).values({
    id: sessionId,
    userId,
    expiresAt,
  });

  // Set the session cookie
  const cookieStore = await cookies();
  cookieStore.set(SESSION_COOKIE_NAME, sessionId, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    expires: expiresAt,
    path: "/",
  });

  return sessionId;
}

/**
 * Get the current user from the session cookie. A deactivated account has no
 * current user, so every caller treats it as signed out.
 */
export async function getCurrentUser(): Promise<User | null> {
  return (await getCurrentSession())?.user ?? null;
}

/**
 * The current user together with the sign-in they are using, for state that
 * belongs to one browser rather than to the account (push subscriptions).
 */
export async function getCurrentSession(): Promise<{ user: User; sessionId: string } | null> {
  const cookieStore = await cookies();
  const sessionId = cookieStore.get(SESSION_COOKIE_NAME)?.value;

  if (!sessionId) {
    return null;
  }

  const result = await db
    .select({
      user: users,
      session: sessions,
    })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(
      and(eq(sessions.id, sessionId), gt(sessions.expiresAt, new Date()), eq(users.status, "active"))
    )
    .limit(1);

  if (result.length === 0) {
    // Session cookie exists but session is invalid/expired in database, or
    // the account has been deactivated
    // Return null - the cookie will be overwritten on next login
    // Note: We cannot delete cookies from Server Components, only from Server Actions or Route Handlers
    return null;
  }

  return { user: result[0].user, sessionId: result[0].session.id };
}

/**
 * Delete the current session (sign out)
 */
export async function deleteSession(): Promise<void> {
  const cookieStore = await cookies();
  const sessionId = cookieStore.get(SESSION_COOKIE_NAME)?.value;

  if (sessionId) {
    await db.delete(sessions).where(eq(sessions.id, sessionId));
  }

  cookieStore.delete(SESSION_COOKIE_NAME);
}

/**
 * Start the current session's 400 days again, at most once a day, so someone
 * who keeps using the app stays signed in. Only a live session of an active
 * account is renewed. Must run where cookies can be set (a server action or a
 * route handler).
 */
export async function renewSession(now: number = Date.now()): Promise<void> {
  const cookieStore = await cookies();
  const sessionId = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (!sessionId) return;

  const expiresAt = new Date(now + SESSION_DURATION_MS);
  const renewed = db
    .update(sessions)
    .set({ expiresAt })
    .where(and(
      eq(sessions.id, sessionId),
      inArray(sessions.userId, db.select({ id: users.id }).from(users).where(eq(users.status, "active"))),
      gt(sessions.expiresAt, new Date(now)),
      lt(sessions.expiresAt, new Date(now + SESSION_DURATION_MS - RENEW_AFTER_MS)),
    ))
    .run();
  if (renewed.changes === 0) return;

  cookieStore.set(SESSION_COOKIE_NAME, sessionId, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    expires: expiresAt,
    path: "/",
  });
}
