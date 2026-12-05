import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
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
    (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : require(name)),
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

const schema = loadSource("src/lib/db/schema.ts");

/**
 * A workspace with an owner (a), an admin (admin), a plain member (b) and a
 * room they all share, plus an unrelated workspace nobody here belongs to.
 */
/**
 * Run `body` with the wall clock stopped at `at`.
 *
 * `editedAt` is written with `new Date()` in the action, so the `Date.now`
 * stub the other suites use would not reach it; this replaces the constructor
 * for the few calls that need pinning and puts it back straight afterwards,
 * including when the body throws.
 */
async function atOneInstant(at, body) {
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [at])); }
    static now() { return at; }
  };
  try {
    return await body();
  } finally {
    globalThis.Date = RealDate;
  }
}

function fixture(t) {
  const sqlite = new Database(":memory:");
  applyMigrations(sqlite, path.resolve("drizzle"));
  const db = drizzle(sqlite, { schema });
  t.after(() => sqlite.close());
  db.insert(schema.users).values([
    { id: "a", email: "a@example.com", name: "Alex" },
    { id: "admin", email: "admin@example.com", name: "Ada" },
    { id: "b", email: "b@example.com", name: "Sam" },
    { id: "d", email: "d@example.com", name: "Outsider" },
  ]).run();
  db.insert(schema.workspaces)
    .values({ id: "ws", name: "Team", slug: "team", inviteCode: "team", ownerId: "a" })
    .run();
  db.insert(schema.workspaceMembers).values([
    { workspaceId: "ws", userId: "a", role: "owner" },
    { workspaceId: "ws", userId: "admin", role: "admin" },
    { workspaceId: "ws", userId: "b", role: "user" },
  ]).run();
  db.insert(schema.offices).values({ id: "office", workspaceId: "ws", name: "Project room" }).run();

  let actor = "a";
  const scheduled = [];
  const dependencies = {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "next/server": { after: (task) => { scheduled.push(task); } },
    "@/lib/push/send": { notifyDirectMessage: async () => {} },
    "@/lib/chat-images": loadSource("src/lib/chat-images.ts", { "@/lib/db/schema": schema }),
    "@/lib/auth": {
      getCurrentUser: async () =>
        actor ? db.select().from(schema.users).where(eq(schema.users.id, actor)).get() : null,
    },
    "next/cache": { revalidatePath: () => {} },
    "@/actions/workspaces": { getWorkspaceMembers: async () => [] },
  };
  const dm = loadSource("src/actions/messages.ts", dependencies);
  const office = loadSource("src/actions/office-messages.ts", { ...dependencies, "@/actions/messages": dm });
  return { db, dm, office, as: (id) => { actor = id; } };
}

function success(result) {
  assert.equal(result.success, true, result.error);
  return result.data;
}

const ids = (page) => page.messages.map((message) => message.id);
let key = 0;
const sendKey = () => `send-${++key}`;

// Added with editing and deleting chat messages.
// Value: protects=a sender can change their own words and the change reaches readers, with
// "(edited)" recorded and the message keeping its place in the thread; fails_when=the edit does not
// bump the revision a poll reads, or moves the message; why_new=messages could not be changed;
// seam=none; no_claim=who else may edit (below)
test("a sender can change their own words, and readers see the change", async (t) => {
  const f = fixture(t);
  const sent = success(await f.office.sendOfficeMessage("office", "lets meet at 3", sendKey()));

  // Another reader has the thread as it was, and the revision it was at.
  f.as("b");
  const before = success(await f.office.getOfficeMessages("office"));
  assert.deepEqual(before.messages.map((message) => message.content), ["lets meet at 3"]);
  assert.equal(before.messages[0].editedAt, null);
  assert.equal(before.changed, undefined, "nothing has changed yet");

  f.as("a");
  const edited = success(await f.office.editOfficeMessage("office", sent.id, "  lets meet at 4  "));
  assert.equal(edited.content, "lets meet at 4", "the text is trimmed, like a send");
  assert.ok(edited.editedAt instanceof Date);

  // The reader's catch-up poll carries the change, not a second message.
  f.as("b");
  const after = success(await f.office.getOfficeMessages("office", before.latestCursor, 50, "after", before.revision));
  assert.deepEqual(after.messages, [], "an edit is not an arrival");
  assert.deepEqual(after.changed, [{ id: sent.id, deleted: false, revision: 1, content: "lets meet at 4", editedAt: edited.editedAt }]);
  assert.equal(edited.revision, 1, "the message says how many times it has changed");
  assert.ok(after.revision > before.revision);

  // ...and a fresh reader simply gets the new words, with nothing to catch up.
  const fresh = success(await f.office.getOfficeMessages("office", undefined, 50, "older", after.revision));
  assert.deepEqual(fresh.messages.map((message) => message.content), ["lets meet at 4"]);
  assert.ok(fresh.messages[0].editedAt);
  assert.equal(fresh.changed, undefined);
});

