"use server";

import { db } from "@/lib/db";
import { conversations, conversationAliases, knocks, messages, messageSendKeys, offices, users, workspaces } from "@/lib/db/schema";
import { hasAccess, readableWorkspaces, sharesWorkspace, sharesWritableWorkspace } from "@/lib/access";
import { getCurrentUser } from "@/lib/auth";
import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { notifyDirectMessage } from "@/lib/push/send";
import { attachChatImages, attachedChatImageIds, canAttachChatImages, chatImageQuotaRefusal, chatImagesFor, CHAT_IMAGES_PER_MESSAGE, type ChatImage } from "@/lib/chat-images";
import { resolvedAvatarUrl } from "@/lib/gravatar";
import { hasLiveAdmission } from "@/lib/db/knocks";
import { ADMISSION_WINDOW_MS, KNOCK_TTL_MS } from "@/lib/doors";
import { officeTitle } from "@/lib/place-words";
import { workspacePath } from "@/lib/slug";
import { appUrl } from "@/lib/public-urls";
import { nanoid } from "nanoid";
import { z } from "zod";

// ROOMS_CLOSED: the thread or room is still readable, but nobody may write in
// it (its workspace's rooms are closed, or an old thread's two people share no
// open workspace). Not terminal: the view keeps its history.
export type ChatErrorCode = "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" | "INVALID_INPUT" | "CONFLICT" | "UNAVAILABLE" | "ROOMS_CLOSED" | "UPLOAD_QUOTA_EXCEEDED";
export type ChatFailure = { success: false; error: string; code: ChatErrorCode };
export type ChatResult<T> = { success: true; data: T } | ChatFailure;
export type ChatPerson = { id: string; name: string; email: string; avatarUrl: string | null };
export type MessageWithSender = {
  id: string; sequence: number; content: string; senderId: string; senderName: string;
  senderAvatarUrl: string | null; createdAt: Date; readAt: Date | null; isOwn: boolean;
  /** When the sender last changed the text, or null for a message as sent. */
  editedAt: Date | null;
  /**
   * How many times this message has changed, counted within its conversation
   * or office; 0 for a message as sent. It is what orders two copies of the
   * same message, because `editedAt` is stored to the second and two edits
   * can share one.
   */
  revision: number;
  /** Pasted or dropped pictures, in order. A message may be only these. */
  images: ChatImage[];
};
/**
 * A message changing after it was sent. A thread polls forward by cursor,
 * which can never report a change to a message it already holds, so it also
 * asks for everything above the revision it last saw. A withdrawn message is
 * reported as gone rather than as empty text.
 */
export type MessageChange =
  | { id: string; deleted: true; revision: number }
  | { id: string; deleted: false; revision: number; content: string; editedAt: Date };
export type MessagePage = {
  messages: MessageWithSender[]; nextCursor?: string; latestCursor?: string; hasMore: boolean;
  /** The target's current revision, to ask with next time. */
  revision: number;
  /** Edits and deletions above the revision asked for. Absent when none was. */
  changed?: MessageChange[];
  /** Whether the reader may delete other people's messages here. */
  canModerate: boolean;
};
export type ConversationWithParticipant = {
  id: string; otherParticipant: ChatPerson; lastMessageAt: Date | null; unreadCount: number;
  /** The workspace this thread belongs to; null only for a pre-scoping thread. */
  workspaceId: string | null;
  lastMessage: { content: string; senderId: string; createdAt: Date } | null;
};
export type ConversationPage = { conversations: ConversationWithParticipant[]; nextCursor?: string; totalUnread: number };

type Store = Pick<typeof db, "select" | "insert" | "update">;
type Actor = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;
type Thread = Pick<typeof conversations.$inferSelect, "id" | "participant1Id" | "participant2Id" | "workspaceId">;
type SentMessage = MessageWithSender & { conversationId: string; workspaceId: string | null; workspaceSlug: string | null };
// `recipientId` is set only when this call committed a new message, so a retry
// that finds its earlier commit never notifies twice. It is never returned.
type Sent = ChatFailure | { success: true; data: SentMessage; recipientId?: string };
const idSchema = z.string().min(1).max(128);
const sendSchema = z.object({ target: idSchema, content: z.string().trim().max(4000), key: idSchema,
  images: z.array(idSchema).max(CHAT_IMAGES_PER_MESSAGE) })
  .refine((input) => input.content.length > 0 || input.images.length > 0);
const pageSchema = z.object({ cursor: idSchema.optional(), limit: z.number().int().min(1).max(100), direction: z.enum(["older", "after"]),
  sinceRevision: z.number().int().min(0).optional() });
// Edits and deletions reported in one page; beyond this the next poll
// continues from where this one reached. Not exported, because a "use server"
// module may only export async functions; office chat keeps its own copy.
const MESSAGE_CHANGES_PER_PAGE = 100;
const editSchema = z.object({ target: idSchema, messageId: idSchema, content: z.string().trim().max(4000) });
const readSchema = z.array(idSchema).max(100);
const fail = (code: ChatErrorCode, error: string): ChatFailure => ({ success: false, code, error });
const unauthenticated = () => fail("UNAUTHENTICATED", "Your session expired. Sign in again to use chat.");
const invalid = () => fail("INVALID_INPUT", "Check the recipient and enter a message of 1–4,000 characters, or attach up to 4 images.");
const sameImages = (a: string[], b: string[]) => a.length === b.length && a.every((id, index) => id === b[index]);
const imageGone = () => fail("INVALID_INPUT", "An image in this message is no longer available. Remove it and attach it again.");
const unavailable = () => fail("UNAVAILABLE", "Chat could not be loaded or saved. Please try again.");

