import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { and, eq } from "drizzle-orm";
import ts from "typescript";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";

function loadSource(relativePath, dependencies = {}) {
  const filename = path.resolve(relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => Object.hasOwn(dependencies, name) ? dependencies[name] : require(name), sourceModule, sourceModule.exports,
  );
  return sourceModule.exports;
}

const schema = loadSource("src/lib/db/schema.ts");

function fixture(t) {
  const sqlite = new Database(":memory:");
  applyMigrations(sqlite, path.resolve("drizzle"));
  const statements = [];
  const db = drizzle(sqlite, { schema, logger: { logQuery: (sql, params) => statements.push({ sql, params }) } });
  t.after(() => sqlite.close());
  db.insert(schema.users).values([
    { id: "a", email: "a@example.com", name: "Alex" },
    { id: "b", email: "b@example.com", name: "Sam" },
    { id: "c", email: "c@example.com", name: "Sam" },
    { id: "d", email: "d@example.com", name: "Outsider" },
  ]).run();
  db.insert(schema.workspaces).values([
    { id: "ws", name: "Team", slug: "team", inviteCode: "team", ownerId: "a" },
    { id: "other-ws", name: "Other team", slug: "other-team", inviteCode: "other", ownerId: "c" },
  ]).run();
  db.insert(schema.workspaceMembers).values([
    { workspaceId: "ws", userId: "a", role: "owner" },
    { workspaceId: "ws", userId: "b", role: "user" },
    { workspaceId: "other-ws", userId: "c", role: "owner" },
    { workspaceId: "other-ws", userId: "a", role: "user" },
  ]).run();
  db.insert(schema.offices).values([
    { id: "office", workspaceId: "ws", name: "Project room" },
    { id: "other-office", workspaceId: "other-ws", name: "Quiet office" },
  ]).run();
  let actor = "a";
  let directoryEffect;
  const scheduled = [];
  const notified = [];
  const dependencies = {
    "@/lib/db": { db }, "@/lib/db/schema": schema,
    "next/server": { after: (task) => { scheduled.push(task); } },
    "@/lib/push/send": { notifyDirectMessage: async (message) => { notified.push(message); } },
    "@/lib/chat-images": loadSource("src/lib/chat-images.ts", { "@/lib/db/schema": schema }),
    "@/lib/auth": { getCurrentUser: async () => actor ? db.select().from(schema.users).where(eq(schema.users.id, actor)).get() : null },
    "next/cache": { revalidatePath: () => {} },
    "@/actions/workspaces": { getWorkspaceMembers: async (workspaceId) => {
      const result = db.select({ id: schema.users.id, name: schema.users.name, email: schema.users.email, avatarUrl: schema.users.avatarUrl })
        .from(schema.workspaceMembers).innerJoin(schema.users, eq(schema.users.id, schema.workspaceMembers.userId))
        .where(eq(schema.workspaceMembers.workspaceId, workspaceId)).all();
      directoryEffect?.();
      return result;
    } },
  };
  const dm = loadSource("src/actions/messages.ts", dependencies);
  let office;
  return {
    db, sqlite, dm, statements, notified,
    // Runs what `after` deferred, as Next does once the response is sent.
    flushAfter: async () => { for (const task of scheduled.splice(0)) await task(); },
    office: () => office ??= loadSource("src/actions/office-messages.ts", dependencies),
    as: (id) => { actor = id; },
    duringDirectory: (effect) => { directoryEffect = effect; },
  };
}

function success(result) {
  assert.equal(result.success, true, result.error);
  return result.data;
}