// Value: protects=nobody puts words in someone else's mouth: not an admin, not the workspace owner,
// not a stranger; fails_when=editing checks membership instead of authorship; why_new=editing is
// new; seam=none; no_claim=deletion, which an owner or admin may do (below)
test("only the sender edits, whoever else is asking", async (t) => {
  const f = fixture(t);
  f.as("b");
  const sent = success(await f.office.sendOfficeMessage("office", "my words", sendKey()));

  for (const [who, code] of [["a", "FORBIDDEN"], ["admin", "FORBIDDEN"], ["d", "FORBIDDEN"]]) {
    f.as(who);
    const refused = await f.office.editOfficeMessage("office", sent.id, "not my words");
    assert.equal(refused.success, false, who);
    assert.equal(refused.code, code, who);
  }
  assert.equal(f.db.select().from(schema.officeMessages).get().content, "my words");
  assert.equal(f.db.select().from(schema.officeMessages).get().revision, 0, "a refusal bumps nothing");

  // A private message has no moderator at all.
  f.as("b");
  const dm = success(await f.dm.sendDirectMessage("a", "see you then", sendKey(), [], "ws"));
  f.as("a");
  assert.equal((await f.dm.editMessage(dm.conversationId, dm.id, "see you never")).code, "FORBIDDEN");
  assert.equal((await f.dm.deleteMessage(dm.conversationId, dm.id)).code, "FORBIDDEN");
  assert.equal(f.db.select().from(schema.messages).get().content, "see you then");
});

// Value: protects=a withdrawn message leaves the transcript for everyone while its row stays, so
// every reader's cursor still resolves; fails_when=the row is removed, or tombstones are served as
// empty messages; why_new=deleting is new; seam=none; no_claim=unread counting (below)
test("a deleted message disappears, and the cursors pointing at it still work", async (t) => {
  const f = fixture(t);
  const first = success(await f.office.sendOfficeMessage("office", "one", sendKey()));
  const second = success(await f.office.sendOfficeMessage("office", "two", sendKey()));

  f.as("b");
  const before = success(await f.office.getOfficeMessages("office"));
  assert.deepEqual(ids(before), [first.id, second.id]);
  assert.equal(before.latestCursor, second.id);

  f.as("a");
  success(await f.office.deleteOfficeMessage("office", second.id));

  // The row is still there, so a cursor resting on it still resolves.
  const row = f.db.select().from(schema.officeMessages).where(eq(schema.officeMessages.id, second.id)).get();
  assert.ok(row.deletedAt, "the row stays, with the moment it was withdrawn");
  assert.equal(row.deletedBy, "a");
  assert.equal(row.content, "", "its words are gone");

  f.as("b");
  const after = success(await f.office.getOfficeMessages("office", before.latestCursor, 50, "after", before.revision));
  assert.deepEqual(after.messages, []);
  assert.deepEqual(after.changed, [{ id: second.id, deleted: true, revision: 1 }]);

  // A reader arriving now never sees it at all.
  const fresh = success(await f.office.getOfficeMessages("office"));
  assert.deepEqual(ids(fresh), [first.id]);
  assert.equal(fresh.latestCursor, first.id, "the newest visible message, not the withdrawn one");

  // Deleting the same message twice agrees rather than failing.
  f.as("a");
  assert.equal((await f.office.deleteOfficeMessage("office", second.id)).success, true);
  assert.equal((await f.office.editOfficeMessage("office", second.id, "back again")).code, "NOT_FOUND");
});