function invalidate(conversationId: string) {
  // Client views refresh their own data. Cache failure must not turn a committed
  // send into an apparent failure (a retry would still reconcile by its key).
  try { revalidatePath(`/chat/${conversationId}`); } catch { /* no cached view */ }
}

/** Whether this person can read the workspace (src/lib/access). */
function isWorkspaceMember(store: Store, workspaceId: string, userId: string) {
  return hasAccess(store, userId, workspaceId, "read");
}

/**
 * Whether this person may still use a thread. A scoped thread belongs to its
 * workspace: leaving that workspace ends access to it, history included. A
 * pre-scoping thread (workspaceId null) answers to its participants alone.
 */
function scopeAllows(store: Store, conversation: Thread, userId: string) {
  return !conversation.workspaceId || isWorkspaceMember(store, conversation.workspaceId, userId);
}

/**
 * Whether the actor may write in this thread (send or edit): a scoped
 * thread needs chat writes in its workspace; a pre-scoping thread needs the two
 * people to share a workspace that is neither suspended nor closed.
 */
function writeAllowed(store: Store, conversation: Thread, actorId: string) {
  if (conversation.workspaceId) return hasAccess(store, actorId, conversation.workspaceId, "chatWrite");
  const otherId = conversation.participant1Id === actorId ? conversation.participant2Id : conversation.participant1Id;
  return sharesWritableWorkspace(store, actorId, otherId);
}

const roomsClosed = () => fail("ROOMS_CLOSED", "This conversation is read-only: its workspace's rooms are closed.");
/** Why a thread takes no new words: its workspace's rooms, or, for a thread with no workspace, no open workspace in common. */
const readOnly = (conversation: Thread) => conversation.workspaceId ? roomsClosed()
  : fail("ROOMS_CLOSED", "This conversation is read-only: you no longer share an open workspace with this person.");

/** Sending also needs the other person to still be in the workspace. */
function scopeAllowsSend(store: Store, conversation: Thread, actorId: string) {
  if (!conversation.workspaceId) return true;
  const otherId = conversation.participant1Id === actorId ? conversation.participant2Id : conversation.participant1Id;
  return isWorkspaceMember(store, conversation.workspaceId, actorId) && isWorkspaceMember(store, conversation.workspaceId, otherId);
}

function workspaceSlugOf(store: Store, workspaceId: string | null) {
  if (!workspaceId) return null;
  return store.select({ slug: workspaces.slug }).from(workspaces).where(eq(workspaces.id, workspaceId)).get()?.slug ?? null;
}

function authorizedConversation(store: Store, suppliedId: string, userId: string) {
  const alias = store.select().from(conversationAliases).where(eq(conversationAliases.oldId, suppliedId)).get();
  const conversation = store.select().from(conversations).where(and(
    eq(conversations.id, alias?.conversationId ?? suppliedId),
    or(eq(conversations.participant1Id, userId), eq(conversations.participant2Id, userId)),
  )).get();
  return conversation && scopeAllows(store, conversation, userId) ? conversation : undefined;
}

/** The two people's thread in this workspace, if there is one. */
function findThread(store: Store, workspaceId: string, userId: string, otherUserId: string) {
  return store.select().from(conversations).where(and(eq(conversations.workspaceId, workspaceId), or(
    and(eq(conversations.participant1Id, userId), eq(conversations.participant2Id, otherUserId)),
    and(eq(conversations.participant1Id, otherUserId), eq(conversations.participant2Id, userId)),
  ))).get();
}

function findOrCreate(store: Store, workspaceId: string, userId: string, otherUserId: string) {
  // SQLite chooses the same binary participant order as the CHECK/unique pair;
  // the pair is unique within the workspace, not across the whole app.
  const inserted = store.insert(conversations).values({
    id: nanoid(), workspaceId, participant1Id: sql`min(${userId}, ${otherUserId})`,
    participant2Id: sql`max(${userId}, ${otherUserId})`,
  }).onConflictDoNothing({ target: [conversations.workspaceId, conversations.participant1Id, conversations.participant2Id] }).returning().get();
  return inserted ?? store.select().from(conversations).where(and(eq(conversations.workspaceId, workspaceId), or(
    and(eq(conversations.participant1Id, userId), eq(conversations.participant2Id, otherUserId)),
    and(eq(conversations.participant1Id, otherUserId), eq(conversations.participant2Id, userId)),
  ))).get()!;
}

function delivered(result: Sent, actor: Actor): ChatResult<SentMessage> {
  if (!result.success) return result;
  invalidate(result.data.conversationId);
  const { recipientId, ...sent } = result;
  if (recipientId) {
    const { conversationId, content, workspaceSlug } = result.data;
    // Like invalidation, a failure to schedule must not undo a committed send.
    try { after(() => notifyDirectMessage({ recipientId, conversationId, content, senderId: actor.id, senderName: actor.name, workspaceSlug })); } catch { /* no push */ }
  }
  return sent;
}

