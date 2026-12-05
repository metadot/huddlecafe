"use server";

import { and, asc, eq, gt, inArray, isNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import { z } from "zod";
import { db } from "@/lib/db";
import { knocks, offices, users, workspaces } from "@/lib/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { hasAccess, readableWorkspaces } from "@/lib/access";
import { resolvedAvatarUrl } from "@/lib/gravatar";
import { decideEntry, isKnockLive, KNOCK_NOT_FOUND, KNOCK_NOT_WAITING, KNOCK_TTL_MS, KNOCKS_PER_WINDOW } from "@/lib/doors";
import { hasLiveAdmission, livePendingKnock, recentKnockCount } from "@/lib/db/knocks";

export type ActionResult<T = void> = {
  success: boolean;
  data?: T;
  error?: string;
};


// Server actions are callable with anything; ids are opaque non-empty strings
// and an answer is a real boolean, so the string "false" is not a yes.
const idSchema = z.string().min(1).max(64);
const answerSchema = z.object({ knockId: idSchema, accept: z.boolean() });

/**
 * Knock on someone's office. Most of the time there is nothing to knock on:
 * your own office, a shared room, an open door, or one you were already let
 * into all come back as "enter". A closed door turns the knock away. Only an
 * ask-first door records a knock, and knocking again while one is waiting
 * returns that same knock rather than making another.
 */
export async function knockOnOffice(
  officeId: string
): Promise<ActionResult<{ state: "enter" | "waiting"; knockId?: string }>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }
  if (!idSchema.safeParse(officeId).success) {
    return { success: false, error: "Office not found" };
  }

  try {
    // Synchronous, so the door, an existing knock and the rate limit are all
    // read and the new knock written without anything changing in between.
    return db.transaction((tx) => {
      const now = new Date();
      const office = tx.select().from(offices).where(eq(offices.id, officeId)).get();
      if (!office || !hasAccess(tx, user.id, office.workspaceId, "call")) {
        return { success: false, error: "Office not found" };
      }

      const decision = decideEntry(office, user.id, hasLiveAdmission(tx, officeId, user.id, now));
      if (decision.allowed) {
        return { success: true, data: { state: "enter" as const } };
      }
      if (decision.reason === "closed") {
        return { success: false, error: "Their door is closed" };
      }

      const waiting = livePendingKnock(tx, officeId, user.id, now);
      if (waiting) {
        return { success: true, data: { state: "waiting" as const, knockId: waiting.id } };
      }

      if (recentKnockCount(tx, officeId, user.id, now) >= KNOCKS_PER_WINDOW) {
        return { success: false, error: "You have knocked several times already. Give them a while." };
      }

      const knockId = nanoid();
      tx.insert(knocks).values({ id: knockId, officeId, knockerId: user.id, createdAt: now }).run();
      return { success: true, data: { state: "waiting" as const, knockId } };
    });
  } catch (error) {
    console.error("Failed to knock:", error);
    return { success: false, error: "Failed to knock" };
  }
}

/**
 * Let someone in, or not. Only the tenant whose office was knocked on can
 * answer, and only while the knock is still waiting. Accepting while the door
 * is closed is refused: closing the door is the later and stronger signal, so
 * the tenant opens it or sets it to ask first before letting anyone in.
 */
export async function answerKnock(knockId: string, accept: boolean): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }
  const parsed = answerSchema.safeParse({ knockId, accept });
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].path[0] === "accept" ? "Answer yes or no" : KNOCK_NOT_FOUND };
  }

  try {
    return db.transaction((tx): ActionResult => {
      const now = new Date();
      const row = tx
        .select({ knock: knocks, office: offices })
        .from(knocks)
        .innerJoin(offices, eq(offices.id, knocks.officeId))
        .where(eq(knocks.id, knockId))
        .get();
      if (!row || row.office.ownerId !== user.id || !hasAccess(tx, user.id, row.office.workspaceId, "read")) {
        return { success: false, error: KNOCK_NOT_FOUND };
      }
      // Turning someone away is always allowed; letting them in needs a call.
      if (accept && !hasAccess(tx, user.id, row.office.workspaceId, "call")) {
        return { success: false, error: "This workspace's rooms are closed, so nobody can be let in. Ask its owner." };
      }
      if (row.knock.status !== "pending" || !isKnockLive(row.knock.createdAt, now)) {
        return { success: false, error: KNOCK_NOT_WAITING };
      }
      if (accept && row.office.doorState === "closed") {
        return { success: false, error: "Your door is closed. Set it to knock first, or come-in anytime, to let someone in." };
      }
      tx.update(knocks)
        .set({ status: accept ? "accepted" : "declined", respondedAt: now })
        .where(eq(knocks.id, knockId))
        .run();
      return { success: true };
    });
  } catch (error) {
    console.error("Failed to answer knock:", error);
    return { success: false, error: "Failed to answer knock" };
  }
}

