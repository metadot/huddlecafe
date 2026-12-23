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
  const db = drizzle(sqlite, { schema });
  t.after(() => sqlite.close());
  db.insert(schema.users).values([
    { id: "a", email: "a@example.com", name: "Alex" },
    { id: "b", email: "b@example.com", name: "Sam" },
    { id: "c", email: "c@example.com", name: "Jo" },
  ]).run();
  db.insert(schema.workspaces).values([
    { id: "ws", name: "Team", slug: "team", inviteCode: "team", ownerId: "a" },
    { id: "other", name: "Club", slug: "club", inviteCode: "club", ownerId: "a" },
  ]).run();
  db.insert(schema.workspaceMembers).values([
    { workspaceId: "ws", userId: "a", role: "owner" }, { workspaceId: "ws", userId: "b" }, { workspaceId: "ws", userId: "c" },
    { workspaceId: "other", userId: "a", role: "owner" }, { workspaceId: "other", userId: "b" },
  ]).run();
  let actor = "a";
  const dependencies = {
    "@/lib/db": { db }, "@/lib/db/schema": schema,
    "next/server": { after: (task) => { void task(); } },
    "@/lib/push/send": { notifyDirectMessage: async () => {} },
    "@/lib/chat-images": loadSource("src/lib/chat-images.ts", { "@/lib/db/schema": schema }),
    "@/lib/auth": { getCurrentUser: async () => actor ? db.select().from(schema.users).where(eq(schema.users.id, actor)).get() : null },
    "next/cache": { revalidatePath: () => {} },
    "@/actions/workspaces": { getWorkspaceMembers: async () => [] },
    "@/lib/slug": loadSource("src/lib/slug.ts"),
    "@/lib/place-words": loadSource("src/lib/place-words.ts"),
    "@/lib/doors": loadSource("src/lib/doors.ts"),
  };
  return { db, dm: loadSource("src/actions/messages.ts", dependencies),
    office: loadSource("src/actions/office-messages.ts", dependencies), as: (id) => { actor = id; } };
}
const success = (r) => { assert.equal(r.success, true, r.error); return r.data; };

// Value: protects=a DM belongs to the workspace it was started in; fails_when=one global thread leaks across workspaces or non-members can start/read one
test("the same pair has a separate thread per workspace, scoped to its members", async (t) => {
  const f = fixture(t);
  const team = success(await f.dm.sendDirectMessage("b", "for the team", "k-team", [], "ws"));
  const club = success(await f.dm.sendDirectMessage("b", "for the club", "k-club", [], "other"));
  assert.notEqual(team.conversationId, club.conversationId, "one thread per workspace, not one per pair");
  assert.equal(team.workspaceId, "ws");
  assert.equal(club.workspaceId, "other");
  assert.deepEqual(success(await f.dm.getMessages(team.conversationId)).messages.map((m) => m.content), ["for the team"]);
  assert.deepEqual(success(await f.dm.getMessages(club.conversationId)).messages.map((m) => m.content), ["for the club"]);

  // No workspace, a workspace the other person is not in, or one you are not in: nothing is created.
  assert.equal((await f.dm.sendDirectMessage("b", "nowhere", "k-none", [])).code, "INVALID_INPUT");
  assert.equal((await f.dm.sendDirectMessage("c", "not a member", "k-club-c", [], "other")).code, "FORBIDDEN");
  f.as("c");
  assert.equal((await f.dm.sendDirectMessage("b", "not mine", "k-c-club", [], "other")).code, "FORBIDDEN");
  f.as("a");
  assert.equal(f.db.select().from(schema.conversations).all().length, 2, "refused sends create no thread");

  // Lists and unread are the workspace's, not the person's whole history.
  f.as("b");
  const teamList = success(await f.dm.getConversationsWithUnread(undefined, 20, "ws"));
  assert.deepEqual(teamList.conversations.map((c) => c.id), [team.conversationId]);
  assert.equal(teamList.totalUnread, 1);
  const clubList = success(await f.dm.getConversationsWithUnread(undefined, 20, "other"));
  assert.deepEqual(clubList.conversations.map((c) => c.id), [club.conversationId]);

  // Leaving the workspace ends access to its thread, history included.
  f.db.delete(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, "b")).run();
  assert.equal((await f.dm.getMessages(team.conversationId)).code, "FORBIDDEN");
  assert.equal((await f.dm.sendMessage(team.conversationId, "still here?", "k-after-leave")).code, "FORBIDDEN");
  f.as("a");
  assert.equal((await f.dm.sendMessage(team.conversationId, "still here?", "k-after-leave-2")).code, "FORBIDDEN",
    "sending into a thread whose other member left the workspace is refused");
});

