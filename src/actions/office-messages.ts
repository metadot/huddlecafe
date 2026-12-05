"use server";

import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth";
import { getWorkspaceMembers } from "@/actions/workspaces";
import { offices, users, officeMessages, officeMessageReads, messageSendKeys } from "@/lib/db/schema";
import { hasAccess, officeAccess } from "@/lib/access";
import type { ChatFailure, ChatPerson, ChatResult, MessageChange, MessagePage, MessageWithSender } from "@/actions/messages";
import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { nanoid } from "nanoid";
import { workspacePath } from "@/lib/slug";
import { attachChatImages, attachedChatImageIds, canAttachChatImages, chatImageQuotaRefusal, chatImagesFor, CHAT_IMAGES_PER_MESSAGE } from "@/lib/chat-images";
import { resolvedAvatarUrl } from "@/lib/gravatar";
import { z } from "zod";

const idSchema = z.string().min(1).max(128);
const sendSchema = z.object({ target: idSchema, content: z.string().trim().max(4000), key: idSchema,
  images: z.array(idSchema).max(CHAT_IMAGES_PER_MESSAGE) })
  .refine((input) => input.content.length > 0 || input.images.length > 0);
const sameImages = (a: string[], b: string[]) => a.length === b.length && a.every((id, index) => id === b[index]);
const pageSchema = z.object({ cursor: idSchema.optional(), limit: z.number().int().min(1).max(100), direction: z.enum(["older", "after"]),
  sinceRevision: z.number().int().min(0).optional() });
const editSchema = z.object({ target: idSchema, messageId: idSchema, content: z.string().trim().max(4000) });
// As in src/actions/messages.ts, which cannot export it: a "use server"
// module may only export async functions. Keep the two the same.
const MESSAGE_CHANGES_PER_PAGE = 100;
const fail = (code: ChatFailure["code"], error: string): ChatFailure => ({ success: false, code, error });
const denied = () => fail("FORBIDDEN", "This office chat is no longer available to you. Choose another conversation.");
const roomsClosed = () => fail("ROOMS_CLOSED", "This workspace's rooms are closed: its chat can be read but not written in. Ask its owner.");
const unauthenticated = () => fail("UNAUTHENTICATED", "Your session expired. Sign in again to use chat.");
const unavailable = () => fail("UNAVAILABLE", "Office chat could not be loaded or saved. Please try again.");

type Store = Pick<typeof db, "select">;
export type OfficeChat = { id: string; name: string; workspaceId: string; workspaceSlug: string; workspaceName: string };

function authorizedOffice(store: Store, officeId: string, userId: string) {
  // Membership authorizes text, independently of whether anyone is in LiveKit.
  // Moderating the room follows the effective role (src/lib/access).
  const found = officeAccess(store, userId, officeId);
  if (!found?.access.ok) return undefined;
  return {
    id: found.office.id, name: found.office.name, workspaceId: found.office.workspaceId,
    workspaceSlug: found.workspace.slug, workspaceName: found.workspace.name,
    canModerate: found.access.can.admin,
    // Closed rooms keep their history and take no new words or edits; deletes
    // stay possible (deleteOfficeMessage).
    canWrite: found.access.can.chatWrite,
  };
}

function invalidate(office: OfficeChat) {
  try { revalidatePath(workspacePath(office.workspaceSlug, "office", office.id)); } catch { /* client polling owns chat data */ }
}

