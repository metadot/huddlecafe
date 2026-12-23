import assert from "node:assert/strict";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { and, eq } from "drizzle-orm";
import ts from "typescript";

const root = process.cwd();

// Exercise the source with Node's test runner, without adding a test framework.
function loadSource(relativePath, dependencies = {}) {
  const filename = path.join(root, relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });
  const sourceModule = { exports: {} };
  const requireDependency = (name) =>
    Object.hasOwn(dependencies, name) ? dependencies[name] : name === "@/lib/office-name" ? loadSource("src/lib/office-name.ts") : name.startsWith("@/lib/room-extensions/") ? loadSource(`src/lib/room-extensions/${name.split("/").at(-1)}.ts`, dependencies) : (relativePath.includes("room-extensions/") && name.startsWith(".")) ? loadSource(path.relative(root,path.resolve(path.dirname(filename),name+".ts")), dependencies) : require(name);
  new Function("require", "module", "exports", outputText)(
    requireDependency,
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

const schema = loadSource("src/lib/db/schema.ts");
const tenancy = loadSource("src/lib/db/tenancy.ts", { "./schema": schema });
const owner = { id: "owner", email: "owner@example.com", name: "Olivia Owner" };
const admin = { id: "admin", email: "admin@example.com", name: "Ada Admin" };
const user = { id: "user", email: "user@example.com", name: "Uma User" };
const outsider = { id: "outsider", email: "outsider@example.com", name: "Otto" };

function workspaceDatabase(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-roles-"));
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

  db.insert(schema.users).values([owner, admin, user, outsider]).run();
  db.insert(schema.workspaces)
    .values({ id: "ws", name: "Design Team", slug: "design-team", inviteCode: "code123", ownerId: owner.id })
    .run();
  db.insert(schema.workspaceMembers)
    .values([
      { workspaceId: "ws", userId: owner.id, role: "owner" },
      { workspaceId: "ws", userId: admin.id, role: "admin" },
      { workspaceId: "ws", userId: user.id, role: "user" },
    ])
    .run();
  return db;
}

function workspaceActions(
  db,
  {
    user: currentUser = owner,
    disconnectFromWorkspaceRooms = async () => true,
    scheduleFollowUpDisconnects = () => {},
    closeRooms = async () => true,
    scheduleRoomClosures = () => {},
    scheduleWorkspaceCallEnforcement = () => {},
  } = {}
) {
  return loadSource("src/actions/workspaces.ts", {
    "@/lib/livekit/workspace-effects": { scheduleWorkspaceCallEnforcement },
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "@/lib/db/tenancy": tenancy,
    "@/lib/auth": { getCurrentUser: async () => currentUser },
    "@/lib/livekit/eviction": {
      disconnectFromWorkspaceRooms,
      scheduleFollowUpDisconnects,
      closeRooms,
      scheduleRoomClosures,
    },
    "next/cache": { revalidatePath: () => {} },
  });
}

function roles(db) {
  return Object.fromEntries(
    db
      .select()
      .from(schema.workspaceMembers)
      .all()
      .map((row) => [row.userId, row.role])
  );
}

function ownerId(db) {
  return db.select().from(schema.workspaces).all()[0].ownerId;
}

test("the owner can change a member's role", async (t) => {
  const db = workspaceDatabase(t);
  const { updateWorkspaceMemberRole } = workspaceActions(db);

  const result = await updateWorkspaceMemberRole("ws", user.id, "admin");
  assert.equal(result.success, true);
  assert.equal(roles(db)[user.id], "admin");
});

test("promoting a member to owner transfers ownership and demotes the old owner", async (t) => {
  const db = workspaceDatabase(t);
  const { updateWorkspaceMemberRole } = workspaceActions(db);

  const result = await updateWorkspaceMemberRole("ws", admin.id, "owner");
  assert.equal(result.success, true);

  const after = roles(db);
  assert.equal(ownerId(db), admin.id);
  assert.equal(after[admin.id], "owner");
  assert.equal(after[owner.id], "admin");
  assert.equal(Object.values(after).filter((role) => role === "owner").length, 1);
});

test("the owner cannot be demoted, so a workspace always has an owner", async (t) => {
  const db = workspaceDatabase(t);
  const { updateWorkspaceMemberRole } = workspaceActions(db);

  const result = await updateWorkspaceMemberRole("ws", owner.id, "admin");
  assert.equal(result.success, false);
  assert.match(result.error, /one owner/);
  assert.equal(roles(db)[owner.id], "owner");
});

// Value: protects=admins can make a user an admin, and nothing more with roles: they cannot
// demote an admin (themselves included), hand over ownership, or remove an admin, so the owner
// stays the one who unmakes admins; a visitor an admin promotes gets a room like any new tenant;
// fails_when=promotion stays owner-only, or opening it to admins also opens demotion, transfer or
// admin removal; why_new=admins were asked to be able to promote users; seam=none;
// no_claim=what admins can do elsewhere (below)
test("admins promote users to admin, and only the owner unmakes or removes admins", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.users).values([
    { id: "admin2", email: "a2@example.com", name: "Abe Admin" },
    { id: "guest", email: "guest@example.com", name: "Gus Guest" },
  ]).run();
  db.insert(schema.workspaceMembers).values([
    { workspaceId: "ws", userId: "admin2", role: "admin" },
    { workspaceId: "ws", userId: "guest", role: "user", tenancy: "visitor" },
  ]).run();
  const asAdmin = workspaceActions(db, { user: admin });

  assert.deepEqual(await asAdmin.updateWorkspaceMemberRole("ws", user.id, "admin"), {
    success: true,
    data: { role: "admin" },
  }, "an admin makes a user an admin");

  // A visitor runs the workspace from a room of their own, as the CHECK insists.
  assert.equal((await asAdmin.updateWorkspaceMemberRole("ws", "guest", "admin")).success, true);
  const guest = db.select().from(schema.workspaceMembers)
    .where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, "guest"))).get();
  assert.equal(guest.tenancy, "tenant");
  assert.equal(db.select().from(schema.offices)
    .where(and(eq(schema.offices.workspaceId, "ws"), eq(schema.offices.ownerId, "guest"))).all().length, 1);

  for (const [memberId, role] of [["admin2", "user"], [admin.id, "user"], [user.id, "user"], ["admin2", "owner"]]) {
    assert.deepEqual(await asAdmin.updateWorkspaceMemberRole("ws", memberId, role), {
      success: false,
      error: "Only the owner can demote an admin or transfer ownership",
    }, `${memberId} to ${role}`);
  }
  assert.deepEqual(await asAdmin.removeWorkspaceMember("ws", "admin2"), {
    success: false,
    error: "Only the owner can remove an admin",
  });
  assert.deepEqual(roles(db), { owner: "owner", admin: "admin", user: "admin", admin2: "admin", guest: "admin" });
  assert.equal(ownerId(db), owner.id);

  // The owner can do all of it.
  const asOwner = workspaceActions(db);
  assert.equal((await asOwner.updateWorkspaceMemberRole("ws", "admin2", "user")).success, true);
  assert.equal((await asOwner.removeWorkspaceMember("ws", admin.id)).success, true);
  assert.deepEqual(roles(db), { owner: "owner", user: "admin", admin2: "user", guest: "admin" });
});

// Extended by a coverage audit (twice).
// Value: protects=regular users and outsiders cannot change roles (not even make themselves admin)
// or remove members; fails_when=the owner-or-admin check on role changes, or removeWorkspaceMember's,
// is loosened or inverted; why_new=the user case only tried the owner's row, which the one-owner
// guard refuses anyway; seam=none; no_claim=what admins may do (tested above)
test("regular users and outsiders cannot change roles or remove members", async (t) => {
  const db = workspaceDatabase(t);
  const asUser = workspaceActions(db, { user });
  const asOutsider = workspaceActions(db, { user: outsider });

  // The one role change admins may make (user to admin) is not a user's to make,
  // least of all on themselves.
  assert.deepEqual(await asUser.updateWorkspaceMemberRole("ws", user.id, "admin"), {
    success: false,
    error: "Only the owner or an admin can change roles",
  });
  assert.equal((await asUser.updateWorkspaceMemberRole("ws", owner.id, "user")).success, false);
  assert.equal((await asOutsider.updateWorkspaceMemberRole("ws", user.id, "admin")).success, false);

  const userRemoves = await asUser.removeWorkspaceMember("ws", admin.id);
  assert.equal(userRemoves.success, false);
  assert.match(userRemoves.error, /Only owners and admins/);
  assert.equal((await asOutsider.removeWorkspaceMember("ws", user.id)).success, false);
  assert.deepEqual(roles(db), { owner: "owner", admin: "admin", user: "user" });
});

// Extended by a coverage audit.
// Value: protects=role changes reject unknown roles and non-members without writing and an unknown
// workspace is rejected at the membership check (before the workspace lookup); fails_when=the zod role
// check or the member lookup is dropped (SQLite does not enforce the enum); why_new=only valid roles on
// existing members were tested and the unknown-workspace result was asserted as merely unsuccessful;
// seam=none; no_claim=none beyond protects
test("role changes reject unknown roles and non-members, and a same-role change is a no-op", async (t) => {
  const db = workspaceDatabase(t);
  const { updateWorkspaceMemberRole } = workspaceActions(db);

  const invalid = await updateWorkspaceMemberRole("ws", user.id, "superadmin");
  assert.deepEqual(invalid, { success: false, error: "Invalid role" });

  const notMember = await updateWorkspaceMemberRole("ws", outsider.id, "admin");
  assert.deepEqual(notMember, { success: false, error: "Member not found" });

  const missingWorkspace = await updateWorkspaceMemberRole("nope", user.id, "admin");
  assert.deepEqual(missingWorkspace, {
    success: false,
    error: "Only the owner or an admin can change roles",
  });

  const same = await updateWorkspaceMemberRole("ws", user.id, "user");
  assert.deepEqual(same, { success: true, data: { role: "user" } });

  assert.deepEqual(roles(db), { owner: "owner", admin: "admin", user: "user" });
  assert.equal(ownerId(db), owner.id);
});

// Added by a coverage audit.
// Value: protects=setting the owner to their existing role is a successful no-op; fails_when=the
// same-role branch is removed so the owner falls into the "There must always be one owner" guard;
// why_new=the existing no-op case used a non-owner member, which never reaches that guard; seam=none;
// no_claim=none beyond protects
test("a same-role change for the owner is a no-op", async (t) => {
  const db = workspaceDatabase(t);
  const { updateWorkspaceMemberRole } = workspaceActions(db);

  const same = await updateWorkspaceMemberRole("ws", owner.id, "owner");
  assert.deepEqual(same, { success: true, data: { role: "owner" } });

  assert.deepEqual(roles(db), { owner: "owner", admin: "admin", user: "user" });
  assert.equal(ownerId(db), owner.id);
});

