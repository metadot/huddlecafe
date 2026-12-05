import type { ChatPerson, ConversationWithParticipant } from "@/actions/messages";

/** One row of the merged Messages list: a person, and their past chat if any. */
export type ChatListRow = {
  person: ChatPerson;
  conversationId: string | null;
  /** The thread's workspace; null for a pre-scoping thread or no thread. */
  workspaceId: string | null;
  lastMessageAt: Date | null;
  unreadCount: number;
};

function toDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * How long ago the last chat with this person moved, in whole calendar days:
 * "Today", "1 day ago", "3 days ago". Null when there is nothing to say —
 * never chatted, or a thread with no message in it yet — so the row shows
 * nothing rather than a made-up age.
 */
export function daysAgoLabel(
  lastMessageAt: Date | string | null | undefined,
  now: Date = new Date(),
): string | null {
  const then = toDate(lastMessageAt);
  if (!then) return null;
  const days = Math.max(0, Math.round((startOfDay(now) - startOfDay(then)) / 86_400_000));
  if (days === 0) return "Today";
  if (days === 1) return "1 day ago";
  return `${days} days ago`;
}

/**
 * The merged Messages list: everyone you could message, with your recent
 * chats folded in. One row per thread — a colleague can have both a
 * workspace thread and a pre-scoping one, and each stays reachable with
 * its own unread count. People you have chatted with come first, most
 * recent first; a thread with no message yet still ranks above
 * never-chatted; everyone else keeps the directory's alphabetical order.
 * A past chat whose person has left the directory stays listed, so its
 * page remains reachable from here.
 */
export function mergeChatPeople(
  people: ChatPerson[],
  conversations: ConversationWithParticipant[],
): ChatListRow[] {
  const byId = new Map(people.map((person) => [person.id, person]));
  const covered = new Set<string>();
  const rows: ChatListRow[] = conversations.map((conversation) => {
    const person = byId.get(conversation.otherParticipant.id) ?? conversation.otherParticipant;
    covered.add(person.id);
    return {
      person,
      conversationId: conversation.id,
      workspaceId: conversation.workspaceId ?? null,
      lastMessageAt: toDate(conversation.lastMessageAt),
      unreadCount: conversation.unreadCount,
    };
  });
  for (const person of people) {
    if (covered.has(person.id)) continue;
    rows.push({ person, conversationId: null, workspaceId: null, lastMessageAt: null, unreadCount: 0 });
  }
  const rank = (row: ChatListRow) => (row.lastMessageAt ? 0 : row.conversationId ? 1 : 2);
  return rows.sort((a, b) => {
    const byRank = rank(a) - rank(b);
    if (byRank !== 0) return byRank;
    if (a.lastMessageAt && b.lastMessageAt) return b.lastMessageAt.getTime() - a.lastMessageAt.getTime();
    return 0;
  });
}