// Value: protects=one canonical DM and retry identity across target kinds; fails_when=uncertain sends duplicate or reuse a key for new content; why_new=DM actions had no behavior tests; seam=none; no_claim=UI/network-loss timing
test("DM sends are atomic and a retry returns the same committed message", async (t) => {
  const f = fixture(t);
  const first = success(await f.dm.sendDirectMessage("b", "  hello  ", "retry-1", [], "ws"));
  const retry = success(await f.dm.sendDirectMessage("b", "hello", "retry-1", [], "ws"));
  assert.equal(retry.id, first.id);
  assert.equal(first.content, "hello");
  assert.equal(f.db.select().from(schema.messages).all().length, 1);
  assert.equal((await f.dm.sendDirectMessage("b", "different", "retry-1", [], "ws")).code, "CONFLICT");
  assert.equal((await f.dm.sendDirectMessage("c", "hello", "retry-1", [], "other-ws")).code, "CONFLICT");
  assert.equal((await f.office().sendOfficeMessage("office", "hello", "retry-1")).code, "CONFLICT");
  assert.equal(f.db.select().from(schema.conversations).all().length, 1, "a rejected send must not create an empty thread");
  f.as("b");
  const reversed = success(await f.dm.getOrCreateConversation("a", "ws"));
  assert.equal(reversed.id, first.conversationId);
  f.as("a");
  const fromA = f.dm.getOrCreateConversation("c", "other-ws");
  f.as("c");
  const fromC = f.dm.getOrCreateConversation("a", "other-ws");
  const races = await Promise.all([fromA, fromC]);
  assert.equal(success(races[0]).id, success(races[1]).id, "both users racing a previously absent pair get one thread");
  assert.equal(f.db.select().from(schema.conversations).all().length, 2);
  const conv = f.db.select().from(schema.conversations).where(eq(schema.conversations.id, reversed.id)).get();
  assert.equal(conv.lastMessageSequence, first.sequence);
  assert.equal(conv.lastMessageAt.getTime(), first.createdAt.getTime());
  f.as("b");
  const office = success(await f.office().sendOfficeMessage("office", "room message", "office-key"));
  assert.equal(success(await f.office().sendOfficeMessage("office", "room message", "office-key")).id, office.id);
  assert.equal((await f.dm.sendDirectMessage("a", "room message", "office-key", [], "ws")).code, "CONFLICT");
  assert.throws(() => f.db.insert(schema.messageSendKeys).values({ senderId: "b", clientSendId: "both", dmMessageId: first.id, officeMessageId: office.id }).run(), /CHECK/);
  assert.throws(() => f.db.insert(schema.messageSendKeys).values({ senderId: "b", clientSendId: "neither" }).run(), /CHECK/);
});

// Value: protects=message/key/metadata commit together on write failure; fails_when=an insert survives a later failed write; why_new=existing sends split these writes; seam=none; no_claim=filesystem or provider outages
test("a failed send rolls back message and retry identity, and its retry can succeed", async (t) => {
  const f = fixture(t);
  const conv = success(await f.dm.getOrCreateConversation("b", "ws"));
  f.sqlite.exec("CREATE TRIGGER fail_chat_metadata BEFORE UPDATE ON conversations BEGIN SELECT RAISE(ABORT,'forced metadata failure'); END;");
  const failed = await f.dm.sendMessage(conv.id, "preserve me", "failed-key");
  assert.equal(failed.success, false);
  assert.equal(f.db.select().from(schema.messages).all().length, 0);
  assert.equal(f.db.select().from(schema.messageSendKeys).all().length, 0);
  f.sqlite.exec("DROP TRIGGER fail_chat_metadata");
  const sent = success(await f.dm.sendMessage(conv.id, "preserve me", "failed-key"));
  assert.equal(success(await f.dm.sendMessage(conv.id, "preserve me", "failed-key")).id, sent.id);
});

// Value: protects=server authorization and limits, and that a scoped DM ends when a member leaves its workspace; fails_when=forged targets or stale membership reveal chat; why_new=room-token tests never call message actions; seam=none; no_claim=client focus/read gates
test("message actions reject unauthorized targets and invalid input without creating messages", async (t) => {
  const f = fixture(t);
  const dm = success(await f.dm.sendDirectMessage("b", "private", "private-1", [], "ws"));
  f.as("d");
  for (const action of [() => f.dm.getMessages(dm.conversationId), () => f.dm.sendMessage(dm.conversationId, "leak", "bad-key"), () => f.dm.markConversationAsRead(dm.conversationId, [dm.id]), () => f.dm.getConversation(dm.conversationId)]) {
    const denied = await action();
    assert.equal(denied.success, false);
    assert.equal(denied.data, undefined);
  }
  for (const action of [() => f.office().getOfficeMessages("office"), () => f.office().sendOfficeMessage("office", "leak", "bad-key"), () => f.office().markOfficeMessagesAsRead("office", [dm.id]), () => f.office().getOfficeUnreadCount("office")]) {
    assert.equal((await action()).success, false);
  }
  f.as("a");
  for (const content of ["", "   ", "x".repeat(4001), 42, null]) {
    assert.equal((await f.dm.sendDirectMessage("b", content, "invalid-input", [], "ws")).success, false);
    assert.equal((await f.office().sendOfficeMessage("office", content, "invalid-input")).success, false);
  }
  assert.equal((await f.dm.sendDirectMessage("a", "self", "self", [], "ws")).success, false);
  assert.equal((await f.dm.sendDirectMessage("missing", "missing", "missing", [], "ws")).success, false);
  assert.equal((await f.dm.sendDirectMessage("b", "valid", "", [], "ws")).success, false);
  assert.equal(success(await f.dm.sendDirectMessage("b", "x".repeat(4000), "max-length", [], "ws")).content.length, 4000);
  f.db.delete(schema.workspaceMembers).where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, "b"))).run();
  f.as("b");
  assert.equal((await f.office().getOfficeMessages("office")).success, false);
  assert.equal((await f.office().sendOfficeMessage("office", "removed", "removed")).success, false);
  assert.equal((await f.dm.sendMessage(dm.conversationId, "still private", "after-removal")).code, "FORBIDDEN", "a scoped thread ends when its other member leaves the workspace");
  assert.equal((await f.dm.getMessages(dm.conversationId)).code, "FORBIDDEN");
  f.as(null);
  assert.equal((await f.dm.getMessages(dm.conversationId)).code, "UNAUTHENTICATED");
  assert.equal((await f.office().getOfficeMessages("office")).code, "UNAUTHENTICATED");
});