// Added by a coverage audit.
// Value: protects=a failing database write returns the generic error and leaves no partial change;
// fails_when=the try/catch around db.transaction is dropped or its error message changes; why_new=no
// test forced the write to fail, so the catch paths were never executed; seam=none; no_claim=rollback
// of a real partially-written transaction (the injected failure throws before any write happens)
test("a failing database write reports a generic error and changes nothing", async (t) => {
  const realDb = workspaceDatabase(t);
  t.mock.method(console, "error", () => {});
  const failingDb = new Proxy(realDb, {
    get(target, property) {
      if (property === "transaction") {
        return () => {
          throw new Error("disk I/O error");
        };
      }
      const value = target[property];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const roleChange = await workspaceActions(failingDb).updateWorkspaceMemberRole(
    "ws",
    admin.id,
    "owner"
  );
  assert.deepEqual(roleChange, { success: false, error: "Failed to update member role" });

  const removal = await workspaceActions(failingDb).removeWorkspaceMember("ws", user.id);
  assert.deepEqual(removal, { success: false, error: "Failed to remove member" });

  assert.deepEqual(roles(realDb), { owner: "owner", admin: "admin", user: "user" });
  assert.equal(ownerId(realDb), owner.id);
});

// Added by a coverage audit.
// Value: protects=getWorkspace/getMyWorkspaces report the caller's role, which gates the users page and
// settings link; fails_when=role is omitted or not updated after a transfer; why_new=role reporting was
// untested; seam=none; no_claim=page rendering (actions only)
test("workspace lookups report each caller's role and follow an ownership transfer", async (t) => {
  const db = workspaceDatabase(t);

  const asAdmin = await workspaceActions(db, { user: admin }).getWorkspace("ws");
  assert.equal(asAdmin.success, true);
  assert.equal(asAdmin.data.role, "admin");
  assert.equal(asAdmin.data.isOwner, false);

  const asUser = await workspaceActions(db, { user }).getWorkspace("ws");
  assert.equal(asUser.data.role, "user");
  assert.equal(asUser.data.isOwner, false);

  assert.equal((await workspaceActions(db, { user: outsider }).getWorkspace("ws")).success, false);

  const transfer = await workspaceActions(db).updateWorkspaceMemberRole("ws", admin.id, "owner");
  assert.equal(transfer.success, true);

  const newOwner = await workspaceActions(db, { user: admin }).getWorkspace("ws");
  assert.equal(newOwner.data.role, "owner");
  assert.equal(newOwner.data.isOwner, true);

  const [previousOwner] = await workspaceActions(db).getMyWorkspaces();
  assert.equal(previousOwner.id, "ws");
  assert.equal(previousOwner.role, "admin");
  assert.equal(previousOwner.isOwner, false);
  assert.equal(previousOwner.memberCount, 3);
});

// Added by a coverage audit.
// Value: protects=joining by invite creates a "user" membership; fails_when=the insert goes back to the
// legacy "member" role, which the role UI and admin checks don't know; why_new=joinWorkspaceByInvite was
// untested; seam=none; no_claim=the /join page flow (action only)
test("joining by invite adds the newcomer as a user, once", async (t) => {
  const db = workspaceDatabase(t);
  const { joinWorkspaceByInvite } = workspaceActions(db, { user: outsider });

  assert.deepEqual(await joinWorkspaceByInvite("wrong"), {
    success: false,
    error: "Invalid invite code",
  });

  assert.deepEqual(await joinWorkspaceByInvite("code123"), { success: true, data: { id: "ws", slug: "design-team", joined: true, destination: "/workspace/design-team" } });
  assert.deepEqual(await joinWorkspaceByInvite("code123"), { success: true, data: { id: "ws", slug: "design-team", joined: false, destination: "/workspace/design-team" } });

  const memberships = db.select().from(schema.workspaceMembers).all();
  assert.equal(memberships.filter((row) => row.userId === outsider.id).length, 1);
  assert.equal(roles(db)[outsider.id], "user");
});

// Added after review.
// Value: protects=removing someone who is not a member reports "Member not found"; fails_when=the
// removal silently succeeds on a stale list; why_new=only real members were removed in tests;
// seam=none; no_claim=none beyond protects
test("removing a non-member reports that they were not found", async (t) => {
  const db = workspaceDatabase(t);
  const { removeWorkspaceMember } = workspaceActions(db);

  assert.deepEqual(await removeWorkspaceMember("ws", outsider.id), {
    success: false,
    error: "Member not found",
  });
  assert.deepEqual(roles(db), { owner: "owner", admin: "admin", user: "user" });
});

test("admins can remove users but never the owner", async (t) => {
  const db = workspaceDatabase(t);
  const { removeWorkspaceMember } = workspaceActions(db, { user: admin });

  const removeOwner = await removeWorkspaceMember("ws", owner.id);
  assert.equal(removeOwner.success, false);
  assert.match(removeOwner.error, /owner/);

  const removeUser = await removeWorkspaceMember("ws", user.id);
  assert.equal(removeUser.success, true);
  assert.equal(roles(db)[user.id], undefined);
});

test("overlapping ownership transfers still leave exactly one owner", async (t) => {
  const db = workspaceDatabase(t);
  const { updateWorkspaceMemberRole } = workspaceActions(db);

  const results = await Promise.all([
    updateWorkspaceMemberRole("ws", admin.id, "owner"),
    updateWorkspaceMemberRole("ws", user.id, "owner"),
  ]);
  assert.deepEqual(
    results.map((result) => result.success),
    [true, false]
  );

  const after = roles(db);
  assert.equal(ownerId(db), admin.id);
  assert.equal(Object.values(after).filter((role) => role === "owner").length, 1);
  assert.equal(after[admin.id], "owner");
});

test("a member removed mid-transfer is never made owner", async (t) => {
  const db = workspaceDatabase(t);
  const asOwner = workspaceActions(db);
  const asAdmin = workspaceActions(db, { user: admin });

  const [transfer, removal] = await Promise.all([
    asOwner.updateWorkspaceMemberRole("ws", user.id, "owner"),
    asAdmin.removeWorkspaceMember("ws", user.id),
  ]);

  // Whichever runs second must see the first one's result.
  assert.notEqual(transfer.success, removal.success);
  const owners = Object.entries(roles(db)).filter(([, role]) => role === "owner");
  assert.equal(owners.length, 1);
  assert.equal(owners[0][0], ownerId(db));
});

// Extended by a coverage audit.
// Value: protects=the rebuilt workspace_members table keeps the "user" column default for inserts that
// omit role; fails_when=0002 recreates the table without DEFAULT 'user', so new memberships land NULL and
// violate NOT NULL; why_new=the original only checked migrated rows, not a fresh insert; seam=none;
// no_claim=none beyond protects
test("migration 0002 turns legacy members into users and keeps their memberships", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-roles-upgrade-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  // A copy of the migrations folder that stops before 0002.
  const legacyMigrations = path.join(directory, "drizzle-legacy");
  cpSync(path.join(root, "drizzle"), legacyMigrations, { recursive: true });
  const journalPath = path.join(legacyMigrations, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  journal.entries = journal.entries.filter((entry) => entry.idx < 2);
  writeFileSync(journalPath, JSON.stringify(journal));

  const sqlite = new Database(path.join(directory, "upgrade.db"));
  t.after(() => sqlite.close());
  const db = drizzle(sqlite);
  migrate(db, { migrationsFolder: legacyMigrations });

  sqlite.exec(`
    INSERT INTO users (id, email, name, created_at) VALUES
      ('owner', 'owner@example.com', 'Olivia', 1),
      ('member', 'member@example.com', 'Max', 2);
    INSERT INTO workspaces (id, name, invite_code, owner_id, created_at)
      VALUES ('ws', 'Design Team', 'code123', 'owner', 3);
    INSERT INTO workspace_members (workspace_id, user_id, role, joined_at) VALUES
      ('ws', 'owner', 'owner', 1111),
      ('ws', 'member', 'member', 2222);
  `);

  // Upgrade the way every install does (src/lib/db/migrate.ts and the
  // production entrypoint): drizzle's own migrator keeps foreign keys on, so a
  // later table rebuild's DROP TABLE would cascade-delete these rows.
  applyMigrations(sqlite, path.join(root, "drizzle"));

  const memberships = sqlite
    .prepare(
      "SELECT workspace_id, user_id, role, joined_at FROM workspace_members ORDER BY user_id"
    )
    .all();
  assert.deepEqual(memberships, [
    { workspace_id: "ws", user_id: "member", role: "user", joined_at: 2222 },
    { workspace_id: "ws", user_id: "owner", role: "owner", joined_at: 1111 },
  ]);
  assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);

  // The rebuilt table keeps its primary key and cascading foreign keys.
  assert.throws(() =>
    sqlite
      .prepare(
        "INSERT INTO workspace_members (workspace_id, user_id, joined_at) VALUES ('ws', 'member', 3)"
      )
      .run()
  );
  sqlite.prepare("DELETE FROM users WHERE id = 'member'").run();
  assert.equal(
    sqlite.prepare("SELECT count(*) AS n FROM workspace_members").get().n,
    1
  );
  assert.equal(
    sqlite.prepare("SELECT role FROM workspace_members WHERE user_id = 'owner'").get().role,
    "owner"
  );

  // A fresh membership that omits role must fall back to the column default.
  sqlite.exec(`
    INSERT INTO users (id, email, name, created_at) VALUES ('newbie', 'newbie@example.com', 'New', 4);
    INSERT INTO workspace_members (workspace_id, user_id, joined_at) VALUES ('ws', 'newbie', 3333);
  `);
  assert.equal(
    sqlite.prepare("SELECT role FROM workspace_members WHERE user_id = 'newbie'").get().role,
    "user"
  );
});

// Added after review.
// Value: protects=workspaces.ownerId alone decides who the owner is, so a stale "owner" member row grants
// nothing; fails_when=role checks trust the member row again; why_new=rows and ownerId always agreed in
// other tests; seam=none; no_claim=how such a row could arise (seeded directly)
test("a stale owner row counts as admin and cannot transfer ownership", async (t) => {
  const db = workspaceDatabase(t);
  db.update(schema.workspaceMembers)
    .set({ role: "owner" })
    .where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, admin.id)))
    .run();
  const asAdmin = workspaceActions(db, { user: admin });

  const grab = await asAdmin.updateWorkspaceMemberRole("ws", user.id, "owner");
  assert.deepEqual(grab, { success: false, error: "Only the owner can demote an admin or transfer ownership" });
  assert.equal(ownerId(db), owner.id);

  assert.equal((await asAdmin.getWorkspace("ws")).data.role, "admin");
  const listed = await asAdmin.getWorkspaceMembers("ws");
  assert.equal(listed.find((member) => member.id === admin.id).role, "admin");
});

// Added after review.
// Value: protects=the real owner keeps owner rights even if their member row says otherwise; fails_when=
// role checks read the member row instead of ownerId; why_new=no test desynced the owner's row; seam=none;
// no_claim=how such a row could arise (seeded directly)
test("the owner keeps owner rights when their member row disagrees", async (t) => {
  const db = workspaceDatabase(t);
  db.update(schema.workspaceMembers)
    .set({ role: "admin" })
    .where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, owner.id)))
    .run();
  const asOwner = workspaceActions(db);

  assert.equal((await asOwner.removeWorkspaceMember("ws", owner.id)).success, false);
  const listed = await asOwner.getWorkspaceMembers("ws");
  assert.equal(listed.find((member) => member.id === owner.id).role, "owner");

  const transfer = await asOwner.updateWorkspaceMemberRole("ws", admin.id, "owner");
  assert.equal(transfer.success, true);
  assert.equal(ownerId(db), admin.id);
});

// Added after review.
// Value: protects=only members of an office's workspace may join its LiveKit room; fails_when=the room
// check is dropped or matches the wrong workspace; why_new=token issuance never checked membership;
// seam=none; no_claim=the HTTP routes (see tests/livekit.test.mjs)
test("only workspace members can access an office's LiveKit room", (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "lobby", workspaceId: "ws", name: "Lobby" }).run();
  const { canAccessRoom } = loadSource("src/lib/livekit/access.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
  });

  assert.equal(canAccessRoom(user.id, "office-lobby"), true);
  assert.equal(canAccessRoom(outsider.id, "office-lobby"), false);
  assert.equal(canAccessRoom(user.id, "office-missing"), false);
  assert.equal(canAccessRoom(user.id, "lobby"), false);

  db.delete(schema.workspaceMembers)
    .where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, user.id)))
    .run();
  assert.equal(canAccessRoom(user.id, "office-lobby"), false, "removed members lose access");
});

// Added after review.
// Value: protects=removing a member also ends their live LiveKit sessions in the workspace; fails_when=
// removal stops calling the disconnect, or calls it for refused removals; why_new=removal only deleted
// the row; seam=none; no_claim=LiveKit itself (disconnect is faked here)
test("removing a member disconnects them from the workspace's rooms", async (t) => {
  const db = workspaceDatabase(t);
  const calls = [];
  const disconnectFromWorkspaceRooms = async (...args) => {
    calls.push(args);
    return true;
  };
  const asAdmin = workspaceActions(db, { user: admin, disconnectFromWorkspaceRooms });

  assert.equal((await asAdmin.removeWorkspaceMember("ws", owner.id)).success, false);
  assert.deepEqual(calls, [], "refused removals disconnect nobody");

  assert.deepEqual(await asAdmin.removeWorkspaceMember("ws", user.id), {
    success: true,
    data: { disconnected: true },
  });
  assert.deepEqual(calls, [[user.id, "ws"]]);
});

// Added after review.
// Value: protects=the caller learns when a removed member could not be disconnected; fails_when=the
// eviction result is ignored again; why_new=failures were log-only; seam=none; no_claim=the UI notice
test("a failed disconnect is reported to the caller and keeps the removal", async (t) => {
  const db = workspaceDatabase(t);
  const asOwner = workspaceActions(db, { disconnectFromWorkspaceRooms: async () => false });

  assert.deepEqual(await asOwner.removeWorkspaceMember("ws", user.id), {
    success: true,
    data: { disconnected: false },
  });
  assert.equal(roles(db)[user.id], undefined);
});

// Added after review.
// Value: protects=the disconnect targets every office room of that workspace only, and tolerates rooms
// the user is not in; fails_when=wrong rooms or identity, or a not-found aborts the rest; why_new=new
// function; seam=none; no_claim=a real LiveKit server (RoomServiceClient is faked)
test("disconnecting from a workspace's rooms covers each office and skips absent sessions", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.workspaces).values({ id: "other", name: "Other", slug: "other", inviteCode: "other1", ownerId: owner.id }).run();
  db.insert(schema.offices)
    .values([
      { id: "lobby", workspaceId: "ws", name: "Lobby" },
      { id: "focus", workspaceId: "ws", name: "Focus" },
      { id: "elsewhere", workspaceId: "other", name: "Elsewhere" },
    ])
    .run();
  // The user has just been removed, as before a real disconnect.
  db.delete(schema.workspaceMembers)
    .where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, user.id)))
    .run();
  t.mock.method(console, "error", () => {});

  // Who is in each room, including a pre-upgrade `userId:sessionId` identity
  // and a different user whose ID merely starts the same way.
  const inRoom = {
    "office-lobby": [user.id, `${user.id}:old-session`, `${user.id}x`, admin.id],
    "office-elsewhere": [user.id],
  };
  const removed = [];
  const attempted = [];
  const loadEviction = (failRoom) =>
    loadSource("src/lib/livekit/eviction.ts", {
      "@/lib/db": { db },
      "@/lib/db/schema": schema,
      "./index": loadSource("src/lib/livekit/index.ts"),
      "./server": {
        getLiveKitServerConfig: () => ({ host: "http://lk", apiKey: "k", apiSecret: "s" }),
      },
      "livekit-server-sdk": {
        RoomServiceClient: class {
          async listParticipants(room) {
            if (room === failRoom) throw Object.assign(new Error("unavailable"), { status: 503 });
            // Some LiveKit versions answer not_found for a room nobody has opened.
            if (!inRoom[room]) {
              throw Object.assign(new Error("room not found"), { status: 404, code: "not_found" });
            }
            return inRoom[room].map((identity) => ({ identity }));
          }
          async removeParticipant(room, identity) {
            attempted.push([room, identity]);
            if (identity === `${user.id}:old-session`) {
              // Left on its own between listing and removal.
              throw Object.assign(new Error("participant not found"), { status: 404, code: "not_found" });
            }
            removed.push([room, identity]);
          }
        },
      },
    });

  assert.equal(await loadEviction().disconnectFromWorkspaceRooms(user.id, "ws"), true);
  assert.deepEqual(
    attempted,
    [
      ["office-lobby", user.id],
      ["office-lobby", `${user.id}:old-session`],
    ],
    "both identity forms, only for this user, only in this workspace"
  );
  assert.deepEqual(removed, [["office-lobby", user.id]]);

  removed.length = 0;
  assert.equal(await loadEviction("office-lobby").disconnectFromWorkspaceRooms(user.id, "ws"), false);

  // A transient failure is retried once.
  removed.length = 0;
  let failuresLeft = 1;
  const flaky = loadSource("src/lib/livekit/eviction.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "./index": loadSource("src/lib/livekit/index.ts"),
    "./server": {
      getLiveKitServerConfig: () => ({ host: "http://lk", apiKey: "k", apiSecret: "s" }),
    },
    "livekit-server-sdk": {
      RoomServiceClient: class {
        async listParticipants(room) {
          if (room === "office-lobby" && failuresLeft-- > 0) {
            throw Object.assign(new Error("unavailable"), { status: 503 });
          }
          return room === "office-lobby" ? [{ identity: user.id }] : [];
        }
        async removeParticipant(room, identity) { removed.push([room, identity]); }
      },
    },
  });
  assert.equal(await flaky.disconnectFromWorkspaceRooms(user.id, "ws"), true);
  assert.deepEqual(removed, [["office-lobby", user.id]]);
});

// Added after review.
// Value: protects=a room's member list is resolved once per room and only for office rooms; fails_when=
// polling checks the wrong workspace or non-office rooms; why_new=new lookup; seam=none; no_claim=routes
test("a room's member IDs come from its office's workspace", (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.users).values({ id: "stranger", email: "s@example.com", name: "S" }).run();
  db.insert(schema.workspaces).values({ id: "other", name: "Other", slug: "other", inviteCode: "other1", ownerId: "stranger" }).run();
  db.insert(schema.workspaceMembers).values({ workspaceId: "other", userId: "stranger", role: "owner" }).run();
  db.insert(schema.offices)
    .values([
      { id: "lobby", workspaceId: "ws", name: "Lobby" },
      { id: "focus", workspaceId: "ws", name: "Focus" },
      { id: "elsewhere", workspaceId: "other", name: "Elsewhere" },
    ])
    .run();
  const { memberIdsForRooms } = loadSource("src/lib/livekit/access.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
  });

  const members = memberIdsForRooms(["office-lobby", "office-focus", "office-elsewhere", "office-missing", "lobby"]);
  const ws = [admin.id, owner.id, user.id].sort();
  assert.deepEqual([...members.get("office-lobby").callers].sort(), ws);
  assert.deepEqual([...members.get("office-lobby").readers].sort(), ws);
  assert.deepEqual([...members.get("office-focus").callers].sort(), ws);
  assert.deepEqual([...members.get("office-elsewhere").callers], ["stranger"]);
  assert.equal(members.get("office-missing"), null);
  assert.equal(members.get("lobby"), null);
  assert.equal(memberIdsForRooms([]).size, 0);
});

