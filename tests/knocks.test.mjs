import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import ts from "typescript";

const root = process.cwd();

// Exercise the source with Node's test runner, without adding a test framework.
function loadSource(relativePath, dependencies = {}) {
  const filename = path.join(root, relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  const requireDependency = (name) =>
    Object.hasOwn(dependencies, name) ? dependencies[name] : require(name);
  new Function("require", "module", "exports", outputText)(requireDependency, sourceModule, sourceModule.exports);
  return sourceModule.exports;
}

const schema = loadSource("src/lib/db/schema.ts");
const doors = loadSource("src/lib/doors.ts");
const knocksDb = loadSource("src/lib/db/knocks.ts", { "./schema": schema, "../doors": doors });
const tenancy = loadSource("src/lib/db/tenancy.ts", { "./schema": schema });

const teacher = { id: "teacher", email: "teacher@example.com", name: "Ms Rivera" };
const student = { id: "student", email: "student@example.com", name: "Jo" };
const colleague = { id: "colleague", email: "colleague@example.com", name: "Pat" };
const outsider = { id: "outsider", email: "outsider@example.com", name: "Otto" };

/** Teacher owns the workspace and a personal office; student and colleague are members. */
function knockDatabase(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-knocks-"));
  const previousMode = process.env.NODE_ENV;
  const previousPath = process.env.DATABASE_PATH;
  process.env.NODE_ENV = "development";
  process.env.DATABASE_PATH = path.join(directory, "test.db");
  // Development mode makes the db module apply migrations; restore it right away.
  const { db } = loadSource("src/lib/db/index.ts", { "./schema": schema });
  if (previousMode === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousMode;
  t.after(() => {
    db.$client.close();
    if (previousPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });

  db.insert(schema.users).values([teacher, student, colleague, outsider]).run();
  db.insert(schema.workspaces).values({ id: "ws", name: "Class", slug: "class", inviteCode: "c", ownerId: teacher.id }).run();
  db.insert(schema.workspaceMembers).values([
    { workspaceId: "ws", userId: teacher.id, role: "owner" },
    { workspaceId: "ws", userId: student.id, role: "user", tenancy: "visitor" },
    { workspaceId: "ws", userId: colleague.id, role: "user" },
  ]).run();
  db.insert(schema.offices).values({ id: "common", workspaceId: "ws", name: "Common Room" }).run();
  const office = db.transaction((tx) =>
    tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: teacher.id, name: teacher.name }));
  return { db, office };
}

function actionsAs(db, currentUser) {
  return loadSource("src/actions/knocks.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "@/lib/auth": { getCurrentUser: async () => currentUser },
    "@/lib/doors": doors,
    "@/lib/db/knocks": knocksDb,
  });
}

// The door action, for the tests where setting a door answers the knocks at it.
function doorActionsAs(db, currentUser) {
  return loadSource("src/actions/offices.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "@/lib/db/tenancy": tenancy,
    "@/lib/doors": doors,
    "@/lib/auth": { getCurrentUser: async () => currentUser },
    "@/lib/livekit/eviction": { askSessionsToMove: async () => ({ found: [], told: [], unchecked: [] }), closeRooms: async () => true, scheduleRoomClosures: () => {} },
    "next/cache": { revalidatePath: () => {} },
  });
}

const setDoor = (db, office, doorState) =>
  db.update(schema.offices).set({ doorState }).where(eq(schema.offices.id, office)).run();
const knockRows = (db) => db.select().from(schema.knocks).all();
// Stored timestamps have one-second resolution; push a column back past a window.
const backdate = (db, column, ms) =>
  db.$client.prepare(`UPDATE knocks SET ${column} = ${column} - ?`).run(Math.ceil(ms / 1000) + 1);

