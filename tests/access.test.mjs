import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import ts from "typescript";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";

// src/lib/access owns who may see or do what in a workspace. These tests pin
// its rules; the sweep at the end keeps every membership read going through it.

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
const access = loadSource("src/lib/access.ts", { "@/lib/db/schema": schema });

function fixture(t) {
  const sqlite = new Database(":memory:");
  applyMigrations(sqlite, path.resolve("drizzle"));
  sqlite.pragma("foreign_keys = ON");
  const db = drizzle(sqlite, { schema });
  t.after(() => sqlite.close());
  db.insert(schema.users).values([
    { id: "owner", email: "owner@example.com", name: "Olivia" },
    { id: "admin", email: "admin@example.com", name: "Ada" },
    { id: "user", email: "user@example.com", name: "Sam" },
    { id: "stale", email: "stale@example.com", name: "Old Owner" },
    { id: "outsider", email: "out@example.com", name: "Otto" },
  ]).run();
  db.insert(schema.workspaces).values([
    { id: "ws", name: "Team", slug: "team", inviteCode: "c1", ownerId: "owner" },
    { id: "other", name: "Club", slug: "club", inviteCode: "c2", ownerId: "owner" },
  ]).run();
  db.insert(schema.workspaceMembers).values([
    { workspaceId: "ws", userId: "owner", role: "owner" },
    { workspaceId: "ws", userId: "admin", role: "admin" },
    { workspaceId: "ws", userId: "user", role: "user", tenancy: "visitor" },
    // An "owner" row for someone who no longer owns the workspace.
    { workspaceId: "ws", userId: "stale", role: "owner" },
    { workspaceId: "other", userId: "owner", role: "owner" },
    { workspaceId: "other", userId: "user", role: "user" },
  ]).run();
  const set = (table, values, where) => db.update(table).set(values).where(where).run();
  return {
    db,
    deactivate: (id) => set(schema.users, { status: "deactivated", deactivatedAt: new Date() }, eq(schema.users.id, id)),
    suspend: (id) => set(schema.workspaces, { suspendedAt: new Date(), suspendedReason: "test" }, eq(schema.workspaces.id, id)),
    close: (id) => set(schema.workspaces, { roomsClosedAt: new Date() }, eq(schema.workspaces.id, id)),
  };
}

const everything = { read: true, chatWrite: true, call: true, admin: true };
const nothing = { read: false, chatWrite: false, call: false, admin: false };

// Value: protects=each role gets exactly its capabilities and workspaces.ownerId alone decides the
// owner; fails_when=a stale owner row reads as owner or a user gets admin; why_new=the access module is
// new; seam=none; no_claim=what each action does with a capability
test("an active member gets the capabilities of their role", (t) => {
  const { db } = fixture(t);
  assert.deepEqual(access.workspaceAccess(db, "owner", "ws"), { ok: true, role: "owner", tenancy: "tenant", can: everything });
  assert.deepEqual(access.workspaceAccess(db, "admin", "ws"), { ok: true, role: "admin", tenancy: "tenant", can: everything });
  assert.deepEqual(access.workspaceAccess(db, "user", "ws"),
    { ok: true, role: "user", tenancy: "visitor", can: { ...everything, admin: false } });
  assert.equal(access.workspaceAccess(db, "stale", "ws").role, "admin", "a stale owner row is an admin");
  assert.deepEqual(access.workspaceAccess(db, "outsider", "ws"), { ok: false, reason: "not_member", can: nothing });
  assert.deepEqual(access.workspaceAccess(db, "owner", "missing"), { ok: false, reason: "not_member", can: nothing });
});

// Value: protects=a deactivated account and a suspended workspace grant nothing, and a closed one
// keeps reading and managing but no chat writes or calls; fails_when=any state leaks a capability;
// why_new=the states are new; seam=none; no_claim=the pages each state shows
test("deactivation, suspension and closure take capabilities away", (t) => {
  const f = fixture(t);
  f.close("ws");
  assert.deepEqual(access.workspaceAccess(f.db, "owner", "ws"),
    { ok: true, role: "owner", tenancy: "tenant", can: { read: true, chatWrite: false, call: false, admin: true } });
  assert.deepEqual(access.workspaceAccess(f.db, "user", "ws").can, { read: true, chatWrite: false, call: false, admin: false });

  f.suspend("ws");
  assert.deepEqual(access.workspaceAccess(f.db, "owner", "ws"), { ok: false, reason: "suspended", can: nothing },
    "suspension wins over closure");
  assert.equal(access.workspaceAccess(f.db, "owner", "other").ok, true, "other workspaces stay reachable");

  f.deactivate("user");
  assert.deepEqual(access.workspaceAccess(f.db, "user", "other"), { ok: false, reason: "deactivated", can: nothing });
  assert.equal(access.hasAccess(f.db, "user", "other", "read"), false);
  assert.equal(access.hasAccess(f.db, "owner", "other", "call"), true);
});