// Added after review.
// Value: protects=a legacy "member" row (e.g. written by the previous image after a rollback) reads as
// "user"; fails_when=unknown roles leak to the UI and role checks; why_new=0002 converts rows only once;
// seam=none; no_claim=how the row got there (seeded directly)
test("a leftover legacy member role reads as user", async (t) => {
  const db = workspaceDatabase(t);
  db.$client.prepare("UPDATE workspace_members SET role = 'member' WHERE user_id = ?").run(user.id);
  const asOwner = workspaceActions(db);
  const listed = await asOwner.getWorkspaceMembers("ws");
  assert.equal(listed.find((member) => member.id === user.id).role, "user");
  assert.equal((await workspaceActions(db, { user }).getWorkspace("ws")).data.role, "user");
});

const inviteCode = (db) => db.select().from(schema.workspaces).all()[0].inviteCode;

// Added after review.
// Value: protects=a removed member can't rejoin with the invite code they already have; fails_when=
// removal leaves the code unchanged; why_new=the code was never rotated; seam=none; no_claim=the
// /join page itself
test("removing a member rotates the invite code so they can't rejoin with it", async (t) => {
  const db = workspaceDatabase(t);
  const before = inviteCode(db);
  assert.equal((await workspaceActions(db, { user: admin }).removeWorkspaceMember("ws", user.id)).success, true);

  const after = inviteCode(db);
  assert.notEqual(after, before);
  const rejoin = await workspaceActions(db, { user }).joinWorkspaceByInvite(before);
  assert.deepEqual(rejoin, { success: false, error: "Invalid invite code" });
  assert.equal(roles(db)[user.id], undefined);
});

// Added after review.
// Value: protects=admins can rotate the invite code (they can remove members) while regular users
// can't; fails_when=regeneration stays owner-only or opens to everyone; why_new=owner-only before;
// seam=none; no_claim=the settings UI
test("admins can regenerate the invite code and regular users can't", async (t) => {
  const db = workspaceDatabase(t);
  const before = inviteCode(db);
  const byUser = await workspaceActions(db, { user }).regenerateInviteCode("ws");
  assert.equal(byUser.success, false);
  assert.equal(inviteCode(db), before);

  const byAdmin = await workspaceActions(db, { user: admin }).regenerateInviteCode("ws");
  assert.equal(byAdmin.success, true);
  assert.equal(inviteCode(db), byAdmin.data.inviteCode);
  assert.notEqual(inviteCode(db), before);
});

// Added after review.
// Value: protects=removal schedules follow-up disconnects for that member and workspace; fails_when=the
// follow-ups are dropped, leaving a failed or raced eviction to client polling; why_new=new; seam=none;
// no_claim=timer behavior (see the eviction test)
test("removing a member schedules follow-up disconnects", async (t) => {
  const db = workspaceDatabase(t);
  const scheduled = [];
  const asOwner = workspaceActions(db, {
    scheduleFollowUpDisconnects: (...args) => scheduled.push(args),
  });
  await asOwner.removeWorkspaceMember("ws", owner.id);
  assert.deepEqual(scheduled, [], "refused removals schedule nothing");
  await asOwner.removeWorkspaceMember("ws", user.id);
  assert.deepEqual(scheduled, [[user.id, "ws"]]);
});

// Added after review.
// Value: protects=follow-up disconnects run after their delays and skip anyone re-added meanwhile;
// fails_when=follow-ups never fire or kick a member who rejoined; why_new=new; seam=none; no_claim=
// LiveKit (disconnect is observed through the faked client)
test("follow-up disconnects run later and skip members who were re-added", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "lobby", workspaceId: "ws", name: "Lobby" }).run();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const listed = [];
  const eviction = loadSource("src/lib/livekit/eviction.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "./index": loadSource("src/lib/livekit/index.ts"),
    "./server": {
      getLiveKitServerConfig: () => ({ host: "http://lk", apiKey: "k", apiSecret: "s" }),
    },
    "livekit-server-sdk": {
      RoomServiceClient: class {
        async listParticipants(room) { listed.push(room); return []; }
        async removeParticipant() {}
      },
    },
  });

  // outsider is not a member: both follow-ups run.
  eviction.scheduleFollowUpDisconnects(outsider.id, "ws", [10, 60]);
  t.mock.timers.tick(10);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(listed, ["office-lobby"]);

  // user is still a member (as if re-added): the follow-up does nothing.
  listed.length = 0;
  eviction.scheduleFollowUpDisconnects(user.id, "ws", [5]);
  t.mock.timers.tick(5);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(listed, []);

  t.mock.timers.tick(50);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(listed, ["office-lobby"], "the second follow-up for outsider ran");
});

// Value: protects=repeating a removal or a deactivation leaves one set of follow-up disconnects for that user and
// workspace, timed from the latest call, instead of adding another set each time; fails_when=a repeat stacks timers,
// cancels another user's follow-ups, or leaves nothing after the latest call; why_new=deactivating again (a retry,
// another tab) scheduled another set each time; seam=none; no_claim=LiveKit (faked)
test("scheduling follow-ups again for the same user and workspace restarts them instead of adding more", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.users).values({ id: "stranger", email: "stranger@example.com", name: "Sam" }).run();
  db.insert(schema.offices).values({ id: "lobby", workspaceId: "ws", name: "Lobby" }).run();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let listed = 0;
  const eviction = loadSource("src/lib/livekit/eviction.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "./index": loadSource("src/lib/livekit/index.ts"),
    "./server": {
      getLiveKitServerConfig: () => ({ host: "http://lk", apiKey: "k", apiSecret: "s" }),
    },
    "livekit-server-sdk": {
      RoomServiceClient: class {
        async listParticipants() { listed++; return []; }
        async removeParticipant() {}
      },
    },
  });
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };

  eviction.scheduleFollowUpDisconnects(outsider.id, "ws", [10, 60]);
  await tick(5);
  // Again for outsider (a second deactivation), and once for someone else.
  eviction.scheduleFollowUpDisconnects(outsider.id, "ws", [10, 60]);
  eviction.scheduleFollowUpDisconnects("stranger", "ws", [10, 60]);
  await tick(5);
  assert.equal(listed, 0, "the first set was replaced, not kept beside the second");
  await tick(5);
  assert.equal(listed, 2, "10 ms after the latest call: one follow-up each");
  await tick(100);
  assert.equal(listed, 4, "one set each, not two for outsider");

  // Once a set has run out, the next call schedules a fresh one.
  eviction.scheduleFollowUpDisconnects(outsider.id, "ws", [10]);
  await tick(10);
  assert.equal(listed, 5);
});

// Added after review.
// Value: protects=a join that read the old invite code can't re-add a member removed in the meantime;
// fails_when=invite lookup and membership insert are separate steps; why_new=removal rotates the
// code, but join wasn't atomic; seam=none; no_claim=none beyond protects
test("a join racing a removal can't bring the removed member back", async (t) => {
  const db = workspaceDatabase(t);
  const oldCode = inviteCode(db);
  const [joined, removed] = await Promise.all([
    workspaceActions(db, { user }).joinWorkspaceByInvite(oldCode),
    workspaceActions(db).removeWorkspaceMember("ws", user.id),
  ]);
  assert.equal(removed.success, true);
  assert.equal(roles(db)[user.id], undefined, "still removed");
  assert.notEqual(joined.success && joined.data?.id === "ws" && roles(db)[user.id], "user");
});

// Added after review.
// Value: protects=an admin removed while regenerating the invite code can't end up holding a fresh code;
// fails_when=authorization and the update are separate steps; why_new=regeneration opened to admins;
// seam=none; no_claim=none beyond protects
test("a regenerate racing the admin's removal fails", async (t) => {
  const db = workspaceDatabase(t);
  // The removal starts first; the regenerate must see it.
  const [removed, regenerated] = await Promise.all([
    workspaceActions(db).removeWorkspaceMember("ws", admin.id),
    workspaceActions(db, { user: admin }).regenerateInviteCode("ws"),
  ]);
  assert.equal(removed.success, true);
  assert.equal(regenerated.success, false);
});

// Added after review.
// Value: protects=owner-only changes check the current owner atomically, so a transfer in flight can't
// let the previous owner delete or rename the workspace, or change its offices; fails_when=the owner
// check and the write are separate steps; why_new=ownership can now move; seam=none; no_claim=none
test("owner-only changes racing an ownership transfer use the new owner", async (t) => {
  const db = workspaceDatabase(t);
  const asOwner = workspaceActions(db);
  // Each transfer starts first; the old owner's change must see it.
  const [transferred, deleted] = await Promise.all([
    asOwner.updateWorkspaceMemberRole("ws", admin.id, "owner"),
    asOwner.deleteWorkspace("ws"),
  ]);
  assert.equal(transferred.success, true);
  assert.equal(deleted.success, false, "the old owner can no longer delete it");
  assert.equal(db.select().from(schema.workspaces).all().length, 1);

  // The old owner is now an admin; demoted to user mid-change, they can't
  // rename the workspace or create a room.
  const rename = new FormData();
  rename.set("name", "Taken over");
  const asNewOwner = workspaceActions(db, { user: admin });
  const [demoted, renamed] = await Promise.all([
    asNewOwner.updateWorkspaceMemberRole("ws", owner.id, "user"),
    asOwner.updateWorkspace("ws", rename),
  ]);
  assert.equal(demoted.success, true);
  assert.equal(renamed.success, false);

  assert.equal((await asNewOwner.updateWorkspaceMemberRole("ws", user.id, "admin")).success, true);
  const office = new FormData();
  office.set("name", "Late room");
  office.set("workspaceId", "ws");
  const [unmade, created] = await Promise.all([
    asNewOwner.updateWorkspaceMemberRole("ws", user.id, "user"),
    officeActionsFor(db, user).createOffice(office),
  ]);
  assert.equal(unmade.success, true);
  assert.equal(created.success, false);
  assert.equal(db.select().from(schema.offices).all().length, 0);
});

// Added after review.
// Value: protects=a follow-up disconnect that hits a database error fails quietly instead of crashing
// the server; fails_when=the membership query runs outside the error handling; why_new=timer callbacks
// had no try/catch; seam=none; no_claim=none beyond protects
test("a follow-up disconnect survives a database error", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(console, "error", () => {});
  const brokenDb = {
    select() {
      throw new Error("SQLITE_BUSY");
    },
  };
  const eviction = loadSource("src/lib/livekit/eviction.ts", {
    "@/lib/db": { db: brokenDb },
    "@/lib/db/schema": schema,
    "./index": loadSource("src/lib/livekit/index.ts"),
    "./server": { getLiveKitServerConfig: () => null },
    "livekit-server-sdk": { RoomServiceClient: class {} },
  });
  eviction.scheduleFollowUpDisconnects(user.id, "ws", [5]);
  assert.doesNotThrow(() => t.mock.timers.tick(5));
});

// Added after review.
// Value: protects=a member who rejoins while the disconnect is listing a room keeps their session;
// fails_when=membership is only checked before listing; why_new=eviction never re-read membership;
// seam=none; no_claim=LiveKit (faked)
test("a disconnect skips someone who rejoined while it was listing", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "lobby", workspaceId: "ws", name: "Lobby" }).run();
  const removedIdentities = [];
  const eviction = loadSource("src/lib/livekit/eviction.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "./index": loadSource("src/lib/livekit/index.ts"),
    "./server": {
      getLiveKitServerConfig: () => ({ host: "http://lk", apiKey: "k", apiSecret: "s" }),
    },
    "livekit-server-sdk": {
      RoomServiceClient: class {
        async listParticipants() {
          // outsider joins the workspace while LiveKit answers
          db.insert(schema.workspaceMembers)
            .values({ workspaceId: "ws", userId: outsider.id, role: "user" })
            .onConflictDoNothing()
            .run();
          return [{ identity: outsider.id }];
        }
        async removeParticipant(_room, identity) { removedIdentities.push(identity); }
      },
    },
  });
  assert.equal(await eviction.disconnectFromWorkspaceRooms(outsider.id, "ws"), true);
  assert.deepEqual(removedIdentities, []);
});

// Added after review.
// Value: protects=regenerating the invite code doesn't reveal whether a workspace ID exists;
// fails_when=a missing workspace gets its own error; why_new=other owner-only actions already merged
// the cases; seam=none; no_claim=none beyond protects
test("regenerating a missing workspace's code looks like any refusal", async (t) => {
  const db = workspaceDatabase(t);
  assert.deepEqual(await workspaceActions(db, { user: outsider }).regenerateInviteCode("nope"), {
    success: false,
    error: "Only owners and admins can regenerate the invite code",
  });
});

function officeActionsFor(
  db,
  currentUser,
  { closeRooms = async () => true, scheduleRoomClosures = () => {}, askSessionsToMove = async () => [], radioOnAir = () => false } = {}
) {
  const actions = loadSource("src/actions/offices.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "@/lib/db/tenancy": tenancy,
    "@/lib/doors": loadSource("src/lib/doors.ts"),
    "@/lib/place-words": loadSource("src/lib/place-words.ts"),
    "@/lib/auth": { getCurrentUser: async () => currentUser },
    "@/lib/livekit": loadSource("src/lib/livekit/index.ts"),
    "@/lib/livekit/eviction": { closeRooms, scheduleRoomClosures, askSessionsToMove },
    "@/lib/room-radio/store": { radioOnAir },
    "next/cache": { revalidatePath: () => {} },
  });
  // Legacy behavior tests supply a fresh editor baseline. Concurrency/malformed-baseline
  // contracts are exercised independently in room-extensions.test.mjs.
  return { ...actions, updateOffice: async (id, patch) => {
    const room = typeof id === 'string' ? db.select().from(schema.offices).where(eq(schema.offices.id,id)).get() : null;
    const fields = ['name','description','placeWord'].filter(key => patch[key] !== undefined);
    const data = fields.length ? { ...patch, baselines: Object.fromEntries(fields.map(key=>[key,{value:room?.[key]??null,revision:room?.[`${key}Revision`]??0}])) } : patch;
    return actions.updateOffice(id,data);
  } };
}