// Extended by a coverage audit.
// Value: protects=the workspace avatar badge counts only that workspace's
// unread private messages addressed to you; fails_when=counts leak across
// workspaces, count your own, withdrawn or other people's messages, survive a
// read, or room chat creeps back in (the rail is "messages for me", and room
// chatter is not addressed to you); why_new=the fixture had no withdrawn DM
// and no thread the reader was not in; seam=none; no_claim=how the rail
// renders the counts (office-components.test.mjs)
test("per-workspace unread counts cover your DMs only, per workspace", async (t) => {
  const f = fixture(t);
  f.db.insert(schema.offices).values([
    { id: "office-ws", workspaceId: "ws", name: "Team room" },
    { id: "office-other", workspaceId: "other", name: "Club room" },
  ]).run();
  success(await f.dm.sendDirectMessage("b", "team dm", "u-1", [], "ws"));
  success(await f.dm.sendDirectMessage("b", "club dm", "u-2", [], "other"));
  success(await f.office.sendOfficeMessage("office-ws", "team room", "u-3"));
  success(await f.office.sendOfficeMessage("office-other", "club room", "u-4"));
  // A DM Alex withdrew, and one between Alex and Jo that Sam is not part of.
  const withdrawn = success(await f.dm.sendDirectMessage("b", "wrong person", "u-5", [], "ws"));
  success(await f.dm.deleteMessage(withdrawn.conversationId, withdrawn.id));
  success(await f.dm.sendDirectMessage("c", "for Jo only", "u-6", [], "ws"));

  f.as("b");
  assert.deepEqual(success(await f.dm.getWorkspaceDmUnread()), { ws: 1, other: 1 },
    "each DM counts in its own workspace; room messages, withdrawn messages and other people's threads do not");
  f.as("c");
  assert.deepEqual(success(await f.dm.getWorkspaceDmUnread()), { ws: 1 }, "Jo counts only the DM addressed to Jo");
  f.as("a");
  assert.deepEqual(success(await f.dm.getWorkspaceDmUnread()), {}, "your own messages are never unread for you");

  f.as("b");
  const team = success(await f.dm.getConversationsWithUnread(undefined, 20, "ws")).conversations[0];
  const page = success(await f.dm.getMessages(team.id));
  success(await f.dm.markConversationAsRead(team.id, page.messages.map((m) => m.id)));
  assert.deepEqual(success(await f.dm.getWorkspaceDmUnread()), { other: 1 }, "reading the DM clears its workspace");

  // Leaving a workspace closes its threads everywhere else, so its unread
  // must not still be counted (or even admitted to exist) here.
  f.db.delete(schema.workspaceMembers)
    .where(and(eq(schema.workspaceMembers.workspaceId, "other"), eq(schema.workspaceMembers.userId, "b"))).run();
  assert.deepEqual(success(await f.dm.getWorkspaceDmUnread()), {}, "a workspace you left is not counted");
});

// Value: protects=the conversation Messages opens is the one with the newest message you have not read, in this
// workspace; fails_when=your own later message, a withdrawn one, a read one, another workspace's or somebody else's
// thread is chosen; seam=real migrations
test("the latest unread conversation is the one with the newest unread message in this workspace", async (t) => {
  const f = fixture(t);
  const latest = async (workspaceId = "ws") => success(await f.dm.getLatestUnreadConversation(workspaceId));
  assert.equal(await latest(), null, "nothing waiting");
  f.as("b"); const fromSam = success(await f.dm.sendDirectMessage("a", "one", "k1", [], "ws"));
  f.as("c"); const fromJo = success(await f.dm.sendDirectMessage("a", "two", "k2", [], "ws"));
  f.as("a"); assert.deepEqual(await latest(), { id: fromJo.conversationId, workspaceId: "ws" });
  // A later message of your own does not make a thread's unread any newer.
  success(await f.dm.sendDirectMessage("b", "mine", "k3", [], "ws"));
  assert.equal((await latest()).id, fromJo.conversationId);
  success(await f.dm.markConversationAsRead(fromJo.conversationId, [fromJo.id]));
  assert.equal((await latest()).id, fromSam.conversationId, "then the next one");
  f.as("b"); success(await f.dm.deleteMessage(fromSam.conversationId, fromSam.id));
  success(await f.dm.sendDirectMessage("a", "elsewhere", "k4", [], "other"));
  f.as("a"); assert.equal(await latest(), null, "withdrawn, and the other workspace's is not this one's");
  assert.equal((await latest("other")).workspaceId, "other");
  // A thread from before workspaces counts wherever you are, as its badge does.
  f.db.insert(schema.conversations).values({ id: "old", participant1Id: "a", participant2Id: "c", workspaceId: null }).run();
  f.db.insert(schema.messages).values({ id: "old-m", conversationId: "old", senderId: "c", content: "hi", clientSendId: "k5" }).run();
  assert.deepEqual(await latest(), { id: "old", workspaceId: null });
  f.as("c"); assert.equal((await f.dm.getLatestUnreadConversation("other")).code, "FORBIDDEN", "not a member there");
  f.as(null); assert.equal((await f.dm.getLatestUnreadConversation("ws")).code, "UNAUTHENTICATED");
});

// Value: protects=a pre-scoping thread (workspaceId null) stays listable on
// its own, so its unread can still be counted; fails_when=scoping a list to
// one workspace silently swallows legacy threads everywhere, or the legacy
// bucket leaks workspace threads into it.
test("legacy threads with no workspace list under a null scope only", async (t) => {
  const f = fixture(t);
  const team = success(await f.dm.sendDirectMessage("b", "for the team", "k-team-legacy", [], "ws"));
  f.db.insert(schema.conversations).values({ id: "legacy1", workspaceId: null, participant1Id: "a", participant2Id: "b" }).run();
  const lm = f.db.insert(schema.messages).values({ id: "lm1", conversationId: "legacy1", senderId: "b", content: "from before workspaces" }).returning().get();
  f.db.update(schema.conversations).set({ lastMessageSequence: lm.sequence }).where(eq(schema.conversations.id, "legacy1")).run();

  f.as("a");
  const legacy = success(await f.dm.getConversationsWithUnread(undefined, 20, null));
  assert.deepEqual(legacy.conversations.map((c) => c.id), ["legacy1"], "the legacy bucket holds the unscoped thread");
  assert.equal(legacy.totalUnread, 1, "and its unread counts");

  const scoped = success(await f.dm.getConversationsWithUnread(undefined, 20, "ws"));
  assert.deepEqual(scoped.conversations.map((c) => c.id), [team.conversationId], "a workspace scope still excludes it");
});

