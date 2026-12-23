/**
 * A crowd for the development tools page (/dev): invented people in the
 * development workspace, talking in its shared rooms and to whoever pressed the
 * button. Unlike the other seeds it is not idempotent: each run adds a new crowd.
 */
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { customAlphabet, nanoid } from "nanoid";
import * as schema from "./schema";
import { developmentWorkspace } from "./seed";
import { ensureTenantOffice } from "./tenancy";

const FIRST = ["Ada", "Bruno", "Celeste", "Dario", "Elif", "Farah", "Goran", "Hana", "Idris", "Juno", "Kofi", "Leila", "Milo", "Noor", "Otis", "Petra", "Quinn", "Rafael", "Suki", "Tomas", "Uma", "Viktor", "Willa", "Yusuf", "Zora"];
const LAST = ["Abernathy", "Brightwell", "Castellan", "Dunmore", "Eastlake", "Fairweather", "Greaves", "Holloway", "Ivarsson", "Jessop", "Kestrel", "Lindqvist", "Merriweather", "Northcott", "Okoro", "Pemberton", "Quill", "Ravenscroft", "Silverton", "Thistlewood"];
const STATUSES = [["Heads down", "🎧"], ["At lunch", "🥗"], ["Reviewing pull requests", "🔍"], ["On a call", "📞"], ["Working from the train", "🚆"], ["Come say hi", "👋"]];
const LINES = [
  "Morning everyone!", "Has anyone looked at the build yet?", "On it.", "Coffee in five?", "That fixed it, thank you!",
  "Can someone review my pull request?", "I’ll be ten minutes late to standup.", "Looks good to me 👍", "Which branch is that on?",
  "Lunch?", "I can’t reproduce it here. Which browser are you using?", "Shipping this after the meeting.", "😂",
  "The new design is up, tell me what you think.", "Who’s taking notes today?", "Let’s move this to the Theater.",
  "Docs are at https://example.com/docs if you need them.", "Never mind, found it.", "Give me a minute, I’m on a call.",
  "I tried it twice: once with a clean install and once on top of my existing setup. The first run worked, the second failed on the migration step, so I think it only affects people upgrading.",
  "Nice work on the release 🎉", "Can we push this to tomorrow?", "Sounds good.", "See you all on Monday!",
];

const ROOM_MESSAGES = 40;
const DIRECT_THREADS = 12;
/** The conversations read as the last two days of talk. */
const SPREAD_MS = 2 * 24 * 60 * 60_000;
const suffix = customAlphabet("abcdefghijklmnopqrstuvwxyz0123456789", 8);

export type FakePeopleResult = { workspaceName: string; workspaceSlug: string; people: number; messages: number };

export function seedFakePeople(
  db: BetterSQLite3Database<typeof schema>,
  { count, viewerId }: { count: number; viewerId: string },
): FakePeopleResult {
  if (process.env.NODE_ENV !== "development") {
    throw new Error("Development seeds are only available with NODE_ENV=development.");
  }
  const pick = <T>(list: readonly T[]) => list[Math.floor(Math.random() * list.length)];

  return db.transaction((tx) => {
    const workspace = developmentWorkspace(tx);
    if (!workspace) throw new Error("Run the development seed first: the crowd joins its workspace.");
    const workspaceId = workspace.id;

    const people = Array.from({ length: count }, () => {
      const [first, last, status] = [pick(FIRST), pick(LAST), pick(STATUSES)];
      const tag = suffix();
      const person = { id: `fake-${tag}`, name: `${first} ${last}` };
      tx.insert(schema.users).values({
        ...person,
        // The local domain: sign in as anyone with a magic link from Mailpit.
        email: `${first}.${last}.${tag}@huddlecafe.local`.toLowerCase(),
        ...(Math.random() < 0.5 ? { statusText: status[0], statusEmoji: status[1] } : {}),
      }).run();
      tx.insert(schema.workspaceMembers).values({ workspaceId, userId: person.id, role: "user" }).run();
      const officeId = ensureTenantOffice(tx, { workspaceId, userId: person.id, name: person.name });
      tx.update(schema.offices).set({ doorState: pick(["open", "open", "ask", "closed"] as const) })
        .where(eq(schema.offices.id, officeId)).run();
      return person;
    });

    // Message order is insertion order, so everything is planned first and
    // written oldest first; a new message never dates from before the last one
    // already in its room.
    const now = Date.now();
    const timesAfter = (last: Date | null | undefined, n: number) => {
      const from = Math.min(now, Math.max(now - SPREAD_MS, last?.getTime() ?? 0));
      return Array.from({ length: n }, () => from + Math.random() * (now - from)).sort((a, b) => a - b);
    };
    const planned: { at: number; write: (createdAt: Date) => void }[] = [];

    const rooms = tx.select({ id: schema.offices.id }).from(schema.offices)
      .where(and(eq(schema.offices.workspaceId, workspaceId), isNull(schema.offices.ownerId)))
      .orderBy(asc(schema.offices.sortOrder)).all();
    for (const { id: officeId } of people.length ? rooms : []) {
      const last = tx.select({ createdAt: schema.officeMessages.createdAt }).from(schema.officeMessages)
        .where(eq(schema.officeMessages.officeId, officeId)).orderBy(sql`sequence desc`).limit(1).get();
      for (const at of timesAfter(last?.createdAt, ROOM_MESSAGES)) {
        planned.push({ at, write: (createdAt) => tx.insert(schema.officeMessages).values({
          id: nanoid(), officeId, senderId: pick(people).id, content: pick(LINES), createdAt,
          deliverySequence: sql`(select coalesce(max(delivery_sequence), 0) + 1 from office_messages where office_id = ${officeId})`,
        }).run() });
      }
    }

    // Private threads only with the person at the keyboard: nobody else's would be seen.
    const viewer = tx.select({ id: schema.workspaceMembers.userId }).from(schema.workspaceMembers)
      .where(and(eq(schema.workspaceMembers.workspaceId, workspaceId), eq(schema.workspaceMembers.userId, viewerId))).get();
    for (const [index, person] of (viewer ? people.slice(0, DIRECT_THREADS) : []).entries()) {
      const conversationId = nanoid();
      const [participant1Id, participant2Id] = [viewerId, person.id].sort();
      const times = timesAfter(null, 2 + Math.floor(Math.random() * 7));
      tx.insert(schema.conversations).values({ id: conversationId, workspaceId, participant1Id, participant2Id, createdAt: new Date(times[0]) }).run();
      // Every third thread is waiting for an answer; the rest have been read.
      const unread = index % 3 === 0;
      for (const [turn, at] of times.entries()) {
        const fromThem = turn === times.length - 1 || Math.random() < 0.5;
        planned.push({ at, write: (createdAt) => {
          const message = tx.insert(schema.messages).values({
            id: nanoid(), conversationId, senderId: fromThem ? person.id : viewerId, content: pick(LINES), createdAt,
            readAt: unread && turn === times.length - 1 ? null : createdAt,
            deliverySequence: sql`(select coalesce(max(delivery_sequence), 0) + 1 from messages where conversation_id = ${conversationId})`,
          }).returning().get();
          tx.update(schema.conversations).set({ lastMessageAt: createdAt, lastMessageSequence: message.sequence })
            .where(eq(schema.conversations.id, conversationId)).run();
        } });
      }
    }

    planned.sort((a, b) => a.at - b.at);
    for (const { at, write } of planned) write(new Date(at));
    return { workspaceName: workspace.name, workspaceSlug: workspace.slug, people: people.length, messages: planned.length };
  }, { behavior: "immediate" });
}