// Added with office settings (name + description).
// Value: protects=office names are held to 4-29 characters, descriptions to 500, an empty update is
// refused, and a blank description clears the field; fails_when=the bounds are dropped or the wrong
// field is validated; why_new=offices gained an editable description; seam=none; no_claim=none
test("office settings enforce name 4-29 and description limits", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "lobby", workspaceId: "ws", name: "Lobby" }).run();
  const offices = officeActionsFor(db, owner);

  assert.equal(
    (await offices.updateOffice("lobby", { name: "No" })).error,
    "Name must be at least 4 characters"
  );
  assert.equal(
    (await offices.updateOffice("lobby", { name: "x".repeat(30) })).error,
    "Name must be 29 characters or less"
  );
  assert.equal(
    (await offices.updateOffice("lobby", { description: "x".repeat(501) })).error,
    "Description must be 500 characters or less"
  );
  assert.equal((await offices.updateOffice("lobby", {})).error, "Nothing to update");

  assert.equal((await offices.updateOffice("lobby", { description: "How to use this room" })).success, true);
  const saved = db.select().from(schema.offices).where(eq(schema.offices.id, "lobby")).get();
  assert.equal(saved.description, "How to use this room");

  // A blank description clears the field.
  assert.equal((await offices.updateOffice("lobby", { description: "   " })).success, true);
  const cleared = db.select().from(schema.offices).where(eq(schema.offices.id, "lobby")).get();
  assert.equal(cleared.description, null);
});

// Added with deleted offices.
// Value: protects=deleting an office ends any call still in its room; fails_when=the delete leaves the
// LiveKit room running (token refresh keeps sessions alive); why_new=deletes never touched LiveKit;
// seam=none; no_claim=LiveKit (closeRooms is faked here)
function addSavedChat(db, officeId) {
  db.insert(schema.conversations).values({ id: "saved-dm", participant1Id: admin.id, participant2Id: owner.id }).run();
  db.insert(schema.messages).values({ id: "saved-dm-message", conversationId: "saved-dm", senderId: owner.id, content: "Private history" }).run();
  db.insert(schema.officeMessages).values({ id: "saved-office-message", officeId, senderId: owner.id, content: "Office history" }).run();
  db.insert(schema.officeMessageReads).values({ userId: user.id, messageId: "saved-office-message" }).run();
  db.insert(schema.messageSendKeys).values([
    { senderId: owner.id, clientSendId: "dm-key", dmMessageId: "saved-dm-message" },
    { senderId: owner.id, clientSendId: "office-key", officeMessageId: "saved-office-message" },
  ]).run();
}

// Also protects saved-office cascades while retaining unrelated global DMs.
test("deleting an office closes its room", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "lobby", workspaceId: "ws", name: "Lobby" }).run();
  addSavedChat(db, "lobby");
  const closed = [];
  const closeRooms = async (rooms) => {
    closed.push(rooms);
    return true;
  };

  const refused = await officeActionsFor(db, user, { closeRooms }).deleteOffice("lobby");
  assert.equal(refused.success, false);
  assert.deepEqual(closed, [], "a refused delete closes nothing");
  assert.equal(db.select().from(schema.officeMessages).all().length, 1);

  assert.equal((await officeActionsFor(db, owner, { closeRooms }).deleteOffice("lobby")).success, true);
  assert.deepEqual(closed, [["office-lobby"]]);
  assert.equal(db.select().from(schema.offices).all().length, 0);
  assert.equal(db.select().from(schema.officeMessages).all().length, 0);
  assert.equal(db.select().from(schema.officeMessageReads).all().length, 0);
  assert.equal(db.select().from(schema.messages).get().content, "Private history");
  assert.equal(db.select().from(schema.messageSendKeys).all().length, 1);
});

// Added with deleted offices.
// Value: protects=deleting a workspace ends calls in all of its offices; fails_when=the office list is
// read after the cascade delete (empty) or rooms are left open; why_new=deletes never touched LiveKit;
// seam=none; no_claim=LiveKit (closeRooms is faked here)
test("deleting a workspace durably schedules all of its office rooms", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices)
    .values([
      { id: "lobby", workspaceId: "ws", name: "Lobby" },
      { id: "focus", workspaceId: "ws", name: "Focus" },
    ])
    .run();
  addSavedChat(db, "lobby");
  const closed = [];
  const closeRooms = async (rooms) => {
    closed.push([...rooms].sort());
    return true;
  };
  assert.equal((await workspaceActions(db, { user: admin, closeRooms }).deleteWorkspace("ws")).success, false);
  assert.deepEqual(closed, []);
  const jobs = [];
  assert.equal((await workspaceActions(db, { closeRooms, scheduleWorkspaceCallEnforcement: id => jobs.push(id) }).deleteWorkspace("ws")).success, true);
  assert.deepEqual(jobs, ["ws"]);
  assert.deepEqual(db.select().from(schema.pendingDeletedWorkspaceRooms).all().map(r => r.officeId).sort(), ["focus", "lobby"]);
  assert.deepEqual(closed, [], "workspace revocation preserves unknown provider identities");
  assert.equal(db.select().from(schema.officeMessages).all().length, 0);
  assert.equal(db.select().from(schema.officeMessageReads).all().length, 0);
  assert.equal(db.select().from(schema.messages).get().content, "Private history");
  assert.equal(db.select().from(schema.messageSendKeys).all().length, 1);
});

// Added with deleted offices.
// Value: protects=closing rooms deletes each LiveKit room, treats an already-gone room as done, and
// reports real failures; fails_when=a 404 counts as failure or errors are swallowed; why_new=new;
// seam=none; no_claim=a real LiveKit server (client faked)
test("closing rooms deletes each one and tolerates rooms that are already gone", async (t) => {
  const db = workspaceDatabase(t);
  t.mock.method(console, "error", () => {});
  const deleted = [];
  const eviction = (fail) =>
    loadSource("src/lib/livekit/eviction.ts", {
      "@/lib/db": { db },
      "@/lib/db/schema": schema,
      "./index": loadSource("src/lib/livekit/index.ts"),
      "./server": {
        getLiveKitServerConfig: () => ({ host: "http://lk", apiKey: "k", apiSecret: "s" }),
      },
      "livekit-server-sdk": {
        RoomServiceClient: class {
          async deleteRoom(room) {
            if (room === "office-gone") {
              throw Object.assign(new Error("room not found"), { status: 404, code: "not_found" });
            }
            if (room === fail) throw Object.assign(new Error("unavailable"), { status: 503 });
            deleted.push(room);
          }
        },
      },
    });
  assert.equal(await eviction().closeRooms(["office-a", "office-gone"]), true);
  assert.deepEqual(deleted, ["office-a"]);
  assert.equal(await eviction("office-b").closeRooms(["office-b"]), false);
  assert.equal(await eviction().closeRooms([]), true);
});

// Added by a coverage audit.
// Value: protects=whichever order a regenerate and the admin's removal run in, the removed admin never
// holds the current invite code; fails_when=regenerate checks then writes in separate steps;
// why_new=the other race test only covers removal-first; seam=none; no_claim=none beyond protects
test("a regenerate started before the admin's removal still leaves them without the code", async (t) => {
  const db = workspaceDatabase(t);
  const [regenerated, removed] = await Promise.all([
    workspaceActions(db, { user: admin }).regenerateInviteCode("ws"),
    workspaceActions(db).removeWorkspaceMember("ws", admin.id),
  ]);
  assert.equal(removed.success, true);
  if (regenerated.success) {
    assert.notEqual(inviteCode(db), regenerated.data.inviteCode, "the removal rotated it afterwards");
  }
});

// Added by a coverage audit; opened to admins later.
// Value: protects=admins run the workspace alongside the owner: they rename it, change its access
// mode and URL, and edit, create and delete rooms, while members can do none of it and
// only the owner deletes the workspace; fails_when=a check refuses admins or lets members through;
// why_new="owners and admins can do the same stuff except that owner can create admins"; seam=none;
// no_claim=role changes (owner-only, tested above)
test("admins run the workspace like the owner, members don't, and only the owner deletes it", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices)
    .values([
      { id: "lobby", workspaceId: "ws", name: "Lobby", sortOrder: 0 },
      { id: "focus", workspaceId: "ws", name: "Focus", sortOrder: 1 },
    ])
    .run();
  const asAdmin = workspaceActions(db, { user: admin });
  const asUser = workspaceActions(db, { user });
  const form = (fields) => {
    const data = new FormData();
    for (const [key, value] of Object.entries(fields)) data.set(key, value);
    return data;
  };
  const workspaceRow = () => db.select().from(schema.workspaces).all()[0];

  assert.deepEqual(await asUser.updateWorkspace("ws", form({ name: "Nope" })), {
    success: false,
    error: "Only owners and admins can update the workspace",
  });
  assert.deepEqual(await asUser.updateDefaultTenancy("ws", "visitor"), {
    success: false,
    error: "Only owners and admins can update access settings",
  });
  assert.equal((await asUser.updateWorkspaceSlug("ws", form({ slug: "nope" }))).success, false);
  assert.equal(workspaceRow().name, "Design Team");

  assert.equal((await asAdmin.updateWorkspace("ws", form({ name: "Renamed" }))).success, true);
  assert.equal((await asAdmin.updateDefaultTenancy("ws", "visitor")).success, true);
  assert.equal((await asAdmin.updateWorkspaceSlug("ws", form({ slug: "renamed" }))).success, true);
  assert.deepEqual(
    [workspaceRow().name, workspaceRow().accessMode, workspaceRow().slug],
    ["Renamed", "invite_only", "renamed"]
  );

  const officesAsAdmin = officeActionsFor(db, admin);
  const officesAsUser = officeActionsFor(db, user);
  assert.equal((await officesAsUser.updateOffice("lobby", { name: "Mine now" })).success, false);
  assert.equal((await officesAsUser.createOffice(form({ name: "Side room", workspaceId: "ws" }))).success, false);
  assert.equal((await officesAsUser.deleteOffice("focus")).success, false);

  assert.equal((await officesAsAdmin.updateOffice("lobby", { name: "Front Desk" })).success, true);
  const made = await officesAsAdmin.createOffice(form({ name: "Side room", workspaceId: "ws" }));
  assert.equal(made.success, true, made.error);
  assert.equal((await officesAsAdmin.deleteOffice("focus")).success, true);
  assert.deepEqual(
    db.select().from(schema.offices).all().map((office) => office.name).sort(),
    ["Front Desk", "Side room"]
  );

  assert.deepEqual(await asAdmin.deleteWorkspace("ws"), {
    success: false,
    error: "Only the owner can delete the workspace",
  });
  assert.equal(db.select().from(schema.workspaces).all().length, 1);
});

// Added by a coverage audit.
// Value: protects=whichever order an old owner's delete and a transfer run in, the workspace is never
// both transferred and deleted by the old owner; fails_when=delete checks ownership and deletes in
// separate steps; why_new=the other race test only covers transfer-first; seam=none; no_claim=none
test("a delete started before an ownership transfer never deletes the new owner's workspace", async (t) => {
  const db = workspaceDatabase(t);
  const asOwner = workspaceActions(db);
  const [deleted, transferred] = await Promise.all([
    asOwner.deleteWorkspace("ws"),
    asOwner.updateWorkspaceMemberRole("ws", admin.id, "owner"),
  ]);
  assert.equal(deleted.success && transferred.success, false);
});

// Added by a coverage audit.
// Value: protects=a disconnect that throws keeps the removal and reports disconnected:false;
// fails_when=the catch around the disconnect is dropped and the action says it failed after deleting;
// why_new=only a false result was tested; seam=none; no_claim=LiveKit (faked)
test("a disconnect that throws keeps the removal", async (t) => {
  const db = workspaceDatabase(t);
  t.mock.method(console, "error", () => {});
  const asOwner = workspaceActions(db, {
    disconnectFromWorkspaceRooms: async () => {
      throw new Error("LiveKit down");
    },
  });
  assert.deepEqual(await asOwner.removeWorkspaceMember("ws", user.id), {
    success: true,
    data: { disconnected: false },
  });
  assert.equal(roles(db)[user.id], undefined);
});

// Value: protects=no server action hands every signed-in account the invite codes and owner ids of
// all public workspaces; fails_when=the unused browse action comes back (an exported server action is
// callable from any browser, whether or not a page uses it); why_new=found in review; seam=none;
// no_claim=joining a public workspace by its invite link
test("there is no action that lists every public workspace", async (t) => {
  const db = workspaceDatabase(t);
  db.update(schema.workspaces).set({ accessMode: "public" }).run();
  const actions = workspaceActions(db, { user: outsider });
  assert.equal(actions.getPublicWorkspaces, undefined);
  for (const [name, action] of Object.entries(actions)) {
    if (typeof action !== "function" || action.length > 0) continue;
    const answer = JSON.stringify(await action().catch(() => null)) ?? "";
    assert.doesNotMatch(answer, /inviteCode/, `${name} hands an outsider an invite code`);
  }
});

// Added by a coverage audit.
// Value: protects=opening the invite link as an existing admin or owner keeps their role; fails_when=
// the join insert turns into an upsert that resets the role to user; why_new=only a newcomer joined;
// seam=none; no_claim=none beyond protects
test("joining by invite as an existing member keeps their role", async (t) => {
  const db = workspaceDatabase(t);
  const code = inviteCode(db);
  assert.equal((await workspaceActions(db, { user: admin }).joinWorkspaceByInvite(code)).success, true);
  assert.equal((await workspaceActions(db).joinWorkspaceByInvite(code)).success, true);
  assert.deepEqual(roles(db), { owner: "owner", admin: "admin", user: "user" });
});

// Value: protects=everyone who becomes a tenant gets a room at that moment, and nobody else
// does; fails_when=a join or a new workspace leaves a tenant without an office (a state the
// floor cannot draw), a second join mints a second office, or opening the team link turns a
// visitor into a tenant; why_new=tenancy and personal offices are new; seam=ensureTenantOffice;
// no_claim=visitor invitations into a room, which are a separate path
const formData = (fields) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
};

const personalOffices = (db, workspaceId, userId) =>
  db.select().from(schema.offices)
    .where(and(eq(schema.offices.workspaceId, workspaceId), eq(schema.offices.ownerId, userId))).all();

test("creating a workspace gives it a shared Common Room and the owner their own office", async (t) => {
  const db = workspaceDatabase(t);
  // An install with accounts lets everyone create workspaces (tests/instance.test.mjs).
  db.update(schema.instanceSettings).set({ workspaceCreation: "everyone" }).run();
  const result = await workspaceActions(db, { user: outsider }).createWorkspace(formData({ name: "Night Shift" }));
  assert.equal(result.success, true, result.error);

  const rooms = db.select().from(schema.offices)
    .where(eq(schema.offices.workspaceId, result.data.id)).orderBy(schema.offices.sortOrder).all();
  assert.deepEqual(rooms.map((r) => [r.name, r.ownerId]), [["Common Room", null], [outsider.name, outsider.id]]);
  const created = db.select().from(schema.workspaces).where(eq(schema.workspaces.id, result.data.id)).get();
  assert.equal(created.createdBy, outsider.id, "the creator is recorded and never changes with ownership");
  assert.equal(created.defaultOfficeId, rooms[0].id, "invitees will land in the Common Room");

  const [membership] = db.select().from(schema.workspaceMembers)
    .where(eq(schema.workspaceMembers.workspaceId, result.data.id)).all();
  assert.equal(membership.role, "owner");
  assert.equal(membership.tenancy, "tenant");
});

