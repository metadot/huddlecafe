import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { configValue, ensureInstanceSettings, instanceSummary, isAddress, parseInstanceAdmins, parseLimit, saveSignupPolicy, saveWorkspaceCreation } from "../src/lib/instance.mjs";
import { loader } from "./support/source-loader.mjs";

// Who runs an install (INSTANCE_ADMINS and stored grants), the settings row
// they keep, and the first rule built on both: who may create a workspace.

const plain = loader({});
const schema = plain("src/lib/db/schema.ts");

const people = {
  admin: { id: "admin", email: "Boss@Example.Org", name: "Bea", status: "active", instanceAdminSource: null },
  granted: { id: "granted", email: "granted@example.org", name: "Gus", status: "active", instanceAdminSource: "granted" },
  member: { id: "member", email: "member@example.org", name: "Mo", status: "active", instanceAdminSource: null },
};

function fixture(t, { wrap = (db) => db } = {}) {
  const sqlite = new Database(":memory:");
  applyMigrations(sqlite, path.resolve("drizzle"));
  sqlite.pragma("foreign_keys = ON");
  t.after(() => sqlite.close());
  const db = drizzle(sqlite, { schema });
  db.insert(schema.users).values(Object.values(people).map(({ status, instanceAdminSource, ...rest }) =>
    ({ ...rest, status, instanceAdminSource }))).run();
  let current = null;
  const load = loader({
    "@/lib/db": { db: wrap(db) },
    "@/lib/db/schema": schema,
    "@/lib/auth": { getCurrentUser: async () => current },
    "next/cache": { revalidatePath: () => {} },
  });
  return {
    sqlite,
    db,
    settings: load("src/lib/instance-settings.ts"),
    admins: load("src/lib/instance-admins.ts"),
    creation: load("src/lib/workspace-creation.ts"),
    actions: load("src/actions/workspaces.ts"),
    as: (person) => { current = db.select().from(schema.users).where(eq(schema.users.id, person.id)).get(); },
    set: (values) => db.update(schema.instanceSettings).set(values).run(),
  };
}

const form = (name) => {
  const data = new FormData();
  data.set("name", name);
  return data;
};

// Value: protects=INSTANCE_ADMINS is read the way an operator writes it; fails_when=case, spaces or a
// trailing comma change who is an admin; why_new=instance admins are new; seam=none; no_claim=sign-up
test("INSTANCE_ADMINS is a trimmed, lowercased list, and admins are listed or granted", (t) => {
  assert.deepEqual(parseInstanceAdmins(" Boss@Example.org , second@example.org,, boss@example.org "), ["boss@example.org", "second@example.org"]);
  assert.deepEqual(parseInstanceAdmins(undefined), []);
  assert.deepEqual(parseInstanceAdmins(" , "), []);
  assert.equal(isAddress("boss@example.org"), true);
  for (const slip of ["boss", "boss@team", "boss@example.org second@example.org", "@example.org"]) assert.equal(isAddress(slip), false, slip);

  const { admins } = fixture(t);
  const env = { INSTANCE_ADMINS: "boss@example.org" };
  assert.equal(admins.isInstanceAdmin(people.admin, env), true, "listed, whatever the address's case");
  assert.equal(admins.isInstanceAdmin(people.granted, env), true, "a stored grant");
  assert.equal(admins.isInstanceAdmin(people.member, env), false);
  assert.equal(admins.isInstanceAdmin({ ...people.admin, status: "deactivated" }, env), false, "never a deactivated account");
  assert.equal(admins.isInstanceAdmin(people.admin, {}), false, "unlisted once the variable changes");
});

