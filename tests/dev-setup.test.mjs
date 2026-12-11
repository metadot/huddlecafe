import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { TwirpError } from "livekit-server-sdk";
import { checkPort, composeProjectName, ensureLocalEnv, missingLocalSettings, resetDevelopmentDatabase, winningSetting } from "../scripts/dev.mjs";
import { diagnoseContainers, projectServicesOf } from "../scripts/doctor.mjs";
import { waitForService } from "../scripts/check-services.mts";
import { getSmtpConfig } from "../src/lib/email/config.ts";
import * as schema from "../src/lib/db/schema.ts";
import { seedDevelopmentData } from "../src/lib/db/seed.ts";

const root = process.cwd();

test("the environment template matches the Docker LiveKit credentials", () => {
  const credentials = readFileSync(path.join(root, "livekit.yaml"), "utf8")
    .match(/keys:\s*\n\s+(\w+):\s*(\S+)/);
  assert.ok(credentials);
  const [, apiKey, apiSecret] = credentials;
  const template = readFileSync(path.join(root, ".env.example"), "utf8");
  assert.ok(template.includes(`LIVEKIT_API_KEY=${apiKey}\n`));
  assert.ok(template.includes(`LIVEKIT_API_SECRET=${apiSecret}\n`));
});

test("startup rejects invalid LiveKit credentials without retrying", async () => {
  let attempts = 0;
  await assert.rejects(waitForService("LiveKit", async () => {
    attempts++;
    throw new TwirpError("Unauthorized", "invalid token", 401);
  }, false), /credentials were rejected.*LIVEKIT_API_KEY/);
  assert.equal(attempts, 1);
});

test("doctor reports a failed service with a useful next step", async () => {
  await assert.rejects(waitForService("SMTP (localhost:11025)", async () => {
    throw new Error("ECONNREFUSED");
  }, true), /SMTP.*ECONNREFUSED.*make logs/);
});