test("joining by invite makes you a tenant with your own office, once", async (t) => {
  const db = workspaceDatabase(t);
  const code = inviteCode(db);
  const actions = workspaceActions(db, { user: outsider });

  assert.equal((await actions.joinWorkspaceByInvite(code)).success, true);
  const [office] = personalOffices(db, "ws", outsider.id);
  assert.equal(office.name, outsider.name);
  assert.equal(office.doorState, "open");

  // Following the link again is harmless: same membership, same single room.
  assert.equal((await actions.joinWorkspaceByInvite(code)).success, true);
  assert.equal(personalOffices(db, "ws", outsider.id).length, 1);
});

test("a visitor who opens the team invite link stays a visitor without a room", async (t) => {
  const db = workspaceDatabase(t);
  const code = inviteCode(db);
  db.update(schema.workspaceMembers).set({ tenancy: "visitor" })
    .where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, user.id))).run();

  assert.equal((await workspaceActions(db, { user }).joinWorkspaceByInvite(code)).success, true);
  const membership = db.select().from(schema.workspaceMembers)
    .where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, user.id))).get();
  assert.equal(membership.tenancy, "visitor");
  assert.equal(personalOffices(db, "ws", user.id).length, 0);
});

// Value: protects=removing someone from a workspace takes their personal office in that workspace
// with them and ends any call in it; fails_when=the office survives, owned by a non-member, because
// membership removal deletes the membership row but never the user, so the owner_id cascade (which
// is on users) does not fire; why_new=personal offices are new; seam=closeRooms;
// no_claim=user deletion, which the schema cascade does cover
test("removing a tenant removes their office in that workspace and closes its room", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.workspaces).values({ id: "ws-b", name: "Elsewhere", slug: "elsewhere", inviteCode: "code-b", ownerId: owner.id }).run();
  db.insert(schema.workspaceMembers).values({ workspaceId: "ws-b", userId: user.id, role: "user" }).run();
  db.insert(schema.offices).values({ id: "shared", workspaceId: "ws", name: "Common Room" }).run();
  db.transaction((tx) => {
    tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: user.id, name: user.name });
    tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: admin.id, name: admin.name });
    tenancy.ensureTenantOffice(tx, { workspaceId: "ws-b", userId: user.id, name: user.name });
  });
  const [removedOffice] = personalOffices(db, "ws", user.id);

  const closed = [];
  const scheduled = [];
  const result = await workspaceActions(db, {
    closeRooms: async (rooms) => { closed.push(...rooms); return true; },
    scheduleRoomClosures: (rooms) => { scheduled.push(...rooms); },
  }).removeWorkspaceMember("ws", user.id);
  assert.equal(result.success, true, result.error);

  assert.equal(personalOffices(db, "ws", user.id).length, 0, "the removed tenant's office goes with them");
  assert.equal(personalOffices(db, "ws", admin.id).length, 1, "other tenants keep their offices");
  assert.equal(personalOffices(db, "ws-b", user.id).length, 1, "their office in another workspace is untouched");
  assert.ok(db.select().from(schema.offices).where(eq(schema.offices.id, "shared")).get(), "shared rooms stay");

  // Anyone visiting is in a room that no longer exists; end the call now and again later.
  assert.deepEqual(closed, [`office-${removedOffice.id}`]);
  assert.deepEqual(scheduled, [`office-${removedOffice.id}`]);
});

// Added by a coverage audit.
// Value: protects=only real app users are recognized for the presence sweep; fails_when=the users
// lookup uses the wrong column or the empty-list guard breaks; why_new=knownUserIds was only faked;
// seam=none; no_claim=route wiring
test("known user IDs are the ones with an account", (t) => {
  const db = workspaceDatabase(t);
  const { knownUserIds } = loadSource("src/lib/livekit/access.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
  });
  assert.deepEqual([...knownUserIds([user.id, "recorder-bot", outsider.id])].sort(), [outsider.id, user.id].sort());
  assert.equal(knownUserIds([]).size, 0);
});

// Added by a coverage audit.
// Value: protects=disconnecting reports failure when LiveKit isn't configured or a removal fails with a
// non-404 error; fails_when=the config guard returns true or every removal error is swallowed;
// why_new=only list failures and 404s were exercised; seam=none; no_claim=LiveKit (faked)
test("disconnecting reports failure without LiveKit config or on removal errors", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "lobby", workspaceId: "ws", name: "Lobby" }).run();
  db.delete(schema.workspaceMembers)
    .where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, user.id)))
    .run();
  t.mock.method(console, "error", () => {});
  const eviction = (config, removeParticipant) =>
    loadSource("src/lib/livekit/eviction.ts", {
      "@/lib/db": { db },
      "@/lib/db/schema": schema,
      "./index": loadSource("src/lib/livekit/index.ts"),
      "./server": { getLiveKitServerConfig: () => config },
      "livekit-server-sdk": {
        RoomServiceClient: class {
          async listParticipants() { return [{ identity: user.id }]; }
          async removeParticipant(...args) { return removeParticipant(...args); }
        },
      },
    });
  assert.equal(await eviction(null, async () => {}).disconnectFromWorkspaceRooms(user.id, "ws"), false);
  let attempts = 0;
  const failing = eviction({ host: "http://lk", apiKey: "k", apiSecret: "s" }, async () => {
    attempts += 1;
    throw Object.assign(new Error("unavailable"), { status: 503 });
  });
  assert.equal(await failing.disconnectFromWorkspaceRooms(user.id, "ws"), false);
  assert.equal(attempts, 2, "tried twice");
});

// Added after review of deleted offices.
// Value: protects=deleting an office or workspace schedules later room closures, so a LiveKit outage
// at delete time doesn't leave the call running; fails_when=closure is attempted only once; why_new=a
// failed close had no retry and polling can't find a deleted office's room; seam=none; no_claim=timers
test("deleting offices schedules follow-up room closures", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices)
    .values([
      { id: "lobby", workspaceId: "ws", name: "Lobby" },
      { id: "focus", workspaceId: "ws", name: "Focus" },
    ])
    .run();
  const scheduled = [];
  const scheduleRoomClosures = (rooms) => scheduled.push([...rooms].sort());
  await officeActionsFor(db, owner, { scheduleRoomClosures }).deleteOffice("lobby");
  assert.deepEqual(scheduled, [["office-lobby"]]);
  const jobs = [];
  await workspaceActions(db, { scheduleRoomClosures, scheduleWorkspaceCallEnforcement: id => jobs.push(id) }).deleteWorkspace("ws");
  assert.deepEqual(scheduled, [["office-lobby"]]);
  assert.deepEqual(jobs, ["ws"]);
  assert.deepEqual(db.select().from(schema.pendingDeletedWorkspaceRooms).all().map(r => r.officeId), ["focus"]);
});

// Added after review of deleted offices.
// Value: protects=room closures retry once at once and again later, and swallow their own errors;
// fails_when=a transient deleteRoom failure is the only attempt, or a timer throws; why_new=new;
// seam=none; no_claim=LiveKit (faked)
test("room closures retry now and later", async (t) => {
  const db = workspaceDatabase(t);
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let failuresLeft = 1;
  const deleted = [];
  const eviction = loadSource("src/lib/livekit/eviction.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "./index": loadSource("src/lib/livekit/index.ts"),
    "./server": {
      getLiveKitServerConfig: () => ({ host: "http://lk", apiKey: "k", apiSecret: "s" }),
    },
    "livekit-server-sdk": {
      RoomServiceClient: class {
        async deleteRoom(room) {
          if (failuresLeft-- > 0) throw Object.assign(new Error("unavailable"), { status: 503 });
          deleted.push(room);
        }
      },
    },
  });
  assert.equal(await eviction.closeRooms(["office-a"]), true, "the immediate retry succeeds");
  assert.deepEqual(deleted, ["office-a"]);

  eviction.scheduleRoomClosures(["office-b"], [10]);
  assert.doesNotThrow(() => t.mock.timers.tick(10));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(deleted, ["office-a", "office-b"]);
});

// Deleting an office ends the calls in its room, through the real eviction
// wiring (offices.ts -> eviction.ts -> RoomService.deleteRoom), not a stub.
// Value: protects=the owner deleting an office reaches LiveKit and drops every
// participant in that office's room; fails_when=the action stops calling
// closeRooms, passes the wrong room name, or closeRooms stops deleting the room;
// seam=LiveKit (RoomServiceClient faked); no_claim=none
test("deleting an office ends the connections in its room", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "lobby", workspaceId: "ws", name: "Lobby" }).run();

  // A fake LiveKit room: deleting the room disconnects everyone in it.
  const connections = new Map([
    ["office-lobby", ["owner", "user"]],
    ["office-other", ["user"]],
  ]);
  const ended = [];
  const livekit = loadSource("src/lib/livekit/index.ts");
  const eviction = loadSource("src/lib/livekit/eviction.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "./index": livekit,
    "./server": {
      getLiveKitServerConfig: () => ({ host: "http://lk", apiKey: "k", apiSecret: "s" }),
    },
    "livekit-server-sdk": {
      DataPacket_Kind: { RELIABLE: 1 },
      RoomServiceClient: class {
        async deleteRoom(room) {
          for (const identity of connections.get(room) ?? []) ended.push(identity);
          connections.delete(room);
        }
      },
    },
  });

  const offices = loadSource("src/actions/offices.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "@/lib/auth": { getCurrentUser: async () => owner },
    "@/lib/livekit": livekit,
    // Real closeRooms, but no timers left running after the test.
    "@/lib/livekit/eviction": { ...eviction, scheduleRoomClosures: () => {} },
    "next/cache": { revalidatePath: () => {} },
  });

  assert.equal((await offices.deleteOffice("lobby")).success, true);
  assert.deepEqual(ended.sort(), ["owner", "user"], "the room's participants are disconnected");
  assert.equal(connections.has("office-lobby"), false, "the room is gone");
  assert.equal(connections.has("office-other"), true, "a different office's room is untouched");
  assert.equal(db.select().from(schema.offices).all().length, 0);
});

// Value: protects=a door is personal: only the tenant whose office it is can open, close or
// set it to ask-first, and shared rooms have no door; fails_when=an admin or another member
// changes someone's door, a shared room gets a door state, or an unknown state is stored;
// why_new=door state is new; seam=none; no_claim=what a door state does to someone entering,
// which is the knock
test("only a tenant can set their own office door, and shared rooms have none", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "shared", workspaceId: "ws", name: "Common Room" }).run();
  const userOffice = db.transaction((tx) =>
    tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: user.id, name: user.name }));
  const doorOf = (id) => db.select().from(schema.offices).where(eq(schema.offices.id, id)).get().doorState;

  // The tenant sets their own door through every state.
  for (const state of ["ask", "closed", "open"]) {
    const result = await officeActionsFor(db, user).setDoorState(userOffice, state);
    assert.equal(result.success, true, result.error);
    assert.equal(doorOf(userOffice), state);
  }

  // Nobody else can, however senior: a door is personal, not workspace settings.
  for (const other of [owner, admin]) {
    const result = await officeActionsFor(db, other).setDoorState(userOffice, "closed");
    assert.equal(result.success, false);
    assert.match(result.error, /only .* own office/i);
  }
  assert.equal(doorOf(userOffice), "open");

  // Shared rooms are always open; they have no door to set.
  const shared = await officeActionsFor(db, owner).setDoorState("shared", "closed");
  assert.equal(shared.success, false);
  assert.match(shared.error, /shared room/i);
  assert.equal(doorOf("shared"), "open");

  // Anything outside the three states is refused before touching the database.
  const bogus = await officeActionsFor(db, user).setDoorState(userOffice, "ajar");
  assert.equal(bogus.success, false);
  assert.equal(doorOf(userOffice), "open");

  assert.equal((await officeActionsFor(db, user).setDoorState("no-such-office", "ask")).success, false);
  assert.equal((await officeActionsFor(db, null).setDoorState(userOffice, "ask")).error, "Not authenticated");
});

// Value: protects=the settings dialog's one save: a sign and a description land in the same
// transaction, only on a person's room, and only for whoever runs the workspace; fails_when=the
// sign is written for a shared room, saved without the admin check, or stored unvalidated, or a
// refused save writes the other half anyway; why_new=updateOffice gained the sign so the dialog
// stopped making two calls and reporting a partial save as a failure; seam=none; no_claim=the
// the tenant's own save on their own room (see the settings-save test)
//
// Extended by a coverage audit: authorization comes before any refusal that describes the room.
// Value (extension): protects=a stranger or a tenant without the admin role is refused the same
// way whatever the room is, so updateOffice cannot be used to tell shared rooms from personal ones;
// fails_when=the "named after them" or "shared room" check moves back above the admin check, as it
// was when this action read the room outside its transaction; why_new=the ordering was first pinned on the removed beside-the-door action, and only this save keeps it
// ordering pinned; seam=none; no_claim=none
test("one save carries the sign and the description, or neither", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "shared", workspaceId: "ws", name: "Common Room" }).run();
  const userOffice = db.transaction((tx) =>
    tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: user.id, name: user.name }));
  const roomOf = (id) => db.select().from(schema.offices).where(eq(schema.offices.id, id)).get();

  const saved = await officeActionsFor(db, owner).updateOffice(userOffice, {
    placeWord: "classroom",
    description: "Reading group, Tuesdays",
  });
  assert.equal(saved.success, true, saved.error);
  assert.equal(roomOf(userOffice).placeWord, "Classroom");
  assert.equal(roomOf(userOffice).description, "Reading group, Tuesdays");

  // A shared room goes by the name it was given, and the refusal takes the
  // description with it rather than writing half the form.
  const shared = await officeActionsFor(db, owner).updateOffice("shared", {
    placeWord: "Den",
    description: "Should not be stored",
  });
  assert.equal(shared.success, false);
  assert.match(shared.error, /shared room/i);
  assert.equal(roomOf("shared").description, null);

  // The same cleaner as the tenant's own path, before anything is written.
  const bogus = await officeActionsFor(db, owner).updateOffice(userOffice, {
    placeWord: "--",
    description: "Should not be stored either",
  });
  assert.equal(bogus.success, false);
  assert.match(bogus.error, /a sign is/i);
  assert.equal(roomOf(userOffice).description, "Reading group, Tuesdays");

  // A member who is neither the tenant nor a manager is refused; the
  // tenant's own save on their own room is the settings-save test's.
  const member = await officeActionsFor(db, outsider).updateOffice(userOffice, { placeWord: "Den" });
  assert.equal(member.success, false);
  assert.match(member.error, /owner or an admin/i);
  assert.equal(roomOf(userOffice).placeWord, "Classroom");

  // Whether you may touch a room comes before anything that describes it, as
  // on the tenant's path: a stranger holding an old id learns nothing about
  // what kind of room it is, and a tenant is not told their own office has no
  // name to change.
  const stranger = officeActionsFor(db, { id: "nobody", email: "nobody@example.com", name: "Nobody" });
  const refusals = new Set([
    (await stranger.updateOffice("shared", { placeWord: "Den" })).error,
    (await stranger.updateOffice(userOffice, { placeWord: "Den" })).error,
    (await stranger.updateOffice(userOffice, { name: "Storage" })).error,
    (await officeActionsFor(db, user).updateOffice(userOffice, { name: "Storage" })).error,
    (await officeActionsFor(db, user).updateOffice("shared", { placeWord: "Den" })).error,
  ]);
  assert.deepEqual([...refusals], ["Only the workspace owner or an admin can update offices"]);
  assert.equal(roomOf(userOffice).placeWord, "Classroom");

  // A room another admin deleted meanwhile is not a room this save can report
  // as stored: the lookup is inside the transaction that writes.
  db.delete(schema.offices).where(eq(schema.offices.id, userOffice)).run();
  const gone = await officeActionsFor(db, owner).updateOffice(userOffice, { placeWord: "Den" });
  assert.equal(gone.success, false);
});