export async function sendOfficeMessage(officeId: string, content: string, clientSendId: string, images: string[] = []): Promise<ChatResult<MessageWithSender & { officeId: string }>> {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  const input = sendSchema.safeParse({ target: officeId, content, key: clientSendId, images });
  if (!input.success) return fail("INVALID_INPUT", "Enter a message of 1–4,000 characters or attach up to 4 images, with a valid send identifier.");
  try {
    const result = db.transaction((tx) => {
      const office = authorizedOffice(tx, officeId, actor.id);
      if (!office) return denied();
      const key = tx.select().from(messageSendKeys).where(and(eq(messageSendKeys.senderId, actor.id), eq(messageSendKeys.clientSendId, input.data.key))).get();
      if (key) {
        const existing = key.officeMessageId ? tx.select().from(officeMessages).where(eq(officeMessages.id, key.officeMessageId)).get() : undefined;
        // As in src/actions/messages.ts: the body identifies the send only
        // while it is still the body that was sent. Once it has been edited or
        // withdrawn the key alone recognises the replay, so a lost response
        // cannot turn into a duplicate message.
        const sameContent = existing?.revision === 0 ? existing.content === input.data.content : true;
        if (!existing || existing.officeId !== officeId || existing.senderId !== actor.id || !sameContent
          || !sameImages(attachedChatImageIds(tx, "office", existing.id), input.data.images)) {
          return fail("CONFLICT", "This send identifier already belongs to a different message. Edit the draft to start a new send.");
        }
        // As in src/actions/messages.ts: a withdrawn message comes back empty,
        // pictures included, because they no longer have an audience.
        return { success: true as const, data: { ...existing, sequence: existing.deliverySequence, readAt: null, senderName: actor.name, senderAvatarUrl: resolvedAvatarUrl(actor), isOwn: true,
          images: existing.deletedAt ? [] : chatImagesFor(tx, "office", [existing.id]).get(existing.id) ?? [] }, office };
      }
      // A new message (not the replay above, which wrote nothing) needs chat writes.
      if (!office.canWrite) return roomsClosed();
      // Checked before anything is written: the transaction only rolls back on a throw.
      if (!canAttachChatImages(tx, actor.id, input.data.images)) {
        return fail("INVALID_INPUT", "An image in this message is no longer available. Remove it and attach it again.");
      }
      const quota = chatImageQuotaRefusal(tx, office.workspaceId, input.data.images);
      if (quota) return quota;
      // Guard -> message + global send key -> commit. No awaits in the write lock.
      const message = tx.insert(officeMessages).values({ id: nanoid(), officeId, senderId: actor.id, content: input.data.content,
        deliverySequence: sql`(select coalesce(max(delivery_sequence), 0) + 1 from office_messages where office_id = ${officeId})`,
      }).returning().get()!;
      tx.insert(messageSendKeys).values({ senderId: actor.id, clientSendId: input.data.key, officeMessageId: message.id }).run();
      attachChatImages(tx, input.data.images, { officeMessageId: message.id, workspaceId: office.workspaceId });
      return { success: true as const, data: { ...message, sequence: message.deliverySequence, readAt: null, senderName: actor.name, senderAvatarUrl: resolvedAvatarUrl(actor), isOwn: true,
        images: chatImagesFor(tx, "office", [message.id]).get(message.id) ?? [] }, office };
    }, { behavior: "immediate" });
    if (result.success) invalidate(result.office);
    // Do not expose incidental transaction context to the client.
    return result.success ? { success: true, data: result.data } : result;
  } catch { return unavailable(); }
}