// Value: protects=complete ordered history and target-scoped cursors at page boundaries; fails_when=ties or long polling gaps omit/repeat rows; why_new=existing paging used timestamps/latest page; seam=none; no_claim=browser scroll anchoring
test("delivery cursors retain timestamp ties, drain catch-up pages and reject foreign cursors", async (t) => {
  const f = fixture(t);
  const conv = success(await f.dm.getOrCreateConversation("b", "ws"));
  const other = success(await f.dm.getOrCreateConversation("c", "other-ws"));
  const date = new Date(1000);
  const rows = Array.from({ length: 121 }, (_, i) => ({ id: `same-${String(i).padStart(3, "0")}`, deliverySequence: i + 1, conversationId: conv.id, senderId: "b", content: `row ${i}`, createdAt: date }));
  f.db.insert(schema.messages).values(rows).run();
  f.db.insert(schema.messages).values({ id: "foreign", conversationId: other.id, senderId: "c", content: "other", createdAt: date }).run();
  let page = success(await f.dm.getMessages(conv.id, undefined, 50));
  const all = [...page.messages];
  while (page.hasMore) {
    page = success(await f.dm.getMessages(conv.id, page.nextCursor, 50));
    all.unshift(...page.messages);
  }
  assert.deepEqual(all.map((m) => m.id), rows.map((m) => m.id));
  let after = rows[0].id;
  const caught = [];
  do {
    page = success(await f.dm.getMessages(conv.id, after, 30, "after"));
    caught.push(...page.messages);
    after = page.latestCursor ?? after;
  } while (page.hasMore);
  assert.deepEqual(caught.map((m) => m.id), rows.slice(1).map((m) => m.id));
  assert.equal(new Set(caught.map((m) => m.sequence)).size, 120);
  assert.equal((await f.dm.getMessages(conv.id, "foreign")).success, false);
  assert.equal((await f.dm.getMessages(conv.id, undefined, 0)).success, false);
  assert.equal((await f.dm.getMessages(conv.id, undefined, 101)).success, false);
  f.db.insert(schema.officeMessages).values(Array.from({ length: 65 }, (_, i) => ({ id: `office-${i}`, deliverySequence: i + 1, officeId: "office", senderId: "b", content: String(i), createdAt: date }))).run();
  let officePage = success(await f.office().getOfficeMessages("office", undefined, 20, "after"));
  const officeRows = [...officePage.messages];
  while (officePage.hasMore) {
    officePage = success(await f.office().getOfficeMessages("office", officePage.latestCursor, 20, "after"));
    officeRows.push(...officePage.messages);
  }
  assert.equal(officeRows.length, 65);
  assert.equal(new Set(officeRows.map((m) => m.id)).size, 65);
  assert.equal((await f.office().getOfficeMessages("other-office", "office-0")).success, false);
  f.db.insert(schema.offices).values({ id: "second-office", workspaceId: "ws", name: "Second office" }).run();
  assert.equal((await f.office().getOfficeMessages("second-office", "office-0")).code, "INVALID_INPUT");
});

// Value: protects=exact per-recipient displayed-ID receipts and independent office reads; fails_when=one receipt consumes gaps or another user's state; why_new=old DM action marked the whole conversation; seam=none; no_claim=actual browser visibility
test("read acknowledgements affect only validated displayed incoming IDs for that user", async (t) => {
  const f = fixture(t);
  const first = success(await f.dm.sendDirectMessage("b", "one", "one", [], "ws"));
  const second = success(await f.dm.sendDirectMessage("b", "two", "two", [], "ws"));
  const foreign = success(await f.dm.sendDirectMessage("c", "foreign", "foreign", [], "other-ws"));
  f.as("b");
  assert.equal((await f.dm.markConversationAsRead(first.conversationId, [first.id, foreign.id])).success, false);
  assert.equal(f.db.select().from(schema.messages).where(eq(schema.messages.id, first.id)).get().readAt, null);
  success(await f.dm.markConversationAsRead(first.conversationId, [first.id, first.id]));
  assert.ok(f.db.select().from(schema.messages).where(eq(schema.messages.id, first.id)).get().readAt instanceof Date);
  assert.equal(f.db.select().from(schema.messages).where(eq(schema.messages.id, second.id)).get().readAt, null);
  assert.equal(success(await f.dm.getConversationsWithUnread()).totalUnread, 1);
  f.db.insert(schema.workspaceMembers).values({ workspaceId: "ws", userId: "c", role: "user" }).run();
  f.as("a");
  const room1 = success(await f.office().sendOfficeMessage("office", "first", "room-1"));
  success(await f.office().sendOfficeMessage("office", "second", "room-2"));
  assert.equal(success(await f.office().getOfficeUnreadCount("office")).unreadCount, 0);
  assert.equal(success(await f.office().markOfficeMessagesAsRead("office", [room1.id])).updated, 0);
  f.as("b");
  assert.equal(success(await f.office().getOfficeUnreadCount("office")).unreadCount, 2);
  assert.equal((await f.office().markOfficeMessagesAsRead("office", [room1.id, first.id])).success, false);
  assert.equal((await f.office().markOfficeMessagesAsRead("office", Array(101).fill(room1.id))).success, false);
  success(await f.office().markOfficeMessagesAsRead("office", [room1.id]));
  success(await f.office().markOfficeMessagesAsRead("office", [room1.id]));
  assert.equal(success(await f.office().getOfficeUnreadCount("office")).unreadCount, 1);
  f.as("c");
  assert.equal(success(await f.office().getOfficeUnreadCount("office")).unreadCount, 2);
  assert.equal(f.db.select().from(schema.officeMessageReads).all().length, 1);
});