// Value: protects=knocking only happens where a door asks for it; everywhere else you simply
// walk in, and a closed door turns you away without recording anything; fails_when=a knock is
// recorded on an open door or a shared room, or a closed door accepts one; why_new=knocks are
// new; seam=decideEntry; no_claim=token enforcement, covered with the token route
test("you only knock where a door asks you to", async (t) => {
  const { db, office } = knockDatabase(t);
  const asStudent = actionsAs(db, student);

  // Open door, shared room, your own office: nothing to knock on.
  assert.deepEqual((await asStudent.knockOnOffice(office)).data, { state: "enter" });
  assert.deepEqual((await asStudent.knockOnOffice("common")).data, { state: "enter" });
  setDoor(db, office, "ask");
  assert.deepEqual((await actionsAs(db, teacher).knockOnOffice(office)).data, { state: "enter" });
  setDoor(db, office, "closed");
  const closed = await asStudent.knockOnOffice(office);
  assert.equal(closed.success, false);
  assert.match(closed.error, /closed/);
  assert.equal(knockRows(db).length, 0, "nothing is recorded where no knock was needed or allowed");

  // Not in the workspace: the office does not exist as far as they can tell.
  assert.equal((await actionsAs(db, outsider).knockOnOffice(office)).error, "Office not found");
  assert.equal((await actionsAs(db, null).knockOnOffice(office)).error, "Not authenticated");
});

// Value: protects=the whole ask-first exchange: a knock waits, knocking again does not stack
// a second one, only the tenant answers, an accepted knock lets the knocker in, and a declined
// one does not; fails_when=duplicate knocks pile up, someone other than the tenant answers, or
// an answer does not change what the knocker sees; why_new=knocks are new; seam=none
test("knock, wait, and be let in by the tenant and nobody else", async (t) => {
  const { db, office } = knockDatabase(t);
  setDoor(db, office, "ask");
  const asStudent = actionsAs(db, student);

  const first = await asStudent.knockOnOffice(office);
  assert.equal(first.data.state, "waiting");
  const again = await asStudent.knockOnOffice(office);
  assert.equal(again.data.knockId, first.data.knockId, "knocking again returns the same knock");
  assert.equal(knockRows(db).length, 1);
  assert.equal((await asStudent.getKnockStatus(first.data.knockId)).data.status, "waiting");

  // The tenant sees it at their door.
  const inbox = await actionsAs(db, teacher).getKnocksAtMyDoor();
  assert.deepEqual(inbox.data.map((k) => [k.knockerName, k.officeId]), [[student.name, office]]);

  // Nobody but the tenant can answer it, including other members.
  for (const other of [colleague, student]) {
    assert.equal((await actionsAs(db, other).answerKnock(first.data.knockId, true)).error, "Knock not found");
  }

  assert.equal((await actionsAs(db, teacher).answerKnock(first.data.knockId, true)).success, true);
  assert.equal((await asStudent.getKnockStatus(first.data.knockId)).data.status, "accepted");
  assert.deepEqual((await asStudent.knockOnOffice(office)).data, { state: "enter" }, "let in means walk in");
  // Answered once; it cannot be answered again.
  assert.match((await actionsAs(db, teacher).answerKnock(first.data.knockId, false)).error, /no longer waiting/);
  assert.equal((await actionsAs(db, teacher).getKnocksAtMyDoor()).data.length, 0);

  // A declined knock lets nobody in, and the knocker may try again later.
  const asColleague = actionsAs(db, colleague);
  const theirs = await asColleague.knockOnOffice(office);
  await actionsAs(db, teacher).answerKnock(theirs.data.knockId, false);
  assert.equal((await asColleague.getKnockStatus(theirs.data.knockId)).data.status, "declined");
  const retry = await asColleague.knockOnOffice(office);
  assert.equal(retry.data.state, "waiting");
  assert.notEqual(retry.data.knockId, theirs.data.knockId);
});

// Value: protects=ignoring a knock costs nothing: it lapses on its own, stops showing at the
// door, cannot be answered late, and does not stop a fresh knock; and being let in wears off;
// fails_when=a stale knock blocks the knocker forever, is answered an hour later, or an old
// admission lets someone in indefinitely; why_new=knocks are new; seam=KNOCK_TTL_MS and
// ADMISSION_WINDOW_MS, exercised by backdating rows
test("an ignored knock lapses, and being let in wears off", async (t) => {
  const { db, office } = knockDatabase(t);
  setDoor(db, office, "ask");
  const asStudent = actionsAs(db, student);

  const knock = await asStudent.knockOnOffice(office);
  backdate(db, "created_at", doors.KNOCK_TTL_MS);
  assert.equal((await asStudent.getKnockStatus(knock.data.knockId)).data.status, "lapsed");
  assert.equal((await actionsAs(db, teacher).getKnocksAtMyDoor()).data.length, 0);
  assert.match((await actionsAs(db, teacher).answerKnock(knock.data.knockId, true)).error, /no longer waiting/);
  const fresh = await asStudent.knockOnOffice(office);
  assert.notEqual(fresh.data.knockId, knock.data.knockId, "a lapsed knock does not block a new one");

  await actionsAs(db, teacher).answerKnock(fresh.data.knockId, true);
  assert.equal((await asStudent.knockOnOffice(office)).data.state, "enter");
  backdate(db, "responded_at", doors.ADMISSION_WINDOW_MS);
  assert.equal((await asStudent.knockOnOffice(office)).data.state, "waiting", "the admission wore off");
});