// Value: protects=joins through activeMemberships see only active accounts in workspaces that are not
// suspended, while a closed workspace's members still see each other; fails_when=the subquery drops a
// filter; why_new=the joinable view is new; seam=none; no_claim=each caller's own query
// Extended by a coverage audit.
// Value: protects=sharesWorkspace (avatars, getUserById) holds for a closed workspace and ends on suspension
// alone or on the colleague's deactivation alone; fails_when=either side of its self-join skips a filter or
// it drops closed workspaces; why_new=the one case set both states at once; seam=none; no_claim=the callers
test("active memberships leave out deactivated accounts and suspended workspaces", (t) => {
  const f = fixture(t);
  const pairs = () => {
    const m = access.activeMemberships(f.db);
    return f.db.select({ w: m.workspaceId, u: m.userId, role: m.memberRole }).from(m).all()
      .map((r) => `${r.w}:${r.u}:${r.role}`).sort();
  };
  assert.deepEqual(pairs(), ["other:owner:owner", "other:user:user", "ws:admin:admin", "ws:owner:owner", "ws:stale:admin", "ws:user:user"],
    "roles come back effective");
  f.close("ws");
  assert.equal(access.sharesWorkspace(f.db, "owner", "admin"), true, "a closed workspace is still shared");
  f.close("other");
  f.deactivate("admin");
  f.suspend("ws");
  assert.deepEqual(pairs(), ["other:owner:owner", "other:user:user"]);
  assert.deepEqual(access.accessibleWorkspaceIds(f.db, "owner"), ["other"]);
  assert.deepEqual(access.sharedWorkspaceIds(f.db, "owner", "user"), ["other"]);
  assert.equal(access.sharesWorkspace(f.db, "owner", "user"), true);
  assert.equal(access.sharesWorkspace(f.db, "owner", "admin"), false, "a deactivated colleague is shared with nobody");
  assert.equal(access.activeMemberCount(f.db, "other"), 2);
  assert.equal(access.sharesWorkspace(f.db, "owner", "stale"), false, "a suspended workspace is shared by nobody, both accounts active");
  f.deactivate("user");
  assert.equal(access.sharesWorkspace(f.db, "owner", "user"), false, "a deactivated colleague alone ends it");
  assert.deepEqual(access.sharedWorkspaceIds(f.db, "owner", "user"), []);
});

// Added by a coverage audit.
// Value: protects=sharesWritableWorkspace (old pre-workspace DM threads) needs one workspace both share that is
// open and not suspended, with both accounts active, whichever side asks; fails_when=it joins raw memberships
// and keeps only the workspace filters, so a deactivated colleague's old thread stays writable; why_new=the
// chat tests cover closed and suspended only; seam=none; no_claim=what each chat write does with the answer
test("two people share a writable workspace only while it is open and both are active", (t) => {
  const f = fixture(t);
  assert.equal(access.sharesWritableWorkspace(f.db, "owner", "admin"), true, "both in ws, open");
  assert.equal(access.sharesWritableWorkspace(f.db, "owner", "outsider"), false, "no workspace in common");
  f.deactivate("admin");
  assert.equal(access.sharesWritableWorkspace(f.db, "owner", "admin"), false, "a deactivated colleague, in an open workspace");
  assert.equal(access.sharesWritableWorkspace(f.db, "admin", "owner"), false, "asked from either side");

  f.close("ws");
  assert.equal(access.sharesWorkspace(f.db, "owner", "user"), true);
  assert.equal(access.sharesWritableWorkspace(f.db, "owner", "user"), true, "ws is closed, other is still open");
  assert.equal(access.sharesWritableWorkspace(f.db, "owner", "stale"), false, "a closed workspace is shared but not writable");
  f.suspend("other");
  assert.equal(access.sharesWritableWorkspace(f.db, "owner", "user"), false, "closed here, suspended there");
});

// Value: protects=managing members still finds a deactivated member or one in a suspended workspace;
// fails_when=the raw row is filtered like an access read; why_new=the split is new; seam=none;
// no_claim=who may manage
test("the raw membership row is there whatever the account's state", (t) => {
  const f = fixture(t);
  f.deactivate("user");
  f.suspend("ws");
  const row = access.membershipRow(f.db, "ws", "user");
  assert.equal(row.role, "user");
  assert.equal(row.tenancy, "visitor");
  assert.equal(row.name, "Sam");
  assert.equal(row.accountStatus, "deactivated");
  assert.equal(access.membershipRow(f.db, "ws", "outsider"), undefined);
});