// Value: protects=the floor can poll doors so a change in another tab shows without a reload, and
// only members can read them; fails_when=doors stay as first rendered, or a non-member can read a
// workspace's doors; why_new=live doors on the floor; seam=none
test("members can read every office's door, outsiders get nothing", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "shared", workspaceId: "ws", name: "Common Room" }).run();
  const userOffice = db.transaction((tx) =>
    tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: user.id, name: user.name }));
  await officeActionsFor(db, user).setDoorState(userOffice, "closed");

  const seen = await officeActionsFor(db, admin).getOfficeDoors("ws");
  assert.equal(seen[userOffice].doorState, "closed", "another member sees the change");
  assert.equal(seen.shared.doorState, "open");
  assert.deepEqual(await officeActionsFor(db, outsider).getOfficeDoors("ws"), {});
  assert.deepEqual(await officeActionsFor(db, null).getOfficeDoors("ws"), {});
});

// Value: protects=only workspace callers see on-air flags, never station or listener details;
// fails_when=flags survive workspace closure or leak across workspaces; seam=stubbed radio store.
test("the door feed shares only a radio flag for rooms in an open workspace", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "shared", workspaceId: "ws", name: "Common Room", wallpaper: null }).run();
  const onAir = new Set(["shared", "other-workspace-room"]);
  const radio = { radioOnAir: (id) => onAir.has(id) };
  const { getOfficeDoors } = officeActionsFor(db, user, radio);
  const seen = await getOfficeDoors("ws");
  assert.deepEqual(seen.shared, { doorState: "open", wallpaper: null, radioOn: true });
  assert.equal(seen["other-workspace-room"], undefined);
  assert.deepEqual(await officeActionsFor(db, outsider, radio).getOfficeDoors("ws"), {});
  onAir.delete("shared");
  assert.deepEqual((await getOfficeDoors("ws")).shared, { doorState: "open", wallpaper: null });
  onAir.add("shared");
  db.update(schema.workspaces).set({ roomsClosedAt: new Date() }).where(eq(schema.workspaces.id, "ws")).run();
  assert.deepEqual((await getOfficeDoors("ws")).shared, { doorState: "open", wallpaper: null });
});

// Value: protects=a room and tenancy move together: deleting a tenant's room makes them a
// visitor, creating a room for a visitor makes them a tenant, and someone who runs the
// workspace always keeps a room; fails_when=a tenant is left without a room, a visitor gains a
// room but stays a visitor, a second room is made for a tenant, or an admin's room is deleted
// (the CHECK forbids an admin visitor, so that would fail or strand them); why_new=the tenancy
// lifecycle, asked for with the office settings cog; seam=closeRooms
const tenancyOf = (db, userId) =>
  db.select().from(schema.workspaceMembers)
    .where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, userId))).get().tenancy;
const roomFor = (fields) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
};

test("deleting a tenant's room makes them a visitor, and ends any call in it", async (t) => {
  const db = workspaceDatabase(t);
  const office = db.transaction((tx) => tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: user.id, name: user.name }));
  const closed = [];
  const result = await officeActionsFor(db, owner, { closeRooms: async (rooms) => { closed.push(...rooms); return true; } })
    .deleteOffice(office);

  assert.equal(result.success, true, result.error);
  assert.equal(db.select().from(schema.offices).where(eq(schema.offices.id, office)).get(), undefined);
  assert.equal(tenancyOf(db, user.id), "visitor");
  assert.deepEqual(closed, [`office-${office}`]);
});

test("someone who runs the workspace always keeps their room", async (t) => {
  const db = workspaceDatabase(t);
  for (const person of [admin, owner]) {
    const office = db.transaction((tx) => tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: person.id, name: person.name }));
    const result = await officeActionsFor(db, owner).deleteOffice(office);
    assert.equal(result.success, false, person.id);
    assert.match(result.error, /always keep(s)? a room/i);
    assert.ok(db.select().from(schema.offices).where(eq(schema.offices.id, office)).get(), "the room stays");
    assert.equal(tenancyOf(db, person.id), "tenant");
  }
});

test("creating a room for a visitor makes them a tenant, once", async (t) => {
  const db = workspaceDatabase(t);
  db.update(schema.workspaceMembers).set({ tenancy: "visitor" })
    .where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, user.id))).run();

  const made = await officeActionsFor(db, owner).createOffice(roomFor({ workspaceId: "ws", forUserId: user.id }));
  assert.equal(made.success, true, made.error);
  const office = db.select().from(schema.offices).where(eq(schema.offices.id, made.data.id)).get();
  assert.equal(office.ownerId, user.id);
  assert.equal(office.name, user.name, "named after the person, no name needed");
  assert.equal(tenancyOf(db, user.id), "tenant");

  // A tenant already has their room; a second one is refused.
  const again = await officeActionsFor(db, owner).createOffice(roomFor({ workspaceId: "ws", forUserId: user.id }));
  assert.equal(again.success, false);
  assert.match(again.error, /already has a room/i);
  assert.equal(db.select().from(schema.offices).where(eq(schema.offices.ownerId, user.id)).all().length, 1);

  // Only for members, and only by those who run the workspace.
  assert.equal((await officeActionsFor(db, owner).createOffice(roomFor({ workspaceId: "ws", forUserId: outsider.id }))).success, false);
  db.update(schema.workspaceMembers).set({ tenancy: "visitor" })
    .where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, user.id))).run();
  db.delete(schema.offices).where(eq(schema.offices.ownerId, user.id)).run();
  assert.equal((await officeActionsFor(db, user).createOffice(roomFor({ workspaceId: "ws", forUserId: user.id }))).success, false);
  const byAdmin = await officeActionsFor(db, admin).createOffice(roomFor({ workspaceId: "ws", forUserId: user.id }));
  assert.equal(byAdmin.success, true, byAdmin.error);
  assert.equal(tenancyOf(db, user.id), "tenant");
});

test("a room can go and come back: tenant, visitor, tenant", async (t) => {
  const db = workspaceDatabase(t);
  const first = db.transaction((tx) => tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: user.id, name: user.name }));
  await officeActionsFor(db, owner).deleteOffice(first);
  assert.equal(tenancyOf(db, user.id), "visitor");
  const back = await officeActionsFor(db, owner).createOffice(roomFor({ workspaceId: "ws", forUserId: user.id }));
  assert.equal(back.success, true, back.error);
  assert.equal(tenancyOf(db, user.id), "tenant");
});

test("the owner and admins see who has no room; nobody else needs to", async (t) => {
  const db = workspaceDatabase(t);
  db.update(schema.workspaceMembers).set({ tenancy: "visitor" })
    .where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, user.id))).run();
  for (const viewer of [owner, admin]) {
    const visitors = await officeActionsFor(db, viewer).getWorkspaceVisitors("ws");
    assert.deepEqual(visitors.map((v) => [v.id, v.name]), [[user.id, user.name]], viewer.id);
  }
  assert.deepEqual(await officeActionsFor(db, user).getWorkspaceVisitors("ws"), []);
  assert.deepEqual(await officeActionsFor(db, outsider).getWorkspaceVisitors("ws"), []);
});

// Value: protects=making a visitor an admin or the owner gives them a room and makes them a tenant,
// since whoever runs the workspace keeps a room; fails_when=the promotion trips the tenancy CHECK and
// fails, or succeeds and leaves an admin with no room; why_new=visitors can now be promoted; seam=none
test("promoting a visitor to admin or owner gives them a room", async (t) => {
  const db = workspaceDatabase(t);
  const asOwner = workspaceActions(db);
  for (const [person, role] of [[user, "admin"], [outsider, "owner"]]) {
    if (person === outsider) {
      db.insert(schema.workspaceMembers).values({ workspaceId: "ws", userId: outsider.id, role: "user" }).run();
    }
    db.update(schema.workspaceMembers).set({ tenancy: "visitor" })
      .where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, person.id))).run();

    const result = await asOwner.updateWorkspaceMemberRole("ws", person.id, role);
    assert.equal(result.success, true, result.error);
    assert.equal(tenancyOf(db, person.id), "tenant");
    const rooms = db.select().from(schema.offices).where(eq(schema.offices.ownerId, person.id)).all();
    assert.deepEqual(rooms.map((room) => room.name), [person.name]);
  }
  assert.equal(ownerId(db), outsider.id);
});

// Value: protects=removing someone takes back their knocks on doors in that workspace, so a tenant
// cannot "let in" a person who is no longer a member; fails_when=the removed member's pending knock
// stays in the tenant's inbox and can be accepted; why_new=found in review; seam=none
test("removing a member takes back their knocks in that workspace", async (t) => {
  const db = workspaceDatabase(t);
  const office = db.transaction((tx) => tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: admin.id, name: admin.name }));
  db.insert(schema.knocks).values({ id: "k1", officeId: office, knockerId: user.id, createdAt: new Date() }).run();
  // Extended by a coverage audit.
  // Value: protects=only knocks in the workspace they leave go; their knocks in another workspace
  // they still belong to stay; fails_when=the knock delete drops its workspace scope and clears the
  // person's knocks everywhere; why_new=the case above has only one workspace; seam=none;
  // no_claim=none beyond protects
  db.insert(schema.workspaces).values({ id: "ws-b", name: "Elsewhere", slug: "elsewhere", inviteCode: "code-b", ownerId: owner.id }).run();
  db.insert(schema.workspaceMembers).values({ workspaceId: "ws-b", userId: user.id, role: "user" }).run();
  const elsewhere = db.transaction((tx) => tenancy.ensureTenantOffice(tx, { workspaceId: "ws-b", userId: owner.id, name: owner.name }));
  db.insert(schema.knocks).values({ id: "k-elsewhere", officeId: elsewhere, knockerId: user.id, createdAt: new Date() }).run();
  assert.equal((await workspaceActions(db).removeWorkspaceMember("ws", user.id)).success, true);
  assert.deepEqual(db.select().from(schema.knocks).all().map((k) => k.id), ["k-elsewhere"]);
});

// Value: protects=deleting a room takes its knocks with it (the foreign key cascade, which
// better-sqlite3 enables by default), and a person's office cannot be renamed behind the UI's back;
// fails_when=foreign keys are switched off so knocks outlive their office, or updateOffice stores a
// name nobody sees; why_new=found in review; seam=none
test("a deleted room takes its knocks, and a person's office keeps their name", async (t) => {
  const db = workspaceDatabase(t);
  const office = db.transaction((tx) => tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: user.id, name: user.name }));
  const renamed = await officeActionsFor(db, owner).updateOffice(office, { name: "Storage" });
  assert.equal(renamed.error, "A person's office is named after them");
  assert.equal((await officeActionsFor(db, owner).updateOffice(office, { description: "Office hours 2-4" })).success, true);
  assert.equal(db.select().from(schema.offices).where(eq(schema.offices.id, office)).get().name, user.name);

  db.insert(schema.knocks).values({ id: "k1", officeId: office, knockerId: admin.id, createdAt: new Date() }).run();
  assert.equal((await officeActionsFor(db, owner).deleteOffice(office)).success, true);
  assert.deepEqual(db.select().from(schema.knocks).all(), []);
});

// Value: protects=opening or closing a door answers everyone waiting at it at once, so setting it
// back to ask first cannot revive a knock, even for a knocker whose tab never polled; fails_when=
// knocks are only settled when the knocker next polls; why_new=found in review;
// seam=none
test("opening or closing your door answers the knocks waiting at it", async (t) => {
  const db = workspaceDatabase(t);
  const office = db.transaction((tx) => tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: user.id, name: user.name }));
  const asTenant = officeActionsFor(db, user);
  const knock = (id, knockerId) =>
    db.insert(schema.knocks).values({ id, officeId: office, knockerId, createdAt: new Date() }).run();
  const statusOf = (id) => db.select().from(schema.knocks).where(eq(schema.knocks.id, id)).get().status;

  await asTenant.setDoorState(office, "ask");
  knock("k-closed", admin.id);
  await asTenant.setDoorState(office, "closed");
  await asTenant.setDoorState(office, "ask");
  assert.equal(statusOf("k-closed"), "declined", "closing turned them away; reopening does not revive it");

  knock("k-open", owner.id);
  await asTenant.setDoorState(office, "open");
  assert.equal(statusOf("k-open"), "accepted");

  // Moving to ask first keeps a live admission; closing ends the admissions it
  // gave earlier, so setting it back to ask first does not let those people
  // walk straight in. An admission that already lapsed is left alone.
  await asTenant.setDoorState(office, "ask");
  assert.equal(statusOf("k-open"), "accepted", "ask first keeps who you let in");
  db.insert(schema.knocks).values({
    id: "k-old-accept", officeId: office, knockerId: user.id, status: "accepted",
    createdAt: new Date(Date.now() - 30 * 60 * 1000), respondedAt: new Date(Date.now() - 20 * 60 * 1000),
  }).run();
  await asTenant.setDoorState(office, "closed");
  assert.equal(statusOf("k-open"), "declined", "closing turns away everyone it had let in");
  assert.equal(statusOf("k-old-accept"), "accepted", "a lapsed admission is history, not rewritten");

  // A knock that already lapsed is nobody waiting: opening the door must not
  // turn it into a fresh admission.
  await asTenant.setDoorState(office, "ask");
  db.insert(schema.knocks).values({ id: "k-old", officeId: office, knockerId: admin.id, createdAt: new Date(Date.now() - 11 * 60 * 1000) }).run();
  await asTenant.setDoorState(office, "open");
  assert.equal(statusOf("k-old"), "pending");
});