function temporaryDirectory(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-setup-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("Compose receives the same local port overrides as the app", (t) => {
  const directory = temporaryDirectory(t);
  // Use a child executable to inspect what the real Compose wrapper passes on.
  // No Docker daemon or host port is required for this regression test.
  const docker = path.join(directory, "docker");
  writeFileSync(docker, `#!/usr/bin/env node\nconsole.log(JSON.stringify({ args: process.argv.slice(2), smtp: process.env.SMTP_PORT, ui: process.env.MAILPIT_UI_PORT, project: process.env.COMPOSE_PROJECT_NAME }));\n`, { mode: 0o755 });
  writeFileSync(path.join(directory, ".env"), "SMTP_PORT=1025\nMAILPIT_UI_PORT=8025\n");
  writeFileSync(path.join(directory, ".env.local"), "SMTP_PORT=22025\nMAILPIT_UI_PORT=28025\n");
  const env = { ...process.env, PATH: `${directory}${path.delimiter}${process.env.PATH}` };
  delete env.SMTP_PORT;
  delete env.MAILPIT_UI_PORT;
  delete env.COMPOSE_PROJECT_NAME;
  delete env.NODE_ENV;
  delete env.__NEXT_PROCESSED_ENV;
  const result = spawnSync(process.execPath, [
    path.join(root, "scripts/dev.mjs"), "compose", "config", "--format", "json",
  ], { cwd: directory, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    args: ["compose", "config", "--format", "json"], smtp: "22025", ui: "28025",
    project: composeProjectName(directory),
  });
});

test("the Compose project is named after the real directory, not a symlink", (t) => {
  const directory = temporaryDirectory(t);
  const checkout = path.join(directory, "Huddle Cafe.v2");
  const link = path.join(directory, "feature-branch");
  mkdirSync(checkout);
  symlinkSync(checkout, link);
  assert.equal(composeProjectName(checkout), "huddlecafev2");
  assert.equal(composeProjectName(link), composeProjectName(checkout));
  assert.match(composeProjectName(checkout), /^[a-z0-9][a-z0-9_-]*$/);
});

function container({ name, project, service, workingDir, image, bindings = {}, published = {}, running = true }) {
  return {
    Name: `/${name}`,
    State: { Running: running },
    Config: {
      Image: image,
      Labels: {
        "com.docker.compose.project": project,
        "com.docker.compose.service": service,
        "com.docker.compose.project.working_dir": workingDir,
      },
    },
    HostConfig: { PortBindings: bindings },
    NetworkSettings: { Ports: published },
  };
}

/** What `projectServicesOf(compose config)` returns for docker-compose.yml. */
function projectServices() {
  return new Map([
    ["livekit", { image: "livekit/livekit-server:v1.13.11", ports: new Set(["7880", "7881", "7882"]) }],
    ["mailpit", { image: "axllent/mailpit:v1.33.1", ports: new Set(["11025", "18025"]) }],
  ]);
}

test("doctor reads the image and host ports Compose uses for each service", () => {
  const config = { services: {
    livekit: { image: "livekit/livekit-server:latest",
      ports: [{ target: 7880, published: "7880" }, { target: 7882, published: 7882, protocol: "udp" }] },
    mailpit: { image: "axllent/mailpit:latest", ports: [{ target: 1025, published: "11025" }, { target: 8025 }] },
  } };
  assert.deepEqual(projectServicesOf(config), new Map([
    ["livekit", { image: "livekit/livekit-server:latest", ports: new Set(["7880", "7882"]) }],
    ["mailpit", { image: "axllent/mailpit:latest", ports: new Set(["11025"]) }],
  ]));
});

test("doctor finds containers whose published ports Docker lost", (t) => {
  const directory = temporaryDirectory(t);
  const link = path.join(directory, "link");
  symlinkSync(directory, link);
  const other = path.join(directory, "other");
  mkdirSync(other);
  const options = { project: "huddlecafe", directory, services: projectServices() };
  const bound = { "1025/tcp": [{ HostIp: "0.0.0.0", HostPort: "11025" }], "8025/tcp": [{ HostIp: "::", HostPort: "18025" }] };
  const containers = [
    // Docker Desktop recorded the binding but never published it.
    container({ name: "huddlecafe-mailpit-1", project: "huddlecafe", service: "mailpit", workingDir: directory,
      bindings: { "1025/tcp": [{ HostIp: "", HostPort: "11025" }], "8025/tcp": [{ HostIp: "", HostPort: "18025" }] },
      published: { "1025/tcp": [], "8025/tcp": null } }),
    // Healthy container in this project.
    container({ name: "huddlecafe-livekit-1", project: "huddlecafe", service: "livekit", workingDir: directory,
      bindings: { "7880/tcp": [{ HostIp: "", HostPort: "7880" }] },
      published: { "7880/tcp": [{ HostIp: "0.0.0.0", HostPort: "7880" }, { HostIp: "::", HostPort: "7880" }] } }),
    // Same checkout reached through a symlink: an older project name.
    container({ name: "link-mailpit-1", project: "link", service: "mailpit", workingDir: link, bindings: bound, published: bound }),
    // Stopped containers never matter.
    container({ name: "link-livekit-1", project: "link", service: "livekit", workingDir: link, bindings: bound, published: bound, running: false }),
    // Unrelated project on one of our ports.
    container({ name: "other-mail-1", project: "other", service: "mail", workingDir: other,
      published: { "1025/tcp": [{ HostIp: "0.0.0.0", HostPort: "11025" }], "8025/tcp": [{ HostIp: "0.0.0.0", HostPort: "9025" }] } }),
    // Unrelated project on unrelated ports.
    container({ name: "other-db-1", project: "other", service: "db", workingDir: other,
      published: { "5432/tcp": [{ HostIp: "0.0.0.0", HostPort: "5432" }] } }),
  ];
  assert.deepEqual(diagnoseContainers(containers, options), {
    stale: ["mailpit"],
    sameCheckout: ["link-mailpit-1"],
    shared: [],
    conflicts: [{ name: "other-mail-1", ports: ["11025"] }],
  });
});

test("doctor shares another checkout's LiveKit and Mailpit instead of failing on the ports", (t) => {
  const directory = temporaryDirectory(t);
  const sibling = path.join(directory, "sibling");
  mkdirSync(sibling);
  const options = { project: "cairo-v1", directory, services: projectServices() };
  const smtp = { "1025/tcp": [{ HostIp: "0.0.0.0", HostPort: "11025" }] };
  const containers = [
    // Another worktree of this project: same Compose service, same image, our ports.
    container({ name: "huddlecafe-mailpit-1", project: "huddlecafe", service: "mailpit", workingDir: sibling,
      image: "axllent/mailpit:v1.33.1", bindings: smtp, published: smtp }),
    container({ name: "huddlecafe-livekit-1", project: "huddlecafe", service: "livekit", workingDir: sibling,
      image: "livekit/livekit-server:v1.13.11",
      published: { "7880/tcp": [{ HostIp: "0.0.0.0", HostPort: "7880" }, { HostIp: "::", HostPort: "7880" }] } }),
    // A service of the same name from some other stack is still a conflict.
    container({ name: "fork-mailpit-1", project: "fork", service: "mailpit", workingDir: sibling,
      image: "mailhog/mailhog:latest", published: { "8025/tcp": [{ HostIp: "0.0.0.0", HostPort: "18025" }] } }),
  ];
  assert.deepEqual(diagnoseContainers(containers, options), {
    stale: [],
    sameCheckout: [],
    shared: [
      { name: "huddlecafe-mailpit-1", service: "mailpit", directory: sibling },
      { name: "huddlecafe-livekit-1", service: "livekit", directory: sibling },
    ],
    conflicts: [{ name: "fork-mailpit-1", ports: ["18025"] }],
  });
});

test("mail defaults match the project ports and support explicit overrides", (t) => {
  const variables = ["SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASSWORD"];
  const previous = Object.fromEntries(variables.map((name) => [name, process.env[name]]));
  for (const name of variables) delete process.env[name];
  t.after(() => {
    for (const name of variables) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  });
  assert.deepEqual(getSmtpConfig(), { host: "localhost", port: 11025, secure: false });
  process.env.SMTP_HOST = "mailpit";
  process.env.SMTP_PORT = "1025";
  assert.deepEqual(getSmtpConfig(), { host: "mailpit", port: 1025, secure: false });
  process.env.SMTP_PORT = "465";
  process.env.SMTP_USER = "mailer";
  process.env.SMTP_PASSWORD = "secret";
  assert.deepEqual(getSmtpConfig(), {
    host: "mailpit", port: 465, secure: true, auth: { user: "mailer", pass: "secret" },
  });
  delete process.env.SMTP_PASSWORD;
  assert.throws(getSmtpConfig, /SMTP_USER and SMTP_PASSWORD must be configured together/);
});

function developmentDatabase(t) {
  const previousMode = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  const sqlite = new Database(":memory:");
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: path.join(root, "drizzle") });
  t.after(() => {
    sqlite.close();
    if (previousMode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousMode;
  });
  return db;
}

test("setup creates local config once and preserves developer changes", (t) => {
  const directory = temporaryDirectory(t);
  cpSync(path.join(root, ".env.example"), path.join(directory, ".env.example"));
  assert.equal(ensureLocalEnv(directory), true);
  assert.equal(readFileSync(path.join(directory, ".env.local"), "utf8"),
    readFileSync(path.join(root, ".env.example"), "utf8"));
  const custom = "DATABASE_PATH=./my-database.db\nLIVEKIT_API_KEY=custom\n";
  writeFileSync(path.join(directory, ".env.local"), custom);
  assert.equal(ensureLocalEnv(directory), false);
  assert.equal(readFileSync(path.join(directory, ".env.local"), "utf8"), custom);
});