/** Take back your own knock before it is answered. */
export async function withdrawKnock(knockId: string): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }
  if (!idSchema.safeParse(knockId).success) {
    return { success: false, error: KNOCK_NOT_FOUND };
  }

  try {
    const changed = db.transaction((tx) => {
      const row = tx.select({ workspaceId: offices.workspaceId })
        .from(knocks)
        .innerJoin(offices, eq(offices.id, knocks.officeId))
        .where(and(eq(knocks.id, knockId), eq(knocks.knockerId, user.id), eq(knocks.status, "pending")))
        .get();
      if (!row || !hasAccess(tx, user.id, row.workspaceId, "read")) return 0;
      return tx.update(knocks)
        .set({ status: "withdrawn" })
        .where(and(eq(knocks.id, knockId), eq(knocks.status, "pending")))
        .run().changes;
    }, { behavior: "immediate" });
    return changed > 0 ? { success: true } : { success: false, error: KNOCK_NOT_FOUND };
  } catch (error) {
    console.error("Failed to withdraw knock:", error);
    return { success: false, error: "Failed to withdraw knock" };
  }
}

export type KnockStatus = "waiting" | "accepted" | "declined" | "withdrawn" | "lapsed";

/**
 * For the knocker, polling: what became of their knock. A waiting knock also
 * follows the door: if the tenant opens it instead of answering, the knocker
 * is let in, and if they close it, the knocker is turned away rather than
 * left waiting out the knock's time.
 */
export async function getKnockStatus(knockId: string): Promise<ActionResult<{ status: KnockStatus }>> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }
  if (!idSchema.safeParse(knockId).success) {
    return { success: false, error: KNOCK_NOT_FOUND };
  }

  // Synchronous, so a knock the door has answered is settled in the same step
  // that reads the door.
  return db.transaction((tx): ActionResult<{ status: KnockStatus }> => {
    const now = new Date();
    const row = tx
      .select({ knock: knocks, office: offices })
      .from(knocks)
      .innerJoin(offices, eq(offices.id, knocks.officeId))
      .where(and(eq(knocks.id, knockId), eq(knocks.knockerId, user.id)))
      .get();
    if (!row || !hasAccess(tx, user.id, row.office.workspaceId, "read")) {
      return { success: false, error: KNOCK_NOT_FOUND };
    }
    const { knock, office } = row;
    if (knock.status !== "pending") {
      return { success: true, data: { status: knock.status } };
    }
    // An unanswered knock past its time reads as lapsed, not as still waiting.
    if (!isKnockLive(knock.createdAt, now)) {
      return { success: true, data: { status: "lapsed" } };
    }
    // Rooms closed while the knock waited: nobody can let the knocker in now,
    // so turn them away rather than leave them waiting out the knock's time.
    if (!hasAccess(tx, user.id, office.workspaceId, "call")) {
      tx.update(knocks).set({ status: "declined", respondedAt: now }).where(eq(knocks.id, knockId)).run();
      return { success: true, data: { status: "declined" } };
    }
    const decision = decideEntry(office, user.id, false);
    if (!decision.allowed && decision.reason === "knock") {
      return { success: true, data: { status: "waiting" } };
    }
    // The door answered: settle the knock, so flipping the door back to ask
    // first cannot bring back a knock the knocker has stopped waiting on.
    const status = decision.allowed ? "accepted" : "declined";
    tx.update(knocks).set({ status, respondedAt: now }).where(eq(knocks.id, knockId)).run();
    return { success: true, data: { status } };
  });
}

/**
 * For the tenant, polling: knocks waiting at their doors, oldest first. Knocks
 * on a closed door are left out, because closing the door silences them; they
 * lapse on their own. So are knocks in a workspace the tenant can't let anyone
 * into: one they can no longer read, or one whose rooms are closed.
 */
export async function getKnocksAtMyDoor(): Promise<
  ActionResult<
    {
      knockId: string;
      officeId: string;
      /** A tenant has an office in each workspace, all named after them; this tells them apart. */
      workspaceName: string;
      knockerId: string;
      knockerName: string;
      knockerAvatarUrl: string | null;
      createdAt: Date;
    }[]
  >
> {
  const user = await getCurrentUser();
  if (!user) {
    return { success: false, error: "Not authenticated" };
  }

  const myAskingOffices = db
    .select({ id: offices.id })
    .from(offices)
    .innerJoin(workspaces, eq(workspaces.id, offices.workspaceId))
    .where(and(
      eq(offices.ownerId, user.id),
      eq(offices.doorState, "ask"),
      inArray(offices.workspaceId, readableWorkspaces(db, user.id)),
      isNull(workspaces.roomsClosedAt),
    ))
    .all()
    .map((office) => office.id);
  if (myAskingOffices.length === 0) {
    return { success: true, data: [] };
  }

  const rows = db
    .select({
      knockId: knocks.id,
      officeId: knocks.officeId,
      workspaceName: workspaces.name,
      knockerId: knocks.knockerId,
      knockerName: users.name,
      knockerAvatarUrl: users.avatarUrl,
      knockerEmail: users.email,
      createdAt: knocks.createdAt,
    })
    .from(knocks)
    .innerJoin(users, eq(users.id, knocks.knockerId))
    .innerJoin(offices, eq(offices.id, knocks.officeId))
    .innerJoin(workspaces, eq(workspaces.id, offices.workspaceId))
    .where(
      and(
        inArray(knocks.officeId, myAskingOffices),
        eq(knocks.status, "pending"),
        gt(knocks.createdAt, new Date(Date.now() - KNOCK_TTL_MS))
      )
    )
    .orderBy(asc(knocks.createdAt))
    .all();
  return { success: true, data: rows.map(({ knockerEmail, ...row }) => ({ ...row, knockerAvatarUrl: resolvedAvatarUrl({ email: knockerEmail, avatarUrl: row.knockerAvatarUrl }) })) };
}