// Value: protects=an INSTANCE_ADMINS address the start check accepts is one sign-in accepts, and quoted
// values mean what the start check took them to mean; fails_when=the check's address rule drifts from
// zod's, or a quoted limit passes the check and is then ignored; why_new=review found both; seam=none;
// no_claim=the mail an address receives
test("admin addresses follow sign-in's rule, and quoted values read the same at check time and run time", (t) => {
  const { z } = createRequire(import.meta.url)("zod");
  const signIn = z.string().email();
  for (const address of ["ops@acme.io", "a.b+c@x-y.example.org", "o'neil@example.org", "ops@acme..io", "ops@acme.io;",
    "a..b@example.org", ".a@example.org", "ops@example", "ops@-x.org", "ops", "@example.org"]) {
    assert.equal(isAddress(address), signIn.safeParse(address).success, address);
  }
  assert.equal(configValue(' "1" '), "1");
  assert.equal(configValue("'x'"), "x");
  assert.equal(configValue('"unbalanced'), '"unbalanced');
  assert.deepEqual(parseInstanceAdmins('"Ops@Acme.io, \'bea@acme.io\'"'), ["ops@acme.io", "bea@acme.io"]);
  for (const [value, limit] of [[undefined, null], ["", null], ['""', null], ['"3"', 3], ["3", 3], ["0", NaN], ["2.5", NaN], ["-1", NaN]]) {
    assert.ok(Object.is(parseLimit(value), limit), `${JSON.stringify(value)} -> ${limit}`);
  }
  const { creation, admins } = fixture(t);
  assert.equal(creation.workspaceCap({ MAX_WORKSPACES_PER_ACCOUNT: '"1"' }), 1, "a quoted cap still caps");
  assert.equal(admins.isInstanceAdmin(people.admin, { INSTANCE_ADMINS: '"boss@example.org"' }), true, "a quoted address still counts");
});

// Value: protects=a development-only bootstrap grant confers nothing in production; fails_when=any
// stored source counts everywhere; why_new=review found the comment promised it and the code did not;
// seam=none; no_claim=claiming bootstrap (sign-up, a later change)
test("a bootstrap grant counts only in development; a granted one counts everywhere", (t) => {
  const { admins } = fixture(t);
  const bootstrap = { ...people.member, instanceAdminSource: "bootstrap" };
  assert.equal(admins.isInstanceAdmin(bootstrap, { NODE_ENV: "development" }), true);
  assert.equal(admins.isInstanceAdmin(bootstrap, { NODE_ENV: "production" }), false);
  assert.equal(admins.isInstanceAdmin(people.granted, { NODE_ENV: "production" }), true);
});

// Value: protects=a missing settings row closes sign-up and creation rather than opening them, and the
// cache never serves a decision longer than 10 s; fails_when=a missing row reads as open, or a save is
// not seen; why_new=the settings row is new; seam=none; no_claim=the settings page (a later change)
test("settings fail closed without their row, and the request cache lasts 10 seconds", (t) => {
  const { db, settings, set } = fixture(t);
  assert.deepEqual(settings.readInstanceSettings(db), {
    signupPolicy: "invite_only", allowedDomains: [], allowedEmails: [], blockedDomains: [],
    workspaceCreation: "admins", signupContact: null, waitlistUrl: null, recreatedAt: null, missing: false,
  }, "a fresh install: invite only, admins create workspaces");

  set({ allowedDomains: JSON.stringify(["example.org", 7]), blockedDomains: "not json" });
  const read = settings.readInstanceSettings(db);
  assert.deepEqual([read.allowedDomains, read.blockedDomains], [["example.org"], []], "a damaged list reads as what it can");

  settings.clearInstanceSettingsCache();
  assert.equal(settings.cachedInstanceSettings(db, 1_000).workspaceCreation, "admins");
  set({ workspaceCreation: "everyone" });
  assert.equal(settings.cachedInstanceSettings(db, 10_999).workspaceCreation, "admins", "cached for 10 seconds");
  assert.equal(settings.cachedInstanceSettings(db, 11_000).workspaceCreation, "everyone", "then read again");
  set({ workspaceCreation: "admins" });
  settings.clearInstanceSettingsCache();
  assert.equal(settings.cachedInstanceSettings(db, 11_001).workspaceCreation, "admins", "a save clears it at once");

  // The page's save clears the cache the pages read even when the action and the page are separate
  // bundles, each with its own copy of the module (as Next.js builds them): two loads stand in for two bundles.
  const pageCopy = loader({ "@/lib/db": { db } })("src/lib/instance-settings.ts");
  assert.equal(pageCopy.cachedInstanceSettings(db, 11_002).workspaceCreation, "admins");
  set({ workspaceCreation: "everyone" });
  settings.clearInstanceSettingsCache();
  assert.equal(pageCopy.cachedInstanceSettings(db, 11_003).workspaceCreation, "everyone", "another copy's clear reaches this one");
  set({ workspaceCreation: "admins" });
  settings.clearInstanceSettingsCache();

  db.delete(schema.instanceSettings).run();
  const missing = settings.readInstanceSettings(db);
  assert.equal(missing.missing, true);
  assert.equal(missing.signupPolicy, "invite_only", "no row: invite only");
  assert.equal(missing.workspaceCreation, "admins", "and admins create workspaces");
});