// Value: protects=the room list's unread badges count only this caller's unread, only
// this workspace's rooms, and refuse a caller who is not a member;
// fails_when=counts leak across workspaces, include the caller's own messages, survive
// a read receipt, or a non-member learns a workspace's rooms;
// why_new=the per-room query is new and the single-room action cannot cover grouping;
// seam=none; no_claim=polling cadence or badge rendering
test("per-room unread counts are grouped, scoped to the workspace and to the caller", async (t) => {
  const f = fixture(t);
  f.db.insert(schema.offices).values({ id: "second", workspaceId: "ws", name: "Second room" }).run();

  f.as("a");
  const first = success(await f.office().sendOfficeMessage("office", "one", "k1"));
  success(await f.office().sendOfficeMessage("office", "two", "k2"));
  success(await f.office().sendOfficeMessage("second", "three", "k3"));
  // Your own messages are never unread for you, so a sender sees nothing.
  assert.deepEqual(success(await f.office().getWorkspaceOfficeUnread("ws")), {});

  f.as("b");
  assert.deepEqual(success(await f.office().getWorkspaceOfficeUnread("ws")), { office: 2, second: 1 });

  // A read receipt moves one room's badge and leaves the other alone.
  success(await f.office().markOfficeMessagesAsRead("office", [first.id]));
  assert.deepEqual(success(await f.office().getWorkspaceOfficeUnread("ws")), { office: 1, second: 1 });

  // A room in another workspace never appears, even for its own member.
  f.as("c");
  success(await f.office().sendOfficeMessage("other-office", "elsewhere", "k4"));
  f.as("b");
  assert.deepEqual(success(await f.office().getWorkspaceOfficeUnread("ws")), { office: 1, second: 1 });

  // Someone outside the workspace is refused rather than told it is empty.
  f.as("d");
  const refused = await f.office().getWorkspaceOfficeUnread("ws");
  assert.equal(refused.success, false);
  assert.equal(refused.code, "FORBIDDEN");
  assert.equal((await f.office().getWorkspaceOfficeUnread("")).success, false);
});

// Value: protects=authorized named-workspace discovery despite async revocation or errors; fails_when=denial looks empty or revoked members are returned; why_new=existing directory callers return arrays only; seam=none; no_claim=picker UI states
test("chat directory excludes self, includes colleagues outside offices and rechecks access", async (t) => {
  const f = fixture(t);
  f.db.insert(schema.workspaceMembers).values({ workspaceId: "ws", userId: "c", role: "user" }).run();
  const members = success(await f.office().getChatWorkspaceMembers("ws"));
  assert.deepEqual(members.map((m) => [m.id, m.email]), [["b", "b@example.com"], ["c", "c@example.com"]]);
  f.duringDirectory(() => f.db.delete(schema.workspaceMembers).where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, "a"))).run());
  const revoked = await f.office().getChatWorkspaceMembers("ws");
  assert.equal(revoked.success, false);
  assert.equal(revoked.data, undefined);
  f.as("d");
  assert.equal((await f.office().getChatWorkspaceMembers("ws")).success, false);
});