// Found in review: scoping was only checked when a workspace was named, so a
// removed member kept reading previews, pictures and typing signals through
// the unscoped paths. Every scoped DM read must ask for current membership;
// null-workspace threads stay participant-only.
test("a removed member loses previews, pictures and typing in that workspace's threads", async (t) => {
  const f = fixture(t);
  const sent = success(await f.dm.sendDirectMessage("b", "team secret", "k-removed", [], "ws"));
  const page = success(await f.dm.getMessages(sent.conversationId));
  const messageId = page.messages[0].id;
  f.db.insert(schema.chatImages).values({ id: "img1", uploaderId: "a", mime: "image/png", size: 10, width: 1, height: 1, dmMessageId: messageId }).run();
  const chatImages = loadSource("src/lib/chat-images.ts", { "@/lib/db/schema": schema });
  const typing = loadSource("src/actions/typing.ts", {
    "@/lib/db": { db: f.db },
    "@/lib/auth": { getCurrentUser: async () => f.db.select().from(schema.users).where(eq(schema.users.id, "b")).get() },
  });

  // While a member, all three paths answer.
  f.as("b");
  assert.equal(success(await f.dm.getConversationsWithUnread()).conversations.length, 1);
  assert.ok(chatImages.viewableChatImage(f.db, "b", "img1"), "member sees the picture");
  assert.equal((await typing.reportTyping("dm", sent.conversationId, true)).success, true);

  // Removed: the unscoped list, the picture and the typing signal all close.
  f.db.delete(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, "b")).run();
  f.as("b");
  const after = success(await f.dm.getConversationsWithUnread());
  assert.deepEqual(after.conversations, [], "no threads from a workspace you left");
  assert.equal(after.totalUnread, 0);
  assert.equal(chatImages.viewableChatImage(f.db, "b", "img1"), null, "and not its pictures");
  assert.equal((await typing.reportTyping("dm", sent.conversationId, true)).code, "FORBIDDEN", "and not its typing signals");

});

// Value: protects=each sent image counts against the workspace its message belongs to;
// fails_when=attaching an image leaves workspace_id unset; why_new=storage quotas are new;
// seam=none; no_claim=enforcing a quota
// Extended by a coverage audit; changed when old threads stopped taking pictures.
// Value: protects=a thread from before workspaces takes no new picture, so nothing is stored that
// counts against no workspace's quota; fails_when=a picture is attached to a thread with no
// workspace; why_new=old threads used to take pictures; seam=none; no_claim=enforcing a quota
test("an attached image records the workspace of its message", async (t) => {
  const f = fixture(t);
  f.db.insert(schema.offices).values({ id: "lounge", workspaceId: "other", name: "Lounge" }).run();
  f.db.insert(schema.conversations).values({ id: "legacy1", workspaceId: null, participant1Id: "a", participant2Id: "b" }).run();
  const upload = (id) => f.db.insert(schema.chatImages).values({ id, uploaderId: "a", mime: "image/png", size: 10, width: 1, height: 1 }).run();
  upload("room-pic");
  upload("dm-pic");
  upload("legacy-pic");
  upload("unsent-pic");
  success(await f.office.sendOfficeMessage("lounge", "", "k-room-pic", ["room-pic"]));
  success(await f.dm.sendDirectMessage("b", "", "k-dm-pic", ["dm-pic"], "ws"));
  assert.equal((await f.dm.sendMessage("legacy1", "", "k-legacy-pic", ["legacy-pic"])).code, "INVALID_INPUT");
  const workspaceOf = (id) => f.db.select().from(schema.chatImages).where(eq(schema.chatImages.id, id)).get().workspaceId;
  assert.equal(workspaceOf("room-pic"), "other");
  assert.equal(workspaceOf("dm-pic"), "ws");
  assert.equal(f.db.select().from(schema.chatImages).where(eq(schema.chatImages.id, "legacy-pic")).get().dmMessageId, null,
    "a thread from before workspaces does not take the picture");
  assert.equal(workspaceOf("unsent-pic"), null, "an upload belongs to no workspace until it is sent");
});

// Found in review: migration 0017 added conversations.workspace_id without the
// cascade schema.ts declares, so deleting a workspace with threads fails
// (better-sqlite3 enforces foreign keys).
test("the migrated schema cascades workspace deletion into conversations", async (t) => {
  const f = fixture(t);
  const fk = f.db.$client.pragma("foreign_key_list(conversations)").find((row) => row.table === "workspaces");
  assert.equal(fk?.on_delete, "CASCADE", "workspace_id carries ON DELETE CASCADE");
  success(await f.dm.sendDirectMessage("b", "doomed thread", "k-doomed", [], "ws"));
  f.db.delete(schema.workspaces).where(eq(schema.workspaces.id, "ws")).run();
  assert.equal(f.db.select().from(schema.conversations).all().length, 0, "the thread went with its workspace");
});