function sendInTransaction(store: Store, actor: Actor, conversation: Thread, content: string, key: string, images: string[]): Sent {
  const conversationId = conversation.id;
  if (!scopeAllowsSend(store, conversation, actor.id)) {
    return fail("FORBIDDEN", "This private conversation is no longer available to you.");
  }
  const workspaceSlug = workspaceSlugOf(store, conversation.workspaceId);
  // Auth + target guard -> retry lookup -> message/key/metadata -> commit.
  // The caller owns an IMMEDIATE synchronous transaction; never await here.
  const existingKey = store.select().from(messageSendKeys).where(and(
    eq(messageSendKeys.senderId, actor.id), eq(messageSendKeys.clientSendId, key),
  )).get();
  if (existingKey) {
    const existing = existingKey.dmMessageId ? store.select().from(messages).where(eq(messages.id, existingKey.dmMessageId)).get() : undefined;
    // The body identifies the send only while it is still the body that was
    // sent: an edit or a withdrawal rewrites `content`, and a replay of the
    // original send must then be recognised by its key rather than refused
    // for ever, which would push the sender into a fresh key and a duplicate.
    const sameContent = existing?.revision === 0 ? existing.content === content : true;
    if (!existing || existing.conversationId !== conversationId || existing.senderId !== actor.id || !sameContent
      || !sameImages(attachedChatImageIds(store, "dm", existing.id), images)) {
      return fail("CONFLICT", "This send identifier already belongs to a different message. Edit the draft to start a new send.");
    }
    // A replay of a message that has since been withdrawn answers "yes, that
    // send committed" and nothing else: its pictures have no audience any
    // more (`viewableChatImage`), so handing them back would put broken ones
    // in the sender's transcript.
    return { success: true, data: { ...existing, sequence: existing.deliverySequence, senderName: actor.name, senderAvatarUrl: resolvedAvatarUrl(actor), isOwn: true,
      workspaceId: conversation.workspaceId, workspaceSlug, images: existing.deletedAt ? [] : chatImagesFor(store, "dm", [existing.id]).get(existing.id) ?? [] } };
  }
  // A new message (not the replay above, which wrote nothing) needs chat writes.
  if (!writeAllowed(store, conversation, actor.id)) return readOnly(conversation);
  // A thread with no workspace has no storage to count pictures against.
  if (!conversation.workspaceId && images.length) {
    return fail("INVALID_INPUT", "Pictures can only be sent in a workspace's conversations.");
  }
  // Checked before anything is written: the transaction only rolls back on a throw.
  if (!canAttachChatImages(store, actor.id, images)) return imageGone();
  const quota = chatImageQuotaRefusal(store, conversation.workspaceId, images);
  if (quota) return quota;
  const message = store.insert(messages).values({ id: nanoid(), conversationId, senderId: actor.id, content,
    deliverySequence: sql`(select coalesce(max(delivery_sequence), 0) + 1 from messages where conversation_id = ${conversationId})`,
  }).returning().get()!;
  store.insert(messageSendKeys).values({ senderId: actor.id, clientSendId: key, dmMessageId: message.id }).run();
  attachChatImages(store, images, { dmMessageId: message.id, workspaceId: conversation.workspaceId });
  store.update(conversations).set({ lastMessageAt: message.createdAt, lastMessageSequence: message.sequence })
    .where(eq(conversations.id, conversationId)).run();
  const recipientId = conversation.participant1Id === actor.id ? conversation.participant2Id : conversation.participant1Id;
  return { success: true, data: { ...message, sequence: message.deliverySequence, senderName: actor.name, senderAvatarUrl: resolvedAvatarUrl(actor), isOwn: true,
    workspaceId: conversation.workspaceId, workspaceSlug, images: chatImagesFor(store, "dm", [message.id]).get(message.id) ?? [] }, recipientId };
}

export async function getOrCreateConversation(otherUserId: string, workspaceId?: string) {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  if (!idSchema.safeParse(otherUserId).success || otherUserId === actor.id || !workspaceId || !idSchema.safeParse(workspaceId).success) return invalid();
  try {
    const result = db.transaction((tx) => {
      const person = tx.select({ id: users.id, name: users.name, email: users.email, avatarUrl: users.avatarUrl })
        .from(users).where(eq(users.id, otherUserId)).get();
      if (!person) return fail("NOT_FOUND", "This colleague is no longer available.");
      if (!isWorkspaceMember(tx, workspaceId, actor.id) || !isWorkspaceMember(tx, workspaceId, otherUserId)) {
        return fail("FORBIDDEN", "You can only message people in this workspace, from inside it.");
      }
      // An existing thread opens whatever the rooms; a new one would be an
      // empty thread nobody can write in, so it needs chat writes.
      const found = findThread(tx, workspaceId, actor.id, otherUserId);
      if (!found && !hasAccess(tx, actor.id, workspaceId, "chatWrite")) return roomsClosed();
      const conversation = found ?? findOrCreate(tx, workspaceId, actor.id, otherUserId);
      return { success: true as const, data: { id: conversation.id, workspaceId: conversation.workspaceId, createdAt: conversation.createdAt,
        lastMessageAt: conversation.lastMessageAt, otherParticipant: { ...person, avatarUrl: resolvedAvatarUrl(person) } } };
    }, { behavior: "immediate" });
    if (result.success) invalidate(result.data.id);
    return result;
  } catch { return unavailable(); }
}

export async function sendMessage(conversationId: string, content: string, clientSendId?: string, images: string[] = []) {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  const input = sendSchema.safeParse({ target: conversationId, content, key: clientSendId === undefined ? nanoid() : clientSendId, images });
  if (!input.success) return invalid();
  try {
    const result = db.transaction((tx) => {
      const conversation = authorizedConversation(tx, input.data.target, actor.id);
      if (!conversation) return fail("FORBIDDEN", "This private conversation is no longer available to you.");
      return sendInTransaction(tx, actor, conversation, input.data.content, input.data.key, input.data.images);
    }, { behavior: "immediate" });
    return delivered(result, actor);
  } catch { return unavailable(); }
}