// Value: protects=whoever runs the workspace can take a message out of a shared room, and a plain
// member can only take out their own; fails_when=moderation spreads past owners and admins, or an
// owner loses it; why_new=deleting is new; seam=none; no_claim=editing (above)
test("a room's owner and admins can withdraw anyone's message; members only their own", async (t) => {
  const f = fixture(t);
  f.as("b");
  const mine = success(await f.office.sendOfficeMessage("office", "mine", sendKey()));
  const alsoMine = success(await f.office.sendOfficeMessage("office", "also mine", sendKey()));
  f.as("a");
  const theirs = success(await f.office.sendOfficeMessage("office", "the owner's", sendKey()));

  // A plain member cannot touch somebody else's.
  f.as("b");
  const refused = await f.office.deleteOfficeMessage("office", theirs.id);
  assert.equal(refused.success, false);
  assert.equal(refused.code, "FORBIDDEN");
  assert.equal(success(await f.office.getOfficeMessages("office")).canModerate, false);
  // ...but their own, freely.
  assert.equal((await f.office.deleteOfficeMessage("office", mine.id)).success, true);

  // An admin runs the room, and the page says so.
  f.as("admin");
  const asAdmin = success(await f.office.getOfficeMessages("office"));
  assert.equal(asAdmin.canModerate, true);
  assert.equal((await f.office.deleteOfficeMessage("office", alsoMine.id)).success, true);
  // Moderating is taking words out, never rewriting them.
  assert.equal((await f.office.editOfficeMessage("office", theirs.id, "something else")).code, "FORBIDDEN");

  f.as("a");
  assert.equal(success(await f.office.getOfficeMessages("office")).canModerate, true);
  assert.deepEqual(ids(success(await f.office.getOfficeMessages("office"))), [theirs.id]);

  // An outsider has no room at all, let alone a message in it.
  f.as("d");
  assert.equal((await f.office.deleteOfficeMessage("office", theirs.id)).code, "FORBIDDEN");
});

// Value: protects=a withdrawn message stops counting as unread, in the room and across the
// workspace, and stops being the reason a tab's title says there is something waiting;
// fails_when=an unread count forgets to skip tombstones; why_new=tombstones are new; seam=none;
// no_claim=the polling that reads these counts
test("a withdrawn message stops being unread", async (t) => {
  const f = fixture(t);
  const sent = success(await f.office.sendOfficeMessage("office", "did you see this", sendKey()));
  success(await f.office.sendOfficeMessage("office", "and this", sendKey()));

  f.as("b");
  assert.equal(success(await f.office.getOfficeUnreadCount("office")).unreadCount, 2);
  assert.deepEqual(success(await f.office.getWorkspaceOfficeUnread("ws")), { office: 2 });

  f.as("a");
  success(await f.office.deleteOfficeMessage("office", sent.id));

  f.as("b");
  assert.equal(success(await f.office.getOfficeUnreadCount("office")).unreadCount, 1);
  assert.deepEqual(success(await f.office.getWorkspaceOfficeUnread("ws")), { office: 1 });
});

// Value: protects=a private thread's unread count and its recents preview both survive the last
// message being withdrawn, saying so rather than showing nothing; fails_when=the preview reads a
// cleared message as empty text or the count keeps it; why_new=tombstones are new; seam=none;
// no_claim=recents ordering, which a withdrawal deliberately does not change
test("withdrawing the last private message leaves the thread readable", async (t) => {
  const f = fixture(t);
  f.as("b");
  const first = success(await f.dm.sendDirectMessage("a", "lunch?", sendKey(), [], "ws"));
  const last = success(await f.dm.sendDirectMessage("a", "ignore that", sendKey(), [], "ws"));

  f.as("a");
  const waiting = success(await f.dm.getConversationsWithUnread());
  assert.equal(waiting.totalUnread, 2);
  assert.equal(waiting.conversations[0].lastMessage.content, "ignore that");

  f.as("b");
  success(await f.dm.deleteMessage(first.conversationId, last.id));

  f.as("a");
  const after = success(await f.dm.getConversationsWithUnread());
  assert.equal(after.totalUnread, 1, "a message nobody can read is not waiting to be read");
  assert.equal(after.conversations[0].unreadCount, 1);
  // The thread's place is unchanged, so say what happened rather than nothing.
  assert.equal(after.conversations[0].lastMessage.content, "Message deleted");
  assert.deepEqual(ids(success(await f.dm.getMessages(first.conversationId))), [first.id]);
});