// Value: protects=complete recents with global totals and bounded indexed candidate selection;
// fails_when=threads vanish, lookups become per-thread, or pages scan all conversations;
// why_new=old summary count assertions do not verify query plans; seam=none; no_claim=production latency
test("recent conversations paginate independently from the global unread total", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 27; i++) {
    const id = `colleague-${i}`;
    f.db.insert(schema.users).values({ id, email: `${id}@example.com`, name: "Former colleague" }).run();
    f.db.insert(schema.workspaceMembers).values({ workspaceId: "ws", userId: id }).run();
    f.as(id);
    success(await f.dm.sendDirectMessage("a", `hello ${i}`, `recent-${i}`, [], "ws"));
  }
  f.as("a");
  let queryCount = 0;
  const queryStart = f.statements.length;
  const prepare = f.sqlite.prepare.bind(f.sqlite);
  t.mock.method(f.sqlite, "prepare", (...args) => { queryCount++; return prepare(...args); });
  let result = success(await f.dm.getConversationsWithUnread(undefined, 10));
  assert.ok(queryCount <= 3, `summary must batch lookups, got ${queryCount} statements`);
  assert.equal(result.totalUnread, 27);
  assert.equal(result.conversations.length, 10);
  const checkPlan = () => {
    const query = f.statements.slice(queryStart).findLast((statement) => statement.sql.includes("incoming"));
    assert.ok(query, "the actual summary query was executed");
    const details = f.sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params).map((row) => row.detail).join("\n");
    assert.match(details, /USING COVERING INDEX conversations_participant1_recent/);
    assert.match(details, /USING COVERING INDEX conversations_participant2_recent/);
    assert.doesNotMatch(details, /\bSCAN conversations\b/);
    return details;
  };
  checkPlan();
  const all = [...result.conversations];
  while (result.nextCursor) {
    result = success(await f.dm.getConversationsWithUnread(result.nextCursor, 10));
    assert.match(checkPlan(), /\(last_message_sequence,\s*id\)</, "cursor pages seek the indexed activity range");
    all.push(...result.conversations);
  }
  assert.equal(all.length, 27);
  assert.equal(new Set(all.map((c) => c.id)).size, 27);
  for (const conversation of all) {
    const history = success(await f.dm.getMessages(conversation.id));
    success(await f.dm.markConversationAsRead(conversation.id, history.messages.map((m) => m.id)));
  }
  result = success(await f.dm.getConversationsWithUnread());
  assert.equal(result.totalUnread, 0);
  assert.equal(result.conversations.length, 20, "reading a thread never hides it from recents");
});

// Value: protects=legacy URLs preserve participant-only access across every DM action; fails_when=an alias bypasses guards or loses its messages; why_new=duplicate merging introduces aliases; seam=none; no_claim=browser URL routing
test("legacy conversation aliases resolve before all DM participation guards", async (t) => {
  const f = fixture(t);
  const sent = success(await f.dm.sendDirectMessage("b", "old link", "alias-message", [], "ws"));
  f.db.insert(schema.conversationAliases).values({ oldId: "old-thread", conversationId: sent.conversationId }).run();
  f.as("b");
  assert.equal(success(await f.dm.getConversation("old-thread")).id, sent.conversationId);
  assert.equal(success(await f.dm.getMessages("old-thread")).messages[0].id, sent.id);
  success(await f.dm.markConversationAsRead("old-thread", [sent.id]));
  assert.equal(success(await f.dm.sendMessage("old-thread", "reply", "alias-reply")).conversationId, sent.conversationId);
  f.as("d");
  assert.equal((await f.dm.getMessages("old-thread")).success, false);
  assert.equal((await f.dm.sendMessage("old-thread", "forged", "forged")).success, false);
});

// Added by a coverage audit.
// Value: protects=office sends roll back their message when retry-key persistence fails;
// fails_when=a failed key insert leaves an orphaned send that duplicates on retry;
// why_new=the existing rollback test fails DM metadata rather than office key persistence;
// seam=none; no_claim=browser retry timing or filesystem outages
test("a failed office retry-key write rolls back the message and permits a clean retry", async (t) => {
  const f = fixture(t);
  f.sqlite.exec("CREATE TRIGGER fail_office_key BEFORE INSERT ON message_send_keys WHEN NEW.office_message_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'forced key failure'); END;");
  assert.equal((await f.office().sendOfficeMessage("office", "keep my draft", "office-failed-key")).code, "UNAVAILABLE");
  assert.equal(f.db.select().from(schema.officeMessages).all().length, 0);
  assert.equal(f.db.select().from(schema.messageSendKeys).all().length, 0);
  f.sqlite.exec("DROP TRIGGER fail_office_key");
  const sent = success(await f.office().sendOfficeMessage("office", "keep my draft", "office-failed-key"));
  assert.equal(success(await f.office().sendOfficeMessage("office", "keep my draft", "office-failed-key")).id, sent.id);
  assert.equal(f.db.select().from(schema.officeMessages).all().length, 1);
});