export async function sendDirectMessage(otherUserId: string, content: string, clientSendId?: string, images: string[] = [], workspaceId?: string) {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  const input = sendSchema.safeParse({ target: otherUserId, content, key: clientSendId === undefined ? nanoid() : clientSendId, images });
  if (!input.success || otherUserId === actor.id || !workspaceId || !idSchema.safeParse(workspaceId).success) return invalid();
  try {
    const result = db.transaction((tx) => {
      if (!tx.select({ id: users.id }).from(users).where(eq(users.id, otherUserId)).get()) return fail("NOT_FOUND", "This colleague is no longer available.");
      if (!isWorkspaceMember(tx, workspaceId, actor.id) || !isWorkspaceMember(tx, workspaceId, otherUserId)) {
        return fail("FORBIDDEN", "You can only message people in this workspace, from inside it.");
      }
      // Resolve an existing attempt before creating a thread: a conflicting
      // key must not leave an empty conversation behind for another recipient.
      const key = tx.select().from(messageSendKeys).where(and(
        eq(messageSendKeys.senderId, actor.id), eq(messageSendKeys.clientSendId, input.data.key),
      )).get();
      if (key) {
        const message = key.dmMessageId ? tx.select().from(messages).where(eq(messages.id, key.dmMessageId)).get() : undefined;
        const existing = message ? authorizedConversation(tx, message.conversationId, actor.id) : undefined;
        const recipient = existing ? (existing.participant1Id === actor.id ? existing.participant2Id : existing.participant1Id) : undefined;
        if (!existing || recipient !== otherUserId || existing.workspaceId !== workspaceId) return fail("CONFLICT", "This send identifier already belongs to a different message. Edit the draft to start a new send.");
        return sendInTransaction(tx, actor, existing, input.data.content, input.data.key, input.data.images);
      }
      // A new send needs chat writes, refused before a thread exists: the
      // transaction only rolls back on a throw, so a refusal after findOrCreate
      // would leave an empty thread. (A replay, above, wrote nothing new.)
      if (!hasAccess(tx, actor.id, workspaceId, "chatWrite")) return roomsClosed();
      // Likewise a stale image: the transaction only rolls back on a throw, so
      // refuse before the thread exists rather than after.
      if (!canAttachChatImages(tx, actor.id, input.data.images)) return imageGone();
      const quota = chatImageQuotaRefusal(tx, workspaceId, input.data.images);
      if (quota) return quota;
      const conversation = findOrCreate(tx, workspaceId, actor.id, otherUserId);
      return sendInTransaction(tx, actor, conversation, input.data.content, input.data.key, input.data.images);
    }, { behavior: "immediate" });
    return delivered(result, actor);
  } catch { return unavailable(); }
}

/**
 * Let a tenant's invitee through their knock-first door, in one write lock
 * with everything re-read: the door may have closed, or either of them left
 * the workspace, while the message was going out, and a close only revokes
 * the admissions that exist when it happens. A knock the invitee is already
 * waiting on is the one answered, so their waiting screen, the tenant's
 * inbox and the admission all tell the same story.
 */
function admitInvitee(officeId: string, tenantId: string, inviteeId: string) {
  db.transaction((tx) => {
    const now = new Date();
    const office = tx.select({ ownerId: offices.ownerId, doorState: offices.doorState, workspaceId: offices.workspaceId })
      .from(offices).where(eq(offices.id, officeId)).get();
    if (!office || office.ownerId !== tenantId || office.doorState !== "ask") return;
    // Both still belong in the workspace's calls.
    if (!hasAccess(tx, tenantId, office.workspaceId, "call") || !hasAccess(tx, inviteeId, office.workspaceId, "call")) return;

    const waiting = tx.select({ id: knocks.id }).from(knocks).where(and(
      eq(knocks.officeId, officeId), eq(knocks.knockerId, inviteeId), eq(knocks.status, "pending"),
      gt(knocks.createdAt, new Date(now.getTime() - KNOCK_TTL_MS)),
    )).get();
    if (waiting) {
      tx.update(knocks).set({ status: "accepted", respondedAt: now }).where(eq(knocks.id, waiting.id)).run();
      return;
    }
    // Asked in again while already let in: the new invite's clock runs, so
    // a link two minutes old still opens the door.
    if (hasLiveAdmission(tx, officeId, inviteeId, now)) {
      // Whatever its age: the in-call renewal waits for half the window to
      // pass, but a fresh invite restarts it.
      tx.update(knocks).set({ respondedAt: now }).where(and(
        eq(knocks.officeId, officeId), eq(knocks.knockerId, inviteeId), eq(knocks.status, "accepted"),
        gt(knocks.respondedAt, new Date(now.getTime() - ADMISSION_WINDOW_MS)),
      )).run();
      return;
    }
    tx.insert(knocks).values({ id: nanoid(), officeId, knockerId: inviteeId, status: "accepted", createdAt: now, respondedAt: now }).run();
  }, { behavior: "immediate" });
}

/**
 * Ask a workspace member into a room: a private message from the caller with
 * an absolute link to it, through the ordinary send (same membership checks,
 * the same retry key, the same push). When the caller is the room's tenant
 * and their door is knock-first, the invitee is let in too, as an accepted
 * knock would: asking someone in and then making them knock reads as a no.
 * Nobody else can open a tenant's door this way.
 */