// Added by a coverage audit.
// Value: protects=the floor and the room page read a personal office's owner name live (so it
// follows a rename) while shared rooms, which have no owner, are still listed; and only members can
// read offices; fails_when=the owner join becomes an inner join and drops shared rooms, the stored
// name is shown instead of the owner's, or a non-member reads the list; why_new=getOffices/getOffice
// owner fields had no test; seam=none; no_claim=how the UI picks ownerName over name
//
// Extended by a coverage audit: the sign is read back with the room.
// Value (extension): protects=a stored sign reaches the rows the floor, sidebar and room page build
// their titles from, so a room reads "Uma Renamed’s Den" and not "Uma Renamed’s Office";
// fails_when=getOffices/getOffice stop returning placeWord (an explicit column list that forgets
// it), which silently turns every sign in the workspace back into Office; why_new=the sign tests
// stop at the column and at officeTitle, and nothing joined the two; seam=none; no_claim=how a
// component picks its title
test("offices show their tenant's current name, and shared rooms are still listed", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "shared", workspaceId: "ws", name: "Common Room", sortOrder: 0 }).run();
  const personal = db.transaction((tx) =>
    tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: user.id, name: user.name }));
  db.update(schema.users).set({ name: "Uma Renamed", avatarUrl: "https://example.com/uma.png" })
    .where(eq(schema.users.id, user.id)).run();

  const listed = await officeActionsFor(db, admin).getOffices("ws");
  assert.deepEqual(
    listed.map((o) => [o.id, o.name, o.ownerId, o.ownerName, o.ownerAvatarUrl]),
    [
      ["shared", "Common Room", null, null, null],
      [personal, user.name, user.id, "Uma Renamed", "https://example.com/uma.png"],
    ]
  );
  const one = await officeActionsFor(db, admin).getOffice(personal);
  assert.equal(one.success, true, one.error);
  assert.equal(one.data.ownerName, "Uma Renamed");
  assert.equal((await officeActionsFor(db, admin).getOffice("shared")).data.ownerName, null);

  // A sign set through the action comes back on the same rows, and the title
  // built from them follows both the sign and the live name.
  const { officeTitle } = loadSource("src/lib/place-words.ts");
  assert.equal(listed.find((o) => o.id === personal).placeWord, null);
  assert.equal(officeTitle(listed.find((o) => o.id === personal)), "Uma Renamed’s Office");
  assert.equal((await officeActionsFor(db, user).updateOffice(personal, { placeWord: "Den" })).success, true);
  const signed = await officeActionsFor(db, admin).getOffices("ws");
  assert.deepEqual(signed.map((o) => o.placeWord), [null, "Den"]);
  assert.deepEqual(signed.map(officeTitle), ["Common Room", "Uma Renamed’s Den"]);
  assert.equal((await officeActionsFor(db, admin).getOffice(personal)).data.placeWord, "Den");

  assert.deepEqual(await officeActionsFor(db, outsider).getOffices("ws"), []);
  assert.deepEqual(await officeActionsFor(db, outsider).getOffice(personal), {
    success: false,
    error: "Not a member of this workspace",
  });
});

// Value: protects=the workspace owner keeps their room even if their member row disagrees with
// workspaces.owner_id, since ownership is decided by owner_id alone; fails_when=deleteOffice trusts
// the raw member-row role and deletes the owner's room, making them a visitor; why_new=found in review
// (state machines); seam=none
test("the owner keeps their room even when their member row disagrees", async (t) => {
  const db = workspaceDatabase(t);
  const office = db.transaction((tx) => tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: owner.id, name: owner.name }));
  db.update(schema.workspaceMembers).set({ role: "user" })
    .where(and(eq(schema.workspaceMembers.workspaceId, "ws"), eq(schema.workspaceMembers.userId, owner.id))).run();
  const result = await officeActionsFor(db, admin).deleteOffice(office);
  assert.equal(result.success, false);
  assert.match(result.error, /always keeps a room/);
  assert.ok(db.select().from(schema.offices).where(eq(schema.offices.id, office)).get());
});

// Value: protects=office actions check their ids with zod before any query: a room for a person
// needs a string workspace and person id, a door change a string office id, and the visitor list a
// string workspace id; fails_when=a malformed browser argument reaches the database or is coerced
// into a match; why_new=found in review (AGENTS.md asks server actions to validate with zod);
// seam=none
//
// Extended by a coverage audit: the settings save is one of them.
// Value (extension): protects=updateOffice answers a malformed office id as "not found" without
// touching a room, like its neighbour setDoorState; fails_when=the id check is dropped from
// updateOffice and a non-string reaches the query; why_new=the settings save became the one sign
// write when the beside-the-door action was removed, and it had no id test; seam=none; no_claim=none
test("office actions refuse malformed ids", async (t) => {
  const db = workspaceDatabase(t);
  const office = db.transaction((tx) => tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: user.id, name: user.name }));
  const asOwner = officeActionsFor(db, owner);
  const form = (fields) => {
    const data = new FormData();
    for (const [key, value] of Object.entries(fields)) data.set(key, value);
    return data;
  };
  const offices = () => db.select().from(schema.offices).all().length;
  const before = offices();

  for (const bad of ["", "x".repeat(200)]) {
    const made = await asOwner.createOffice(form({ workspaceId: bad, forUserId: user.id }));
    assert.equal(made.success, false, `workspaceId ${JSON.stringify(bad.slice(0, 5))}`);
    assert.equal((await asOwner.createOffice(form({ workspaceId: "ws", forUserId: "x".repeat(200) }))).success, false);
  }
  assert.equal(offices(), before, "no room was made");

  for (const bad of ["", null, 42, { id: office }]) {
    assert.equal((await officeActionsFor(db, user).setDoorState(bad, "closed")).success, false);
    // The tenant's own sign save is as reachable with a bad id as their door is.
    assert.equal((await officeActionsFor(db, user).updateOffice(bad, { placeWord: "Den" })).error, "Office not found");
    assert.deepEqual(await asOwner.getWorkspaceVisitors(bad), []);
  }
  assert.equal(db.select().from(schema.offices).where(eq(schema.offices.id, office)).get().doorState, "open");
  assert.equal(db.select().from(schema.offices).where(eq(schema.offices.id, office)).get().placeWord, null);
});

function tenancies(db) {
  return Object.fromEntries(
    db
      .select()
      .from(schema.workspaceMembers)
      .all()
      .map((row) => [row.userId, row.tenancy])
  );
}

function roomOwners(db) {
  return Object.fromEntries(
    db
      .select()
      .from(schema.offices)
      .all()
      .filter((office) => office.ownerId)
      .map((office) => [office.ownerId, office.name])
  );
}

// Added with the tenancy control in workspace settings.
// Value: protects=an owner or admin can hand a member a room and take it back, and taking it back
// deletes that room and ends any call in it; fails_when=setMemberTenancy stops writing tenancy,
// stops creating or deleting the office, or stops closing its LiveKit room; why_new=tenancy could
// only be changed as a side effect of creating or deleting a room; seam=closeRooms; no_claim=what
// happens to anyone who runs the workspace (below)
test("an owner or admin gives a member a room and takes it back", async (t) => {
  const db = workspaceDatabase(t);
  db.update(schema.workspaceMembers)
    .set({ tenancy: "visitor" })
    .where(eq(schema.workspaceMembers.userId, user.id))
    .run();
  const closed = [];
  const scheduled = [];
  const asAdmin = workspaceActions(db, {
    user: admin,
    closeRooms: async (rooms) => { closed.push(rooms); return true; },
    scheduleRoomClosures: (rooms) => { scheduled.push(rooms); },
  });

  assert.deepEqual(await asAdmin.setMemberTenancy("ws", user.id, "tenant"), {
    success: true,
    data: { tenancy: "tenant" },
  });
  assert.equal(tenancies(db)[user.id], "tenant");
  // The room takes the person's name, and is not held to the 4-29 rule.
  assert.equal(roomOwners(db)[user.id], user.name);
  const office = db
    .select()
    .from(schema.offices)
    .where(eq(schema.offices.ownerId, user.id))
    .get();
  assert.equal(office.doorState, "open");
  // Nothing was closed: giving someone a room ends no call.
  assert.deepEqual(closed, []);

  assert.deepEqual(await asAdmin.setMemberTenancy("ws", user.id, "visitor"), {
    success: true,
    data: { tenancy: "visitor" },
  });
  assert.equal(tenancies(db)[user.id], "visitor");
  assert.deepEqual(roomOwners(db), {});
  assert.deepEqual(closed, [[`office-${office.id}`]]);
  assert.deepEqual(scheduled, [[`office-${office.id}`]]);
});

// Value: protects=anyone who runs the workspace keeps their room, so the privileged-are-tenants
// CHECK can never be broken through this action; fails_when=the role guard in releaseTenantOffice
// is dropped; why_new=the guard now lives in a shared helper reached by two actions;
// seam=none; no_claim=the deleteOffice path (covered in tests/knocks.test.mjs)
test("the room of someone who runs the workspace cannot be taken away", async (t) => {
  const db = workspaceDatabase(t);
  const asOwner = workspaceActions(db);
  assert.equal((await asOwner.setMemberTenancy("ws", owner.id, "tenant")).success, true);
  assert.equal((await asOwner.setMemberTenancy("ws", admin.id, "tenant")).success, true);

  for (const member of [owner, admin]) {
    const result = await asOwner.setMemberTenancy("ws", member.id, "visitor");
    assert.equal(result.success, false, member.name);
    assert.match(result.error, /always keeps a room/);
  }
  assert.deepEqual(tenancies(db), { owner: "tenant", admin: "tenant", user: "tenant" });
  assert.equal(Object.keys(roomOwners(db)).length, 2);
});

// Value: protects=only owners and admins decide who has a room, and an unknown member or a bad
// value changes nothing; fails_when=the managedWorkspace check or the enum guard is dropped;
// why_new=setMemberTenancy is new; seam=none; no_claim=none beyond protects
test("only owners and admins change who has a room", async (t) => {
  const db = workspaceDatabase(t);
  const asOwner = workspaceActions(db);

  for (const caller of [user, outsider]) {
    const result = await workspaceActions(db, { user: caller }).setMemberTenancy("ws", user.id, "visitor");
    assert.deepEqual(result, {
      success: false,
      error: "Only owners and admins can give or take away a room",
    }, caller.name);
  }
  assert.deepEqual(await asOwner.setMemberTenancy("ws", outsider.id, "visitor"), {
    success: false,
    error: "Member not found",
  });
  assert.deepEqual(await asOwner.setMemberTenancy("ws", user.id, "guest"), {
    success: false,
    error: "Invalid tenancy",
  });
  assert.equal(tenancies(db)[user.id], "tenant");
});

// Value: protects=a workspace whose new members are visitors admits them without a room, while
// anyone who has already joined keeps the tenancy they have; fails_when=joinWorkspaceByInvite
// stops reading defaultTenancy or starts rewriting an existing membership; why_new=every joiner
// used to become a tenant, so a class of visitors could not be set up; seam=none; no_claim=how
// the setting is changed (below)
test("new members follow the workspace's setting, and existing ones are left alone", async (t) => {
  const db = workspaceDatabase(t);
  db.update(schema.workspaces).set({ defaultTenancy: "visitor" }).run();

  // A newcomer joins as a visitor, with no room of their own.
  assert.equal(
    (await workspaceActions(db, { user: outsider }).joinWorkspaceByInvite("code123")).success,
    true
  );
  assert.equal(tenancies(db)[outsider.id], "visitor");
  assert.deepEqual(roomOwners(db), {});

  // An existing tenant who opens the link again keeps their room...
  const asOwner = workspaceActions(db);
  assert.equal((await asOwner.setMemberTenancy("ws", user.id, "tenant")).success, true);
  assert.equal((await workspaceActions(db, { user }).joinWorkspaceByInvite("code123")).success, true);
  assert.equal(tenancies(db)[user.id], "tenant");
  assert.deepEqual(roomOwners(db), { [user.id]: user.name });

  // ...and a visitor who opens it again is not handed one.
  assert.equal((await workspaceActions(db, { user: outsider }).joinWorkspaceByInvite("code123")).success, true);
  assert.equal(tenancies(db)[outsider.id], "visitor");
  assert.deepEqual(roomOwners(db), { [user.id]: user.name });
});

// Value: protects=only owners and admins set what new members become, and the value is an enum;
// fails_when=updateDefaultTenancy loses its permission check or its validation; why_new=the
// setting is new; seam=none; no_claim=none beyond protects
test("only owners and admins set what new members become", async (t) => {
  const db = workspaceDatabase(t);
  const current = () => db.select().from(schema.workspaces).all()[0].defaultTenancy;
  assert.equal(current(), "tenant");

  for (const caller of [user, outsider]) {
    assert.deepEqual(
      await workspaceActions(db, { user: caller }).updateDefaultTenancy("ws", "visitor"),
      { success: false, error: "Only owners and admins can update access settings" },
      caller.name
    );
  }
  assert.equal(current(), "tenant");

  assert.deepEqual(await workspaceActions(db).updateDefaultTenancy("ws", "nobody"), {
    success: false,
    error: "Invalid tenancy",
  });
  assert.equal(current(), "tenant");

  assert.deepEqual(await workspaceActions(db, { user: admin }).updateDefaultTenancy("ws", "visitor"), {
    success: true,
    data: { defaultTenancy: "visitor" },
  });
  assert.equal(current(), "visitor");
});

// Value: protects=the members list carries each person's tenancy, which the settings UI needs to
// show and change it; fails_when=getWorkspaceMembers drops the field; why_new=the field is newly
// returned; seam=none; no_claim=none beyond protects
test("the members list says who has a room", async (t) => {
  const db = workspaceDatabase(t);
  const asOwner = workspaceActions(db);
  assert.equal((await asOwner.setMemberTenancy("ws", user.id, "visitor")).success, true);

  const members = await asOwner.getWorkspaceMembers("ws");
  assert.deepEqual(
    Object.fromEntries(members.map((member) => [member.id, [member.role, member.tenancy]])),
    { owner: ["owner", "tenant"], admin: ["admin", "tenant"], user: ["user", "visitor"] }
  );
});