// Value: protects=asking someone into a room sends them a DM with a link that
// works from anywhere (absolute), once per press however often it is retried,
// only to members of that room's workspace, and lets them through the
// tenant's own knock-first door; fails_when=the invite is only copied (the
// invitee never hears of it), a retry sends it twice, a stranger can be
// messaged through a room, or the tenant's own invitee lands on "Knock to
// enter"; why_new=room invites now send a DM; seam=real migrations in memory;
// no_claim=push delivery (send.ts), the dialog (office-components)
test("inviting someone into a room sends them a DM with a link, once", async (t) => {
  const previous = process.env.APP_URL;
  process.env.APP_URL = "https://huddlecafe.example";
  t.after(() => { if (previous === undefined) delete process.env.APP_URL; else process.env.APP_URL = previous; });
  const f = fixture(t);
  f.db.insert(schema.offices).values([
    { id: "office-ws", workspaceId: "ws", name: "Team room" },
    { id: "office-a", workspaceId: "ws", name: "Alex", ownerId: "a", placeWord: "Den", doorState: "ask" },
    { id: "office-c", workspaceId: "ws", name: "Jo", ownerId: "c", doorState: "ask" },
    { id: "office-other", workspaceId: "other", name: "Club room" },
  ]).run();

  const sent = success(await f.dm.inviteToOffice("office-ws", "b", "invite-1"));
  const page = success(await f.dm.getMessages(sent.conversationId));
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0].content, "Join me in Team room: https://huddlecafe.example/workspace/team/office/office-ws");
  assert.equal(sent.workspaceId, "ws", "the DM belongs to the room's workspace");

  success(await f.dm.inviteToOffice("office-ws", "b", "invite-1"));
  assert.equal(success(await f.dm.getMessages(sent.conversationId)).messages.length, 1, "a retry sends nothing new");
  // A retry whose first try landed (the answer was lost) still succeeds
  // after the room is renamed: the key, not today's title, says it was sent
  // (found in review).
  f.db.update(schema.offices).set({ name: "War room" }).where(eq(schema.offices.id, "office-ws")).run();
  success(await f.dm.inviteToOffice("office-ws", "b", "invite-1"));
  assert.equal(success(await f.dm.getMessages(sent.conversationId)).messages.length, 1, "even after a rename");

  assert.equal((await f.dm.inviteToOffice("office-other", "c", "invite-2")).code, "FORBIDDEN",
    "Jo is not in the club, so the club's room cannot reach Jo");
  assert.equal((await f.dm.inviteToOffice("office-ws", "a", "invite-3")).code, "INVALID_INPUT", "not yourself");
  f.as("c");
  assert.equal((await f.dm.inviteToOffice("office-other", "b", "invite-4")).code, "NOT_FOUND",
    "a room in a workspace you are not in does not exist for you");

  // The tenant's own knock-first door lets their invitee through.
  f.as("a");
  const own = success(await f.dm.inviteToOffice("office-a", "b", "invite-5"));
  const ownText = success(await f.dm.getMessages(own.conversationId)).messages.at(-1).content;
  assert.match(ownText, /^Join me in Alex’s Den: https:\/\/huddlecafe\.example\/workspace\/team\/office\/office-a$/);
  const admitted = (userId, officeId) => f.db.select().from(schema.knocks)
    .where(and(eq(schema.knocks.officeId, officeId), eq(schema.knocks.knockerId, userId), eq(schema.knocks.status, "accepted"))).all().length;
  assert.equal(admitted("b", "office-a"), 1, "Sam may walk into Alex's Den");
  // Someone else's knock-first door is theirs to open.
  success(await f.dm.inviteToOffice("office-c", "b", "invite-6"));
  assert.equal(admitted("b", "office-c"), 0, "Alex cannot open Jo's door for Sam");
});

// Value: protects=a send key names one invite: reusing it for another room
// is refused, never replayed as success with the other room's admission;
// and a fresh invite renews a live admission, so a two-minute-old invite
// still lets them in; fails_when=a reused key silently admits someone to a
// knock-first office no message mentions, or a repeat invite inside the
// window leaves the first one's end in place (found in review);
// seam=real migrations in memory
test("an invite's key belongs to its room, and inviting again renews the way in", async (t) => {
  const f = fixture(t);
  f.db.insert(schema.offices).values([
    { id: "office-ws", workspaceId: "ws", name: "Team room" },
    { id: "office-a", workspaceId: "ws", name: "Alex", ownerId: "a", doorState: "ask" },
  ]).run();
  const admissions = () => f.db.select().from(schema.knocks)
    .where(and(eq(schema.knocks.officeId, "office-a"), eq(schema.knocks.knockerId, "b"), eq(schema.knocks.status, "accepted"))).all();

  success(await f.dm.inviteToOffice("office-ws", "b", "key-1"));
  assert.equal((await f.dm.inviteToOffice("office-a", "b", "key-1")).code, "CONFLICT", "the key is the shared room's invite");
  assert.deepEqual(admissions(), [], "and nobody was let into Alex's office");

  success(await f.dm.inviteToOffice("office-a", "b", "key-2"));
  const nineMinutesAgo = new Date(Date.now() - 9 * 60_000);
  f.db.update(schema.knocks).set({ respondedAt: nineMinutesAgo }).where(eq(schema.knocks.id, admissions()[0].id)).run();
  success(await f.dm.inviteToOffice("office-a", "b", "key-3"));
  assert.equal(admissions().length, 1, "still one admission");
  assert.ok(admissions()[0].respondedAt.getTime() > nineMinutesAgo.getTime() + 60_000, "renewed by the second invite");
  // And whatever its age: the in-call renewal's half-window throttle
  // does not apply to a fresh invite.
  const fourMinutesAgo = new Date(Date.now() - 4 * 60_000);
  f.db.update(schema.knocks).set({ respondedAt: fourMinutesAgo }).where(eq(schema.knocks.id, admissions()[0].id)).run();
  success(await f.dm.inviteToOffice("office-a", "b", "key-4"));
  assert.ok(admissions()[0].respondedAt.getTime() > fourMinutesAgo.getTime() + 60_000, "a young admission restarts too");
});