// Added by a coverage audit.
// Value: protects=failed receipt writes preserve unread state and recover without consuming other IDs;
// fails_when=receipt failure acknowledges a partial batch or retries consume unseen messages;
// why_new=existing receipts cover invalid targets but not a database failure during a valid batch;
// seam=none; no_claim=actual browser visibility and focus
test("failed office receipt batches preserve every unread message until a successful retry", async (t) => {
  const f = fixture(t);
  const first = success(await f.office().sendOfficeMessage("office", "first", "receipt-first"));
  const second = success(await f.office().sendOfficeMessage("office", "second", "receipt-second"));
  f.as("b");
  f.sqlite.exec(`CREATE TRIGGER fail_second_receipt BEFORE INSERT ON office_message_reads WHEN NEW.message_id = '${second.id}' BEGIN SELECT RAISE(ABORT,'forced receipt failure'); END;`);
  assert.equal((await f.office().markOfficeMessagesAsRead("office", [first.id, second.id])).code, "UNAVAILABLE");
  assert.equal(f.db.select().from(schema.officeMessageReads).all().length, 0);
  assert.equal(success(await f.office().getOfficeUnreadCount("office")).unreadCount, 2);
  f.sqlite.exec("DROP TRIGGER fail_second_receipt");
  assert.equal(success(await f.office().markOfficeMessagesAsRead("office", [first.id])).updated, 1);
  assert.equal(success(await f.office().getOfficeUnreadCount("office")).unreadCount, 1);
  const history = success(await f.office().getOfficeMessages("office"));
  assert.ok(history.messages.find((m) => m.id === first.id).readAt instanceof Date);
  assert.equal(history.messages.find((m) => m.id === second.id).readAt, null);
});

// Added by a coverage audit.
// Value: protects=malformed recent cursors fail explicitly without exposing or changing chat data;
// fails_when=invalid JSON or tuple types are silently treated as an initial recent page;
// why_new=existing recent pagination tests only exercise generated valid cursors;
// seam=none; no_claim=picker or recents error presentation
test("recent conversation cursors reject malformed data and retain empty threads", async (t) => {
  const f = fixture(t);
  const empty = success(await f.dm.getOrCreateConversation("b", "ws"));
  for (const cursor of ["{", "null", "[]", '[0]', '[-1,"thread"]', '[1.5,"thread"]', '[0,""]', '["0","thread"]', "x".repeat(513), 42]) {
    const result = await f.dm.getConversationsWithUnread(cursor);
    assert.equal(result.code, "INVALID_INPUT", `cursor ${String(cursor).slice(0, 30)}`);
    assert.equal(result.data, undefined);
  }
  for (const limit of [0, 101, 1.5, "20", null]) assert.equal((await f.dm.getConversationsWithUnread(undefined, limit)).code, "INVALID_INPUT");
  const page = success(await f.dm.getConversationsWithUnread());
  assert.equal(page.totalUnread, 0);
  assert.equal(page.nextCursor, undefined);
  assert.equal(page.conversations[0].id, empty.id);
  assert.equal(page.conversations[0].lastMessage, null);
  assert.equal(page.conversations[0].unreadCount, 0);
  const secondEmpty = success(await f.dm.getOrCreateConversation("c", "other-ws"));
  const firstEmptyPage = success(await f.dm.getConversationsWithUnread(undefined, 1));
  const lastEmptyPage = success(await f.dm.getConversationsWithUnread(firstEmptyPage.nextCursor, 1));
  assert.deepEqual(new Set([...firstEmptyPage.conversations, ...lastEmptyPage.conversations].map((c) => c.id)), new Set([empty.id, secondEmpty.id]));
  assert.equal(lastEmptyPage.nextCursor, undefined);
});

// Value: protects=chat ordering metadata cannot reveal traffic in inaccessible targets;
// fails_when=unrelated sends create observable sequence gaps or recent cursors expose storage counters;
// why_new=target authorization tests check bodies but not metadata; seam=none;
// no_claim=network timing side channels or browser transport
test("public ordering is target-local and recent cursors contain no global activity counter", async (t) => {
  const f = fixture(t);
  const one = success(await f.dm.sendDirectMessage("b", "first private", "local-1", [], "ws"));
  f.as("c");
  f.db.insert(schema.workspaceMembers).values({ workspaceId: "other-ws", userId: "d" }).run();
  success(await f.dm.sendDirectMessage("d", "unrelated private", "unrelated", [], "other-ws"));
  f.as("a");
  const two = success(await f.dm.sendDirectMessage("b", "second private", "local-2", [], "ws"));
  assert.deepEqual([one.sequence, two.sequence], [1, 2]);
  assert.deepEqual(success(await f.dm.getMessages(one.conversationId)).messages.map((m) => m.sequence), [1, 2]);
  assert.equal(success(await f.dm.sendDirectMessage("b", "second private", "local-2", [], "ws")).sequence, 2);
  assert.equal(Object.hasOwn(success(await f.dm.getOrCreateConversation("b", "ws")), "lastMessageSequence"), false);
  const newest = success(await f.dm.sendDirectMessage("c", "another allowed thread", "local-other", [], "other-ws"));
  const recents = success(await f.dm.getConversationsWithUnread(undefined, 1));
  assert.deepEqual(JSON.parse(recents.nextCursor), [newest.conversationId, newest.id]);
  assert.equal((await f.dm.getConversationsWithUnread(JSON.stringify([newest.conversationId, one.id]), 1)).code, "INVALID_INPUT");
  assert.equal(success(await f.dm.getConversationsWithUnread(recents.nextCursor, 1)).conversations[0].id, one.conversationId);
  f.as("d");
  assert.equal((await f.dm.getConversationsWithUnread(recents.nextCursor)).code, "INVALID_INPUT");
  f.as("a");
  const roomOne = success(await f.office().sendOfficeMessage("office", "first office", "office-local-1"));
  f.as("c");
  success(await f.office().sendOfficeMessage("other-office", "other workspace", "office-unrelated"));
  f.as("a");
  const roomTwo = success(await f.office().sendOfficeMessage("office", "second office", "office-local-2"));
  assert.deepEqual([roomOne.sequence, roomTwo.sequence], [1, 2]);
  assert.deepEqual(success(await f.office().getOfficeMessages("office")).messages.map((m) => m.sequence), [1, 2]);
  assert.equal(success(await f.office().sendOfficeMessage("office", "second office", "office-local-2")).sequence, 2);
});