// Value: protects=a developer whose .env.local predates INSTANCE_ADMINS is told the line to add,
// instead of quietly losing workspace creation on a new database; fails_when=the check misses the
// gap, flags a file that has it, or edits the developer's file; why_new=review found the silent loss;
// seam=none; no_claim=the make target printing it
test("setup names the settings an older environment file lacks, without editing it", (t) => {
  const directory = temporaryDirectory(t);
  cpSync(path.join(root, ".env.example"), path.join(directory, ".env.example"));
  const old = "DATABASE_PATH=./my-database.db\n";
  writeFileSync(path.join(directory, ".env.local"), old);
  assert.deepEqual(missingLocalSettings(directory, {}), ["INSTANCE_ADMINS=admin@huddlecafe.local"]);
  assert.equal(readFileSync(path.join(directory, ".env.local"), "utf8"), old, "the file is the developer's");
  assert.deepEqual(missingLocalSettings(directory, { INSTANCE_ADMINS: "me@example.org" }), [], "set in the shell");
  for (const written of ["export INSTANCE_ADMINS=me@example.org", "INSTANCE_ADMINS = me@example.org"]) {
    writeFileSync(path.join(directory, ".env.local"), `${old}${written}\n`);
    assert.deepEqual(missingLocalSettings(directory, {}), [], `read as dotenv does: ${written}`);
  }
  writeFileSync(path.join(directory, ".env.local"), `${old}INSTANCE_ADMINS=\n`);
  assert.deepEqual(missingLocalSettings(directory, {}), ["INSTANCE_ADMINS=admin@huddlecafe.local"], "an empty value names nobody");
  assert.deepEqual(missingLocalSettings(directory, { INSTANCE_ADMINS: "" }), ["INSTANCE_ADMINS=admin@huddlecafe.local"], "nor does an empty shell value");
  // Added by a coverage audit.
  // Value: protects=an empty INSTANCE_ADMINS reads as missing wherever it sits in the file, as Next.js
  // reads it; fails_when=the match runs past the line end into the next line, or counts empty quotes or a
  // comment as a value; why_new=the empty line was only tested last in the file; seam=none; no_claim=other
  // dotenv syntax (multi-line values, variable expansion)
  for (const written of ["INSTANCE_ADMINS=\nSMTP_HOST=localhost", 'INSTANCE_ADMINS=""', "INSTANCE_ADMINS= # nobody yet"]) {
    writeFileSync(path.join(directory, ".env.local"), `${old}${written}\n`);
    assert.deepEqual(missingLocalSettings(directory, {}), ["INSTANCE_ADMINS=admin@huddlecafe.local"], `Next.js reads it as empty: ${JSON.stringify(written)}`);
  }
  writeFileSync(path.join(directory, ".env.local"), `${old}INSTANCE_ADMINS=me@example.org\n`);
  writeFileSync(path.join(directory, ".env"), "INSTANCE_ADMINS=\n");
  assert.deepEqual(missingLocalSettings(directory, {}), [], "the first file in Next's order wins");
  writeFileSync(path.join(directory, ".env.local"), old);
  writeFileSync(path.join(directory, ".env"), "INSTANCE_ADMINS=me@example.org\n");
  assert.deepEqual(missingLocalSettings(directory, {}), [], "set in another file Next.js reads");
  writeFileSync(path.join(directory, ".env.development.local"), "INSTANCE_ADMINS=\n");
  assert.deepEqual(missingLocalSettings(directory, {}), ["INSTANCE_ADMINS=admin@huddlecafe.local"],
    "an empty value in an earlier file wins, as in Next.js");
  assert.deepEqual(missingLocalSettings(directory, { INSTANCE_ADMINS: "me@example.org" }), [], "and the shell beats every file");
});

// Value: protects=make setup tells a developer where to fix an empty INSTANCE_ADMINS, not just to add a
// line to .env.local that an earlier file or the shell would override; fails_when=the message names
// .env.local when the empty value is elsewhere; why_new=review found the advice could not work;
// seam=none; no_claim=what a developer does with it
test("setup names where an empty INSTANCE_ADMINS comes from", (t) => {
  const directory = temporaryDirectory(t);
  cpSync(path.join(root, ".env.example"), path.join(directory, ".env.example"));
  writeFileSync(path.join(directory, ".env.local"), "DATABASE_PATH=./db.sqlite\n");
  const run = (env = {}) => {
    const shell = { ...process.env, ...env };
    if (!("INSTANCE_ADMINS" in env)) delete shell.INSTANCE_ADMINS;
    return spawnSync(process.execPath, [path.join(root, "scripts/dev.mjs"), "env"], { cwd: directory, env: shell, encoding: "utf8" }).stdout;
  };
  assert.match(run(), /predate INSTANCE_ADMINS\. Add this line to \.env\.local:\n  INSTANCE_ADMINS=admin@huddlecafe\.local/);
  writeFileSync(path.join(directory, ".env.development.local"), "INSTANCE_ADMINS=\n");
  assert.deepEqual(winningSetting(directory, {}, "INSTANCE_ADMINS"), { source: ".env.development.local", value: "" });
  assert.match(run(), /INSTANCE_ADMINS is empty in \.env\.development\.local, which Next\.js reads first/);
  assert.match(run({ INSTANCE_ADMINS: "" }), /INSTANCE_ADMINS is empty in your shell/);
  writeFileSync(path.join(directory, ".env.development.local"), "INSTANCE_ADMINS=me@example.org\n");
  assert.doesNotMatch(run(), /INSTANCE_ADMINS/, "nothing to say once it has a value");
});

test("setup respects an existing .env instead of shadowing its values", (t) => {
  const directory = temporaryDirectory(t);
  writeFileSync(path.join(directory, ".env"), "DATABASE_PATH=./existing.db\n");
  assert.equal(ensureLocalEnv(directory), false);
  assert.equal(existsSync(path.join(directory, ".env.local")), false);
});