// Value: protects=a closed door means closed: it silences knocks already waiting and cannot be
// overridden by accepting one; fails_when=the tenant is shown knocks they closed the door on,
// or accepting one lets someone through a closed door; why_new=knocks are new; seam=none
test("closing the door silences knocks and cannot be accepted through", async (t) => {
  const { db, office } = knockDatabase(t);
  setDoor(db, office, "ask");
  const knock = await actionsAs(db, student).knockOnOffice(office);

  setDoor(db, office, "closed");
  assert.equal((await actionsAs(db, teacher).getKnocksAtMyDoor()).data.length, 0, "a closed door hides its knocks");
  const accepted = await actionsAs(db, teacher).answerKnock(knock.data.knockId, true);
  assert.equal(accepted.success, false);
  assert.match(accepted.error, /door is closed/);
  // Declining is always allowed.
  assert.equal((await actionsAs(db, teacher).answerKnock(knock.data.knockId, false)).success, true);
});

// Value: protects=a knock is the knocker's to take back, and knocking is rate limited so a
// consequence-free knock cannot become harassment; fails_when=someone else withdraws your
// knock, an answered knock is withdrawn, or knocks are unlimited; why_new=knocks are new;
// seam=KNOCKS_PER_WINDOW
test("only the knocker can withdraw, and knocking is rate limited", async (t) => {
  const { db, office } = knockDatabase(t);
  setDoor(db, office, "ask");
  const asStudent = actionsAs(db, student);

  const knock = await asStudent.knockOnOffice(office);
  assert.equal((await actionsAs(db, colleague).withdrawKnock(knock.data.knockId)).error, "Knock not found");
  assert.equal((await asStudent.withdrawKnock(knock.data.knockId)).success, true);
  assert.equal((await asStudent.getKnockStatus(knock.data.knockId)).data.status, "withdrawn");
  assert.equal((await asStudent.withdrawKnock(knock.data.knockId)).success, false, "already withdrawn");

  // Each knock-and-withdraw counts, so the limit cannot be dodged by withdrawing.
  for (let i = 1; i < doors.KNOCKS_PER_WINDOW; i++) {
    const next = await asStudent.knockOnOffice(office);
    assert.equal(next.data.state, "waiting", `knock ${i + 1}`);
    await asStudent.withdrawKnock(next.data.knockId);
  }
  const limited = await asStudent.knockOnOffice(office);
  assert.equal(limited.success, false);
  assert.match(limited.error, /knocked several times/);
  // The limit is per office and per person: a colleague can still knock.
  assert.equal((await actionsAs(db, colleague).knockOnOffice(office)).data.state, "waiting");
});

// Value: protects=being let in never spends your knocks: an accepted knock
// (a yes, or a tenant's invite, which records one) is not pestering, so it
// does not count towards the limit; fails_when=someone who knocked five
// times and was then invited cannot knock again after the invite lapses
// (found in review); why_new=invites record admissions; seam=a
// lapsed accepted row inserted as an invite would
test("an admission does not count towards the knock limit", async (t) => {
  const { db, office } = knockDatabase(t);
  setDoor(db, office, "ask");
  const asStudent = actionsAs(db, student);
  for (let i = 1; i < doors.KNOCKS_PER_WINDOW; i++) {
    const next = await asStudent.knockOnOffice(office);
    assert.equal(next.data.state, "waiting");
    await asStudent.withdrawKnock(next.data.knockId);
  }
  const lapsed = new Date(Date.now() - 20 * 60_000);
  db.insert(schema.knocks).values({ id: "invited", officeId: office, knockerId: student.id, status: "accepted", createdAt: lapsed, respondedAt: lapsed }).run();
  const after = await asStudent.knockOnOffice(office);
  assert.equal(after.success, true, after.error);
  assert.equal(after.data.state, "waiting", "the invite did not use up a knock");
});