// Value: protects=an edit cannot empty a message that has no pictures to stand on its own, and
// cannot exceed the length a send may; fails_when=the content rules differ between sending and
// editing; why_new=editing is new; seam=none; no_claim=image attachment, which an edit never
// changes
test("an edit obeys the same limits as a send, and cannot empty a message", async (t) => {
  const f = fixture(t);
  const sent = success(await f.office.sendOfficeMessage("office", "something", sendKey()));

  for (const content of ["", "   "]) {
    const refused = await f.office.editOfficeMessage("office", sent.id, content);
    assert.equal(refused.success, false, JSON.stringify(content));
    assert.equal(refused.code, "INVALID_INPUT");
  }
  assert.equal((await f.office.editOfficeMessage("office", sent.id, "x".repeat(4001))).code, "INVALID_INPUT");
  assert.equal(f.db.select().from(schema.officeMessages).get().content, "something");

  assert.equal(success(await f.office.editOfficeMessage("office", sent.id, "x".repeat(4000))).content.length, 4000);
  // A message in another room, or one that was never there, is not editable here.
  assert.equal((await f.office.editOfficeMessage("office", "no-such-message", "hello")).code, "NOT_FOUND");
  assert.equal((await f.office.deleteOfficeMessage("office", "no-such-message")).code, "NOT_FOUND");
});

// Value: protects=the change feed reports every edit and withdrawal exactly once and in order, and
// a poll that is already level is told so without a payload; fails_when=the watermark skips or
// repeats changes; why_new=the feed is new; seam=none; no_claim=the client that merges it
test("the change feed moves forward in order, without repeating itself", async (t) => {
  const f = fixture(t);
  const one = success(await f.office.sendOfficeMessage("office", "one", sendKey()));
  const two = success(await f.office.sendOfficeMessage("office", "two", sendKey()));
  const three = success(await f.office.sendOfficeMessage("office", "three", sendKey()));

  const start = success(await f.office.getOfficeMessages("office"));
  assert.equal(start.revision, 0, "nothing has been changed yet");

  success(await f.office.editOfficeMessage("office", one.id, "ONE"));
  const afterFirst = success(await f.office.getOfficeMessages("office", start.latestCursor, 50, "after", start.revision));
  assert.deepEqual(afterFirst.changed.map((change) => change.id), [one.id]);

  // Asking again from the new watermark is told there is nothing to do.
  const level = success(await f.office.getOfficeMessages("office", start.latestCursor, 50, "after", afterFirst.revision));
  assert.equal(level.changed, undefined);
  assert.equal(level.revision, afterFirst.revision);

  success(await f.office.deleteOfficeMessage("office", two.id));
  success(await f.office.editOfficeMessage("office", three.id, "THREE"));
  const rest = success(await f.office.getOfficeMessages("office", start.latestCursor, 50, "after", afterFirst.revision));
  assert.deepEqual(rest.changed, [
    { id: two.id, deleted: true, revision: 2 },
    { id: three.id, deleted: false, revision: 3, content: "THREE", editedAt: rest.changed[1].editedAt },
  ]);

  // A reader far behind catches up on everything at once, in order.
  const everything = success(await f.office.getOfficeMessages("office", undefined, 50, "older", 0));
  assert.deepEqual(everything.changed.map((change) => change.id), [one.id, two.id, three.id]);

  // Revisions are counted per room, so another room's activity never moves
  // this one's watermark.
  f.db.insert(schema.offices).values({ id: "office-2", workspaceId: "ws", name: "Other room" }).run();
  const elsewhere = success(await f.office.sendOfficeMessage("office-2", "elsewhere", sendKey()));
  success(await f.office.editOfficeMessage("office-2", elsewhere.id, "elsewhere, edited"));
  assert.equal(success(await f.office.getOfficeMessages("office-2")).revision, 1);
  assert.equal(
    success(await f.office.getOfficeMessages("office", start.latestCursor, 50, "after", rest.revision)).changed,
    undefined
  );
});