// Value: protects=a tenant who invites someone already knocking answers that
// knock: their waiting screen lets them in, the tenant's inbox clears, and
// there is one admission, not two answers that disagree; fails_when=the
// invite adds a new accepted row and leaves the knock pending (the knocker
// waits ten minutes and reads "No answer"); why_new=found by review;
// seam=real migrations in memory
test("a tenant's invite answers the invitee's waiting knock", async (t) => {
  const f = fixture(t);
  f.db.insert(schema.offices).values({ id: "office-a", workspaceId: "ws", name: "Alex", ownerId: "a", doorState: "ask" }).run();
  f.db.insert(schema.knocks).values({ id: "k1", officeId: "office-a", knockerId: "b", status: "pending", createdAt: new Date() }).run();
  success(await f.dm.inviteToOffice("office-a", "b", "invite-k"));
  const rows = f.db.select().from(schema.knocks).where(eq(schema.knocks.officeId, "office-a")).all();
  assert.deepEqual(rows.map((row) => [row.id, row.status]), [["k1", "accepted"]], "the knock itself is answered");
  assert.ok(rows[0].respondedAt, "and stamped, so the admission window starts now");
});

// Found in review.
// Value: protects=an invite into a room is a way into its call, so it admits nobody once the workspace's
// rooms are closed or the invitee's account is deactivated; fails_when=admitInvitee checks read (or bare
// membership) instead of call for either person; why_new=call access is new; seam=none; no_claim=whether
// the invite message itself may be sent while rooms are closed (chat writes are a later change)
// Extended by a coverage audit, now that chat writes follow closure.
// Value: protects=inviting someone into a room of a closed workspace answers ROOMS_CLOSED (the dialog shows
// it) and writes no message and no thread; fails_when=the invite's DM bypasses the chatWrite check or
// the refusal leaves an empty thread; why_new=the invite's own answer was never read; seam=none;
// no_claim=the dialog's rendering of the words (invite-member-to-room-dialog)
test("an invite admits nobody when the rooms are closed or the invitee is deactivated", async (t) => {
  const f = fixture(t);
  f.db.insert(schema.offices).values({ id: "office-a", workspaceId: "ws", name: "Alex", ownerId: "a", doorState: "ask" }).run();
  const knock = (id, knockerId) => f.db.insert(schema.knocks).values({ id, officeId: "office-a", knockerId, status: "pending", createdAt: new Date() }).run();
  const status = (id) => f.db.select().from(schema.knocks).where(eq(schema.knocks.id, id)).get().status;

  knock("k-closed", "b");
  f.db.update(schema.workspaces).set({ roomsClosedAt: new Date() }).where(eq(schema.workspaces.id, "ws")).run();
  assert.equal((await f.dm.inviteToOffice("office-a", "b", "invite-closed")).code, "ROOMS_CLOSED");
  assert.equal(status("k-closed"), "pending", "closed rooms: the knock is not answered");
  assert.deepEqual([f.db.select().from(schema.conversations).all().length, f.db.select().from(schema.messages).all().length], [0, 0],
    "and no invite message, nor an empty thread to hold one");

  f.db.update(schema.workspaces).set({ roomsClosedAt: null }).where(eq(schema.workspaces.id, "ws")).run();
  knock("k-gone", "c");
  f.db.update(schema.users).set({ status: "deactivated" }).where(eq(schema.users.id, "c")).run();
  await f.dm.inviteToOffice("office-a", "c", "invite-gone");
  assert.equal(status("k-gone"), "pending", "a deactivated invitee is not let in");

  success(await f.dm.inviteToOffice("office-a", "b", "invite-open"));
  assert.equal(status("k-closed"), "accepted", "and an open workspace still answers the knock");
});

// Added by a coverage audit.
// Value: protects=a closed workspace keeps its DM and room history and pictures readable but refuses typing,
// and a suspended one hides its chat entirely; fails_when=typing checks read instead of chatWrite, or a chat
// read checks call/chatWrite or ignores suspension; why_new=tests/access.test.mjs pins the rules, not which
// capability each chat action asks for; seam=none; no_claim=sending in a closed workspace (it still reads only);
// real migrations in memory, states set directly
// Extended by a coverage audit.
// Value: protects=a suspended workspace allows no deletes, neither your own DM or room message nor a
// moderator's; fails_when=deletes stop going through authorizedConversation/authorizedOffice (they no longer
// check chatWrite, which also refused suspension); why_new=no test deleted in a suspended workspace; seam=none;
// no_claim=none beyond protects
test("a closed workspace keeps its chat readable but refuses typing; a suspended one hides it", async (t) => {
  const f = fixture(t);
  f.db.insert(schema.offices).values([
    { id: "lounge", workspaceId: "ws", name: "Lounge" },
    { id: "den", workspaceId: "other", name: "Den" },
  ]).run();
  f.as("b");
  const dm = success(await f.dm.sendDirectMessage("a", "before closing", "k-closed-dm", [], "ws"));
  success(await f.office.sendOfficeMessage("lounge", "room before closing", "k-closed-room"));
  const roomMessage = f.db.select().from(schema.officeMessages).where(eq(schema.officeMessages.officeId, "lounge")).get();
  f.db.insert(schema.chatImages).values({ id: "room-img", uploaderId: "b", mime: "image/png", size: 10, width: 1, height: 1, officeMessageId: roomMessage.id }).run();
  const chatImages = loadSource("src/lib/chat-images.ts", { "@/lib/db/schema": schema });
  const typing = loadSource("src/actions/typing.ts", {
    "@/lib/db": { db: f.db },
    "@/lib/auth": { getCurrentUser: async () => f.db.select().from(schema.users).where(eq(schema.users.id, "b")).get() },
  });
  const workspace = (values) => f.db.update(schema.workspaces).set(values).where(eq(schema.workspaces.id, "ws")).run();

  workspace({ roomsClosedAt: new Date() });
  f.as("b");
  assert.equal(success(await f.dm.getMessages(dm.conversationId)).messages[0].content, "before closing", "DM history stays");
  assert.equal(success(await f.office.getOfficeMessages("lounge")).messages[0].content, "room before closing", "room history stays");
  assert.ok(chatImages.viewableChatImage(f.db, "b", "room-img"), "and its pictures");
  assert.equal(success(await f.dm.getConversationsWithUnread()).conversations.length, 1, "the thread still lists");
  assert.equal((await typing.reportTyping("dm", dm.conversationId, true)).code, "FORBIDDEN", "no typing in its DMs");
  assert.equal((await typing.reportTyping("office", "lounge", true)).code, "FORBIDDEN", "nor in its rooms");
  assert.equal((await typing.reportTyping("office", "den", true)).success, true, "an open workspace still takes typing");

  workspace({ suspendedAt: new Date(), suspendedReason: "test" });
  f.as("b");
  assert.equal((await f.dm.getMessages(dm.conversationId)).success, false, "suspended: DM history is hidden");
  assert.equal((await f.office.getOfficeMessages("lounge")).code, "FORBIDDEN", "and the room's");
  assert.equal(chatImages.viewableChatImage(f.db, "b", "room-img"), null, "and its pictures");
  assert.deepEqual(success(await f.dm.getConversationsWithUnread()).conversations, [], "and the thread leaves the list");
  assert.equal((await f.dm.deleteMessage(dm.conversationId, dm.id)).code, "FORBIDDEN", "suspended: not even your own DM comes out");
  assert.equal((await f.office.deleteOfficeMessage("lounge", roomMessage.id)).code, "FORBIDDEN", "nor your own room message");
  f.as("a");
  assert.equal((await f.office.deleteOfficeMessage("lounge", roomMessage.id)).code, "FORBIDDEN", "nor anyone's, by the owner who moderates");
  assert.deepEqual([f.db.select().from(schema.messages).get().deletedAt, f.db.select().from(schema.officeMessages).get().deletedAt],
    [null, null], "nothing was withdrawn");
});

