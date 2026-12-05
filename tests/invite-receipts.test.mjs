import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { onboardingFixture } from "./support/onboarding-fixture.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const operation = (at = Date.now()) => `v1.${at}.${randomUUID()}`;

test("operation issuance uses current server time, authorizes the workspace and has no durable effects", async (t) => {
  const f = onboardingFixture(t), actions = f.load()("src/actions/invites.ts");
  const before = f.sqlite.prepare("SELECT total_changes() AS n").get().n;
  const started = Date.now();
  t.mock.method(Date, "now", () => started);
  const result = await actions.beginWorkspaceInviteRequest("ws");
  assert.equal(result.success, true);
  const issued = Number(result.data.operationId.split(".")[1]);
  assert.equal(issued, started);
  assert.match(result.data.operationId, /^v1\.\d+\.[\da-f-]{36}$/);
  assert.equal(f.sqlite.prepare("SELECT total_changes() AS n").get().n, before);
  assert.equal((await f.load("other")("src/actions/invites.ts").beginWorkspaceInviteRequest("ws")).success, false);
});

// Value: protects=retry after a lost response never spends another budget or queues another batch;
// fails_when=receipt lookup is outside the writing transaction or isn't durable; seam=real queue/SQLite.
test("a repeated whole operation returns its committed result, including after a new action instance", async (t) => {
  const f = onboardingFixture(t);
  const id = operation();
  const actions = f.load()("src/actions/invites.ts");
  const first = await actions.sendWorkspaceInvites("ws", "New@Example.com, second@example.com", id);
  const replay = await f.load()("src/actions/invites.ts").sendWorkspaceInvites("ws", "new@example.com second@example.com new@example.com", id);
  assert.deepEqual(replay, first);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM mail_outbox").get().n, 2);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM invite_receipts").get().n, 1);
  const mismatch = await actions.sendWorkspaceInvites("ws", "second@example.com new@example.com", id);
  assert.equal(mismatch.code, "INVITE_OPERATION_MISMATCH");
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM mail_outbox").get().n, 2);
  const read = await actions.checkWorkspaceInvites("ws", "new@example.com second@example.com", id);
  assert.deepEqual(read, first);
});

test("expired or malformed operation identity cannot be refreshed by a separate timestamp", async (t) => {
  const f = onboardingFixture(t);
  const actions = f.load()("src/actions/invites.ts");
  const expired = operation(Date.now() - (24 * 60 + 6) * 60000);
  assert.equal((await actions.sendWorkspaceInvites("ws", "new@example.com", expired, Date.now())).code, "INVITE_OPERATION_INVALID");
  assert.equal((await actions.sendWorkspaceInvites("ws", "new@example.com", operation(Date.now() + 6 * 60000))).code, "INVITE_OPERATION_INVALID");
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM mail_outbox").get().n, 0);
});

test("an operation that expires while waiting for the write lock cannot enqueue after retention", async (t) => {
  const f = onboardingFixture(t), issued = Date.now();
  const window = (24 * 60 + 5) * 60000;
  let now = issued + window - 1;
  t.mock.method(Date, "now", () => now);
  const store = new Proxy(f.db, { get(target, key) {
    if (key === "transaction") return (fn, options) => target.transaction((tx) => { now += 5000; return fn(tx); }, options);
    return Reflect.get(target, key);
  } });
  const actions = f.load("owner", { "@/lib/db": { db: store } })("src/actions/invites.ts");
  const result = await actions.sendWorkspaceInvites("ws", "new@example.com", operation(issued));
  assert.equal(result.code, "INVITE_OPERATION_INVALID");
  assert.equal(f.sqlite.prepare("SELECT count(*) n FROM mail_outbox").get().n, 0);
});