// Value: protects=the sign on a person's door changes only through the room
// settings save: the tenant through updateOffice on their own room, cleaned,
// and nobody through a separate immediate action; fails_when=a tenant is
// refused their own sign by the settings save, can rename or relabel through
// it, or setPlaceWord survives as a second door; why_new=the beside-the-door
// picker is removed, leaving the settings dialog as the one path; seam=none
test("the sign is changed only through the room settings save", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "shared", workspaceId: "ws", name: "Common Room" }).run();
  const userOffice = db.transaction((tx) =>
    tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: user.id, name: user.name }));
  const roomOf = (id) => db.select().from(schema.offices).where(eq(schema.offices.id, id)).get();
  const asUser = officeActionsFor(db, user);

  // No immediate action remains beside the settings save.
  assert.equal(asUser.setPlaceWord, undefined);

  // The tenant saves their own sign through the settings path, cleaned.
  const saved = await asUser.updateOffice(userOffice, { placeWord: "  reading nook " });
  assert.equal(saved.success, true, saved.error);
  assert.equal(roomOf(userOffice).placeWord, "Reading nook");

  // And their own room's description, in the same save the dialog sends.
  const described = await asUser.updateOffice(userOffice, { description: "Quiet hours after nine" });
  assert.equal(described.success, true, described.error);
  assert.equal(roomOf(userOffice).description, "Quiet hours after nine");

  // Nothing wider: no name for their own room, no sign for anyone else's,
  // and the refusal is the same one a stranger gets, before any description
  // of the room.
  const refusals = new Set([
    (await asUser.updateOffice(userOffice, { name: "Storage" })).error,
    (await officeActionsFor(db, outsider).updateOffice(userOffice, { placeWord: "Den" })).error,
    (await officeActionsFor(db, { id: "nobody", email: "nobody@example.com", name: "Nobody" }).updateOffice(userOffice, { placeWord: "Den" })).error,
  ]);
  assert.deepEqual([...refusals], ["Only the workspace owner or an admin can update offices"]);
  assert.equal(roomOf(userOffice).placeWord, "Reading nook");
});

// Value: protects=an owner or admin can move someone between rooms, only
// into a room that person could walk into themselves, and only within the
// workspace; the person's sessions are asked by the server, which names who
// moved them; fails_when=a member moves people, a door is overridden (the
// owner's decision 4: no door-protected rooms), a room in another workspace
// is a target, or someone who is not in a room reads as moved;
// why_new=admins move people between rooms (plan section 6);
// seam=real migrations, a recorded askSessionsToMove
test("owners and admins move someone only into a room they could walk into", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.workspaces).values({ id: "other", name: "Other", slug: "other", inviteCode: "other1", ownerId: outsider.id }).run();
  db.insert(schema.workspaceMembers).values({ workspaceId: "other", userId: outsider.id, role: "owner" }).run();
  db.insert(schema.offices).values([
    { id: "common", workspaceId: "ws", name: "Common Room" },
    { id: "focus", workspaceId: "ws", name: "Focus" },
    { id: "elsewhere", workspaceId: "other", name: "Their room" },
  ]).run();
  const ownerOffice = db.transaction((tx) => tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: owner.id, name: owner.name }));
  const userOffice = db.transaction((tx) => tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: user.id, name: user.name }));
  const door = (id, doorState) => db.update(schema.offices).set({ doorState }).where(eq(schema.offices.id, id)).run();

  const asked = [];
  const mover = (actor, where = ["office-focus"], told = where.filter((room) => room !== "office-common"), unchecked = []) => officeActionsFor(db, actor, {
    askSessionsToMove: async (userId, rooms, move) => { asked.push({ userId, rooms: [...rooms].sort(), move }); return { found: where, told, unchecked }; },
  });

  const moved = await mover(admin).moveMemberToOffice(user.id, "common");
  assert.equal(moved.success, true, moved.error);
  assert.deepEqual(asked.at(-1), {
    userId: user.id,
    rooms: ["office-common", "office-focus", `office-${ownerOffice}`, `office-${userOffice}`].sort(),
    move: { type: "move", officeId: "common", name: "Common Room", by: admin.name },
  }, "every room in the workspace is searched, and the move names the room and the mover");
  assert.equal((await mover(owner).moveMemberToOffice(user.id, "common")).success, true, "the owner too");

  asked.length = 0;
  const refused = await mover(user).moveMemberToOffice(admin.id, "common");
  assert.equal(refused.success, false, "a member cannot move people");
  assert.deepEqual(asked, [], "and nobody is asked");

  door(ownerOffice, "ask");
  assert.equal((await mover(admin).moveMemberToOffice(user.id, ownerOffice)).success, false, "not through a knock-first door");
  door(ownerOffice, "closed");
  assert.equal((await mover(admin).moveMemberToOffice(user.id, ownerOffice)).success, false, "nor a closed one");
  door(ownerOffice, "open");
  assert.equal((await mover(admin).moveMemberToOffice(user.id, ownerOffice)).success, true, "an open door is fine");
  door(userOffice, "closed");
  assert.equal((await mover(admin).moveMemberToOffice(user.id, userOffice)).success, true, "and so is their own office, door or not");

  assert.equal((await mover(admin).moveMemberToOffice(user.id, "elsewhere")).success, false, "not a room in another workspace");
  assert.equal((await mover(admin).moveMemberToOffice(outsider.id, "common")).success, false, "not someone outside the workspace");
  assert.equal((await mover(admin).moveMemberToOffice(admin.id, "common")).success, false, "you walk yourself");

  const nowhere = await mover(admin, []).moveMemberToOffice(user.id, "common");
  assert.equal(nowhere.success, false);
  assert.match(nowhere.error, /not in a room/i, "someone not in a call is not moved");
  const already = await mover(admin, ["office-common"]).moveMemberToOffice(user.id, "common");
  assert.equal(already.success, false);
  assert.match(already.error, /already/i);
  // Found but never reached is not a move.
  const unreached = await mover(admin, ["office-focus"], []).moveMemberToOffice(user.id, "common");
  assert.equal(unreached.success, false, "a send that failed is not reported as sent");
  assert.match(unreached.error, /could not reach/i);
  // Not found because a room could not be read is
  // not "not in a room".
  const unsure = await mover(admin, [], [], ["office-focus"]).moveMemberToOffice(user.id, "common");
  assert.equal(unsure.success, false);
  assert.match(unsure.error, /could not check/i);
});

// Value: protects=moves are rate-limited per mover, so a stuck script or a
// held mouse cannot bounce someone between rooms; fails_when=there is no
// limit; why_new=as above; seam=as above
test("moving people is rate-limited", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "common", workspaceId: "ws", name: "Common Room" }).run();
  const actions = officeActionsFor(db, admin, { askSessionsToMove: async () => ({ found: ["office-elsewhere"], told: ["office-elsewhere"], unchecked: [] }) });
  const results = [];
  for (let i = 0; i < 25; i++) results.push((await actions.moveMemberToOffice(user.id, "common")).success);
  assert.ok(results.slice(0, 20).every(Boolean), "a busy admin is not slowed down");
  assert.equal(results.at(-1), false, "but there is a ceiling");
});

// Added by a coverage audit.
// Extended by a coverage audit: Value: protects=nobody may watch a suspended workspace's rooms (no participants
// poll runs for it); fails_when=rostersByWorkspace builds readers from rows that skip the suspension filter;
// why_new=only callers were checked once suspended; seam=none; no_claim=the route itself (livekit.test.mjs)
// Value: protects=call access (room token, hands, deafen, call rosters, eviction) ends for a closed or suspended
// workspace and a deactivated account; fails_when=livekit/access or eviction asks for read instead of call, or
// reads raw member rows again; why_new=only removal was tested for rooms; seam=none; no_claim=the HTTP routes and
// a real LiveKit (RoomServiceClient is faked); states set directly in the database
test("a closed or suspended workspace and a deactivated account lose its calls", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "lobby", workspaceId: "ws", name: "Lobby" }).run();
  const { canAccessRoom, memberIdsForRooms } = loadSource("src/lib/livekit/access.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
  });
  const removed = [];
  const { disconnectFromWorkspaceRooms } = loadSource("src/lib/livekit/eviction.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "./index": loadSource("src/lib/livekit/index.ts"),
    "./server": { getLiveKitServerConfig: () => ({ host: "http://lk", apiKey: "k", apiSecret: "s" }) },
    "livekit-server-sdk": {
      RoomServiceClient: class {
        async listParticipants() { return [{ identity: user.id }]; }
        async removeParticipant(room, identity) { removed.push([room, identity]); }
      },
    },
  });
  const workspace = (values) => db.update(schema.workspaces).set(values).where(eq(schema.workspaces.id, "ws")).run();
  const callers = () => [...memberIdsForRooms(["office-lobby"]).get("office-lobby").callers].sort();
  const readers = () => [...memberIdsForRooms(["office-lobby"]).get("office-lobby").readers].sort();

  assert.equal(canAccessRoom(user.id, "office-lobby"), true);
  await disconnectFromWorkspaceRooms(user.id, "ws");
  assert.deepEqual(removed, [], "someone who may call is left in the room");

  db.update(schema.users).set({ status: "deactivated", deactivatedAt: new Date() }).where(eq(schema.users.id, user.id)).run();
  assert.equal(canAccessRoom(user.id, "office-lobby"), false, "a deactivated account gets no token");
  assert.deepEqual(callers(), [admin.id, owner.id], "and drops off the call roster");
  db.update(schema.users).set({ status: "active", deactivatedAt: null }).where(eq(schema.users.id, user.id)).run();

  workspace({ roomsClosedAt: new Date() });
  assert.equal(canAccessRoom(owner.id, "office-lobby"), false, "closed rooms refuse even the owner");
  assert.deepEqual(callers(), [], "a closed workspace has nobody in its calls");
  assert.deepEqual(readers(), [admin.id, owner.id, user.id], "but its members may still watch its rooms, so their polls run");
  await disconnectFromWorkspaceRooms(user.id, "ws");
  assert.deepEqual(removed, [["office-lobby", user.id]], "and a member still connected is removed");

  workspace({ roomsClosedAt: null, suspendedAt: new Date(), suspendedReason: "test" });
  assert.equal(canAccessRoom(owner.id, "office-lobby"), false, "a suspended workspace refuses calls");
  assert.deepEqual(callers(), []);
  assert.deepEqual(readers(), [], "and nobody may watch its rooms, so no poll of them runs");
});

// Added by a coverage audit.
// Value: protects=member lists and counts show active accounts only, a suspended workspace lists nobody to
// anyone, and the workspace list still shows it; fails_when=getWorkspaceMembers/getWorkspace/getMyWorkspaces
// read raw member rows or skip the read check; why_new=no caller test sets these states; seam=none;
// no_claim=the pages that render them; states set directly in the database
test("member lists and counts drop deactivated accounts and hide a suspended workspace", async (t) => {
  const db = workspaceDatabase(t);
  const asOwner = workspaceActions(db);
  const ids = async () => (await asOwner.getWorkspaceMembers("ws")).map((member) => member.id).sort();
  assert.deepEqual(await ids(), [admin.id, owner.id, user.id]);

  db.update(schema.users).set({ status: "deactivated", deactivatedAt: new Date() }).where(eq(schema.users.id, user.id)).run();
  assert.deepEqual(await ids(), [admin.id, owner.id], "a deactivated member leaves the list");
  assert.equal((await asOwner.getWorkspace("ws")).data.memberCount, 2, "and the count");
  assert.equal((await asOwner.getMyWorkspaces())[0].memberCount, 2);

  db.update(schema.workspaces).set({ roomsClosedAt: new Date() }).where(eq(schema.workspaces.id, "ws")).run();
  assert.deepEqual(await ids(), [admin.id, owner.id], "a closed workspace's members still see each other");

  db.update(schema.workspaces).set({ suspendedAt: new Date(), suspendedReason: "test" }).where(eq(schema.workspaces.id, "ws")).run();
  assert.deepEqual(await asOwner.getWorkspaceMembers("ws"), [], "a suspended workspace lists nobody, even to its owner");
  assert.equal((await asOwner.getWorkspace("ws")).success, false);
  const [listed] = await asOwner.getMyWorkspaces();
  assert.equal(listed.id, "ws", "but it stays in the owner's list");
  assert.equal(listed.memberCount, 0);
});

// Added by a coverage audit.
// Value: protects=managing rooms needs admin, which survives closure but not suspension, while moving someone
// needs their call access; fails_when=canManageWorkspace asks for call, ignores suspension, or a move skips the
// target's call check; why_new=no office action test sets these states; seam=none; no_claim=LiveKit (the move
// signal is faked); states set directly in the database
test("a closed workspace's rooms can still be managed but nobody is moved into a call", async (t) => {
  const db = workspaceDatabase(t);
  db.insert(schema.offices).values({ id: "common", workspaceId: "ws", name: "Common Room" }).run();
  const form = (values) => {
    const data = new FormData();
    for (const [key, value] of Object.entries(values)) data.set(key, value);
    return data;
  };
  const asOwner = officeActionsFor(db, owner, {
    askSessionsToMove: async () => ({ found: ["office-elsewhere"], told: ["office-elsewhere"], unchecked: [] }),
  });
  const workspace = (values) => db.update(schema.workspaces).set(values).where(eq(schema.workspaces.id, "ws")).run();
  assert.equal((await asOwner.moveMemberToOffice(user.id, "common")).success, true, "an open workspace moves people");

  workspace({ roomsClosedAt: new Date() });
  const made = await asOwner.createOffice(form({ name: "Side room", workspaceId: "ws" }));
  assert.equal(made.success, true, made.error);
  assert.equal((await asOwner.moveMemberToOffice(user.id, "common")).success, false, "but a closed one moves nobody into a call");

  workspace({ roomsClosedAt: null });
  db.update(schema.users).set({ status: "deactivated", deactivatedAt: new Date() }).where(eq(schema.users.id, user.id)).run();
  assert.equal((await asOwner.moveMemberToOffice(user.id, "common")).success, false, "nor a deactivated account");

  workspace({ suspendedAt: new Date(), suspendedReason: "test" });
  assert.equal((await asOwner.createOffice(form({ name: "Another", workspaceId: "ws" }))).success, false,
    "a suspended workspace cannot be managed");
});

// Added by a coverage audit.
// Value: protects=a suspended workspace is kept as it is: its owner is told it is suspended rather than
// that they are not the owner, an admin still gets the owner-only answer, and an invite link adds nobody;
// fails_when=deleteWorkspace drops its suspended branch, or the join's suspension check moves below the
// member insert; why_new=the status walk only sees success:false, not the reason or what was written;
// seam=none; no_claim=the pages that show these messages; suspension set directly in the database
test("a suspended workspace can't be deleted and takes no new members", async (t) => {
  const db = workspaceDatabase(t);
  db.update(schema.workspaces).set({ suspendedAt: new Date(), suspendedReason: "test" }).where(eq(schema.workspaces.id, "ws")).run();

  assert.deepEqual(await workspaceActions(db).deleteWorkspace("ws"), {
    success: false,
    error: "This workspace is suspended, so it can't be deleted.",
  });
  assert.deepEqual(await workspaceActions(db, { user: admin }).deleteWorkspace("ws"), {
    success: false,
    error: "Only the owner can delete the workspace",
  });
  assert.equal(db.select().from(schema.workspaces).all().length, 1, "the workspace is still there");

  assert.deepEqual(await workspaceActions(db, { user: outsider }).joinWorkspaceByInvite(inviteCode(db)), {
    success: false,
    error: "Invalid invite code",
  });
  assert.equal(roles(db)[outsider.id], undefined, "and nobody was added");
});
