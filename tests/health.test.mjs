import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();
const require = createRequire(import.meta.url);
const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

// Exercise the source with Node's test runner, without adding a test framework.
function loadSource(relativePath, dependencies = {}) {
  const filename = path.join(root, relativePath);
  const sourceRequire = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });
  const sourceModule = { exports: {} };
  const requireDependency = (name) =>
    Object.hasOwn(dependencies, name) ? dependencies[name] : sourceRequire(name);
  new Function("require", "module", "exports", outputText)(
    requireDependency,
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

function withCommit(t, value) {
  const previous = process.env.APP_COMMIT;
  if (value === undefined) delete process.env.APP_COMMIT;
  else process.env.APP_COMMIT = value;
  t.after(() => {
    if (previous === undefined) delete process.env.APP_COMMIT;
    else process.env.APP_COMMIT = previous;
  });
}

const healthRoute = (db) => loadSource("src/app/api/health/route.ts", { "@/lib/db": { db } });

// Value: protects=the Compose healthcheck, the huddlecafe command and the CI smoke job all read
// this one answer; fails_when=the route answers before the database does, or drops the
// version or commit; why_new=E7; seam=a fake db; no_claim=the real SQLite file
test("health answers 200 with the version and commit once the database answers", async (t) => {
  withCommit(t, "abc1234");
  const queries = [];
  const response = await healthRoute({ get: (query) => { queries.push(query); return { recreated_at: null }; } }).GET();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, version, commit: "abc1234" });
  assert.equal(queries.length, 1, "it asks the database once");
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
});

// Value: protects=the operator still learns why an install is degraded, from the server log, without
// a healthcheck every few seconds flooding it; fails_when=the reason is never logged, is logged on every
// call, or is not logged again after a recovery; why_new=the owner took the reason out of the public
// answer; seam=a fake db; no_claim=the start log's own line (tests/instance.test.mjs)
test("health logs why it is degraded once per change, not in its answer", async (t) => {
  withCommit(t, "abc1234");
  const logged = [];
  t.mock.method(console, "error", (line) => logged.push(String(line)));
  let row;
  const route = healthRoute({ get: () => row });
  const ask = async () => (await route.GET()).json();
  row = { recreated_at: 1794790000 };
  assert.equal((await ask()).status, "degraded");
  assert.equal((await ask()).status, "degraded");
  assert.equal(logged.length, 1, "once, however often the healthcheck asks");
  assert.match(logged[0], /INSTANCE_SETTINGS_RECREATED/);
  row = undefined;
  await ask();
  assert.match(logged[1], /INSTANCE_SETTINGS_MISSING/, "a new reason is logged");
  row = { recreated_at: null };
  assert.equal((await ask()).status, undefined, "healthy again");
  row = { recreated_at: 1794790000 };
  await ask();
  assert.equal(logged.length, 3, "and a relapse is logged again");
});

// Value: protects=an install whose settings were recreated closed says so on the health check;
// fails_when=the recreated or missing row reads as healthy, or as down (a restart loop); why_new=the
// settings row is new; seam=a fake db; no_claim=the recreation itself (tests/instance.test.mjs)
test("health reports degraded while the instance settings were recreated or are missing", async (t) => {
  withCommit(t, "abc1234");
  for (const [row, reason] of [[{ recreated_at: 1794790000 }, "INSTANCE_SETTINGS_RECREATED"], [undefined, "INSTANCE_SETTINGS_MISSING"]]) {
    const response = await healthRoute({ get: () => row }).GET();
    assert.equal(response.status, 200, "still up: restarting would not help");
    assert.deepEqual(await response.json(), { ok: true, status: "degraded", version, commit: "abc1234" },
      `${reason}: anyone can ask, so the answer does not say why`);
  }
});

// Added by a coverage audit.
// Value: protects=the health query reads the real instance_settings table, and the row the start script
// recreates reads as degraded; fails_when=the query names a column or table the migrations do not create
// (a 503 on every check), or the recreated mark is not one the route sees; why_new=the tests above use a
// fake db that answers any query; seam=none; no_claim=the Compose healthcheck that reads the answer
test("health reads the migrated settings row, and the row the start script recreates is degraded", async (t) => {
  withCommit(t, "abc1234");
  const Database = require("better-sqlite3");
  const { drizzle } = require("drizzle-orm/better-sqlite3");
  const { applyMigrations } = await import("../src/lib/db/apply-migrations.mjs");
  const { ensureInstanceSettings } = await import("../src/lib/instance.mjs");
  const sqlite = new Database(":memory:");
  t.after(() => sqlite.close());
  applyMigrations(sqlite, path.join(root, "drizzle"));
  const route = healthRoute(drizzle(sqlite));
  const answer = async () => { const response = await route.GET(); return [response.status, await response.json()]; };

  assert.deepEqual(await answer(), [200, { ok: true, version, commit: "abc1234" }], "a migrated install is healthy");
  sqlite.prepare("DELETE FROM instance_settings").run();
  assert.deepEqual(await answer(), [200, { ok: true, status: "degraded", version, commit: "abc1234" }]);
  assert.equal(ensureInstanceSettings(sqlite, () => {}), true);
  assert.deepEqual(await answer(), [200, { ok: true, status: "degraded", version, commit: "abc1234" }]);
});

test("health answers 503 when the database does not", async (t) => {
  withCommit(t, "abc1234");
  const response = await healthRoute({ get: () => { throw new Error("SQLITE_CANTOPEN"); } }).GET();
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.commit, "abc1234");
  assert.ok(!JSON.stringify(body).includes("SQLITE_CANTOPEN"), "the error stays in the server log");
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
});

test("health says unknown when the image was built without a commit", async (t) => {
  withCommit(t, undefined);
  const response = await healthRoute({ get: () => ({ recreated_at: null }) }).GET();
  assert.equal((await response.json()).commit, "unknown");
});

// Value: protects=the healthcheck works without a session; fails_when=the proxy's
// matcher grows to cover /api, which would turn every healthcheck into a redirect to
// /login; why_new=E7 says health sits outside the gate; seam=Next's own matcher test
// helper; no_claim=what the proxy does on the paths it does match (tests/site-access.test.mjs)
test("health is outside page session routing", () => {
  // Loaded here, not at the top: it patches console with Next's request-scoped
  // logger, which throws outside a request in the tests above.
  const { unstable_doesMiddlewareMatch } = require("next/experimental/testing/server");
  const { config } = loadSource("src/proxy.ts");
  assert.equal(unstable_doesMiddlewareMatch({ config, url: "/workspace/team" }), true,
    "the matcher covers pages, so the next line means something");
  assert.equal(unstable_doesMiddlewareMatch({ config, url: "/api/health" }), false);
  assert.equal(unstable_doesMiddlewareMatch({ config, url: "/api/health?probe=1" }), false);
});