// Value: protects=the token route's door check is wired to real admissions: an accepted knock
// opens an ask-first door for that one person and nobody else, and a closed door stays shut;
// fails_when=entryDecisionForRoom ignores admissions, lets everyone in after one acceptance, or
// misreads the room name; why_new=doors are new; seam=hasLiveAdmission; no_claim=the HTTP
// response shape, covered in tests/livekit.test.mjs
test("the token route's door check follows real knocks", async (t) => {
  const { db, office } = knockDatabase(t);
  const { entryDecisionForRoom } = loadSource("src/lib/livekit/access.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "@/lib/doors": doors,
    "@/lib/db/knocks": knocksDb,
    "./index": loadSource("src/lib/livekit/index.ts"),
  });
  const room = `office-${office}`;

  assert.deepEqual(entryDecisionForRoom(student.id, room), { allowed: true }, "open by default");
  assert.equal(entryDecisionForRoom(student.id, "office-common").allowed, true, "shared rooms have no door");
  assert.equal(entryDecisionForRoom(student.id, "office-missing"), null);
  assert.equal(entryDecisionForRoom(student.id, "not-an-office"), null);

  setDoor(db, office, "ask");
  assert.deepEqual(entryDecisionForRoom(student.id, room), { allowed: false, reason: "knock" });
  assert.deepEqual(entryDecisionForRoom(teacher.id, room), { allowed: true }, "the tenant always gets in");

  const knock = await actionsAs(db, student).knockOnOffice(office);
  await actionsAs(db, teacher).answerKnock(knock.data.knockId, true);
  assert.deepEqual(entryDecisionForRoom(student.id, room), { allowed: true });
  assert.deepEqual(entryDecisionForRoom(colleague.id, room), { allowed: false, reason: "knock" },
    "letting one person in does not open the door for everyone");

  setDoor(db, office, "closed");
  assert.deepEqual(entryDecisionForRoom(student.id, room), { allowed: false, reason: "closed" },
    "closing the door overrides having been let in");
});

// Value: protects=a knocker is never left waiting at a door that has since changed: opening it
// lets them in, closing it turns them away; fails_when=the knock status reads only the knock row,
// so a knocker waits out the full TTL beside an open door; why_new=found in review;
// seam=decideEntry; no_claim=the client poll (useKnock maps accepted/declined)
test("a door opened or shut while you wait answers your knock", async (t) => {
  const { db, office } = knockDatabase(t);
  setDoor(db, office, "ask");
  const opened = await actionsAs(db, student).knockOnOffice(office);
  setDoor(db, office, "open");
  assert.equal((await actionsAs(db, student).getKnockStatus(opened.data.knockId)).data.status, "accepted");

  setDoor(db, office, "ask");
  const shut = await actionsAs(db, colleague).knockOnOffice(office);
  setDoor(db, office, "closed");
  assert.equal((await actionsAs(db, colleague).getKnockStatus(shut.data.knockId)).data.status, "declined");

  // Still ask-first: still waiting.
  setDoor(db, office, "ask");
  const waiting = await actionsAs(db, colleague).knockOnOffice(office);
  assert.equal((await actionsAs(db, colleague).getKnockStatus(waiting.data.knockId)).data.status, "waiting");
});

// Value: protects=a knock says which workspace it is in, since a tenant has one office per
// workspace and every one is named after them; fails_when=the inbox cannot tell two of your
// doors apart; why_new=found in review; seam=none
test("a knock at your door names its workspace", async (t) => {
  const { db, office } = knockDatabase(t);
  setDoor(db, office, "ask");
  await actionsAs(db, student).knockOnOffice(office);
  const inbox = await actionsAs(db, teacher).getKnocksAtMyDoor();
  assert.deepEqual(inbox.data.map((k) => k.workspaceName), ["Class"]);
});

// Value: protects=a knock the door answered is settled, so flipping the door back to ask first
// does not bring it back to the tenant's inbox after the knocker stopped waiting; fails_when=the
// door-derived answer leaves the knock pending; why_new=found in review; seam=none
test("a knock the door answered stays answered when the door changes back", async (t) => {
  const { db, office } = knockDatabase(t);
  setDoor(db, office, "ask");
  const knock = await actionsAs(db, student).knockOnOffice(office);
  setDoor(db, office, "closed");
  assert.equal((await actionsAs(db, student).getKnockStatus(knock.data.knockId)).data.status, "declined");
  setDoor(db, office, "ask");
  assert.equal((await actionsAs(db, teacher).getKnocksAtMyDoor()).data.length, 0, "not revived");
  assert.equal((await actionsAs(db, student).getKnockStatus(knock.data.knockId)).data.status, "declined");
});