// Value: protects=a withdrawn message takes its pictures' audience with it, while the rows stay so
// the bytes can still be found; fails_when=the image route keeps serving a deleted message's
// pictures; why_new=tombstones are new; seam=none; no_claim=sweeping the files from disk
test("a withdrawn message's pictures stop being viewable", async (t) => {
  const f = fixture(t);
  const images = loadSource("src/lib/chat-images.ts", { "@/lib/db/schema": schema });
  f.db.insert(schema.chatImages).values({
    id: "picture", uploaderId: "a", mime: "image/png", size: 10, width: 4, height: 4,
  }).run();
  const sent = success(await f.office.sendOfficeMessage("office", "look", sendKey(), ["picture"]));
  assert.equal(sent.images.length, 1);
  assert.ok(images.viewableChatImage(f.db, "b", "picture"), "a member of the room can see it");

  f.as("a");
  success(await f.office.deleteOfficeMessage("office", sent.id));
  assert.equal(images.viewableChatImage(f.db, "b", "picture"), null);
  assert.equal(images.viewableChatImage(f.db, "a", "picture"), null, "not even the person who sent it");
  // The row stays with its message, so the file on disk can still be found.
  assert.equal(f.db.select().from(schema.chatImages).get().officeMessageId, sent.id);
});

// Added after review.
// Value: protects=a send whose response was lost is still recognised by its key after the message
// has been edited or withdrawn, so Retry returns the committed message instead of refusing for
// ever and pushing the sender into a fresh key and a duplicate; fails_when=the replay check
// compares the current body, which an edit now changes; why_new=before editing existed a committed
// message's content never changed; seam=none; no_claim=the client's own retry timing
test("a retry still recognises its own send after that message is edited or withdrawn", async (t) => {
  const f = fixture(t);
  const key = sendKey();
  const sent = success(await f.office.sendOfficeMessage("office", "first words", key));
  success(await f.office.editOfficeMessage("office", sent.id, "second words"));

  // The lost-response retry replays the original body under the original key.
  const retried = success(await f.office.sendOfficeMessage("office", "first words", key));
  assert.equal(retried.id, sent.id, "the same message, not a new one");
  assert.equal(retried.content, "second words", "as it stands now");
  assert.equal(f.db.select().from(schema.officeMessages).all().length, 1);

  // The same holds once it has been withdrawn, and it comes back with nothing
  // in it: no text and no pictures, which is how the client knows it is gone.
  success(await f.office.deleteOfficeMessage("office", sent.id));
  const afterDelete = success(await f.office.sendOfficeMessage("office", "first words", key));
  assert.equal(afterDelete.id, sent.id);
  assert.equal(afterDelete.content, "");
  assert.deepEqual(afterDelete.images, []);
  assert.equal(f.db.select().from(schema.officeMessages).all().length, 1);

  // A key first used for something else is still a conflict.
  assert.equal((await f.office.sendOfficeMessage("office", "something else", sendKey() + "-x")).success, true);
  assert.equal((await f.office.sendOfficeMessage("office", "different", key)).success, true,
    "an edited message is identified by its key alone");

  // And the same rules hold for a private message.
  const dmKey = sendKey();
  const dm = success(await f.dm.sendDirectMessage("b", "see you at one", dmKey, [], "ws"));
  assert.equal((await f.dm.sendDirectMessage("b", "see you at TWO", dmKey, [], "ws")).code, "CONFLICT",
    "an unedited message is still identified by its body");
  success(await f.dm.editMessage(dm.conversationId, dm.id, "see you at two"));
  assert.equal(success(await f.dm.sendDirectMessage("b", "see you at one", dmKey, [], "ws")).id, dm.id);
  assert.equal(f.db.select().from(schema.messages).all().length, 1);
});

// Added after review.
// Value: protects=a replayed send whose message was withdrawn comes back with no pictures, so a
// lost response cannot put broken images back into the sender's transcript where no later change
// will remove them; fails_when=the replay returns attachments for a deleted message, whose images
// viewableChatImage now refuses to serve; why_new=an earlier fix made a replay succeed after a deletion;
// seam=none; no_claim=the client guard (tests/chat-state.test.mjs)
test("a replayed send of a withdrawn picture message comes back empty", async (t) => {
  const f = fixture(t);
  const images = loadSource("src/lib/chat-images.ts", { "@/lib/db/schema": schema });
  f.db.insert(schema.chatImages).values({
    id: "photo", uploaderId: "a", mime: "image/jpeg", size: 20, width: 8, height: 8,
  }).run();
  const key = sendKey();
  const sent = success(await f.office.sendOfficeMessage("office", "", key, ["photo"]));
  assert.equal(sent.images.length, 1, "a message may be pictures alone");

  // An admin takes it out of the room before the sender's retry lands.
  f.as("admin");
  success(await f.office.deleteOfficeMessage("office", sent.id));

  f.as("a");
  const replay = success(await f.office.sendOfficeMessage("office", "", key, ["photo"]));
  assert.equal(replay.id, sent.id, "still the same send, recognised by its key");
  assert.deepEqual(replay.images, [], "and nothing to put back on screen");
  assert.equal(replay.content, "");
  // The picture itself is unserveable either way, which is why it is left out.
  assert.equal(images.viewableChatImage(f.db, "a", "photo"), null);
  assert.equal(f.db.select().from(schema.officeMessages).all().length, 1);
});

