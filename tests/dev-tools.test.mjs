import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

function loadAction({ user, seed }) {
  const { outputText } = ts.transpileModule(readFileSync(path.resolve("src/actions/dev-tools.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const dependencies = {
    "@/lib/db": { db: "db" },
    "@/lib/auth": { getCurrentUser: async () => user },
    "@/lib/db/fake-people-seed": { seedFakePeople: seed },
  };
  const loaded = { exports: {} };
  new Function("require", "module", "exports", outputText)((name) => dependencies[name], loaded, loaded.exports);
  return loaded.exports.createFakePeople;
}

function mode(t, value) {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = value;
  t.after(() => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
}

// Value: protects=the button's action adds 50 people for whoever is signed in, in development only,
// and says what went wrong; fails_when=either check goes or an error escapes; why_new=the action is
// new; seam=none; no_claim=what the seed writes (tests/fake-people-seed.test.mjs)
test("creating the crowd needs development and a signed-in person", async (t) => {
  const calls = [];
  const seed = (db, options) => { calls.push(options); return { people: 50 }; };
  mode(t, "production");
  assert.equal((await loadAction({ user: { id: "me" }, seed })()).success, false);
  process.env.NODE_ENV = "development";
  assert.equal((await loadAction({ user: null, seed })()).success, false);
  assert.deepEqual(calls, []);

  assert.deepEqual(await loadAction({ user: { id: "me" }, seed })(), { success: true, data: { people: 50 } });
  assert.deepEqual(calls, [{ count: 50, viewerId: "me" }]);

  t.mock.method(console, "error", () => {});
  const failed = await loadAction({ user: { id: "me" }, seed: () => { throw new Error("Run the development seed first"); } })();
  assert.deepEqual(failed, { success: false, error: "Run the development seed first" });
});