// Added by a coverage audit.
// Value: protects=a knock is seen only by the two people it concerns: the tenant's inbox lists only
// knocks on their own doors, oldest first, and only the knocker can poll its status (a stranger's poll
// neither reads nor settles it); fails_when=the inbox drops its owner filter so every tenant sees every
// knock, or getKnockStatus drops its knocker filter; why_new=existing inbox tests only read the one
// tenant who was knocked on, with a single knock; seam=none; no_claim=the client inbox rendering
test("a knock is private to the knocker and the tenant knocked on", async (t) => {
  const { db, office } = knockDatabase(t);
  const colleagueOffice = db.transaction((tx) =>
    tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: colleague.id, name: colleague.name }));
  setDoor(db, office, "ask");
  setDoor(db, colleagueOffice, "ask");

  const studentKnock = await actionsAs(db, student).knockOnOffice(office);
  // An earlier knock on the same door, from someone else.
  db.insert(schema.knocks)
    .values({ id: "earlier", officeId: office, knockerId: colleague.id, createdAt: new Date(Date.now() - 60_000) })
    .run();
  const onColleague = await actionsAs(db, student).knockOnOffice(colleagueOffice);

  const teacherInbox = (await actionsAs(db, teacher).getKnocksAtMyDoor()).data;
  assert.deepEqual(teacherInbox.map((k) => [k.knockId, k.officeId]),
    [["earlier", office], [studentKnock.data.knockId, office]], "only their own door, oldest first");
  const colleagueInbox = (await actionsAs(db, colleague).getKnocksAtMyDoor()).data;
  assert.deepEqual(colleagueInbox.map((k) => k.knockId), [onColleague.data.knockId]);
  assert.deepEqual((await actionsAs(db, outsider).getKnocksAtMyDoor()).data, []);

  // Only the knocker can see what became of their knock, even once the door has opened.
  setDoor(db, office, "open");
  for (const other of [teacher, colleague]) {
    assert.equal((await actionsAs(db, other).getKnockStatus(studentKnock.data.knockId)).error, "Knock not found");
  }
  const row = knockRows(db).find((k) => k.id === studentKnock.data.knockId);
  assert.equal(row.status, "pending", "a stranger's poll does not settle someone else's knock");
  assert.equal((await actionsAs(db, student).getKnockStatus(studentKnock.data.knockId)).data.status, "accepted");
});

// Value: protects=an admitted visitor seen in the call (poll or heartbeat) keeps
// their place on a reload or reconnect, because each sighting renews it; fails_when=the admission
// counts only from the accept, so a visitor admitted 15 minutes ago is bounced mid-meeting on a
// reload; why_new=a red-team review found the bounce; seam=renewAdmission; no_claim=the HTTP
// route wiring, covered in tests/livekit.test.mjs
test("being seen in the call renews an admission", async (t) => {
  const { db, office } = knockDatabase(t);
  const access = loadSource("src/lib/livekit/access.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "@/lib/doors": doors,
    "@/lib/db/knocks": knocksDb,
    "./index": loadSource("src/lib/livekit/index.ts"),
  });
  const room = `office-${office}`;
  setDoor(db, office, "ask");
  const knock = await actionsAs(db, student).knockOnOffice(office);
  await actionsAs(db, teacher).answerKnock(knock.data.knockId, true);

  // Nearly at the end of the window, they join again: the window restarts.
  backdate(db, "responded_at", doors.ADMISSION_WINDOW_MS - 60 * 1000);
  access.renewAdmission(student.id, room);
  backdate(db, "responded_at", 2 * 60 * 1000);
  assert.deepEqual(access.entryDecisionForRoom(student.id, room), { allowed: true });

  // Renewing never creates an admission for someone who was not let in.
  access.renewAdmission(colleague.id, room);
  assert.deepEqual(access.entryDecisionForRoom(colleague.id, room), { allowed: false, reason: "knock" });
});