export async function inviteToOffice(officeId: string, inviteeId: string, clientSendId: string) {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  const ids = z.object({ office: idSchema, invitee: idSchema, key: idSchema })
    .safeParse({ office: officeId, invitee: inviteeId, key: clientSendId });
  if (!ids.success) return fail("INVALID_INPUT", "Pick someone to ask in.");
  if (inviteeId === actor.id) return fail("INVALID_INPUT", "You can't ask yourself in.");

  const office = db.select({
    id: offices.id, workspaceId: offices.workspaceId, name: offices.name, ownerId: offices.ownerId,
    placeWord: offices.placeWord, doorState: offices.doorState, slug: workspaces.slug, ownerName: users.name,
  }).from(offices)
    .innerJoin(workspaces, eq(workspaces.id, offices.workspaceId))
    .leftJoin(users, eq(users.id, offices.ownerId))
    .where(eq(offices.id, officeId)).get();
  const member = office && hasAccess(db, actor.id, office.workspaceId, "read");
  // A room in a workspace you are not in does not exist for you.
  if (!office || !member) return fail("NOT_FOUND", "That room was not found.");

  // A retry of an invite that already went out (its answer was lost) repeats
  // the words that were sent: the room may have been renamed since, and new
  // words under the same key would be refused as a different message.
  const landed = db.select({ content: messages.content }).from(messageSendKeys)
    .innerJoin(messages, eq(messages.id, messageSendKeys.dmMessageId))
    .where(and(eq(messageSendKeys.senderId, actor.id), eq(messageSendKeys.clientSendId, clientSendId))).get();
  // Absolute, because a chat link is only a link when it carries its host.
  const base = appUrl();
  const link = `${base}${workspacePath(office.slug, "office", office.id)}`;
  // Only an invite to this room replays its words: the same key reused for
  // another room sends this room's, which the send refuses as a different
  // message rather than succeeding and letting them into the wrong room.
  // (An edited or withdrawn one replays whatever is sent, by its key.)
  const replay = landed?.content.endsWith(`: ${link}`) ? landed.content : null;
  const content = replay ?? `Join me in ${officeTitle(office)}: ${link}`;
  const sent = await sendDirectMessage(inviteeId, content, clientSendId, [], office.workspaceId);
  if (!sent.success) return sent;

  if (office.ownerId === actor.id) {
    try {
      admitInvitee(office.id, actor.id, inviteeId);
    } catch {
      // The message went out; without the admission they can still knock.
    }
  }
  return sent;
}

export async function getMessages(conversationId: string, cursor?: string, limit = 50, direction: "older" | "after" = "older",
  sinceRevision?: number): Promise<ChatResult<MessagePage>> {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  const input = pageSchema.safeParse({ cursor, limit, direction, sinceRevision });
  if (!idSchema.safeParse(conversationId).success || !input.success) return fail("INVALID_INPUT", "Invalid message page.");
  try {
    return db.transaction((tx) => {
      const conversation = authorizedConversation(tx, conversationId, actor.id);
      if (!conversation) return fail("FORBIDDEN", "This private conversation is no longer available to you.");
      // A cursor is looked up whatever became of its message: withdrawing one
      // must not strand every reader whose catch-up points at it.
      const anchor = cursor ? tx.select({ sequence: messages.sequence }).from(messages)
        .where(and(eq(messages.id, cursor), eq(messages.conversationId, conversation.id))).get() : undefined;
      if (cursor && !anchor) return fail("INVALID_INPUT", "This message cursor does not belong to the conversation.");
      const range = direction === "after" ? gt(messages.sequence, anchor?.sequence ?? 0) : anchor ? lt(messages.sequence, anchor.sequence) : undefined;
      const rows = tx.select({ id: messages.id, sequence: messages.deliverySequence, content: messages.content, senderId: messages.senderId,
        senderName: users.name, senderAvatarUrl: users.avatarUrl, senderEmail: users.email, createdAt: messages.createdAt, readAt: messages.readAt,
        editedAt: messages.editedAt, revision: messages.revision })
        .from(messages).innerJoin(users, eq(users.id, messages.senderId))
        .where(and(eq(messages.conversationId, conversation.id), isNull(messages.deletedAt), range))
        .orderBy(direction === "after" ? asc(messages.sequence) : desc(messages.sequence)).limit(limit + 1).all();
      const hasMore = rows.length > limit;
      const selected = rows.slice(0, limit);
      if (direction === "older") selected.reverse();
      const images = chatImagesFor(tx, "dm", selected.map((row) => row.id));
      const data = selected.map(({ senderEmail, ...row }) => ({ ...row, senderAvatarUrl: resolvedAvatarUrl({ email: senderEmail, avatarUrl: row.senderAvatarUrl }), isOwn: row.senderId === actor.id, images: images.get(row.id) ?? [] }));
      const changes = messageChanges(tx, conversation.id, input.data.sinceRevision);
      return { success: true as const, data: { messages: data, hasMore,
        nextCursor: hasMore ? (direction === "after" ? data.at(-1)?.id : data[0]?.id) : undefined,
        latestCursor: data.at(-1)?.id, ...changes, canModerate: false } };
    });
  } catch { return unavailable(); }
}

/**
 * Edits and withdrawals in this conversation above `sinceRevision`, with the
 * revision to ask from next time. Bounded, so one person deleting a great many
 * messages is spread over several polls rather than answered in one page.
 */
function messageChanges(store: Store, conversationId: string, sinceRevision?: number):
  { revision: number; changed?: MessageChange[] } {
  // `revision > 0` is what lets this use the partial index: a row still as
  // sent cannot be the highest revision, and coalesce already answers "no
  // changes yet", so without it SQLite visits every message in the thread.
  const current = store.select({ revision: sql<number>`coalesce(max(${messages.revision}), 0)` })
    .from(messages).where(and(eq(messages.conversationId, conversationId), gt(messages.revision, 0))).get()?.revision ?? 0;
  if (sinceRevision === undefined || sinceRevision >= current) return { revision: current };
  const rows = store.select({ id: messages.id, content: messages.content, editedAt: messages.editedAt,
    deletedAt: messages.deletedAt, revision: messages.revision })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), gt(messages.revision, sinceRevision)))
    .orderBy(asc(messages.revision)).limit(MESSAGE_CHANGES_PER_PAGE).all();
  return {
    // Only as far as this page actually reached, so nothing is skipped.
    revision: rows.length === MESSAGE_CHANGES_PER_PAGE ? rows[rows.length - 1].revision : current,
    changed: rows.map((row) => row.deletedAt
      ? { id: row.id, deleted: true as const, revision: row.revision }
      : { id: row.id, deleted: false as const, revision: row.revision, content: row.content, editedAt: row.editedAt! }),
  };
}