export async function getOfficeMessages(officeId: string, cursor?: string, limit = 50, direction: "older" | "after" = "older",
  sinceRevision?: number): Promise<ChatResult<MessagePage>> {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  const input = pageSchema.safeParse({ cursor, limit, direction, sinceRevision });
  if (!idSchema.safeParse(officeId).success || !input.success) return fail("INVALID_INPUT", "Invalid message page.");
  try {
    return db.transaction((tx) => {
      const office = authorizedOffice(tx, officeId, actor.id);
      if (!office) return denied();
      // A cursor is looked up whatever became of its message: withdrawing one
      // must not strand every reader whose catch-up points at it.
      const anchor = cursor ? tx.select({ sequence: officeMessages.sequence }).from(officeMessages)
        .where(and(eq(officeMessages.id, cursor), eq(officeMessages.officeId, officeId))).get() : undefined;
      if (cursor && !anchor) return fail("INVALID_INPUT", "This message cursor does not belong to the office.");
      const range = direction === "after" ? gt(officeMessages.sequence, anchor?.sequence ?? 0) : anchor ? lt(officeMessages.sequence, anchor.sequence) : undefined;
      const rows = tx.select({ id: officeMessages.id, sequence: officeMessages.deliverySequence, content: officeMessages.content,
        senderId: officeMessages.senderId, senderName: users.name, senderAvatarUrl: users.avatarUrl, senderEmail: users.email,
        createdAt: officeMessages.createdAt, readAt: officeMessageReads.readAt, editedAt: officeMessages.editedAt,
        revision: officeMessages.revision })
        .from(officeMessages).innerJoin(users, eq(users.id, officeMessages.senderId))
        .leftJoin(officeMessageReads, and(eq(officeMessageReads.messageId, officeMessages.id), eq(officeMessageReads.userId, actor.id)))
        .where(and(eq(officeMessages.officeId, officeId), isNull(officeMessages.deletedAt), range))
        .orderBy(direction === "after" ? asc(officeMessages.sequence) : desc(officeMessages.sequence)).limit(limit + 1).all();
      const hasMore = rows.length > limit;
      const selected = rows.slice(0, limit);
      if (direction === "older") selected.reverse();
      const images = chatImagesFor(tx, "office", selected.map((row) => row.id));
      const data = selected.map(({ senderEmail, ...row }) => ({ ...row, senderAvatarUrl: resolvedAvatarUrl({ email: senderEmail, avatarUrl: row.senderAvatarUrl }), isOwn: row.senderId === actor.id, images: images.get(row.id) ?? [] }));
      const changes = officeMessageChanges(tx, officeId, input.data.sinceRevision);
      return { success: true as const, data: { messages: data, hasMore,
        nextCursor: hasMore ? (direction === "after" ? data.at(-1)?.id : data[0]?.id) : undefined,
        latestCursor: data.at(-1)?.id, ...changes, canModerate: office.canModerate } };
    });
  } catch { return unavailable(); }
}

/**
 * Edits and withdrawals in this office above `sinceRevision`, with the
 * revision to ask from next time. Bounded like the DM feed, so clearing out a
 * great many messages is spread over several polls.
 */
function officeMessageChanges(store: Store, officeId: string, sinceRevision?: number):
  { revision: number; changed?: MessageChange[] } {
  // As in src/actions/messages.ts: `revision > 0` keeps this on the partial
  // index instead of visiting every message in the room.
  const current = store.select({ revision: sql<number>`coalesce(max(${officeMessages.revision}), 0)` })
    .from(officeMessages).where(and(eq(officeMessages.officeId, officeId), gt(officeMessages.revision, 0))).get()?.revision ?? 0;
  if (sinceRevision === undefined || sinceRevision >= current) return { revision: current };
  const rows = store.select({ id: officeMessages.id, content: officeMessages.content, editedAt: officeMessages.editedAt,
    deletedAt: officeMessages.deletedAt, revision: officeMessages.revision })
    .from(officeMessages)
    .where(and(eq(officeMessages.officeId, officeId), gt(officeMessages.revision, sinceRevision)))
    .orderBy(asc(officeMessages.revision)).limit(MESSAGE_CHANGES_PER_PAGE).all();
  return {
    revision: rows.length === MESSAGE_CHANGES_PER_PAGE ? rows[rows.length - 1].revision : current,
    changed: rows.map((row) => row.deletedAt
      ? { id: row.id, deleted: true as const, revision: row.revision }
      : { id: row.id, deleted: false as const, revision: row.revision, content: row.content, editedAt: row.editedAt! }),
  };
}

/**
 * Change the words of a message you sent in a room. The sender only, even for
 * an owner or admin: moderating a room means taking words out of it (see
 * `deleteOfficeMessage`), never putting words in someone else's mouth.
 */