// Added by a coverage audit.
// Value: protects=the typing feed shows typing only in your own DM threads and in rooms of workspaces you can read,
// never your own, and a suspended workspace's threads and rooms drop out; fails_when=getVisibleTyping drops the
// participant, workspace or suspension filter on either branch; why_new=only reportTyping was tested, never the feed;
// seam=none; no_claim=the client poll and TTL expiry (fresh in-memory typing store per test; states set directly)
test("the typing feed shows only your threads and your workspaces' rooms, never yourself", async (t) => {
  const f = fixture(t);
  f.db.insert(schema.offices).values([
    { id: "typing-team", workspaceId: "ws", name: "Team room" },
    { id: "typing-club", workspaceId: "other", name: "Club room" },
  ]).run();
  const dm = success(await f.dm.sendDirectMessage("b", "hello", "k-typing-feed", [], "ws"));
  let viewer = "b";
  const typing = loadSource("src/actions/typing.ts", {
    "@/lib/db": { db: f.db },
    "@/lib/typing": loadSource("src/lib/typing.ts"),
    "@/lib/auth": { getCurrentUser: async () => f.db.select().from(schema.users).where(eq(schema.users.id, viewer)).get() },
  });
  const feed = async (id) => { viewer = id; return success(await typing.getVisibleTyping()); };

  viewer = "b";
  success(await typing.reportTyping("dm", dm.conversationId, true));
  success(await typing.reportTyping("office", "typing-team", true));
  success(await typing.reportTyping("office", "typing-club", true));
  const sam = [{ id: "b", name: "Sam" }];

  assert.deepEqual(await feed("a"), { dm: { [dm.conversationId]: sam }, office: { "typing-team": sam, "typing-club": sam } });
  assert.deepEqual(await feed("b"), { dm: {}, office: {} }, "your own typing is never shown to you");
  assert.deepEqual(await feed("c"), { dm: {}, office: { "typing-team": sam } },
    "Jo is not in the thread and not in the club");

  f.db.update(schema.workspaces).set({ suspendedAt: new Date(), suspendedReason: "test" }).where(eq(schema.workspaces.id, "ws")).run();
  assert.deepEqual(await feed("a"), { dm: {}, office: { "typing-club": sam } },
    "a suspended workspace's thread and room drop out; the open club's room stays");
  assert.deepEqual(await feed("c"), { dm: {}, office: {} });
});

// Value: protects=once a workspace's rooms are closed nobody writes in its chat: room and DM sends,
// edits and deletes (a moderator's included) are refused with ROOMS_CLOSED and nothing is written, while
// history stays readable and an open workspace is unaffected; fails_when=a chat write checks read instead
// of chatWrite, or checks it outside its transaction; why_new=closing rooms is new; seam=none;
// no_claim=the client's wording of the refusal
// Extended by a coverage audit.
// Value: protects=a first message to someone you have no thread with yet, refused because the rooms are
// closed, leaves no empty conversation behind; fails_when=the chatWrite check in sendDirectMessage moves
// after findOrCreate (the refusal returns, never throws, so the new thread commits); why_new=the refusal
// above reused Sam's existing thread and counted messages only; seam=none; no_claim=none beyond protects
test("a closed workspace refuses new words and edits and keeps its history", async (t) => {
  const f = fixture(t);
  f.db.insert(schema.offices).values({ id: "lounge", workspaceId: "ws", name: "Lounge" }).run();
  const room = success(await f.office.sendOfficeMessage("lounge", "before", "k-room-1"));
  const dm = success(await f.dm.sendDirectMessage("b", "before", "k-dm-1", [], "ws"));
  f.db.update(schema.workspaces).set({ roomsClosedAt: new Date() }).where(eq(schema.workspaces.id, "ws")).run();
  const count = (table) => f.db.select().from(table).all().length;
  const before = [count(schema.officeMessages), count(schema.messages), count(schema.conversations)];

  const closed = (result) => { assert.equal(result.code, "ROOMS_CLOSED", JSON.stringify(result)); };
  closed(await f.office.sendOfficeMessage("lounge", "after", "k-room-2"));
  closed(await f.office.editOfficeMessage("lounge", room.id, "changed"));
  closed(await f.dm.sendMessage(dm.conversationId, "after", "k-dm-2"));
  closed(await f.dm.sendDirectMessage("b", "after", "k-dm-3", [], "ws"));
  closed(await f.dm.editMessage(dm.conversationId, dm.id, "changed"));
  // Deleting stays possible (see "a closed workspace still lets you withdraw your words…").
  // Alex and Jo have no thread yet: the refusal must not open one.
  closed(await f.dm.sendDirectMessage("c", "first words", "k-dm-4", [], "ws"));
  assert.deepEqual([count(schema.officeMessages), count(schema.messages), count(schema.conversations)], before,
    "nothing was written, not even an empty thread with Jo");
  assert.equal(success(await f.office.getOfficeMessages("lounge")).messages[0].content, "before", "room history stays");
  assert.equal(success(await f.dm.getMessages(dm.conversationId)).messages[0].content, "before", "DM history stays");

  success(await f.dm.sendDirectMessage("b", "elsewhere", "k-other", [], "other"));
});

