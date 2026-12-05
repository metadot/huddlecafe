"use server";

import { db } from "@/lib/db";
import { getCurrentSession } from "@/lib/auth";
import { pushSubscriptions } from "@/lib/db/schema";
import { getPushConfig } from "@/lib/push/config";
import { isPushEndpoint } from "@/lib/push/policy";
import { notifyTest } from "@/lib/push/send";
import type { ChatResult } from "@/actions/messages";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { z } from "zod";

// The shape `PushSubscription.toJSON()` produces. Keys are base64url strings
// of fixed size, a 65-byte P-256 point and a 16-byte secret; anything else
// could never encrypt a push and would fail on every DM.
const base64urlBytes = (bytes: number) => z.string().regex(/^[A-Za-z0-9_-]+=*$/)
  .refine((value) => value.replace(/=+$/, "").length === Math.ceil((bytes * 4) / 3));
const endpointSchema = z.string().max(2048).refine(isPushEndpoint);
const subscriptionSchema = z.object({
  endpoint: endpointSchema,
  keys: z.object({ p256dh: base64urlBytes(65), auth: base64urlBytes(16) }),
});

/**
 * Browsers one person can be notified on. Far more than anyone uses, and it
 * keeps a single DM from fanning out into thousands of outbound requests.
 */
const SUBSCRIPTIONS_PER_USER = 10;

export type PushSubscriptionInput = z.input<typeof subscriptionSchema>;

const unauthenticated = () =>
  ({ success: false, code: "UNAUTHENTICATED", error: "Your session expired. Sign in again." }) as const;
const invalid = () =>
  ({ success: false, code: "INVALID_INPUT", error: "This browser offered a notification subscription Huddle Cafe cannot use." }) as const;
const unavailable = () =>
  ({ success: false, code: "UNAVAILABLE", error: "Notifications could not be updated. Please try again." }) as const;

/**
 * Remember that this browser wants message notifications for the signed-in
 * user. Called when they turn notifications on, and again on every load so a
 * subscription the browser renewed, or one left from an expired sign-in, is
 * attached to the current session. `replaces` is the endpoint the browser
 * rotated away from, if any.
 */
export async function savePushSubscription(subscription: PushSubscriptionInput, replaces?: string): Promise<ChatResult<null>> {
  const current = await getCurrentSession();
  if (!current) return unauthenticated();
  if (!getPushConfig()) return { success: false, code: "UNAVAILABLE", error: "Notifications are not set up on this server." };
  const input = subscriptionSchema.safeParse(subscription);
  if (!input.success) return invalid();

  const { endpoint, keys } = input.data;
  const owner = { userId: current.user.id, sessionId: current.sessionId, p256dh: keys.p256dh, auth: keys.auth };
  try {
    db.transaction((tx) => {
      if (replaces && replaces !== endpoint) {
        tx.delete(pushSubscriptions)
          .where(and(eq(pushSubscriptions.endpoint, replaces), eq(pushSubscriptions.userId, current.user.id))).run();
      }
      // An endpoint names one browser profile. If someone else signed in there
      // before, the subscription is this user's now. Replaced rather than
      // updated, so a browser that re-saves on every load counts as recent.
      tx.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint)).run();
      tx.insert(pushSubscriptions).values({ endpoint, ...owner }).run();
      // Keep the most recently saved; rowid is insertion order, finer than
      // created_at's whole seconds.
      const newest = tx.select({ endpoint: pushSubscriptions.endpoint }).from(pushSubscriptions)
        .where(eq(pushSubscriptions.userId, current.user.id))
        .orderBy(sql`rowid desc`).limit(SUBSCRIPTIONS_PER_USER);
      tx.delete(pushSubscriptions).where(and(eq(pushSubscriptions.userId, current.user.id),
        notInArray(pushSubscriptions.endpoint, newest))).run();
    }, { behavior: "immediate" });
    return { success: true, data: null };
  } catch {
    return unavailable();
  }
}

/**
 * Push a test notification to every browser the signed-in person is
 * subscribed on, and report how many the push services accepted. This is
 * the **Send test notification** button in Your settings → Notifications:
 * it deliberately bypasses the away and Do not disturb rules for real
 * messages, because a test that obeys them is invisible exactly when
 * someone is checking.
 */
export async function sendTestNotification(): Promise<ChatResult<{ attempted: number; delivered: number }>> {
  const current = await getCurrentSession();
  if (!current) return unauthenticated();
  if (!getPushConfig()) return { success: false, code: "UNAVAILABLE", error: "Notifications are not set up on this server." };
  const counts = await notifyTest(current.user.id);
  return { success: true, data: counts };
}

/** Stop notifications to this browser. Only the owner can remove a subscription. */
export async function removePushSubscription(endpoint: string): Promise<ChatResult<null>> {
  const current = await getCurrentSession();
  if (!current) return unauthenticated();
  if (typeof endpoint !== "string" || endpoint.length > 2048) return invalid();
  try {
    db.delete(pushSubscriptions)
      .where(and(eq(pushSubscriptions.endpoint, endpoint), eq(pushSubscriptions.userId, current.user.id))).run();
    return { success: true, data: null };
  } catch {
    return unavailable();
  }
}