test("receipt reads and full-workspace sends do not queue, and stale authority cannot replay private results", async (t) => {
  const f = onboardingFixture(t);
  const actions = f.load()("src/actions/invites.ts");
  assert.equal((await actions.checkWorkspaceInvites("ws", "new@example.com", operation())).code, "INVITE_OUTCOME_UNKNOWN");
  f.sqlite.exec("UPDATE workspaces SET member_limit=1 WHERE id='ws'");
  assert.equal((await actions.sendWorkspaceInvites("ws", "new@example.com", operation())).code, "WORKSPACE_FULL");
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM mail_outbox").get().n, 0);
  f.sqlite.exec("UPDATE workspaces SET member_limit=NULL WHERE id='ws'");
  const id = operation();
  assert.equal((await actions.sendWorkspaceInvites("ws", "new@example.com", id)).success, true);
  f.sqlite.exec("UPDATE users SET status='deactivated' WHERE id='owner'");
  assert.equal((await actions.checkWorkspaceInvites("ws", "new@example.com", id)).success, false);
});

test("failure committing the receipt rolls back every queued mail and refunds memory reservations", async (t) => {
  const f = onboardingFixture(t);
  const actions = f.load()("src/actions/invites.ts");
  f.sqlite.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON invite_receipts BEGIN SELECT RAISE(ABORT, 'controlled receipt failure'); END");
  t.mock.method(console, "error", () => {});
  assert.equal((await actions.sendWorkspaceInvites("ws", "new@example.com", operation())).code, "INVITE_STORAGE_UNAVAILABLE");
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM mail_outbox").get().n, 0);
  f.sqlite.exec("DROP TRIGGER fail_receipt");
  const batch = Array.from({ length: 10 }, (_, i) => `new${i}@example.com`).join(",");
  for (let i = 0; i < 3; i++) assert.equal((await actions.sendWorkspaceInvites("ws", batch, operation())).data.sent.length, 10);
});

test("separate processes racing the same receipt return one committed outcome and spend one queue budget", { timeout: 20000 }, async (t) => {
  const f = onboardingFixture(t);
  const directory = mkdtempSync(path.join(tmpdir(), "invite-receipt-race-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = path.join(directory, "race.db");
  writeFileSync(filename, f.sqlite.serialize());
  const id = operation();
  const script = String.raw`
    import Database from 'better-sqlite3';
    import { drizzle } from 'drizzle-orm/better-sqlite3';
    import { loader } from './tests/support/source-loader.mjs';
    const [filename, operation] = process.argv.slice(1);
    const sqlite = new Database(filename); sqlite.pragma('busy_timeout = 5000'); sqlite.pragma('foreign_keys = ON');
    const schema = loader({})('src/lib/db/schema.ts'); const db = drizzle(sqlite, { schema });
    const load = loader({ '@/lib/db': {db}, '@/lib/db/schema': schema, '@/lib/auth': {
      async getCurrentUser() {
        const actor = db.select().from(schema.users).all().find(user => user.id === 'owner');
        process.stdout.write('READY\n');
        await new Promise(resolve => process.stdin.once('data', resolve));
        return actor;
      }
    }});
    const result = await load('src/actions/invites.ts').sendWorkspaceInvites('ws', 'first@example.com second@example.com', operation);
    process.stdout.write('RESULT '+JSON.stringify(result)+'\n'); sqlite.close();
  `;
  function worker() {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, filename, id], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: "production", APP_URL: "https://office.example.com" }, stdio: ["pipe", "pipe", "pipe"] });
    let output = "", stderr = "", ready;
    const readyPromise = new Promise((resolve) => { ready = resolve; });
    child.stdout.on("data", (chunk) => { output += chunk; if (output.includes("READY\n")) ready(); });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const result = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code !== 0) { ready(); reject(new Error(`receipt worker exited ${code}: ${stderr}`)); return; }
        try { resolve(JSON.parse(output.split("\n").find((line) => line.startsWith("RESULT ")).slice(7))); }
        catch (error) { reject(error); }
      });
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    return { ready: readyPromise, result, release: () => child.stdin.end("release\n") };
  }
  const one = worker(), two = worker();
  await Promise.all([one.ready, two.ready]); one.release(); two.release();
  const [a, b] = await Promise.all([one.result, two.result]);
  assert.equal(a.success, true); assert.deepEqual(a, b);
  const { default: Database } = await import("better-sqlite3");
  const sqlite = new Database(filename); t.after(() => sqlite.close());
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM mail_outbox").get().n, 2);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM invite_receipts").get().n, 1);
});