// Value: protects=a direct-message thread from before workspaces takes new messages only while both
// people share a workspace that is neither suspended nor closed, never takes pictures, and still lets
// you withdraw your own message; fails_when=a pre-scoping thread answers to its participants alone;
// why_new=chat writes now follow workspace state; seam=none; no_claim=reading such threads (unchanged)
test("an old direct-message thread writes only while the two share an open workspace", async (t) => {
  const f = fixture(t);
  f.db.insert(schema.conversations).values({ id: "old", workspaceId: null, participant1Id: "a", participant2Id: "b" }).run();
  const sent = success(await f.dm.sendMessage("old", "hello", "k-old-1"));
  f.db.insert(schema.chatImages).values({ id: "pic", uploaderId: "a", mime: "image/png", size: 1, width: 1, height: 1 }).run();
  const picture = await f.dm.sendMessage("old", "", "k-old-pic", ["pic"]);
  assert.equal(picture.code, "INVALID_INPUT", "no new pictures in a thread with no workspace");

  // a and b share ws and other; close one, then suspend the other.
  const set = (id, values) => f.db.update(schema.workspaces).set(values).where(eq(schema.workspaces.id, id)).run();
  set("ws", { roomsClosedAt: new Date() });
  success(await f.dm.sendMessage("old", "still open elsewhere", "k-old-2"));
  set("other", { suspendedAt: new Date(), suspendedReason: "test" });
  const refused = await f.dm.sendMessage("old", "nowhere open", "k-old-3");
  assert.equal(refused.code, "ROOMS_CLOSED");
  assert.match(refused.error, /no longer share an open workspace/, "worded for a thread that has no workspace");
  assert.equal((await f.dm.editMessage("old", sent.id, "changed")).code, "ROOMS_CLOSED");
  success(await f.dm.deleteMessage("old", sent.id));
  assert.deepEqual(success(await f.dm.getMessages("old")).messages.map((m) => m.content), ["still open elsewhere"],
    "and it stays readable, without the withdrawn message");
});

// Value: protects=a send that committed before the rooms closed, retried by its key after a lost
// response, answers with the message it already wrote instead of a refusal, so the sender's draft clears
// and nothing is duplicated; fails_when=the chatWrite check runs before the replay lookup; why_new=chat
// writes now follow workspace state; seam=none; no_claim=the client's draft handling
test("a retried send that already landed answers with its message after the rooms close", async (t) => {
  const f = fixture(t);
  f.db.insert(schema.offices).values({ id: "lounge", workspaceId: "ws", name: "Lounge" }).run();
  const room = success(await f.office.sendOfficeMessage("lounge", "landed", "k-replay-room"));
  const dm = success(await f.dm.sendDirectMessage("b", "landed", "k-replay-dm", [], "ws"));
  f.db.update(schema.workspaces).set({ roomsClosedAt: new Date() }).where(eq(schema.workspaces.id, "ws")).run();

  assert.equal(success(await f.office.sendOfficeMessage("lounge", "landed", "k-replay-room")).id, room.id);
  assert.equal(success(await f.dm.sendDirectMessage("b", "landed", "k-replay-dm", [], "ws")).id, dm.id);
  assert.equal(success(await f.dm.sendMessage(dm.conversationId, "landed", "k-replay-dm")).id, dm.id);
  assert.equal((await f.dm.sendMessage(dm.conversationId, "new words", "k-new")).code, "ROOMS_CLOSED", "a new send is still refused");
  assert.equal(f.db.select().from(schema.messages).all().length, 1, "nothing was duplicated");
});