// Value: protects=renewal only extends an admission that is live and is what lets the person in:
// a lapsed, pending or declined knock is never revived, a join through an open door renews
// nothing, and an early join does not rewrite the row; fails_when=the live-window or ask-door
// guard is dropped, so an old accepted knock is kept alive through an open door and later walks
// past ask first; why_new=found in a red-team review of the state machines; seam=renewAdmission
test("renewal keeps a live admission alive and revives nothing", async (t) => {
  const { db, office } = knockDatabase(t);
  const access = loadSource("src/lib/livekit/access.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "@/lib/doors": doors,
    "@/lib/db/knocks": knocksDb,
    "./index": loadSource("src/lib/livekit/index.ts"),
  });
  const room = `office-${office}`;
  const row = (id) => db.select().from(schema.knocks).where(eq(schema.knocks.id, id)).get();
  const put = (id, knockerId, status, respondedAgoMs) => {
    const now = Date.now();
    db.insert(schema.knocks).values({
      id, officeId: office, knockerId, status,
      createdAt: new Date(now - (respondedAgoMs ?? 0) - 1000),
      respondedAt: respondedAgoMs === null ? null : new Date(now - respondedAgoMs),
    }).run();
  };
  put("lapsed", student.id, "accepted", doors.ADMISSION_WINDOW_MS + 60 * 1000);
  put("pending", colleague.id, "pending", null);
  put("declined", outsider.id, "declined", 60 * 1000);
  // Live admissions for a non-owner: one early in its window, one past half.
  put("fresh", colleague.id, "accepted", 60 * 1000);
  put("aging", student.id, "accepted", doors.ADMISSION_WINDOW_MS - 2 * 60 * 1000);
  const ids = ["lapsed", "pending", "declined", "fresh", "aging"];
  const before = Object.fromEntries(ids.map((id) => [id, row(id)]));

  // Through an open door, nothing is renewed, not even an aging live admission.
  setDoor(db, office, "open");
  access.renewAdmission(student.id, room);
  access.renewAdmission(colleague.id, room);
  for (const id of ids) assert.deepEqual(row(id), before[id], `open door: ${id} untouched`);

  // Ask first: lapsed, pending and declined stay as they were, and an
  // admission early in its window is not rewritten on every join.
  setDoor(db, office, "ask");
  access.renewAdmission(colleague.id, room);
  access.renewAdmission(outsider.id, room);
  for (const id of ["lapsed", "pending", "declined", "fresh"]) {
    assert.deepEqual(row(id), before[id], `ask first: ${id} untouched`);
  }
  // Past half its window, a live admission is renewed; the lapsed one is not.
  access.renewAdmission(student.id, room);
  assert.ok(row("aging").respondedAt > before.aging.respondedAt, "the aging admission restarts");
  assert.deepEqual(row("lapsed"), before.lapsed);
});

// Value: protects=knock actions check their arguments: an answer must be a real boolean, so the
// string "false" never accepts a knock, and ids must be non-empty strings; fails_when=answerKnock
// treats any truthy value as yes, or a malformed id reaches the database; why_new=found in
// review (AGENTS.md asks server actions to validate with zod); seam=none
test("knock actions refuse malformed arguments", async (t) => {
  const { db, office } = knockDatabase(t);
  setDoor(db, office, "ask");
  const knock = await actionsAs(db, student).knockOnOffice(office);
  const asTeacher = actionsAs(db, teacher);

  for (const answer of ["false", "true", 0, 1, null, undefined]) {
    const result = await asTeacher.answerKnock(knock.data.knockId, answer);
    assert.equal(result.success, false, `answer ${JSON.stringify(answer)}`);
  }
  assert.equal(db.select().from(schema.knocks).get().status, "pending", "nothing was answered");

  for (const bad of ["", null, 42, { id: office }]) {
    assert.equal((await actionsAs(db, student).knockOnOffice(bad)).success, false);
    assert.equal((await actionsAs(db, student).withdrawKnock(bad)).success, false);
    assert.equal((await actionsAs(db, student).getKnockStatus(bad)).success, false);
    assert.equal((await asTeacher.answerKnock(bad, false)).success, false);
  }
  assert.equal((await asTeacher.answerKnock(knock.data.knockId, false)).success, true);
});