// Value: protects=office lookups, call rosters, the workspace list and member counts apply the same
// rules as workspaceAccess; fails_when=a batched helper drops a filter its single-row twin applies;
// why_new=the helpers are new; seam=none; no_claim=each caller's use of them
test("office access, call rosters, the workspace list and counts follow the same rules", (t) => {
  const f = fixture(t);
  f.db.insert(schema.offices).values([
    { id: "common", workspaceId: "ws", name: "Common Room" },
    { id: "den", workspaceId: "ws", name: "Olivia", ownerId: "owner" },
  ]).run();

  const den = access.officeAccess(f.db, "user", "den");
  assert.equal(den.office.id, "den");
  assert.deepEqual(den.workspace, { name: "Team", slug: "team" });
  assert.equal(den.tenantName, "Olivia");
  assert.equal(den.access.role, "user");
  assert.equal(access.officeAccess(f.db, "user", "common").tenantName, null);
  assert.deepEqual(access.officeAccess(f.db, "outsider", "den").access, { ok: false, reason: "not_member", can: nothing });
  assert.equal(access.officeAccess(f.db, "user", "missing"), undefined);

  const roster = (ids) => Object.fromEntries([...access.rostersByWorkspace(f.db, ids)].map(([id, people]) => [id, [...people.callers].sort()]));
  const watchers = (ids) => Object.fromEntries([...access.rostersByWorkspace(f.db, ids)].map(([id, people]) => [id, [...people.readers].sort()]));
  assert.deepEqual(roster(["ws", "other"]), { ws: ["admin", "owner", "stale", "user"], other: ["owner", "user"] });
  f.close("ws");
  f.deactivate("user");
  assert.deepEqual(roster(["ws", "other"]), { ws: [], other: ["owner"] }, "a closed workspace has no callers");
  assert.deepEqual(watchers(["ws", "other"]), { ws: ["admin", "owner", "stale"], other: ["owner"] }, "but still has watchers");
  assert.equal(access.officeAccess(f.db, "user", "den").access.reason, "deactivated");

  f.suspend("other");
  const listed = access.memberWorkspaces(f.db, "owner").map((row) => `${row.workspace.id}:${row.role}`).sort();
  assert.deepEqual(listed, ["other:owner", "ws:owner"], "a suspended workspace still lists, so its page can say so");
  assert.deepEqual(Object.fromEntries(access.activeMemberCounts(f.db, ["ws", "other", "none"])),
    { ws: 3, other: 0, none: 0 }, "deactivated accounts and suspended workspaces count nobody");
  assert.deepEqual(f.db.select().from(access.readableWorkspaces(f.db, "owner").as("r")).all().map((r) => r.id), ["ws"]);
});

// Value: protects=every membership read goes through src/lib/access, so its rules reach every caller;
// fails_when=someone reads workspace_members directly; why_new=34 direct reads existed; seam=none;
// no_claim=runtime behaviour (static)
test("nothing outside src/lib/access and src/lib/db reads workspace_members directly", () => {
  const offenders = [];
  const forbidden = [
    /\b(from|innerJoin|leftJoin|rightJoin|fullJoin)\(\s*(schema\.)?workspaceMembers\b/,
    /\bquery\.workspaceMembers\b/,
    /\$\{\s*(schema\.)?workspaceMembers\b/,
    // An alias reads the table under another name; returning() reads it back from a write.
    /\balias\(\s*(schema\.)?workspaceMembers\b/,
    /\b(update|delete)\(\s*(schema\.)?workspaceMembers\b[^;]*\.returning\(/,
    /\bselect[^;]*\bworkspace_members\b/i,
    /\bjoin\s+[`"]?workspace_members\b/i,
  ];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      if (statSync(file).isDirectory()) walk(file);
      else if (/\.(ts|tsx|mjs|js)$/.test(name)) {
        const rel = path.relative(process.cwd(), file);
        // The module itself and the db directory only: a sibling such as src/lib/dbutil.ts is swept.
        if (rel === path.join("src", "lib", "access.ts") || rel.startsWith(path.join("src", "lib", "db") + path.sep)) continue;
        // Comments may name the table; code may not.
        const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
        for (const pattern of forbidden) if (pattern.test(code)) offenders.push(`${rel} (${pattern.source})`);
      }
    }
  };
  walk(path.resolve("src"));
  walk(path.resolve("scripts"));
  assert.deepEqual(offenders, []);
});