// Extended by a coverage audit.
// Value: protects=seeded non-owner members get role "user" (not the legacy "member"); fails_when=seed.ts
// inserts a role the role UI and admin checks don't know; why_new=only the admin's "owner" role was
// asserted; seam=none; no_claim=the rest of the seed payload
test("fresh migrations and seeds create a usable admin workspace and rooms", (t) => {
  const db = developmentDatabase(t);
  const result = seedDevelopmentData(db);
  const admin = db.select().from(schema.users).where(eq(schema.users.email, result.adminEmail)).get();
  assert.equal(result.adminEmail, "admin@huddlecafe.local");
  assert.equal(db.select().from(schema.users).all().length, 3);
  const workspace = db.select().from(schema.workspaces).get();
  assert.equal(workspace.id, result.workspaceId);
  assert.equal(workspace.ownerId, admin.id);
  assert.equal(workspace.createdBy, admin.id);
  assert.equal(workspace.defaultOfficeId, "dev-office-0", "invitees land in the Common Room");
  const members = db.select().from(schema.workspaceMembers).all();
  assert.equal(members.length, 3);
  // Admin owns the workspace, Alex is a second admin, Sam an ordinary member.
  const roleOf = (userId) => members.find((member) => member.userId === userId).role;
  assert.equal(roleOf(admin.id), "owner");
  assert.equal(roleOf("dev-alex"), "admin");
  assert.equal(roleOf("dev-sam"), "user");
  // Shared rooms first, then a personal office for each seeded tenant, named
  // after them. Shared rooms have no owner; personal ones belong to their person.
  const offices = db.select().from(schema.offices).orderBy(schema.offices.sortOrder).all();
  assert.deepEqual(offices.map((office) => office.name), ["Common Room", "Theater", "Focus", "Admin", "Alex", "Sam"]);
  assert.deepEqual(offices.slice(0, 3).map((office) => office.ownerId), [null, null, null]);
  assert.deepEqual(offices.slice(3).map((office) => office.ownerId), [admin.id, "dev-alex", "dev-sam"]);
  for (const member of members) assert.equal(member.tenancy, "tenant");
});

// Extended by a coverage audit.
// Value: protects=re-seeding keeps a workspace's chosen default room; fails_when=the seed's
// default-room update drops its "only when unset" guard and resets it to the Common Room;
// why_new=only a fresh seed asserted the default room; seam=none; no_claim=a UI to choose it (none yet)
test("repeated seeds reuse the existing admin and preserve edits and other workspaces", (t) => {
  const db = developmentDatabase(t);
  db.insert(schema.users).values({ id: "existing-admin", email: "admin@huddlecafe.local", name: "My Admin" }).run();
  db.insert(schema.workspaces).values({
    id: "other-workspace", name: "My workspace", slug: "my-workspace", ownerId: "existing-admin", inviteCode: "other-invite",
  }).run();
  seedDevelopmentData(db);
  const inviteCode = db.select().from(schema.workspaces).where(eq(schema.workspaces.id, "dev-workspace")).get().inviteCode;
  db.update(schema.workspaces).set({ name: "Renamed workspace" }).where(eq(schema.workspaces.id, "dev-workspace")).run();
  db.update(schema.offices).set({ name: "Renamed Common Room" }).where(eq(schema.offices.id, "dev-office-0")).run();
  db.update(schema.workspaces).set({ defaultOfficeId: "dev-office-1" }).where(eq(schema.workspaces.id, "dev-workspace")).run();
  seedDevelopmentData(db);
  assert.equal(db.select().from(schema.users).all().length, 3);
  assert.equal(db.select().from(schema.users).where(eq(schema.users.id, "existing-admin")).get().name, "My Admin");
  assert.equal(db.select().from(schema.workspaces).all().length, 2);
  const workspace = db.select().from(schema.workspaces).where(eq(schema.workspaces.id, "dev-workspace")).get();
  assert.equal(workspace.name, "Renamed workspace");
  assert.equal(workspace.inviteCode, inviteCode);
  assert.equal(workspace.ownerId, "existing-admin");
  assert.equal(workspace.defaultOfficeId, "dev-office-1", "re-seeding keeps a chosen default room");
  // Three shared rooms plus one office per tenant, and re-seeding added none.
  assert.equal(db.select().from(schema.offices).all().length, 6);
  assert.equal(db.select().from(schema.offices).where(eq(schema.offices.id, "dev-office-0")).get().name, "Renamed Common Room");
  // The reused admin's office is theirs, named for the account as it already was.
  assert.equal(db.select().from(schema.offices).where(eq(schema.offices.ownerId, "existing-admin")).all().length, 1);
  assert.equal(db.select().from(schema.workspaceMembers).all().length, 3);
});

// Value: protects=re-seeding a database whose seed users carry an older email (every dev database
// from before an earlier change of the seed emails) reuses them instead of crashing; fails_when=seed.ts only
// ignores email conflicts, so the fixed id "dev-alex" dies with UNIQUE constraint failed: users.id;
// why_new=`make seed` died on every existing dev database; seam=none; no_claim=workspace and office rows
test("repeated seeds reuse seed users whose email changed since the last seed", (t) => {
  const db = developmentDatabase(t);
  db.insert(schema.users).values({ id: "dev-alex", email: "alex@officespace.local", name: "Alex (edited)" }).run();
  const result = seedDevelopmentData(db);
  assert.equal(db.select().from(schema.users).all().length, 3);
  const alex = db.select().from(schema.users).where(eq(schema.users.id, "dev-alex")).get();
  assert.equal(alex.email, "alex@officespace.local", "the existing account keeps its email");
  assert.equal(alex.name, "Alex (edited)", "the existing account keeps its edits");
  const members = db.select().from(schema.workspaceMembers)
    .where(eq(schema.workspaceMembers.workspaceId, result.workspaceId)).all();
  assert.ok(members.some((member) => member.userId === "dev-alex"), "the reused account joins the dev workspace");
});

// Value: protects=Alex seeds as an admin even when the account already exists under another id,
// for instance because the second development login created it before the first seed; fails_when=
// the role is keyed on the seed id "dev-alex", so a reused account seeds as an ordinary member and
// the second browser cannot do admin things; why_new=the second development login; seam=none
test("a reused Alex account still seeds as an admin", (t) => {
  const db = developmentDatabase(t);
  db.insert(schema.users).values({ id: "made-by-login", email: "alex@huddlecafe.local", name: "Alex" }).run();
  const result = seedDevelopmentData(db);
  const alex = db.select().from(schema.workspaceMembers)
    .where(eq(schema.workspaceMembers.workspaceId, result.workspaceId)).all()
    .find((member) => member.userId === "made-by-login");
  assert.equal(alex.role, "admin");
});