export async function markConversationAsRead(conversationId: string, displayedIds: string[] = []) {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  const input = readSchema.safeParse(displayedIds);
  if (!idSchema.safeParse(conversationId).success || !input.success) return fail("INVALID_INPUT", "Invalid displayed message IDs.");
  try {
    const result = db.transaction((tx) => {
      const conversation = authorizedConversation(tx, conversationId, actor.id);
      if (!conversation) return fail("FORBIDDEN", "This private conversation is no longer available to you.");
      const ids = [...new Set(input.data)];
      if (!ids.length) return { success: true as const, data: { updated: 0 } };
      const scoped = tx.select({ id: messages.id }).from(messages).where(and(eq(messages.conversationId, conversation.id), inArray(messages.id, ids))).all();
      if (scoped.length !== ids.length) return fail("INVALID_INPUT", "A displayed message does not belong to this conversation.");
      const changed = tx.update(messages).set({ readAt: new Date() }).where(and(
        eq(messages.conversationId, conversation.id), inArray(messages.id, ids), ne(messages.senderId, actor.id), isNull(messages.readAt),
      )).run();
      return { success: true as const, data: { updated: changed.changes } };
    }, { behavior: "immediate" });
    if (result.success && result.data.updated) invalidate(conversationId);
    return result;
  } catch { return unavailable(); }
}

/**
 * Change the words of a message you sent. Only the sender, ever: a moderator
 * may take words out of a shared room (see `deleteOfficeMessage`), but nobody
 * puts words in someone else's mouth. No time limit, like Slack and Discord.
 *
 * Pictures are not touched. A message may be left with no text only when it
 * still has some.
 */
export async function editMessage(conversationId: string, messageId: string, content: string): Promise<ChatResult<MessageWithSender>> {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  const input = editSchema.safeParse({ target: conversationId, messageId, content });
  if (!input.success) return fail("INVALID_INPUT", "Enter a message of up to 4,000 characters.");
  try {
    return db.transaction((tx): ChatResult<MessageWithSender> => {
      const conversation = authorizedConversation(tx, input.data.target, actor.id);
      if (!conversation) return fail("FORBIDDEN", "This private conversation is no longer available to you.");
      const existing = tx.select().from(messages)
        .where(and(eq(messages.id, input.data.messageId), eq(messages.conversationId, conversation.id))).get();
      if (!existing || existing.deletedAt) return fail("NOT_FOUND", "This message is no longer there.");
      if (existing.senderId !== actor.id) return fail("FORBIDDEN", "Only the person who wrote a message can change it.");
      if (!writeAllowed(tx, conversation, actor.id)) return readOnly(conversation);
      const images = chatImagesFor(tx, "dm", [existing.id]).get(existing.id) ?? [];
      if (!input.data.content && !images.length) return fail("INVALID_INPUT", "Enter a message, or delete it instead.");
      const edited = tx.update(messages)
        .set({ content: input.data.content, editedAt: new Date(),
          revision: sql`(select coalesce(max(revision), 0) + 1 from messages where conversation_id = ${conversation.id})` })
        .where(eq(messages.id, existing.id)).returning().get()!;
      return { success: true, data: { ...edited, sequence: edited.deliverySequence, senderName: actor.name,
        senderAvatarUrl: resolvedAvatarUrl(actor), isOwn: true, images } };
    }, { behavior: "immediate" });
  } catch { return unavailable(); }
}

/**
 * Withdraw a message you sent. Only the sender: a private conversation has no
 * moderator, since nobody else can even read it.
 *
 * The row stays and its text is cleared, because message IDs are the chat
 * cursors — see `messages.deletedAt`. A push already delivered is not recalled.
 */
export async function deleteMessage(conversationId: string, messageId: string): Promise<ChatResult<{ id: string; revision: number }>> {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  if (!idSchema.safeParse(conversationId).success || !idSchema.safeParse(messageId).success) {
    return fail("INVALID_INPUT", "Invalid message.");
  }
  try {
    const result = db.transaction((tx): ChatResult<{ id: string; revision: number }> => {
      const conversation = authorizedConversation(tx, conversationId, actor.id);
      if (!conversation) return fail("FORBIDDEN", "This private conversation is no longer available to you.");
      const existing = tx.select().from(messages)
        .where(and(eq(messages.id, messageId), eq(messages.conversationId, conversation.id))).get();
      if (!existing) return fail("NOT_FOUND", "This message is no longer there.");
      if (existing.senderId !== actor.id) return fail("FORBIDDEN", "Only the person who wrote a message can delete it.");
      // Withdrawing your own words adds nothing, so it stays possible in any
      // thread you can still read, rooms closed or not.
      // Already gone is a success: two tabs deleting the same message agree.
      if (existing.deletedAt) return { success: true, data: { id: existing.id, revision: existing.revision } };
      const withdrawn = tx.update(messages)
        .set({ content: "", deletedAt: new Date(), deletedBy: actor.id,
          revision: sql`(select coalesce(max(revision), 0) + 1 from messages where conversation_id = ${conversation.id})` })
        .where(eq(messages.id, existing.id)).returning().get()!;
      return { success: true, data: { id: withdrawn.id, revision: withdrawn.revision } };
    }, { behavior: "immediate" });
    if (result.success) invalidate(conversationId);
    return result;
  } catch { return unavailable(); }
}