// Found in review.
// Value: protects=a knock is a way into a call, so it needs call access: a workspace whose rooms are
// closed, a suspended one and a deactivated knocker all get the not-found answer and record nothing;
// fails_when=knockOnOffice checks read (or bare membership) instead of call; why_new=call access is
// new; seam=none; no_claim=the token route
test("nobody knocks in a workspace whose rooms are closed or that is suspended", async (t) => {
  const { db, office } = knockDatabase(t);
  setDoor(db, office, "ask");
  const asStudent = actionsAs(db, student);
  const workspace = (values) => db.update(schema.workspaces).set(values).where(eq(schema.workspaces.id, "ws")).run();

  workspace({ roomsClosedAt: new Date() });
  assert.equal((await asStudent.knockOnOffice(office)).error, "Office not found");
  workspace({ roomsClosedAt: null, suspendedAt: new Date(), suspendedReason: "test" });
  assert.equal((await asStudent.knockOnOffice(office)).error, "Office not found");
  workspace({ suspendedAt: null, suspendedReason: null });
  db.update(schema.users).set({ status: "deactivated" }).where(eq(schema.users.id, student.id)).run();
  assert.equal((await asStudent.knockOnOffice(office)).error, "Office not found");
  assert.equal(knockRows(db).length, 0);

  db.update(schema.users).set({ status: "active" }).where(eq(schema.users.id, student.id)).run();
  assert.equal((await asStudent.knockOnOffice(office)).data.state, "waiting", "and an open workspace still takes the knock");
});

// Added by a coverage audit.
// Value: protects=once a workspace's rooms close a tenant can still turn a waiting knock away but not let
// it in, and is told why; once it is suspended the knock is gone to both sides; fails_when=answerKnock
// drops its call check or answers before it, or a knock action skips read; why_new=the status walk only
// sees success:false, not the reason or that the knock stays pending; also: closing rooms turns a waiting
// knocker away and opening the door then declines rather than admits; seam=none; no_claim=the UI copy
test("a closed workspace's knocks can be turned away but not let in; a suspended one hides them", async (t) => {
  const { db, office } = knockDatabase(t);
  setDoor(db, office, "ask");
  const asStudent = actionsAs(db, student);
  const asTeacher = actionsAs(db, teacher);
  const workspace = (values) => db.update(schema.workspaces).set(values).where(eq(schema.workspaces.id, "ws")).run();
  const first = (await asStudent.knockOnOffice(office)).data.knockId;

  workspace({ roomsClosedAt: new Date() });
  assert.deepEqual(await asTeacher.answerKnock(first, true), {
    success: false,
    error: "This workspace's rooms are closed, so nobody can be let in. Ask its owner.",
  });
  assert.equal(knockRows(db).find((k) => k.id === first).status, "pending", "the knock was not answered");
  assert.equal((await asTeacher.answerKnock(first, false)).success, true, "but it can be turned away");
  assert.equal((await asStudent.getKnockStatus(first)).data.status, "declined");

  // Nobody can let anyone in now, so the knocker is turned away when they
  // next ask, not left waiting out the knock's ten minutes...
  workspace({ roomsClosedAt: null });
  const waiting = (await asStudent.knockOnOffice(office)).data.knockId;
  workspace({ roomsClosedAt: new Date() });
  assert.equal((await asStudent.getKnockStatus(waiting)).data.status, "declined");

  // ...and opening the door turns everyone waiting away instead of letting them in.
  workspace({ roomsClosedAt: null });
  const atDoor = (await asStudent.knockOnOffice(office)).data.knockId;
  workspace({ roomsClosedAt: new Date() });
  assert.equal((await doorActionsAs(db, teacher).setDoorState(office, "open")).success, true, "the door is still the tenant's to set");
  assert.equal(knockRows(db).find((k) => k.id === atDoor).status, "declined");
  setDoor(db, office, "ask");

  workspace({ roomsClosedAt: null });
  const second = (await asStudent.knockOnOffice(office)).data.knockId;
  workspace({ suspendedAt: new Date(), suspendedReason: "test" });
  assert.equal((await asTeacher.answerKnock(second, false)).error, "Knock not found");
  assert.equal((await asStudent.getKnockStatus(second)).error, "Knock not found");
  assert.equal((await asStudent.withdrawKnock(second)).error, "Knock not found");
  assert.equal(knockRows(db).find((k) => k.id === second).status, "pending", "nothing was written");
});
