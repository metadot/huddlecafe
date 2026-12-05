import webpush from "web-push";
import { and, eq, gt } from "drizzle-orm";
import { db } from "@/lib/db";
import { pushSubscriptions, sessions, userPresence } from "@/lib/db/schema";
import { getPushConfig } from "@/lib/push/config";
import { directMessagePayload, testNotificationPayload, wantsPush, type PushPayload } from "@/lib/push/policy";

type PushTarget = { endpoint: string; p256dh: string; auth: string };

/** Every browser of one person whose sign-in is still valid. An expired
 * session keeps its row until it is deleted, but its owner has not been
 * here for a month. */
function liveTargets(userId: string): PushTarget[] {
  return db.select({ endpoint: pushSubscriptions.endpoint, p256dh: pushSubscriptions.p256dh, auth: pushSubscriptions.auth })
    .from(pushSubscriptions)
    .innerJoin(sessions, eq(sessions.id, pushSubscriptions.sessionId))
    .where(and(eq(pushSubscriptions.userId, userId), gt(sessions.expiresAt, new Date())))
    .all();
}

/** A DM nobody saw within a day is in the unread list by then; skip the push. */
const TTL_SECONDS = 24 * 60 * 60;

/** Push services refuse a Topic that is not 1–32 URL-safe characters. */
const TOPIC = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * Tell the recipient of a direct message about it, on every browser where they
 * turned notifications on, unless they are at a Huddle Cafe tab already (see
 * `wantsPush`). Runs after the send has committed and been answered, and
 * never throws: a notification is a courtesy, and the message is already
 * safely stored.
 */
export async function notifyDirectMessage(message: {
  recipientId: string;
  conversationId: string;
  senderId: string;
  senderName: string;
  content: string;
  workspaceSlug?: string | null;
}): Promise<void> {
  try {
    const config = getPushConfig();
    if (!config) return;

    const presence = db.select().from(userPresence)
      .where(eq(userPresence.userId, message.recipientId)).get();
    if (!wantsPush(presence)) return;

    const targets = liveTargets(message.recipientId);
    if (!targets.length) return;

    const payload = directMessagePayload(message);
    await Promise.all(targets.map((target) => deliver(target, payload, config, message.conversationId)));
  } catch (error) {
    console.error("Failed to send push notifications:", error);
  }
}

/**
 * Send the test notification the person just asked for, to every browser
 * they are signed in on. Unlike a DM it ignores presence and Do not
 * disturb: it exists to prove delivery, and a test silently gated by the
 * rules for real messages proves nothing. Reports how many browsers were
 * tried and how many the push services accepted; accepted is not shown —
 * only the person's screen can say that. Never throws.
 */
export async function notifyTest(userId: string): Promise<{ attempted: number; delivered: number }> {
  try {
    const config = getPushConfig();
    if (!config) return { attempted: 0, delivered: 0 };
    const targets = liveTargets(userId);
    const payload = testNotificationPayload();
    const results = await Promise.all(targets.map((target) => deliver(target, payload, config, payload.tag)));
    return { attempted: targets.length, delivered: results.filter(Boolean).length };
  } catch (error) {
    console.error("Failed to send test push notification:", error);
    return { attempted: 0, delivered: 0 };
  }
}

async function deliver(
  target: PushTarget,
  payload: PushPayload,
  config: NonNullable<ReturnType<typeof getPushConfig>>,
  topic: string
): Promise<boolean> {
  try {
    await webpush.sendNotification(
      { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
      JSON.stringify(payload),
      {
        vapidDetails: config,
        TTL: TTL_SECONDS,
        urgency: "high",
        // A newer push for the same thread replaces one still waiting at the
        // push service, so a phone that was off gets one alert, not twenty.
        ...(TOPIC.test(topic) ? { topic } : {}),
      }
    );
    return true;
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode;
    // 404 and 410 mean the browser dropped the subscription (notifications
    // turned off, site data cleared); it will never come back.
    if (status === 404 || status === 410) {
      db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, target.endpoint)).run();
      return false;
    }
    console.error(`Push to ${new URL(target.endpoint).host} failed (${status ?? "no status"}):`, error);
    return false;
  }
}