// Value: protects=recent paging retains its position when the cursor thread receives a new message;
// fails_when=the next page repeats prior rows after an activity update;
// why_new=existing recent pages use an unchanged database; seam=none;
// no_claim=a frozen snapshot of all changing conversation activity
test("recent cursors keep their original position when the cursor conversation becomes active", async (t) => {
  const f = fixture(t);
  const b = success(await f.dm.sendDirectMessage("b", "oldest", "page-b", [], "ws"));
  const c = success(await f.dm.sendDirectMessage("c", "middle", "page-c", [], "other-ws"));
  f.db.insert(schema.workspaceMembers).values({ workspaceId: "ws", userId: "d" }).run();
  const d = success(await f.dm.sendDirectMessage("d", "newest", "page-d", [], "ws"));
  const first = success(await f.dm.getConversationsWithUnread(undefined, 2));
  assert.deepEqual(first.conversations.map((row) => row.id), [d.conversationId, c.conversationId]);
  success(await f.dm.sendDirectMessage("c", "new activity", "page-c-new", [], "other-ws"));
  const second = success(await f.dm.getConversationsWithUnread(first.nextCursor, 2));
  assert.deepEqual(second.conversations.map((row) => row.id), [b.conversationId]);
  assert.equal(second.nextCursor, undefined);
});

// Value: protects=one push per committed DM, to the other participant; fails_when=a retry replay or a failed send notifies, or the sender is notified; why_new=push is new; seam=next/server after + push sender mocked; no_claim=delivery to a push service
test("a committed DM schedules one push for the recipient, and a retry or failure schedules none", async (t) => {
  const f = fixture(t);
  const first = success(await f.dm.sendDirectMessage("b", "  lunch?  ", "push-1", [], "ws"));
  await f.flushAfter();
  assert.deepEqual(f.notified, [{ recipientId: "b", conversationId: first.conversationId, content: "lunch?", senderId: "a", senderName: "Alex", workspaceSlug: "team" }]);
  assert.equal(first.recipientId, undefined, "the recipient never leaks into the client result");

  success(await f.dm.sendDirectMessage("b", "lunch?", "push-1", [], "ws"));
  await f.flushAfter();
  assert.equal(f.notified.length, 1, "a retry that finds its commit must not notify again");

  f.as("b");
  success(await f.dm.sendMessage(first.conversationId, "sure", "push-2"));
  await f.flushAfter();
  assert.equal(f.notified[1].recipientId, "a");
  assert.equal(f.notified[1].senderName, "Sam");

  f.as("d");
  assert.equal((await f.dm.sendMessage(first.conversationId, "leak", "push-3")).success, false);
  f.as("b");
  success(await f.office().sendOfficeMessage("office", "room chatter", "push-4"));
  await f.flushAfter();
  assert.equal(f.notified.length, 2, "refused sends and office messages never push");
});

function upload(f, id, uploaderId, size = { width: 640, height: 480 }) {
  f.db.insert(schema.chatImages).values({ id, uploaderId, mime: "image/png", size: 100, ...size }).run();
  return id;
}