// Value: protects=a dev database seeded when Alex was an ordinary member gets Alex promoted once,
// by migration, and a later deliberate demotion survives re-seeding; fails_when=Alex stays a plain
// member (the second admin login cannot do admin things) or every seed re-promotes Alex; why_new=
// found in review; seam=none; no_claim=other workspaces (the migration matches
// only the seeded dev workspace)
test("an Alex seeded as a member is promoted once, and a later demotion sticks", (t) => {
  const db = developmentDatabase(t);
  // The databases this migration was written for were seeded when Alex's email was
  // alex@dropin.local; the seed keeps an existing account's email.
  db.insert(schema.users).values({ id: "dev-alex", email: "alex@dropin.local", name: "Alex" }).run();
  const result = seedDevelopmentData(db);
  const alexRole = () => db.select().from(schema.workspaceMembers)
    .where(eq(schema.workspaceMembers.workspaceId, result.workspaceId)).all()
    .find((member) => member.userId === "dev-alex").role;
  db.update(schema.workspaceMembers).set({ role: "user" })
    .where(eq(schema.workspaceMembers.userId, "dev-alex")).run();
  db.$client.exec(readFileSync(path.join(root, "drizzle/0011_promote_seeded_alex.sql"), "utf8"));
  assert.equal(alexRole(), "admin", "the migration promotes the old seeded member");

  db.update(schema.workspaceMembers).set({ role: "user" })
    .where(eq(schema.workspaceMembers.userId, "dev-alex")).run();
  seedDevelopmentData(db);
  assert.equal(alexRole(), "user", "re-seeding keeps a deliberate demotion");
});

// Value: protects=re-seeding keeps a visitor a visitor, without recreating the room that was
// deleted to make them one; fails_when=the seed ensures an office for every seed member regardless
// of tenancy, leaving a visitor with a room nobody can then give them; why_new=found in review;
// seam=none
test("re-seeding leaves a visitor without a room", (t) => {
  const db = developmentDatabase(t);
  const result = seedDevelopmentData(db);
  db.delete(schema.offices).where(eq(schema.offices.ownerId, "dev-sam")).run();
  db.update(schema.workspaceMembers).set({ tenancy: "visitor" })
    .where(eq(schema.workspaceMembers.userId, "dev-sam")).run();
  seedDevelopmentData(db);
  assert.equal(db.select().from(schema.offices).where(eq(schema.offices.ownerId, "dev-sam")).all().length, 0);
  const sam = db.select().from(schema.workspaceMembers)
    .where(eq(schema.workspaceMembers.workspaceId, result.workspaceId)).all()
    .find((member) => member.userId === "dev-sam");
  assert.equal(sam.tenancy, "visitor");
});

const doorOf = (db, ownerId) =>
  db.select().from(schema.offices).where(eq(schema.offices.ownerId, ownerId)).get().doorState;

// Value: protects=the quick start's "knock on Admin's door" step has a knock-first door to knock on
// in a fresh development database; fails_when=the seed leaves Admin's office at ensureTenantOffice's
// open default, so the second browser walks straight in; why_new=open-source quick start; seam=none
test("a fresh seed gives Admin's office a knock-first door and leaves the others open", (t) => {
  const db = developmentDatabase(t);
  seedDevelopmentData(db);
  assert.equal(doorOf(db, "dev-admin"), "ask");
  assert.equal(doorOf(db, "dev-alex"), "open");
  assert.equal(doorOf(db, "dev-sam"), "open");
});

// Value: protects=re-seeding never overwrites a door someone set by hand; fails_when=the seed sets
// Admin's door on every run; why_new=the knock-first seed door; seam=none
test("an edited door on Admin's office survives a re-seed", (t) => {
  const db = developmentDatabase(t);
  seedDevelopmentData(db);
  db.update(schema.offices).set({ doorState: "open" }).where(eq(schema.offices.ownerId, "dev-admin")).run();
  seedDevelopmentData(db);
  assert.equal(doorOf(db, "dev-admin"), "open");
});

// Value: protects=only a seed that creates the dev workspace sets the door; an existing database
// whose Admin office went missing gets it back through ensureTenantOffice with the default door;
// fails_when=the seed sets knock first whenever Admin's office is missing; why_new=the knock-first
// seed door; seam=none
test("an Admin office repaired on an existing database keeps ensureTenantOffice's default door", (t) => {
  const db = developmentDatabase(t);
  seedDevelopmentData(db);
  db.delete(schema.offices).where(eq(schema.offices.ownerId, "dev-admin")).run();
  seedDevelopmentData(db);
  assert.equal(doorOf(db, "dev-admin"), "open");
});