/**
 * Recent conversations. `workspaceId` scopes the list: a string lists that
 * workspace's threads, `null` lists only the pre-scoping threads that have
 * no workspace, and omitting it lists everything.
 */
export async function getConversationsWithUnread(cursor?: string, limit = 20, workspaceId?: string | null): Promise<ChatResult<ConversationPage>> {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  if (!z.number().int().min(1).max(100).safeParse(limit).success) return fail("INVALID_INPUT", "Invalid recent-conversation page.");
  let position: [string, string | null] | undefined;
  if (cursor !== undefined) {
    try {
      if (typeof cursor !== "string" || cursor.length > 512) return fail("INVALID_INPUT", "Invalid recent-conversation cursor.");
      const parsed = z.tuple([idSchema, idSchema.nullable()]).safeParse(JSON.parse(cursor));
      if (!parsed.success) return fail("INVALID_INPUT", "Invalid recent-conversation cursor.");
      position = parsed.data;
    } catch { return fail("INVALID_INPUT", "Invalid recent-conversation cursor."); }
  }
  try {
    return db.transaction((tx) => {
      if (typeof workspaceId === "string" && (!idSchema.safeParse(workspaceId).success || !isWorkspaceMember(tx, workspaceId, actor.id))) {
        return fail("FORBIDDEN", "This workspace is no longer available to you.");
      }
      const scoped = workspaceId === null ? isNull(conversations.workspaceId)
        : workspaceId ? eq(conversations.workspaceId, workspaceId) : undefined;
      // A scoped thread is readable only while its reader belongs to its
      // workspace, whichever scope was asked for — including none. Leaving
      // a workspace closes its threads here just as it does in getMessages.
      const inScope = or(isNull(conversations.workspaceId),
        inArray(conversations.workspaceId, readableWorkspaces(tx, actor.id)));
      const member = or(eq(conversations.participant1Id, actor.id), eq(conversations.participant2Id, actor.id));
      const cursorConversation = position ? authorizedConversation(tx, position[0], actor.id) : undefined;
      if (position && workspaceId !== undefined && cursorConversation?.workspaceId !== workspaceId) return fail("INVALID_INPUT", "Invalid recent-conversation cursor.");
      if (position && !cursorConversation) return fail("INVALID_INPUT", "Invalid recent-conversation cursor.");
      const cursorMessage = position?.[1] && cursorConversation ? tx.select({ sequence: messages.sequence }).from(messages)
        .where(and(eq(messages.id, position[1]), eq(messages.conversationId, cursorConversation.id))).get() : undefined;
      if (position?.[1] && !cursorMessage) return fail("INVALID_INPUT", "Invalid recent-conversation cursor.");
      // Resolve the immutable message that anchored this page, not the thread's
      // mutable latest activity. Public IDs disclose no global storage counter.
      const anchor = cursorConversation ? { id: cursorConversation.id, sequence: cursorMessage?.sequence ?? null } : undefined;
      // Seek each participant index before joining summaries. Each branch
      // contributes at most one page; the final sort is bounded by those pages.
      // Empty threads have no activity and follow every nonempty thread.
      const candidates = [conversations.participant1Id, conversations.participant2Id].flatMap((participant) => {
        const take = (range?: ReturnType<typeof sql>) => sql`select id from (
          select ${conversations.id} from ${conversations}
          where ${and(eq(participant, actor.id), scoped, inScope, range)}
          order by ${conversations.lastMessageSequence} desc, ${conversations.id} desc limit ${limit + 1}
        )`;
        if (!anchor) return [take()];
        if (anchor.sequence === null) return [take(and(isNull(conversations.lastMessageSequence), lt(conversations.id, anchor.id)))];
        return [
          take(sql`(${conversations.lastMessageSequence}, ${conversations.id}) < (${anchor.sequence}, ${anchor.id})`),
          take(isNull(conversations.lastMessageSequence)),
        ];
      });
      const otherId = sql<string>`case when ${conversations.participant1Id} = ${actor.id} then ${conversations.participant2Id} else ${conversations.participant1Id} end`;
      const unread = sql<number>`(select count(*) from messages incoming where incoming.conversation_id = ${conversations.id} and incoming.sender_id <> ${actor.id} and incoming.read_at is null and incoming.deleted_at is null)`;
      const rows = tx.select({ id: conversations.id, workspaceId: conversations.workspaceId, lastMessageAt: conversations.lastMessageAt,
        otherId: users.id, name: users.name, email: users.email, avatarUrl: users.avatarUrl, unreadCount: unread,
        lastId: messages.id, content: messages.content, senderId: messages.senderId, createdAt: messages.createdAt,
        lastDeletedAt: messages.deletedAt })
        .from(conversations).innerJoin(users, eq(users.id, otherId))
        .leftJoin(messages, eq(messages.sequence, conversations.lastMessageSequence))
        .where(inArray(conversations.id, sql`(${sql.join(candidates, sql` union all `)})`))
        .orderBy(desc(conversations.lastMessageSequence), desc(conversations.id)).limit(limit + 1).all();
      // This aggregate is independent of the currently displayed recent page.
      const total = tx.select({ count: sql<number>`count(*)` }).from(messages)
        .innerJoin(conversations, eq(messages.conversationId, conversations.id))
        .where(and(member, scoped, inScope, ne(messages.senderId, actor.id), isNull(messages.readAt), isNull(messages.deletedAt))).get()?.count ?? 0;
      const selected = rows.slice(0, limit);
      const last = selected.at(-1);
      return { success: true as const, data: {
        conversations: selected.map((row) => ({ id: row.id, workspaceId: row.workspaceId ?? null, lastMessageAt: row.lastMessageAt, unreadCount: row.unreadCount,
          otherParticipant: { id: row.otherId, name: row.name, email: row.email, avatarUrl: resolvedAvatarUrl(row) },
          lastMessage: row.lastId
            ? { content: row.lastDeletedAt ? "Message deleted" : row.content!, senderId: row.senderId!, createdAt: row.createdAt! }
            : null })),
        totalUnread: total,
        nextCursor: rows.length > limit && last ? JSON.stringify([last.id, last.lastId]) : undefined,
      } };
    });
  } catch { return unavailable(); }
}

