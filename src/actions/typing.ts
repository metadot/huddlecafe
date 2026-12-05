"use server";

import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import { conversationAliases, conversations, offices } from "@/lib/db/schema";
import { accessibleWorkspaceIds, activeMemberships, hasAccess, sharesWritableWorkspace } from "@/lib/access";
import { and, eq, inArray, or } from "drizzle-orm";
import { z } from "zod";
import { noteTyping, typingKey, typingScopes, type Typist, type TypingKind } from "@/lib/typing";
import type { ChatResult } from "@/actions/messages";

const inputSchema = z.object({
  kind: z.enum(["dm", "office"]),
  targetId: z.string().min(1).max(128),
});

const fail = (code: "UNAUTHENTICATED" | "FORBIDDEN" | "INVALID_INPUT" | "UNAVAILABLE", error: string) =>
  ({ success: false, code, error }) as const;

/**
 * The id the signal is filed under, or null when the caller has no business
 * in this thread. DMs follow the same alias rule as messages, so a legacy URL
 * and its survivor share one scope.
 */
function authorizedKey(kind: TypingKind, targetId: string, userId: string): string | null {
  if (kind === "dm") {
    const alias = db.select().from(conversationAliases).where(eq(conversationAliases.oldId, targetId)).get();
    const conversation = db
      .select({ id: conversations.id, workspaceId: conversations.workspaceId,
        participant1Id: conversations.participant1Id, participant2Id: conversations.participant2Id })
      .from(conversations)
      .where(
        and(
          eq(conversations.id, alias?.conversationId ?? targetId),
          or(eq(conversations.participant1Id, userId), eq(conversations.participant2Id, userId))
        )
      )
      .get();
    if (!conversation) return null;
    // A scoped thread's typing follows its workspace, like its messages.
    if (conversation.workspaceId && !hasAccess(db, userId, conversation.workspaceId, "chatWrite")) return null;
    // A thread from before workspaces follows the rule its messages do: the
    // two people must share a workspace that is neither suspended nor closed.
    if (!conversation.workspaceId) {
      const otherId = conversation.participant1Id === userId ? conversation.participant2Id : conversation.participant1Id;
      if (!sharesWritableWorkspace(db, userId, otherId)) return null;
    }
    return typingKey("dm", conversation.id);
  }

  const office = db
    .select({ id: offices.id, workspaceId: offices.workspaceId })
    .from(offices)
    .where(eq(offices.id, targetId))
    .get();
  return office && hasAccess(db, userId, office.workspaceId, "chatWrite") ? typingKey("office", office.id) : null;
}

/**
 * Say that you are composing (or have stopped). Called at most once every
 * `TYPING_REPORT_MS` while a draft is being edited.
 */
export async function reportTyping(
  kind: TypingKind,
  targetId: string,
  typing: boolean
): Promise<ChatResult<null>> {
  const actor = await getCurrentUser();
  if (!actor) return fail("UNAUTHENTICATED", "Your session expired. Sign in again to use chat.");
  const input = inputSchema.safeParse({ kind, targetId });
  if (!input.success) return fail("INVALID_INPUT", "Unknown conversation.");

  try {
    const key = authorizedKey(input.data.kind, input.data.targetId, actor.id);
    if (!key) return fail("FORBIDDEN", "This conversation is no longer available to you.");
    noteTyping(key, { id: actor.id, name: actor.name }, typing);
    return { success: true, data: null };
  } catch {
    return fail("UNAVAILABLE", "Typing status could not be updated.");
  }
}

export type TypingFeed = { dm: Record<string, Typist[]>; office: Record<string, Typist[]> };

/**
 * Everyone currently composing anywhere the caller can see: their own DM
 * threads and the rooms of their workspaces. One poll for the whole app
 * rather than one per open thread, which is what lets the recents list and
 * the room list show the dots too, not just the conversation on screen.
 */
export async function getVisibleTyping(): Promise<ChatResult<TypingFeed>> {
  const actor = await getCurrentUser();
  if (!actor) return fail("UNAUTHENTICATED", "Your session expired. Sign in again to use chat.");

  try {
    const live = typingScopes();
    const feed: TypingFeed = { dm: {}, office: {} };
    if (live.size === 0) return { success: true, data: feed };

    // Only the scopes somebody is actually typing in are checked, so the
    // authorisation cost tracks activity rather than the size of the account.
    const wanted = { dm: new Set<string>(), office: new Set<string>() };
    for (const key of live.keys()) {
      const separator = key.indexOf(":");
      const kind = key.slice(0, separator);
      const id = key.slice(separator + 1);
      if (kind === "dm") wanted.dm.add(id);
      else if (kind === "office") wanted.office.add(id);
    }

    if (wanted.dm.size) {
      const candidates = db
        .select({ id: conversations.id, workspaceId: conversations.workspaceId })
        .from(conversations)
        .where(
          and(
            inArray(conversations.id, [...wanted.dm]),
            or(eq(conversations.participant1Id, actor.id), eq(conversations.participant2Id, actor.id))
          )
        )
        .all();
      // Scoped threads also need current membership, as in authorizedKey.
      const myWorkspaces = new Set(accessibleWorkspaceIds(db, actor.id));
      const mine = candidates.filter((row) => !row.workspaceId || myWorkspaces.has(row.workspaceId));
      for (const row of mine) {
        const people = (live.get(typingKey("dm", row.id)) ?? []).filter((person) => person.id !== actor.id);
        if (people.length) feed.dm[row.id] = people;
      }
    }

    if (wanted.office.size) {
      const m = activeMemberships(db);
      const mine = db
        .select({ id: offices.id })
        .from(offices)
        .innerJoin(m, and(eq(m.workspaceId, offices.workspaceId), eq(m.userId, actor.id)))
        .where(inArray(offices.id, [...wanted.office]))
        .all();
      for (const row of mine) {
        const people = (live.get(typingKey("office", row.id)) ?? []).filter((person) => person.id !== actor.id);
        if (people.length) feed.office[row.id] = people;
      }
    }

    return { success: true, data: feed };
  } catch {
    return fail("UNAVAILABLE", "Typing status could not be loaded.");
  }
}