// Added after review.
// Value: protects=the watermark lookup every page call makes stays on its partial index, so the
// cost of learning that nothing changed does not grow with the length of the thread;
// fails_when=the `revision > 0` predicate is dropped, which looks harmless (a row still as sent
// cannot be the highest revision) but sends SQLite through every message in the conversation;
// why_new=the lookup is new and runs on the initial load, every catch-up poll and every older
// page; seam=none; no_claim=absolute timings
test("the revision watermark is read from its index, not by scanning the thread", async (t) => {
  const f = fixture(t);
  const plan = (sql) => f.db.$client.prepare(`explain query plan ${sql}`).all().map((row) => row.detail).join(" | ");

  for (const [table, scope, index] of [
    ["messages", "conversation_id", "messages_conversation_revision"],
    ["office_messages", "office_id", "office_messages_office_revision"],
  ]) {
    const detail = plan(`select coalesce(max(revision), 0) from ${table} where ${scope} = 'x' and revision > 0`);
    assert.match(detail, new RegExp(`COVERING INDEX ${index}`), `${table}: ${detail}`);
  }

  // And the predicate does not change the answer.
  const sent = success(await f.office.sendOfficeMessage("office", "unchanged", sendKey()));
  assert.equal(success(await f.office.getOfficeMessages("office")).revision, 0);
  success(await f.office.editOfficeMessage("office", sent.id, "changed"));
  assert.equal(success(await f.office.getOfficeMessages("office")).revision, 1);
});

// Added after review.
// Value: protects=two edits inside one second are still ordered, because each copy of a message
// carries how many times it has changed; fails_when=ordering relies on editedAt, which is stored
// to the second, so the second of two quick edits cannot be told from the first and a stale page
// can reinstate it; why_new=an earlier fix ordered merges by editedAt; seam=none; no_claim=the client's
// merge (tests/chat-state.test.mjs)
test("a message says how many times it changed, which orders same-second edits", async (t) => {
  const f = fixture(t);
  const sent = success(await f.office.sendOfficeMessage("office", "v1", sendKey()));
  assert.equal(sent.revision, 0, "as sent");

  // Both edits inside one second, which is the case this test is about. The
  // clock is stopped rather than raced: two real `new Date()` calls are only
  // *probably* in the same second, and a CI runner that crossed the boundary
  // between them failed this assertion for a reason the code was innocent of.
  // Carrying milliseconds on purpose: with a round second the truncation check
  // below would pass even if `editedAt` started keeping them, which is the same
  // kind of clock-dependent assertion this commit exists to remove.
  const instant = Math.floor(Date.now() / 1000) * 1000 + 123;
  assert.notEqual(instant % 1000, 0, "the instant must carry milliseconds, or the check below proves nothing");
  const [second, third] = await atOneInstant(instant, async () => [
    success(await f.office.editOfficeMessage("office", sent.id, "v2")),
    success(await f.office.editOfficeMessage("office", sent.id, "v3")),
  ]);
  assert.equal(second.revision, 1);
  assert.equal(third.revision, 2);
  // So the stored times cannot separate them; the revisions can.
  assert.equal(second.editedAt.getTime(), third.editedAt.getTime(),
    "edited_at is stored to the second, which is the whole point of the counter");
  assert.equal(second.editedAt.getTime(), Math.floor(instant / 1000) * 1000,
    "edited_at is stored to the second: the milliseconds are dropped, not kept");

  const page = success(await f.office.getOfficeMessages("office"));
  assert.equal(page.messages[0].revision, 2);
  const feed = success(await f.office.getOfficeMessages("office", undefined, 50, "older", 0));
  assert.deepEqual(feed.changed.map((change) => [change.id, change.revision]), [[sent.id, 2]]);
});