// Value: protects=a lost settings row comes back closed and says so at start; fails_when=the row is
// recreated open, silently, or twice; why_new=start-time repair is new; seam=none; no_claim=health route
test("a missing settings row is recreated closed at start, and the start log counts the admins", (t) => {
  const { sqlite, db } = fixture(t);
  const lines = [];
  assert.equal(ensureInstanceSettings(sqlite, (line) => lines.push(line)), false, "a present row is left alone");
  assert.deepEqual(lines, []);

  db.update(schema.instanceSettings).set({ signupPolicy: "open", workspaceCreation: "everyone" }).run();
  // Boss has an account (stored as Boss@Example.Org); "second" is a typo nobody signs in with.
  assert.deepEqual(instanceSummary(sqlite, { INSTANCE_ADMINS: "boss@example.org, second@example.org" }), [
    "instance admins: 2 (env, 1 with an account), 1 (stored)",
    "sign-up: open",
    "workspace creation: everyone",
  ]);
  db.update(schema.users).set({ status: "deactivated" }).where(eq(schema.users.id, "granted")).run();
  assert.equal(instanceSummary(sqlite, {})[0], "instance admins: 0 (env, 0 with an account), 0 (stored)", "a deactivated grant does not count");
  // A bootstrap grant counts where it takes effect: in development only.
  db.update(schema.users).set({ status: "active", instanceAdminSource: "bootstrap" }).where(eq(schema.users.id, "granted")).run();
  assert.match(instanceSummary(sqlite, { NODE_ENV: "production" })[0], /, 0 \(stored\)$/, "not in production");
  assert.match(instanceSummary(sqlite, { NODE_ENV: "development" })[0], /, 1 \(stored\)$/, "in development");
  db.update(schema.users).set({ status: "deactivated", instanceAdminSource: "granted" }).where(eq(schema.users.id, "granted")).run();
  db.update(schema.users).set({ status: "deactivated" }).where(eq(schema.users.id, "admin")).run();
  assert.equal(instanceSummary(sqlite, { INSTANCE_ADMINS: "boss@example.org" })[0], "instance admins: 1 (env, 0 with an account), 0 (stored)",
    "a deactivated listed admin is not one who can act");
  db.update(schema.users).set({ status: "active" }).where(eq(schema.users.id, "admin")).run();

  db.delete(schema.instanceSettings).run();
  assert.equal(ensureInstanceSettings(sqlite, (line) => lines.push(line)), true);
  const row = db.select().from(schema.instanceSettings).get();
  assert.equal(row.signupPolicy, "invite_only");
  assert.equal(row.workspaceCreation, "admins");
  assert.ok(row.recreatedAt instanceof Date, "marked recreated");
  assert.match(row.installId, /^[0-9a-f]{32}$/);
  assert.match(lines[0], /^error\[INSTANCE_SETTINGS_RECREATED\]/);
  assert.match(lines[1], /^Fix: .*node scripts\/instance-settings\.mjs --workspace-creation everyone/, "the fix names a command that exists");
  assert.equal(ensureInstanceSettings(sqlite, () => {}), false, "and only once");
  assert.match(instanceSummary(sqlite, {})[1], /^sign-up: invite_only$/, "recreated closed");
  assert.match(instanceSummary(sqlite, {})[2], /^workspace creation: admins \(recreated at start/);
});

// Value: protects=an operator can reopen workspace creation and clear a recreated row's degraded health
// without a settings page; fails_when=the script leaves recreated_at set, accepts a bad value, or needs
// the row to exist; why_new=review found no way out of a recreated row; seam=none; no_claim=make's SSH wrapper
test("the instance settings script sets who may create workspaces and clears the recreated mark", async (t) => {
  const { sqlite, db } = fixture(t);
  const { run } = await import("../scripts/instance-settings.mjs");
  const file = path.join(mkdtempSync(path.join(tmpdir(), "instance-settings-")), "db.sqlite");
  t.after(() => rmSync(path.dirname(file), { recursive: true, force: true }));
  await sqlite.backup(file);

  db.delete(schema.instanceSettings).run();
  saveWorkspaceCreation(sqlite, "everyone");
  const row = db.select().from(schema.instanceSettings).get();
  assert.deepEqual([row.workspaceCreation, row.recreatedAt], ["everyone", null], "a missing row comes back, saved by a person");
  assert.throws(() => saveWorkspaceCreation(sqlite, "anyone"), /everyone or admins/);
  // Who may open an account is set the same way; domains waits for its list, on the settings page.
  saveSignupPolicy(sqlite, "open");
  assert.equal(db.select().from(schema.instanceSettings).get().signupPolicy, "open");
  for (const bad of ["domains", "everyone", ""]) assert.throws(() => saveSignupPolicy(sqlite, bad), /invite_only or open/, bad);

  const fresh = new Database(file);
  fresh.prepare("UPDATE instance_settings SET recreated_at = 1, workspace_creation = 'admins'").run();
  fresh.close();
  const out = [];
  run([], { dbPath: file, env: {}, out: (line) => out.push(line) });
  assert.match(out.at(-1), /^workspace creation: admins \(recreated at start/, "showing changes nothing");
  out.length = 0;
  run(["--workspace-creation", "everyone"], { dbPath: file, env: {}, out: (line) => out.push(line) });
  assert.deepEqual(out.slice(0, 1).concat(out.slice(-1)), ["Saved: workspace creation is now everyone.", "workspace creation: everyone"]);
  const check = new Database(file, { readonly: true });
  assert.equal(check.prepare("SELECT recreated_at FROM instance_settings").get().recreated_at, null, "health stops reading degraded");
  check.close();
  // A summary that cannot be read after a save warns; the save stands.
  const odd = new Database(file);
  odd.exec("ALTER TABLE users RENAME COLUMN instance_admin_source TO renamed_source");
  odd.close();
  out.length = 0;
  run(["--workspace-creation", "admins"], { dbPath: file, env: {}, out: (line) => out.push(line) });
  assert.equal(out[0], "Saved: workspace creation is now admins.");
  assert.match(out.at(-1), /^warning: could not read the summary/);
  const afterSave = new Database(file, { readonly: true });
  assert.equal(afterSave.prepare("SELECT workspace_creation FROM instance_settings").get().workspace_creation, "admins", "the save stands");
  afterSave.close();
  const restore = new Database(file);
  restore.exec("ALTER TABLE users RENAME COLUMN renamed_source TO instance_admin_source");
  restore.close();
  const bare = path.join(path.dirname(file), "bare.db");
  new Database(bare).close();
  assert.throws(() => run([], { dbPath: bare, out: () => {} }), /no instance settings yet; start the app once/);
  assert.throws(() => run(["--workspace-creation"], { dbPath: file, out: () => {} }), /Usage/);
  assert.throws(() => run([], { dbPath: path.join(path.dirname(file), "none.db"), out: () => {} }), /No database/);

  // Added by a coverage audit.
  // Value: protects=showing the settings of an install whose row is gone reports creation closed, as the app
  // reads it; fails_when=the summary's fallback goes and prints "undefined", or showing writes a row;
  // why_new=the script made a missing row reachable from the summary; seam=none; no_claim=the app's own read
  const gone = new Database(file);
  gone.prepare("DELETE FROM instance_settings").run();
  gone.close();
  out.length = 0;
  run([], { dbPath: file, env: {}, out: (line) => out.push(line) });
  assert.equal(out.at(-1), "workspace creation: admins", "no row reads as closed");
  const after = new Database(file, { readonly: true });
  assert.equal(after.prepare("SELECT count(*) AS n FROM instance_settings").get().n, 0, "showing writes nothing");
  after.close();

  // Added by a coverage audit.
  // Value: protects=`node scripts/instance-settings.mjs`, which make prod-* runs in the container, acts and
  // exits non-zero on failure; fails_when=the direct-run guard misses the script, or an error exits 0 so make
  // reports success; why_new=run() was only called in process; seam=none; no_claim=docker exec and SSH (deploy.test)
  const cli = (...args) => spawnSync(process.execPath, ["scripts/instance-settings.mjs", ...args],
    { cwd: process.cwd(), encoding: "utf8", env: { ...process.env, DATABASE_PATH: file, INSTANCE_ADMINS: "boss@example.org" } });
  const saved = cli("--workspace-creation", "everyone");
  assert.equal(saved.status, 0, saved.stderr);
  assert.deepEqual(saved.stdout.trim().split("\n"), [
    "Saved: workspace creation is now everyone.",
    "instance admins: 1 (env, 1 with an account), 1 (stored)",
    "sign-up: invite_only",
    "workspace creation: everyone",
  ]);
  const opened = cli("--signup-policy", "open");
  assert.equal(opened.status, 0, opened.stderr);
  assert.equal(opened.stdout.split("\n")[0], "Saved: sign-up is now open.");
  assert.ok(opened.stdout.includes("sign-up: open\n"), opened.stdout);
  for (const args of [["--creation", "everyone"], ["--workspace-creation", "anyone"], ["--signup-policy", "domains"], ["--signup-policy", "open", "--workspace-creation", "admins"]]) {
    const refused = cli(...args);
    assert.equal(refused.status, 1, JSON.stringify(args));
    assert.match(refused.stderr, /Usage|everyone or admins|invite_only or open/, JSON.stringify(args));
    assert.equal(refused.stdout, "", `nothing claims success for ${JSON.stringify(args)}`);
  }
  const missingDb = path.join(path.dirname(file), "absent.db");
  const absent = spawnSync(process.execPath, ["scripts/instance-settings.mjs"],
    { cwd: process.cwd(), encoding: "utf8", env: { ...process.env, DATABASE_PATH: missingDb } });
  assert.equal(absent.status, 1);
  assert.match(absent.stderr, /No database at .*absent\.db/);
  assert.equal(existsSync(missingDb), false, "a wrong path never creates an empty database");
});

// Value: protects=only instance admins create workspaces where the install says so, and the cap counts
// owned workspaces; fails_when=a member creates under admins-only, an admin is capped, or the cap
// counts something else; why_new=workspace_creation and MAX_WORKSPACES_PER_ACCOUNT are new; seam=none;
// no_claim=the rail and home page (tests/office-components.test.mjs covers the rail)
test("workspace creation follows the install's rule and its per-account cap", async (t) => {
  const f = fixture(t);
  const saved = { admins: process.env.INSTANCE_ADMINS, cap: process.env.MAX_WORKSPACES_PER_ACCOUNT };
  t.after(() => {
    for (const [name, value] of [["INSTANCE_ADMINS", saved.admins], ["MAX_WORKSPACES_PER_ACCOUNT", saved.cap]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.INSTANCE_ADMINS = "boss@example.org";
  delete process.env.MAX_WORKSPACES_PER_ACCOUNT;

  // A fresh install keeps creation to its admins.
  f.as(people.member);
  const refused = await f.actions.createWorkspace(form("Mine"));
  assert.equal(refused.success, false);
  assert.equal(refused.code, "WORKSPACE_CREATION_ADMINS_ONLY");
  assert.match(refused.error, /administrators create workspaces/);
  assert.equal(f.db.select().from(schema.workspaces).all().length, 0, "nothing was created");
  assert.equal(f.creation.offersWorkspaceCreation(f.db, people.member), false, "and no button is offered");
  // Added by a coverage audit: the button follows the same rule as the action.
  // Value: protects=admins still see the create button under admins-only, and everyone does once the install
  // opens creation, even at their cap; fails_when=the button ignores admin status, the setting, or hides on
  // the cap; why_new=only the member-refused side was asserted; seam=none; no_claim=the rail and home render
  assert.equal(f.creation.offersWorkspaceCreation(f.db, people.admin), true, "an INSTANCE_ADMINS address is offered it");
  assert.equal(f.creation.offersWorkspaceCreation(f.db, people.granted), true, "so is a stored admin");
  f.as(people.admin);
  assert.equal((await f.actions.createWorkspace(form("Listed"))).success, true, "an INSTANCE_ADMINS address may");
  f.as(people.granted);
  assert.equal((await f.actions.createWorkspace(form("Granted"))).success, true, "so may a stored admin");

  // Everyone may, up to the cap on workspaces each account owns.
  f.set({ workspaceCreation: "everyone" });
  f.as(people.member);
  process.env.MAX_WORKSPACES_PER_ACCOUNT = "1";
  assert.equal((await f.actions.createWorkspace(form("First"))).success, true);
  const capped = await f.actions.createWorkspace(form("Second"));
  assert.equal(capped.code, "WORKSPACE_LIMIT_REACHED");
  f.settings.clearInstanceSettingsCache();
  assert.equal(f.creation.offersWorkspaceCreation(f.db, people.member), true, "open creation offers the button, even at the cap");
  assert.match(capped.error, /You already own 1 workspace, the most/);
  f.as(people.admin);
  assert.equal((await f.actions.createWorkspace(form("Another"))).success, true, "instance admins are not capped");

  // The cap counts what you own now: handing one away frees a slot.
  const first = f.db.select().from(schema.workspaces).where(eq(schema.workspaces.name, "First")).get();
  f.db.update(schema.workspaces).set({ ownerId: people.admin.id }).where(eq(schema.workspaces.id, first.id)).run();
  f.as(people.member);
  assert.equal((await f.actions.createWorkspace(form("Again"))).success, true);

  // A suspended workspace frees its slot (the owner's decision); a closed one does not.
  const again = f.db.select().from(schema.workspaces).where(eq(schema.workspaces.name, "Again")).get();
  f.db.update(schema.workspaces).set({ roomsClosedAt: new Date() }).where(eq(schema.workspaces.id, again.id)).run();
  assert.equal((await f.actions.createWorkspace(form("Closed one counts"))).code, "WORKSPACE_LIMIT_REACHED");
  f.db.update(schema.workspaces).set({ suspendedAt: new Date(), suspendedReason: "test" }).where(eq(schema.workspaces.id, again.id)).run();
  assert.equal((await f.actions.createWorkspace(form("Suspended one does not"))).success, true);

  for (const [value, cap] of [["", null], ["  ", null], ["0", null], ["-2", null], ["2.5", null], ["3", 3], [" 3 ", 3]]) {
    assert.equal(f.creation.workspaceCap({ MAX_WORKSPACES_PER_ACCOUNT: value }), cap, JSON.stringify(value));
  }

  // Added by a coverage audit.
  // Value: protects=a database that cannot answer the early check gives the form its error, not a thrown
  // action; fails_when=the early check moves back outside the try; why_new=every early check above
  // answers; seam=none; no_claim=which real faults throw there (a dropped table stands in for one)
  t.mock.method(console, "error", () => {});
  f.sqlite.exec("DROP TABLE instance_settings");
  assert.deepEqual(await f.actions.createWorkspace(form("Broken")), { success: false, error: "Failed to create workspace" });
});

// Added by a coverage audit.
// Value: protects=the install's rules are decided inside the creating transaction, so a creation that passed the
// early check while another committed is still refused, and a known no never takes the write lock;
// fails_when=the in-transaction re-check is dropped as redundant, or the early refusal goes; why_new=every
// refusal above is caught by the early check alone; seam=none; no_claim=two real processes racing (simulated)
test("a creation that races past the early check is refused in its transaction, and a known no takes no lock", async (t) => {
  let beforeLock = () => {};
  let locks = 0;
  const f = fixture(t, {
    wrap: (db) => new Proxy(db, {
      get(target, property) {
        if (property === "transaction") return (body, options) => { locks += 1; beforeLock(); return target.transaction(body, options); };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  });
  const saved = { admins: process.env.INSTANCE_ADMINS, cap: process.env.MAX_WORKSPACES_PER_ACCOUNT };
  t.after(() => {
    for (const [name, value] of [["INSTANCE_ADMINS", saved.admins], ["MAX_WORKSPACES_PER_ACCOUNT", saved.cap]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.INSTANCE_ADMINS = "boss@example.org";
  process.env.MAX_WORKSPACES_PER_ACCOUNT = "1";
  const owned = () => f.db.select().from(schema.workspaces).where(eq(schema.workspaces.ownerId, people.member.id)).all().length;

  f.as(people.member);
  const early = await f.actions.createWorkspace(form("Closed"));
  assert.equal(early.code, "WORKSPACE_CREATION_ADMINS_ONLY");
  assert.equal(locks, 0, "refused before the write lock");

  // Another tab's creation commits between the early check and this one's write lock.
  f.set({ workspaceCreation: "everyone" });
  beforeLock = () => f.db.insert(schema.workspaces).values({
    id: "other-tab", name: "Other tab", slug: "other-tab", inviteCode: "othertab01", ownerId: people.member.id, createdBy: people.member.id,
  }).run();
  const raced = await f.actions.createWorkspace(form("This tab"));
  assert.equal(locks, 1);
  assert.equal(raced.code, "WORKSPACE_LIMIT_REACHED", "the transaction's answer is the one that counts");
  assert.equal(owned(), 1, "the cap of one holds");

  // An admin closes creation in the same gap.
  f.db.delete(schema.workspaces).run();
  beforeLock = () => f.set({ workspaceCreation: "admins" });
  const closed = await f.actions.createWorkspace(form("Too late"));
  assert.equal(closed.code, "WORKSPACE_CREATION_ADMINS_ONLY");
  assert.equal(owned(), 0, "nothing was created");
});