// Value: protects=images commit with their message, in order, and replay exactly; fails_when=a retry swaps pictures under one key, a foreign or reused upload attaches, or a refused send leaves a message behind; why_new=images are new; seam=none; no_claim=file bytes on disk
test("images attach to the message that sends them, atomically and only once", async (t) => {
  const f = fixture(t);
  upload(f, "img-one-xxxx", "a", { width: 800, height: 600 });
  upload(f, "img-two-xxxx", "a", { width: 300, height: 900 });
  upload(f, "img-sams-xxx", "b");

  const sent = success(await f.dm.sendDirectMessage("b", "  ", "img-key", ["img-two-xxxx", "img-one-xxxx"], "ws"));
  assert.equal(sent.content, "", "a message can be only pictures");
  assert.deepEqual(sent.images, [{ id: "img-two-xxxx", width: 300, height: 900 }, { id: "img-one-xxxx", width: 800, height: 600 }]);
  assert.equal(success(await f.dm.sendDirectMessage("b", "", "img-key", ["img-two-xxxx", "img-one-xxxx"], "ws")).id, sent.id, "a retry finds its commit");
  assert.equal((await f.dm.sendDirectMessage("b", "", "img-key", ["img-one-xxxx", "img-two-xxxx"], "ws")).code, "CONFLICT", "a key never names different pictures");

  f.as("b");
  const page = success(await f.dm.getMessages(sent.conversationId));
  assert.deepEqual(page.messages.at(-1).images.map((image) => image.id), ["img-two-xxxx", "img-one-xxxx"]);
  f.as("a");

  const before = f.db.select().from(schema.messages).all().length;
  for (const images of [["img-one-xxxx"], ["img-sams-xxx"], ["missing-xxxx"], ["img-dup-xxxx", "img-dup-xxxx"]]) {
    if (images[0] === "img-dup-xxxx") upload(f, "img-dup-xxxx", "a");
    const refused = await f.dm.sendDirectMessage("b", "look", `refused-${images.join()}`, images, "ws");
    assert.equal(refused.success, false, images.join());
  }
  assert.equal((await f.dm.sendDirectMessage("b", "", "empty-key", [], "ws")).code, "INVALID_INPUT", "nothing at all is not a message");
  const threads = f.db.select().from(schema.conversations).all().length;
  assert.equal((await f.dm.sendDirectMessage("c", "first hello", "first-refused", ["missing-xxxx"], "other-ws")).success, false);
  assert.equal(f.db.select().from(schema.conversations).all().length, threads, "a refused first message leaves no empty thread behind");
  assert.equal((await f.dm.sendDirectMessage("b", "", "many-key", ["a1xxxxxxxx", "a2xxxxxxxx", "a3xxxxxxxx", "a4xxxxxxxx", "a5xxxxxxxx"], "ws")).code, "INVALID_INPUT");
  assert.equal(f.db.select().from(schema.messages).all().length, before, "a refused send writes nothing");
  assert.equal(f.db.select().from(schema.messageSendKeys).all().length, 1);
  assert.equal(f.db.select().from(schema.chatImages).where(eq(schema.chatImages.id, "img-dup-xxxx")).get().dmMessageId, null);

  upload(f, "img-room-xxx", "a");
  const room = success(await f.office().sendOfficeMessage("office", "whiteboard", "room-img", ["img-room-xxx"]));
  assert.deepEqual(room.images.map((image) => image.id), ["img-room-xxx"]);
  assert.equal(success(await f.office().sendOfficeMessage("office", "whiteboard", "room-img", ["img-room-xxx"])).id, room.id);
  assert.equal((await f.office().sendOfficeMessage("office", "whiteboard", "room-img", [])).code, "CONFLICT");
  f.as("b");
  assert.deepEqual(success(await f.office().getOfficeMessages("office")).messages.at(-1).images.map((image) => image.id), ["img-room-xxx"]);

  f.db.delete(schema.messages).where(eq(schema.messages.id, sent.id)).run();
  assert.equal(f.db.select().from(schema.chatImages).where(eq(schema.chatImages.dmMessageId, sent.id)).all().length, 0, "deleting a message deletes its images");
});

// Value: protects=a person's name and email are visible only to people who share a workspace with
// them; fails_when=any signed-in account can look up anyone's email by id (ids show up in avatar
// URLs and call identities, and outlive a shared workspace); why_new=found in review; seam=none;
// no_claim=the workspace member lists, which show emails to members by design
test("looking someone up by id needs a workspace in common", async (t) => {
  const f = fixture(t);
  f.as("b");
  const colleague = success(await f.dm.getUserById("a"));
  assert.equal(colleague.email, "a@example.com");
  assert.equal(success(await f.dm.getUserById("b")).email, "b@example.com", "yourself");

  // b and c share nothing (c is in other-ws with a); d is in no workspace.
  for (const stranger of ["c", "d"]) {
    const answer = await f.dm.getUserById(stranger);
    assert.equal(answer.success, false, stranger);
    assert.equal(answer.data, undefined);
    assert.deepEqual(answer, await f.dm.getUserById("nobody-has-this-id"), "the same answer as an unknown id");
  }
  f.as("d");
  assert.equal((await f.dm.getUserById("a")).success, false);
});