/**
 * Unread private messages per workspace, for the rail's workspace badges.
 * Only messages addressed to you count: room chat is the room's
 * conversation, not yours, so it never badges a workspace. Own and withdrawn
 * messages never count.
 */
export async function getWorkspaceDmUnread(): Promise<ChatResult<Record<string, number>>> {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  try {
    const rows = db.select({ workspaceId: conversations.workspaceId, count: sql<number>`count(*)` })
      .from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(and(sql`${conversations.workspaceId} is not null`, ne(messages.senderId, actor.id),
        isNull(messages.readAt), isNull(messages.deletedAt),
        or(eq(conversations.participant1Id, actor.id), eq(conversations.participant2Id, actor.id)),
        // Leaving a workspace closes its threads (getConversationsWithUnread,
        // getMessages), so their unread is not counted or admitted to exist.
        inArray(conversations.workspaceId, readableWorkspaces(db, actor.id))))
      .groupBy(conversations.workspaceId).all();
    const counts: Record<string, number> = {};
    for (const row of rows) if (row.workspaceId) counts[row.workspaceId] = row.count;
    return { success: true, data: counts };
  } catch { return unavailable(); }
}

/**
 * The conversation Messages opens: the one holding the newest message you
 * have not read, in this workspace or from before threads had one (its badge
 * counts both). Null when nothing is waiting. By the unread message rather
 * than the thread's latest, which may be your own.
 */
export async function getLatestUnreadConversation(workspaceId: string): Promise<ChatResult<{ id: string; workspaceId: string | null } | null>> {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  if (!idSchema.safeParse(workspaceId).success) return fail("INVALID_INPUT", "Invalid workspace.");
  try {
    return db.transaction((tx) => {
      if (!isWorkspaceMember(tx, workspaceId, actor.id)) return fail("FORBIDDEN", "This workspace is no longer available to you.");
      const row = tx.select({ id: conversations.id, workspaceId: conversations.workspaceId }).from(messages)
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .where(and(
          or(eq(conversations.participant1Id, actor.id), eq(conversations.participant2Id, actor.id)),
          or(isNull(conversations.workspaceId), and(eq(conversations.workspaceId, workspaceId),
            inArray(conversations.workspaceId, readableWorkspaces(tx, actor.id)))),
          ne(messages.senderId, actor.id), isNull(messages.readAt), isNull(messages.deletedAt)))
        .orderBy(desc(messages.sequence)).limit(1).get();
      return { success: true as const, data: row ? { id: row.id, workspaceId: row.workspaceId ?? null } : null };
    });
  } catch { return unavailable(); }
}

export async function getConversation(conversationId: string) {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  if (!idSchema.safeParse(conversationId).success) return fail("INVALID_INPUT", "Invalid conversation.");
  try {
    return db.transaction((tx) => {
      const conversation = authorizedConversation(tx, conversationId, actor.id);
      if (!conversation) return fail("FORBIDDEN", "This private conversation is no longer available to you.");
      const otherId = conversation.participant1Id === actor.id ? conversation.participant2Id : conversation.participant1Id;
      const person = tx.select({ id: users.id, name: users.name, email: users.email, avatarUrl: users.avatarUrl }).from(users).where(eq(users.id, otherId)).get();
      if (!person) return fail("NOT_FOUND", "This colleague is no longer available.");
      return { success: true as const, data: { id: conversation.id, workspaceId: conversation.workspaceId,
        workspaceSlug: workspaceSlugOf(tx, conversation.workspaceId),
        otherParticipant: { ...person, avatarUrl: resolvedAvatarUrl(person) }, lastMessageAt: conversation.lastMessageAt, createdAt: conversation.createdAt } };
    });
  } catch { return unavailable(); }
}

/**
 * A person's name and email, for someone who shares a workspace with them (or
 * is them). Anyone else gets the answer an unknown id gets.
 */
export async function getUserById(userId: string): Promise<ChatResult<ChatPerson>> {
  const actor = await getCurrentUser();
  if (!actor) return unauthenticated();
  if (!idSchema.safeParse(userId).success) return fail("INVALID_INPUT", "Invalid colleague.");
  try {
    if (userId !== actor.id && !sharesWorkspace(db, actor.id, userId)) {
      return fail("NOT_FOUND", "This colleague is no longer available.");
    }
    const person = db.select({ id: users.id, name: users.name, email: users.email, avatarUrl: users.avatarUrl }).from(users).where(eq(users.id, userId)).get();
    return person ? { success: true, data: { ...person, avatarUrl: resolvedAvatarUrl(person) } } : fail("NOT_FOUND", "This colleague is no longer available.");
  } catch { return unavailable(); }
}