test("seed CLI loads .env.local and migrates the same configured database on repeated runs", (t) => {
  const directory = temporaryDirectory(t);
  cpSync(path.join(root, "drizzle"), path.join(directory, "drizzle"), { recursive: true });
  writeFileSync(path.join(directory, ".env.local"), "DATABASE_PATH=./custom/seeded.db\n");
  const env = { ...process.env };
  delete env.NODE_ENV;
  delete env.DATABASE_PATH;
  delete env.__NEXT_PROCESSED_ENV;
  for (let run = 0; run < 2; run++) {
    const result = spawnSync(process.execPath, [
      "--import", import.meta.resolve("tsx"), path.join(root, "src/lib/db/migrate.ts"), "--seed",
    ], { cwd: directory, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  }
  assert.equal(existsSync(path.join(directory, "data/dropin.db")), false);
  const sqlite = new Database(path.join(directory, "custom/seeded.db"), { readonly: true });
  try {
    const db = drizzle(sqlite, { schema });
    assert.equal(db.select().from(schema.users).all().length, 3);
    assert.equal(db.select().from(schema.workspaces).all().length, 1);
    // Two runs, still one office per tenant: three shared plus three personal.
    assert.equal(db.select().from(schema.offices).all().length, 6);
  } finally {
    sqlite.close();
  }
});

test("production seed CLI refuses before creating a database", (t) => {
  const directory = temporaryDirectory(t);
  const databasePath = path.join(directory, "must-not-exist.db");
  const result = spawnSync(process.execPath, [
    "--import", import.meta.resolve("tsx"), path.join(root, "src/lib/db/migrate.ts"), "--seed",
  ], {
    cwd: directory,
    env: { ...process.env, NODE_ENV: "production", DATABASE_PATH: databasePath },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Development seeds require NODE_ENV=development/);
  assert.equal(existsSync(databasePath), false);
});

// Value: protects=make db-reload-dev deletes the configured database plus SQLite's WAL sidecars, and the
// seed that follows starts from scratch; fails_when=dev.mjs ignores .env.local and deletes the default
// path, or leaves a -wal file whose frames resurrect old rows; why_new=new target; seam=none;
// no_claim=the Makefile recipe ordering (read as text below)
test("make db-reload-dev deletes the configured database and its WAL files before reseeding", (t) => {
  const directory = temporaryDirectory(t);
  mkdirSync(path.join(directory, "custom"));
  writeFileSync(path.join(directory, ".env.local"), "DATABASE_PATH=./custom/reload.db\n");
  for (const suffix of ["", "-wal", "-shm"]) {
    writeFileSync(path.join(directory, `custom/reload.db${suffix}`), "stale");
  }
  writeFileSync(path.join(directory, "data.db"), "unrelated");
  const env = { ...process.env };
  delete env.NODE_ENV;
  delete env.DATABASE_PATH;
  delete env.__NEXT_PROCESSED_ENV;
  const result = spawnSync(process.execPath, [path.join(root, "scripts/dev.mjs"), "db-reset"], {
    cwd: directory, env, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Deleted custom\/reload\.db \(3 file\(s\)\)/);
  for (const suffix of ["", "-wal", "-shm"]) {
    assert.equal(existsSync(path.join(directory, `custom/reload.db${suffix}`)), false);
  }
  assert.equal(existsSync(path.join(directory, "data.db")), true, "only the configured database is deleted");

  const again = spawnSync(process.execPath, [path.join(root, "scripts/dev.mjs"), "db-reset"], {
    cwd: directory, env, encoding: "utf8",
  });
  assert.equal(again.status, 0, again.stderr || again.stdout);
  assert.match(again.stdout, /nothing to delete/);

  const makefile = readFileSync(path.join(root, "Makefile"), "utf8");
  assert.match(makefile, /^db-reload-dev:\n\tnode scripts\/dev\.mjs db-reset\n\tpnpm db:seed$/m,
    "the reset runs before the seed so the seed sees an empty database");
});

test("database reset refuses outside development and deletes nothing", async (t) => {
  const directory = temporaryDirectory(t);
  const databasePath = path.join(directory, "keep.db");
  writeFileSync(databasePath, "keep");
  const previous = { NODE_ENV: process.env.NODE_ENV, DATABASE_PATH: process.env.DATABASE_PATH };
  process.env.NODE_ENV = "production";
  process.env.DATABASE_PATH = databasePath;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  await assert.rejects(resetDevelopmentDatabase(directory), /Database reset requires NODE_ENV=development/);
  assert.equal(existsSync(databasePath), true);
});

test("make dev stops early with a next step when the app port is taken", async () => {
  const { createServer } = await import("node:net");
  const holder = createServer();
  await new Promise((resolve) => holder.listen(0, resolve));
  const { port } = holder.address();
  await assert.rejects(checkPort(port), new RegExp(`Port ${port} is already in use[\\s\\S]*make dev PORT=${port + 1}`));
  holder.close();
  await new Promise((resolve) => holder.once("close", resolve));
  await checkPort(port);
});

test("production Compose retires the gate setting and retains required service inputs", () => {
  const compose = readFileSync(path.join(root, "docker-compose.production.yml"), "utf8");
  const appEnv = compose.slice(compose.indexOf("  app:"), compose.indexOf("  livekit:"));
  assert.match(appEnv, /GATE_PASSWORD:\s*\$\{GATE_PASSWORD:-\}/);
  for (const required of ["LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "SMTP_HOST", "SMTP_FROM"]) {
    assert.match(appEnv, new RegExp(`${required}:\\s*\\$\\{${required}:\\?`), `${required} must be required`);
  }
});

// Value: protects=the gitignored files a new Conductor workspace is given — `Makefile.local`,
// without which every `make prod-*` target refuses, and `.env*`, without which
// it has no dev env; fails_when=`file_include_globs` drifts below `[scripts]`, where TOML folds
// a bare key into the table above it and Conductor never reads it, or `.env*` is dropped on the
// assumption that listing globs adds to the built-in default when it replaces it;
// why_new=both failure modes are silent — the file still parses, the app still builds, and you
// find out when a workspace you make next week cannot reach the server or has no environment;
// seam=the committed settings file, read as text (no TOML parser ships with Node 24 and the repo
// has no toml dependency, so this follows the .env.example/livekit.yaml checks above);
// no_claim=that Conductor honours the setting — that is the app's behaviour, not this repo's
test("new Conductor workspaces are given Makefile.local and the env files", () => {
  const settings = readFileSync(path.join(root, ".conductor/settings.local.toml"), "utf8");

  const key = settings.indexOf("file_include_globs");
  assert.ok(key !== -1, "the copy list exists");
  const firstTable = settings.search(/^\[/m);
  assert.ok(firstTable === -1 || key < firstTable,
    "file_include_globs is top level: a bare key after [scripts] becomes scripts.file_include_globs, silently");

  const globs = settings.slice(key).match(/"""\n([\s\S]*?)"""/);
  assert.ok(globs, "the copy list is a multi-line string");
  const listed = globs[1].split("\n").map((line) => line.trim()).filter(Boolean);
  assert.ok(listed.includes("Makefile.local"),
    `Makefile.local carries PROD_HOST and PROD_KEY; the make prod-* targets refuse without it (listed: ${listed.join(", ")})`);
  assert.ok(listed.some((glob) => glob.startsWith(".env")),
    `listing globs replaces Conductor's built-in .env* default rather than adding to it (listed: ${listed.join(", ")})`);
});

/** Run a recipe under the real Makefile and return what its shell sees. */
function makeRecipe(t, recipe, env = process.env) {
  const directory = temporaryDirectory(t);
  const probe = path.join(directory, "probe.mk");
  writeFileSync(probe, `include ${path.join(root, "Makefile")}\nprobe:\n\t@${recipe}\n`);
  return spawnSync("make", ["--no-print-directory", "-f", probe, "probe"], { cwd: root, env, encoding: "utf8" });
}

const ciWorkflow = () => readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");

/** The lines of one top-level job in ci.yml, read as text (no YAML parser ships with Node). */
function ciJob(name) {
  const workflow = ciWorkflow();
  const start = workflow.search(new RegExp(`^  ${name}:\\n`, "m"));
  assert.ok(start !== -1, `ci.yml has a ${name} job`);
  const rest = workflow.slice(start + 1);
  const end = rest.search(/^ {2}\S/m);
  return end === -1 ? rest : rest.slice(0, end);
}

// Value: protects=Next.js telemetry stays off everywhere this repo starts Next.js for you;
// fails_when=the Makefile export, the CI env or the Conductor command loses the variable;
// why_new=the release says nothing leaves a self-hosted copy without the operator's say;
// seam=the Makefile is run through a probe target, CI and Conductor are read as text;
// no_claim=a bare `pnpm dev`, which follows the developer's own Next.js setting
test("telemetry is off for make dev, make check, CI and the Conductor run command", (t) => {
  const env = { ...process.env };
  delete env.NEXT_TELEMETRY_DISABLED;
  const probe = makeRecipe(t, `printf '%s' "$$NEXT_TELEMETRY_DISABLED"`, env);
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout, "1", "every Make recipe, make dev and make check included, runs with telemetry off");

  assert.match(ciWorkflow(), /^env:\n(?: {2}.*\n)*? {2}NEXT_TELEMETRY_DISABLED: "?1"?\n/m,
    "ci.yml sets NEXT_TELEMETRY_DISABLED for every job");

  const settings = readFileSync(path.join(root, ".conductor/settings.local.toml"), "utf8");
  const command = settings.slice(settings.indexOf("[scripts.run.dev]")).match(/^command = (.*)$/m)?.[1] ?? "";
  assert.match(command, /\bNEXT_TELEMETRY_DISABLED=1\b.*\bpnpm dev\b/, `the Conductor run command: ${command}`);
});

// Added by a coverage audit.
// Value: protects=on a port other than 3000, sign-in and invite links point at the port the app
// runs on; fails_when=make dev's APP_URL export or the Conductor command's APP_URL is dropped or
// renamed, so links fall back to localhost:3000; why_new=neither was checked; seam=a probe
// prerequisite of dev that stops make before dev's recipe; no_claim=the app reading APP_URL
// (public-urls tests)
test("make dev and the Conductor run command send links to the port the app runs on", (t) => {
  const directory = temporaryDirectory(t);
  const probe = path.join(directory, "probe.mk");
  writeFileSync(probe, `include ${path.join(root, "Makefile")}\ndev: probe\nprobe:\n\t@printf '%s' "$$APP_URL"; exit 3\n`);
  const env = { ...process.env };
  delete env.APP_URL;
  const run = spawnSync("make", ["--no-print-directory", "-f", probe, "PORT=4123", "dev"], { cwd: root, env, encoding: "utf8" });
  assert.equal(run.stdout, "http://localhost:4123", `make dev PORT=4123 exports the app address: ${run.stderr}`);

  const settings = readFileSync(path.join(root, ".conductor/settings.local.toml"), "utf8");
  const command = settings.slice(settings.indexOf("[scripts.run.dev]")).match(/^command = (.*)$/m)?.[1] ?? "";
  assert.match(command, /\bAPP_URL="http:\/\/localhost:\$CONDUCTOR_PORT".*\bpnpm dev --port "\$CONDUCTOR_PORT"/, `the Conductor run command: ${command}`);
});

// Value: protects=the quick start is not an open door on a cloud VM or a café network: development
// mode has no gate and a one-click admin sign-in; fails_when=a Compose port or `next dev` binds every
// interface by default, or DEV_HOST stops opening them; why_new=Docker and `next dev` both default to
// 0.0.0.0; seam=the real `dev` script run by sh with a stand-in `next`, and the Compose file through
// `docker compose config` when Docker is installed; no_claim=that a second device can then join a call
// (that also needs LIVEKIT_URL pointing at this machine)
test("the quick start listens on this machine only unless DEV_HOST opens it", (t) => {
  const bin = temporaryDirectory(t);
  writeFileSync(path.join(bin, "next"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
  const { scripts } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const dev = (host) => {
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    delete env.DEV_HOST;
    if (host) env.DEV_HOST = host;
    // pnpm runs a script through sh and appends the caller's arguments, as make dev does with --port.
    const result = spawnSync("sh", ["-c", `${scripts.dev} --port 3123`], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split("\n");
  };
  assert.deepEqual(dev(), ["dev", "--hostname", "127.0.0.1", "--port", "3123"]);
  assert.deepEqual(dev("0.0.0.0"), ["dev", "--hostname", "0.0.0.0", "--port", "3123"]);

  const compose = readFileSync(path.join(root, "docker-compose.yml"), "utf8");
  const ports = [...compose.matchAll(/^ {6}- "([^"]+)"/gm)].map(([, port]) => port);
  assert.equal(ports.length, 5, `every published port is checked (found: ${ports.join(", ")})`);
  for (const port of ports) {
    assert.ok(port.startsWith("${DEV_HOST:-127.0.0.1}:"), `${port} is published on loopback by default`);
  }

  const docker = spawnSync("docker", ["compose", "version"], { encoding: "utf8" });
  if (docker.error || docker.status !== 0) return t.diagnostic("Docker Compose is not installed; checked the file as text only.");
  const published = (host) => {
    const env = { ...process.env };
    delete env.DEV_HOST;
    if (host) env.DEV_HOST = host;
    const result = spawnSync("docker", ["compose", "-f", "docker-compose.yml", "config", "--format", "json"], {
      cwd: root, env, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return Object.values(JSON.parse(result.stdout).services).flatMap((service) => service.ports.map((port) => port.host_ip));
  };
  assert.deepEqual(new Set(published()), new Set(["127.0.0.1"]));
  assert.deepEqual(new Set(published("0.0.0.0")), new Set(["0.0.0.0"]));
});

// Value: protects=a fresh clone runs the LiveKit and Mailpit it was tested with; fails_when=an image
// floats on :latest (or has no tag) and the next pull changes the quick start under everyone;
// why_new=both development images were :latest; seam=docker-compose.yml read as text;
// no_claim=that the pinned versions are the newest
test("the development images are pinned to a version", () => {
  const compose = readFileSync(path.join(root, "docker-compose.yml"), "utf8");
  const images = [...compose.matchAll(/^ {4}image: (\S+)$/gm)].map(([, image]) => image);
  assert.equal(images.length, 2, `LiveKit and Mailpit (found: ${images.join(", ")})`);
  for (const image of images) assert.match(image, /^[\w./-]+:v\d+\.\d+\.\d+$/, `${image} names an exact version`);
});

// Value: protects=one command a contributor runs before a PR does what CI does, with the same safe
// build environment; fails_when=a step is dropped from make check, the build loses the throwaway
// database or needs public URLs again, or CI goes back to its own list of steps and the two drift;
// why_new=new target; seam=`make -n check` and ci.yml read as text; no_claim=that the steps pass
test("make check runs lint, type-check, tests and a safe build, and CI runs make check", () => {
  const dryRun = spawnSync("make", ["--no-print-directory", "-n", "check"], { cwd: root, encoding: "utf8" });
  assert.equal(dryRun.status, 0, dryRun.stderr);
  const steps = dryRun.stdout.trim().split("\n");
  assert.deepEqual(steps.map((line) => line.replace(/^(?:\S+=\S+ )+/, "")),
    ["pnpm lint", "pnpm exec tsc --noEmit", "pnpm test", "pnpm build"]);
  const build = steps.at(-1);
  // next build must not open the real database, and must not need the public URLs:
  // they are read at runtime, so one image serves every domain.
  assert.ok(build.split(" ").includes("DATABASE_PATH=./data/ci.db"), `the build runs with a throwaway database: ${build}`);
  assert.doesNotMatch(build, /APP_URL|LIVEKIT_URL/, `the build gets no public URL: ${build}`);

  const check = ciJob("check");
  assert.match(check, /^ {8}run: make check$/m, "the main CI job calls make check");
  assert.doesNotMatch(check, /run: pnpm (?:lint|test|build)|tsc --noEmit/, "CI does not keep a second copy of the steps");
});

// Value: protects=CI can run on the public default branch, on a PR and on an exact commit by hand,
// and a moved action tag cannot change what runs; fails_when=a trigger is dropped or an action is
// referenced by tag; why_new=CI ran on master only and pinned one of three actions;
// seam=ci.yml read as text; no_claim=that the SHAs are the latest release of each action
test("CI runs on main, master, pull requests and dispatch, with every action pinned to a commit", () => {
  const workflow = ciWorkflow();
  const triggers = workflow.slice(workflow.indexOf("\non:\n") + 5);
  const on = triggers.slice(0, triggers.search(/^\S/m));
  assert.match(on, /^ {2}push:\n {4}branches: \[main, master\]$/m);
  assert.match(on, /^ {2}pull_request:$/m);
  assert.match(on, /^ {2}workflow_dispatch:$/m);
  const uses = [...workflow.matchAll(/uses: (\S+)/g)].map(([, action]) => action);
  assert.ok(uses.length >= 6, `both jobs check out, set up pnpm and Node (found: ${uses.join(", ")})`);
  for (const action of uses) assert.match(action, /@[0-9a-f]{40}$/, `${action} is pinned to a full commit SHA`);
});

// Value: protects=the quick start cannot rot unnoticed: a job sets up from scratch, starts the app,
// waits for /api/health, opens /login and checks the seeded accounts its development buttons sign in as;
// fails_when=the smoke job stops running setup, stops waiting on health, or becomes a blocker of the
// main job; why_new=new job; seam=ci.yml read as text; no_claim=the two-browser knock, verified by hand
test("a CI smoke job sets up, starts the app and checks the seeded quick start", () => {
  const smoke = ciJob("smoke");
  assert.match(smoke, /run: make setup$/m);
  assert.match(smoke, /pnpm dev\b/);
  assert.match(smoke, /\/api\/health/);
  assert.match(smoke, /curl --fail[^\n]*\/login/, "the sign-in page the quick start opens renders");
  assert.match(smoke, /admin@huddlecafe\.local/);
  assert.match(smoke, /alex@huddlecafe\.local/);
  assert.doesNotMatch(ciJob("check"), /needs:/, "the main job does not wait on the smoke job");
});

// Value: protects=the line make setup ends on tells a newcomer the real address and the three
// quick-start steps that end in a knock; fails_when=it hard-codes port 3000 or stops at "log in as
// admin", so the second person and the knock-first door go unused; why_new=the knock-first seed
// door is new; seam=none; no_claim=that the knock works in a browser
test("make setup ends with the real port and the three quick-start steps", () => {
  const run = spawnSync("make", ["-n", "-s", "PORT=4123", "setup"], { cwd: root, encoding: "utf8" });
  const ready = run.stdout.split("\n").find((line) => line.includes("Ready")) ?? "";
  assert.match(ready, /http:\/\/localhost:4123/, "the address uses PORT");
  assert.match(ready, /make dev/);
  assert.match(ready, /Log in as Admin/);
  assert.match(ready, /private window.*Log in as Alex.*knock on Admin/s);
});

// Value: protects=development login can reseed after deletion without reusing durable history IDs;
// fails_when=the fixed seed ID is resurrected or each retry creates another seed workspace.
test("re-seeding after workspace deletion keeps history and reuses one fresh seed workspace", t => {
  const db = developmentDatabase(t);
  const first = seedDevelopmentData(db);
  const retiredRooms = new Set(db.select().from(schema.offices).all().map(room => room.id));
  db.delete(schema.workspaces).where(eq(schema.workspaces.id, first.workspaceId)).run();
  const second = seedDevelopmentData(db);
  assert.notEqual(second.workspaceId, first.workspaceId);
  db.update(schema.workspaces).set({ name: "Edited seed", slug: "edited-seed" }).where(eq(schema.workspaces.id, second.workspaceId)).run();
  const again = seedDevelopmentData(db);
  assert.equal(again.workspaceId, second.workspaceId);
  assert.equal(again.workspaceSlug, "edited-seed");
  assert.equal(db.select().from(schema.workspaces).all().length, 1);
  assert.ok(db.select().from(schema.offices).all().every(room => !retiredRooms.has(room.id)), "retained call-token room IDs must not be reused");
  assert.ok(db.select().from(schema.deletedWorkspaces).where(eq(schema.deletedWorkspaces.id, first.workspaceId)).get());
});
