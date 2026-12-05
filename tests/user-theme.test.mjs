import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();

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
    Object.hasOwn(dependencies, name) ? dependencies[name] : require(name);
  new Function("require", "module", "exports", outputText)(
    requireDependency,
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

const { LAST_WORKSPACE_COOKIE, workspaceSlugForTheme } = loadSource("src/lib/last-workspace.ts");

test("themed pages use the path slug, then the remembered workspace, then none", () => {
  assert.equal(LAST_WORKSPACE_COOKIE, "last_workspace");
  // A workspace route always wins over the remembered one.
  assert.equal(workspaceSlugForTheme("acme-design", "other-workspace"), "acme-design");
  // Off a workspace route the remembered workspace carries the theme.
  assert.equal(workspaceSlugForTheme(null, "acme-design"), "acme-design");
  assert.equal(workspaceSlugForTheme("", "acme-design"), "acme-design");
  // Nothing remembered: no slug, and the app default paints the page.
  assert.equal(workspaceSlugForTheme(null, null), null);
  // A cookie is client input as far as shape goes: only a canonical slug counts.
  for (const bad of ["../acme", "acme design", "acme?x", "", "ACME"]) {
    assert.equal(workspaceSlugForTheme(null, bad), null, bad);
  }
});

const themes = loadSource("src/lib/themes.ts");
const { effectiveTheme } = loadSource("src/lib/effective-theme.ts", {
  "./themes": themes,
});
const schema = loadSource("src/lib/db/schema.ts");
const tenancy = loadSource("src/lib/db/tenancy.ts", { "./schema": schema });

const owner = { id: "owner", email: "owner@example.com", name: "Olivia Owner" };
const admin = { id: "admin", email: "admin@example.com", name: "Ada Admin" };
const user = { id: "user", email: "user@example.com", name: "Uma User" };
const outsider = { id: "outsider", email: "outsider@example.com", name: "Otto" };

test("effectiveTheme: a user's own valid choice wins over the workspace default", () => {
  assert.equal(effectiveTheme("nord", "tokyo-night"), "nord");
  assert.equal(effectiveTheme("rose-pine-dawn", "gruvbox-dark"), "rose-pine-dawn");
});

test("effectiveTheme: no choice (or a retired one) follows the workspace theme", () => {
  assert.equal(effectiveTheme(null, "gruvbox-dark"), "gruvbox-dark");
  assert.equal(effectiveTheme(undefined, "nord"), "nord");
  assert.equal(effectiveTheme("retired-theme", "nord"), "nord");
  // Both stale: the app default, never an id no stylesheet answers to.
  assert.equal(effectiveTheme("retired-theme", "also-retired"), themes.DEFAULT_THEME);
  assert.equal(effectiveTheme(null, null), themes.DEFAULT_THEME);
});

function workspaceDatabase(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-user-theme-"));
  const previousMode = process.env.NODE_ENV;
  const previousPath = process.env.DATABASE_PATH;
  process.env.NODE_ENV = "development";
  process.env.DATABASE_PATH = path.join(directory, "test.db");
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
    .values({
      id: "ws",
      name: "Design Team",
      slug: "design-team",
      inviteCode: "code123",
      ownerId: owner.id,
      theme: "tokyo-night",
    })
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

function workspaceActions(db, currentUser) {
  return loadSource("src/actions/workspaces.ts", {
    "@/lib/db": { db },
    "@/lib/db/schema": schema,
    "@/lib/db/tenancy": tenancy,
    "@/lib/auth": { getCurrentUser: async () => currentUser },
    "@/lib/livekit/eviction": {
      disconnectFromWorkspaceRooms: async () => true,
      scheduleFollowUpDisconnects: () => {},
      closeRooms: async () => true,
      scheduleRoomClosures: () => {},
    },
    "next/cache": { revalidatePath: () => {} },
  });
}

function memberTheme(db, userId) {
  return db
    .select()
    .from(schema.workspaceMembers)
    .all()
    .find((row) => row.userId === userId)?.theme ?? null;
}

test("a regular member picks their own theme; nobody else's row or the workspace default moves", async (t) => {
  const db = workspaceDatabase(t);
  const asUser = workspaceActions(db, user);
  assert.deepEqual(await asUser.updateMyTheme("ws", "nord"), {
    success: true,
    data: { theme: "nord" },
  });
  assert.equal(memberTheme(db, user.id), "nord");
  assert.equal(memberTheme(db, owner.id), null);
  assert.equal(memberTheme(db, admin.id), null);
  assert.equal(db.select().from(schema.workspaces).all()[0].theme, "tokyo-night");
  // And it is read back as that member's choice, per member.
  assert.equal((await asUser.getWorkspace("ws")).data.myTheme, "nord");
  assert.equal((await workspaceActions(db, admin).getWorkspace("ws")).data.myTheme, null);
});

test("clearing the choice (null) returns the member to the workspace default", async (t) => {
  const db = workspaceDatabase(t);
  const asUser = workspaceActions(db, user);
  await asUser.updateMyTheme("ws", "nord");
  assert.deepEqual(await asUser.updateMyTheme("ws", null), {
    success: true,
    data: { theme: null },
  });
  assert.equal(memberTheme(db, user.id), null);
  assert.equal((await asUser.getWorkspace("ws")).data.myTheme, null);
});

test("a non-member cannot set a theme, and an unknown theme is refused without storing", async (t) => {
  const db = workspaceDatabase(t);
  const asOutsider = workspaceActions(db, outsider);
  assert.equal((await asOutsider.updateMyTheme("ws", "nord")).success, false);
  assert.equal((await workspaceActions(db, null).updateMyTheme("ws", "nord")).success, false);

  const asUser = workspaceActions(db, user);
  await asUser.updateMyTheme("ws", "nord");
  const refused = await asUser.updateMyTheme("ws", "not-a-theme");
  assert.equal(refused.success, false);
  assert.equal(memberTheme(db, user.id), "nord");
});

test("changing the workspace default does not overwrite a member's own choice", async (t) => {
  const db = workspaceDatabase(t);
  await workspaceActions(db, user).updateMyTheme("ws", "nord");
  assert.equal((await workspaceActions(db, owner).updateWorkspaceTheme("ws", "gruvbox-dark")).success, true);
  assert.equal(memberTheme(db, user.id), "nord");
  assert.equal(db.select().from(schema.workspaces).all()[0].theme, "gruvbox-dark");
  // Members without a choice follow the new default; the chooser does not.
  assert.equal(effectiveTheme(memberTheme(db, user.id), "gruvbox-dark"), "nord");
  assert.equal(effectiveTheme(memberTheme(db, admin.id), "gruvbox-dark"), "gruvbox-dark");
});
