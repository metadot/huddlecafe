"use server";

import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import { userPresence, users } from "@/lib/db/schema";
import { accessibleWorkspaceIds, activeMemberships } from "@/lib/access";
import { and, eq, gt, inArray, isNotNull, isNull, or } from "drizzle-orm";
import {
  isPresenceStatus,
  visiblePresence,
  type PresenceStatus,
  type VisiblePresence,
} from "@/lib/presence";
import { cleanStatusLine, type StatusLine } from "@/lib/status-line";
import type { ChatResult } from "@/actions/messages";

/** What other people see of someone's status line. */
export type VisibleStatusLine = { text: string; emoji: string | null; expiresAt: number | null };
export type VisiblePresenceData = {
  /** Visible status by user id; absent means offline. */
  statuses: Record<string, VisiblePresence>;
  /** Live status lines by user id, whatever the person's presence. */
  lines: Record<string, VisibleStatusLine>;
};

const unauthenticated = () =>
  ({ success: false, code: "UNAUTHENTICATED", error: "Your session expired. Sign in again." }) as const;
const unavailable = () =>
  ({ success: false, code: "UNAVAILABLE", error: "Presence could not be updated. Please try again." }) as const;

/**
 * Record that this tab is open and how its owner should appear. Called every
 * `PRESENCE_HEARTBEAT_MS`, so it is a single upsert and nothing else.
 *
 * `autoAway` says nobody has been at the keyboard for the idle window. It is
 * usually what an "idle" status already says, except in a call, which keeps
 * someone shown as Online; push reads it so DMs still reach them.
 */
export async function reportPresence(
  status: PresenceStatus,
  autoAway = false,
  statusUntil: number | null = null
): Promise<ChatResult<null>> {
  const user = await getCurrentUser();
  if (!user) return unauthenticated();
  if (
    !isPresenceStatus(status) ||
    typeof autoAway !== "boolean" ||
    (statusUntil !== null && (typeof statusUntil !== "number" || !Number.isFinite(statusUntil)))
  ) {
    return { success: false, code: "INVALID_INPUT", error: "Unknown presence status." };
  }

  try {
    const lastSeenAt = new Date();
    // When a chosen status ends: push reads it after the tab has gone.
    const until = statusUntil === null ? null : new Date(statusUntil);
    await db
      .insert(userPresence)
      .values({ userId: user.id, status, autoAway, statusUntil: until, lastSeenAt })
      .onConflictDoUpdate({ target: userPresence.userId, set: { status, autoAway, statusUntil: until, lastSeenAt } });
    return { success: true, data: null };
  } catch {
    return unavailable();
  }
}

/**
 * Set or clear the caller's status line. `null` clears it; anything else is
 * cleaned by `cleanStatusLine`, and a refused line changes nothing.
 */
export async function setStatusLine(
  input: { text: string; emoji: string | null; expiresAt: number | null } | null
): Promise<ChatResult<StatusLine | null>> {
  const user = await getCurrentUser();
  if (!user) return unauthenticated();

  let line: StatusLine | null = null;
  if (input !== null) {
    if (typeof input !== "object") {
      return { success: false, code: "INVALID_INPUT", error: "Write a few words." };
    }
    const cleaned = cleanStatusLine(input);
    if (!cleaned.ok) return { success: false, code: "INVALID_INPUT", error: cleaned.error };
    line = cleaned.line;
  }

  try {
    await db
      .update(users)
      .set({
        statusText: line?.text ?? null,
        statusEmoji: line?.emoji ?? null,
        statusExpiresAt: line?.expiresAt ? new Date(line.expiresAt) : null,
      })
      .where(eq(users.id, user.id));
    return { success: true, data: line };
  } catch {
    return { success: false, code: "UNAVAILABLE", error: "Your status line could not be saved. Please try again." };
  }
}

/**
 * Everyone the caller shares a workspace with: visible status (users with no
 * row are simply absent, which reads as offline) and live status lines, which
 * show whatever the person's presence.
 */
export async function getVisiblePresence(): Promise<ChatResult<VisiblePresenceData>> {
  const user = await getCurrentUser();
  if (!user) return unauthenticated();

  try {
    const mine = accessibleWorkspaceIds(db, user.id);

    if (!mine.length) {
      // In no workspace yet: nobody else to see, but your own line is yours.
      const own = await db
        .select({ text: users.statusText, emoji: users.statusEmoji, expiresAt: users.statusExpiresAt })
        .from(users)
        .where(eq(users.id, user.id));
      const row = own[0];
      const live = row?.text && (!row.expiresAt || row.expiresAt.getTime() > Date.now());
      return {
        success: true,
        data: {
          statuses: {},
          lines: live ? { [user.id]: { text: row.text!, emoji: row.emoji ?? null, expiresAt: row.expiresAt?.getTime() ?? null } } : {},
        },
      };
    }

    // Joined rather than two queries with an id list: a large workspace would
    // otherwise send thousands of bound parameters for the second one.
    const members = activeMemberships(db);
    const rows = await db
      .selectDistinct({
        userId: userPresence.userId,
        status: userPresence.status,
        lastSeenAt: userPresence.lastSeenAt,
      })
      .from(userPresence)
      .innerJoin(members, eq(members.userId, userPresence.userId))
      .where(inArray(members.workspaceId, mine));

    const now = Date.now();
    const statuses: Record<string, VisiblePresence> = {};
    for (const row of rows) {
      const status = visiblePresence(row, now);
      // Offline is the default, so only say something when there is something.
      if (status !== "offline") statuses[row.userId] = status;
    }

    const lineRows = await db
      .selectDistinct({ userId: users.id, text: users.statusText, emoji: users.statusEmoji, expiresAt: users.statusExpiresAt })
      .from(users)
      .innerJoin(members, eq(members.userId, users.id))
      .where(and(
        inArray(members.workspaceId, mine),
        isNotNull(users.statusText),
        or(isNull(users.statusExpiresAt), gt(users.statusExpiresAt, new Date(now)))
      ));
    const lines: Record<string, VisibleStatusLine> = {};
    for (const row of lineRows) {
      if (row.text) lines[row.userId] = { text: row.text, emoji: row.emoji ?? null, expiresAt: row.expiresAt?.getTime() ?? null };
    }

    return { success: true, data: { statuses, lines } };
  } catch {
    return unavailable();
  }
}