export async function editOfficeMessage(officeId: string, messageId: string, content: string): Promise<ChatResult<MessageWithSender>> {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  const input = editSchema.safeParse({ target: officeId, messageId, content });
  if (!input.success) return fail("INVALID_INPUT", "Enter a message of up to 4,000 characters.");
  try {
    return db.transaction((tx): ChatResult<MessageWithSender> => {
      const office = authorizedOffice(tx, officeId, actor.id);
      if (!office) return denied();
      if (!office.canWrite) return roomsClosed();
      const existing = tx.select().from(officeMessages)
        .where(and(eq(officeMessages.id, input.data.messageId), eq(officeMessages.officeId, officeId))).get();
      if (!existing || existing.deletedAt) return fail("NOT_FOUND", "This message is no longer there.");
      if (existing.senderId !== actor.id) return fail("FORBIDDEN", "Only the person who wrote a message can change it.");
      const images = chatImagesFor(tx, "office", [existing.id]).get(existing.id) ?? [];
      if (!input.data.content && !images.length) return fail("INVALID_INPUT", "Enter a message, or delete it instead.");
      const edited = tx.update(officeMessages)
        .set({ content: input.data.content, editedAt: new Date(),
          revision: sql`(select coalesce(max(revision), 0) + 1 from office_messages where office_id = ${officeId})` })
        .where(eq(officeMessages.id, existing.id)).returning().get()!;
      return { success: true, data: { ...edited, sequence: edited.deliverySequence, readAt: null, senderName: actor.name,
        senderAvatarUrl: resolvedAvatarUrl(actor), isOwn: true, images } };
    }, { behavior: "immediate" });
  } catch { return unavailable(); }
}

/**
 * Withdraw a message from a room: the sender, or whoever runs the workspace.
 * A room is shared, so its owner and admins can take something out of it; that
 * is the whole of their power over chat, since nobody may edit another
 * person's words.
 *
 * The row stays and its text is cleared — see `officeMessages.deletedAt`.
 */
export async function deleteOfficeMessage(officeId: string, messageId: string): Promise<ChatResult<{ id: string; revision: number }>> {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  if (!idSchema.safeParse(officeId).success || !idSchema.safeParse(messageId).success) {
    return fail("INVALID_INPUT", "Invalid message.");
  }
  try {
    const result = db.transaction((tx) => {
      // Deleting adds nothing, so it stays possible once the rooms are closed:
      // you can take out what you wrote, and whoever runs the workspace can
      // remove a message (a pasted secret, abuse). A suspended workspace
      // still allows nothing (authorizedOffice).
      const office = authorizedOffice(tx, officeId, actor.id);
      if (!office) return denied();
      const existing = tx.select().from(officeMessages)
        .where(and(eq(officeMessages.id, messageId), eq(officeMessages.officeId, officeId))).get();
      if (!existing) return fail("NOT_FOUND", "This message is no longer there.");
      if (existing.senderId !== actor.id && !office.canModerate) {
        return fail("FORBIDDEN", "Only the person who wrote a message, or whoever runs this workspace, can delete it.");
      }
      // Already gone is a success: two tabs deleting the same message agree.
      if (existing.deletedAt) return { success: true as const, data: { id: existing.id, revision: existing.revision }, office };
      const withdrawn = tx.update(officeMessages)
        .set({ content: "", deletedAt: new Date(), deletedBy: actor.id,
          revision: sql`(select coalesce(max(revision), 0) + 1 from office_messages where office_id = ${officeId})` })
        .where(eq(officeMessages.id, existing.id)).returning().get()!;
      return { success: true as const, data: { id: withdrawn.id, revision: withdrawn.revision }, office };
    }, { behavior: "immediate" });
    if (result.success) invalidate(result.office);
    return result.success ? { success: true as const, data: result.data } : result;
  } catch { return unavailable(); }
}