// Value: protects=after a workspace's rooms close, people can still take out what they wrote and whoever
// runs the workspace can still remove a room message (a pasted secret, abuse), and a retried delete
// agrees; while sends and edits stay refused; fails_when=deletes are gated on chatWrite; why_new=closed
// rooms refused all deletes; seam=none; no_claim=suspended workspaces (nothing is allowed there)
// Extended by a coverage audit.
// Value: protects=closing the rooms opens deletes to the sender and moderators only: a plain member still
// cannot remove someone else's room message; fails_when=the closed-rooms delete path skips the sender or
// canModerate check; why_new=message-edits.test.mjs checks this only in an open workspace; seam=none;
// no_claim=none beyond protects
test("a closed workspace still lets you withdraw your words and moderators remove a message", async (t) => {
  const f = fixture(t);
  f.db.insert(schema.offices).values({ id: "lounge", workspaceId: "ws", name: "Lounge" }).run();
  f.as("b");
  const theirs = success(await f.office.sendOfficeMessage("lounge", "a pasted secret", "k-fu-1"));
  const dm = success(await f.dm.sendDirectMessage("a", "mine", "k-fu-2", [], "ws"));
  f.as("a");
  const own = success(await f.office.sendOfficeMessage("lounge", "my words", "k-fu-3"));
  f.db.update(schema.workspaces).set({ roomsClosedAt: new Date() }).where(eq(schema.workspaces.id, "ws")).run();

  f.as("b");
  assert.equal((await f.office.deleteOfficeMessage("lounge", own.id)).code, "FORBIDDEN", "a plain member still cannot remove someone else's");
  assert.equal(f.db.select().from(schema.officeMessages).where(eq(schema.officeMessages.id, own.id)).get().deletedAt, null);
  f.as("a");
  success(await f.office.deleteOfficeMessage("lounge", own.id));
  success(await f.office.deleteOfficeMessage("lounge", theirs.id), "the owner moderates even with rooms closed");
  success(await f.office.deleteOfficeMessage("lounge", theirs.id), "and a retried delete agrees");
  f.as("b");
  success(await f.dm.deleteMessage(dm.conversationId, dm.id));
  success(await f.dm.deleteMessage(dm.conversationId, dm.id));
  assert.equal((await f.office.sendOfficeMessage("lounge", "still closed", "k-fu-4")).code, "ROOMS_CLOSED");
});

// Value: protects=opening a conversation in a workspace whose rooms are closed creates no new empty
// thread, while an existing thread still opens; fails_when=getOrCreateConversation inserts before
// checking chat writes; why_new=closing rooms is new; seam=none; no_claim=the UI that opens threads
// Extended by a coverage audit.
// Value: protects=the other participant also opens the existing thread once rooms are closed;
// fails_when=findThread matches only one participant order, so Sam is refused ROOMS_CLOSED; why_new=only
// Alex (first in order) opened it; seam=none; no_claim=none beyond protects
test("opening a new conversation in a closed workspace creates nothing", async (t) => {
  const f = fixture(t);
  const existing = success(await f.dm.sendDirectMessage("b", "hi", "k-open-1", [], "ws"));
  f.db.update(schema.workspaces).set({ roomsClosedAt: new Date() }).where(eq(schema.workspaces.id, "ws")).run();
  assert.equal(success(await f.dm.getOrCreateConversation("b", "ws")).id, existing.conversationId, "an existing thread opens");
  f.as("b");
  assert.equal(success(await f.dm.getOrCreateConversation("a", "ws")).id, existing.conversationId, "for either of the two");
  f.as("a");
  assert.equal((await f.dm.getOrCreateConversation("c", "ws")).code, "ROOMS_CLOSED");
  assert.equal(f.db.select().from(schema.conversations).all().length, 1, "no empty thread");
});

// Value: protects=typing in a thread from before workspaces follows the same rule as writing in it, so
// nobody shows as typing where they may not write; fails_when=typing in such a thread only checks that
// you are one of its two people; why_new=old threads now write only while an open workspace is shared;
// seam=none; no_claim=the client's typing display
// Extended by a coverage audit.
// Value: protects=typing in an old thread checks the other participant, so a deactivated colleague ends it
// while your own workspaces stay open; fails_when=the other person is picked wrong (yourself) or not
// checked; why_new=closing every workspace above refuses whoever is checked; seam=none;
// no_claim=sharesWritableWorkspace's own rules (tests/access.test.mjs)
test("typing in an old thread needs an open workspace in common", async (t) => {
  const f = fixture(t);
  f.db.insert(schema.conversations).values({ id: "old", workspaceId: null, participant1Id: "a", participant2Id: "b" }).run();
  const typing = loadSource("src/actions/typing.ts", {
    "@/lib/db": { db: f.db },
    "@/lib/auth": { getCurrentUser: async () => f.db.select().from(schema.users).where(eq(schema.users.id, "a")).get() },
  });
  assert.equal((await typing.reportTyping("dm", "old", true)).success, true);
  const sam = (status) => f.db.update(schema.users).set({ status }).where(eq(schema.users.id, "b")).run();
  sam("deactivated");
  assert.equal((await typing.reportTyping("dm", "old", true)).code, "FORBIDDEN", "Sam is deactivated; Alex's workspaces are open");
  sam("active");
  for (const id of ["ws", "other"]) f.db.update(schema.workspaces).set({ roomsClosedAt: new Date() }).where(eq(schema.workspaces.id, id)).run();
  assert.equal((await typing.reportTyping("dm", "old", true)).code, "FORBIDDEN");
  // From the other side of the thread too: Sam types, and Alex is the one who leaves.
  for (const id of ["ws", "other"]) f.db.update(schema.workspaces).set({ roomsClosedAt: null }).where(eq(schema.workspaces.id, id)).run();
  f.db.update(schema.users).set({ status: "active" }).where(eq(schema.users.id, "b")).run();
  const typingAsSam = loadSource("src/actions/typing.ts", {
    "@/lib/db": { db: f.db },
    "@/lib/auth": { getCurrentUser: async () => f.db.select().from(schema.users).where(eq(schema.users.id, "b")).get() },
  });
  assert.equal((await typingAsSam.reportTyping("dm", "old", true)).success, true);
  f.db.update(schema.users).set({ status: "deactivated" }).where(eq(schema.users.id, "a")).run();
  assert.equal((await typingAsSam.reportTyping("dm", "old", true)).code, "FORBIDDEN", "the other person is checked, whichever side types");
});