export async function markOfficeMessagesAsRead(officeId: string, displayedIds: string[]) {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  const input = z.array(idSchema).max(100).safeParse(displayedIds);
  if (!idSchema.safeParse(officeId).success || !input.success) return fail("INVALID_INPUT", "Invalid displayed message IDs.");
  try {
    const result = db.transaction((tx) => {
      const office = authorizedOffice(tx, officeId, actor.id);
      if (!office) return denied();
      const ids = [...new Set(input.data)];
      if (!ids.length) return { success: true as const, data: { updated: 0 }, office };
      const scoped = tx.select({ id: officeMessages.id, senderId: officeMessages.senderId }).from(officeMessages)
        .where(and(eq(officeMessages.officeId, officeId), inArray(officeMessages.id, ids))).all();
      if (scoped.length !== ids.length) return fail("INVALID_INPUT", "A displayed message does not belong to this office.");
      const incoming = scoped.filter((row) => row.senderId !== actor.id);
      const changed = incoming.length ? tx.insert(officeMessageReads).values(incoming.map((row) => ({ userId: actor.id, messageId: row.id })))
        .onConflictDoNothing({ target: [officeMessageReads.userId, officeMessageReads.messageId] }).run().changes : 0;
      return { success: true as const, data: { updated: changed }, office };
    }, { behavior: "immediate" });
    if (result.success && result.data.updated) invalidate(result.office);
    return result.success ? { success: true as const, data: result.data } : result;
  } catch { return unavailable(); }
}

export async function getOfficeUnreadCount(officeId: string): Promise<ChatResult<{ unreadCount: number }>> {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  if (!idSchema.safeParse(officeId).success) return fail("INVALID_INPUT", "Invalid office.");
  try {
    return db.transaction((tx) => {
      if (!authorizedOffice(tx, officeId, actor.id)) return denied();
      const unreadCount = tx.select({ count: sql<number>`count(*)` }).from(officeMessages)
        .leftJoin(officeMessageReads, and(eq(officeMessageReads.messageId, officeMessages.id), eq(officeMessageReads.userId, actor.id)))
        .where(and(eq(officeMessages.officeId, officeId), ne(officeMessages.senderId, actor.id),
          isNull(officeMessages.deletedAt), isNull(officeMessageReads.messageId)))
        .get()?.count ?? 0;
      return { success: true as const, data: { unreadCount } };
    });
  } catch { return unavailable(); }
}

/**
 * Unread counts for every room in a workspace, so the room list can say which
 * ones have something waiting. One query rather than one per room: a workspace
 * with twenty rooms polled every five seconds is twenty round trips otherwise.
 */
export async function getWorkspaceOfficeUnread(workspaceId: string): Promise<ChatResult<Record<string, number>>> {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  if (!idSchema.safeParse(workspaceId).success) return fail("INVALID_INPUT", "Invalid workspace.");
  try {
    return db.transaction((tx) => {
      if (!hasAccess(tx, actor.id, workspaceId, "read")) return denied();
      const rows = tx.select({ officeId: officeMessages.officeId, unreadCount: sql<number>`count(*)` })
        .from(officeMessages)
        .innerJoin(offices, eq(offices.id, officeMessages.officeId))
        .leftJoin(officeMessageReads, and(eq(officeMessageReads.messageId, officeMessages.id), eq(officeMessageReads.userId, actor.id)))
        .where(and(eq(offices.workspaceId, workspaceId), ne(officeMessages.senderId, actor.id),
          isNull(officeMessages.deletedAt), isNull(officeMessageReads.messageId)))
        .groupBy(officeMessages.officeId)
        .all();
      // Rooms with nothing waiting are simply absent.
      return { success: true as const, data: Object.fromEntries(rows.map((row) => [row.officeId, row.unreadCount])) };
    });
  } catch { return unavailable(); }
}

export async function getChatWorkspaceMembers(workspaceId: string): Promise<ChatResult<ChatPerson[]>> {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  if (!idSchema.safeParse(workspaceId).success) return fail("INVALID_INPUT", "Choose a workspace.");
  const membership = () => hasAccess(db, actor.id, workspaceId, "read");
  try {
    if (!membership()) return fail("FORBIDDEN", "You no longer have access to this workspace directory.");
    const members = await getWorkspaceMembers(workspaceId);
    // The existing helper keeps its array API for settings/invites. Its await
    // must not let a concurrently revoked membership return the old directory.
    if (!membership()) return fail("FORBIDDEN", "You no longer have access to this workspace directory.");
    return { success: true, data: members.filter((person) => person.id !== actor.id)
      .map(({ id, name, email, avatarUrl }) => ({ id, name, email, avatarUrl: resolvedAvatarUrl({ email, avatarUrl }) }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.email.localeCompare(b.email)) };
  } catch { return unavailable(); }
}

