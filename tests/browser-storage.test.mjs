import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();

function loadSource(relativePath) {
  const filename = path.join(root, relativePath);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(createRequire(filename), sourceModule, sourceModule.exports);
  return sourceModule.exports;
}

const { legacyStorageKey, readStorageItem } = loadSource("src/lib/browser-storage.ts");

/** A Storage over a Map, recording every call so a test can say what was touched. */
function memoryStorage(entries = [], { failWrites = false } = {}) {
  const map = new Map(entries);
  const calls = [];
  return {
    map,
    calls,
    getItem(key) { calls.push(["get", key]); return map.has(key) ? map.get(key) : null; },
    setItem(key, value) {
      calls.push(["set", key]);
      if (failWrites) throw new DOMException("quota", "QuotaExceededError");
      map.set(key, String(value));
    },
    removeItem(key) {
      calls.push(["remove", key]);
      if (failWrites) throw new DOMException("quota", "QuotaExceededError");
      map.delete(key);
    },
  };
}

test("legacyStorageKey names the pre-rename key for huddlecafe. and huddlecafe: keys only", () => {
  assert.equal(legacyStorageKey("huddlecafe.presence"), "dropin.presence");
  assert.equal(legacyStorageKey("huddlecafe:emoji-frequent"), "dropin:emoji-frequent");
  assert.equal(legacyStorageKey("huddlecafe.lastConversation.v1:[\"u\",\"w\"]"), "dropin.lastConversation.v1:[\"u\",\"w\"]");
  assert.equal(legacyStorageKey("other.key"), null);
  assert.equal(legacyStorageKey("huddlecafe"), null);
});

test("a value only under the old name is returned, moved to the new name, and the old one removed", () => {
  const storage = memoryStorage([["dropin.presence", "dnd"]]);
  assert.equal(readStorageItem(storage, "huddlecafe.presence"), "dnd");
  assert.deepEqual([...storage.map], [["huddlecafe.presence", "dnd"]]);
  storage.calls.length = 0;
  assert.equal(readStorageItem(storage, "huddlecafe.presence"), "dnd");
  assert.deepEqual(storage.calls, [["get", "huddlecafe.presence"]], "once moved, a read touches only the new name");
});

test("the new name wins when both exist, and the old one is not even read", () => {
  const storage = memoryStorage([["huddlecafe.presence", "idle"], ["dropin.presence", "dnd"]]);
  assert.equal(readStorageItem(storage, "huddlecafe.presence"), "idle");
  assert.deepEqual(storage.calls, [["get", "huddlecafe.presence"]]);
  assert.equal(storage.map.get("huddlecafe.presence"), "idle");
});

test("nothing under either name reads as null and writes nothing", () => {
  const storage = memoryStorage();
  assert.equal(readStorageItem(storage, "huddlecafe.presence"), null);
  assert.deepEqual(storage.calls.filter(([kind]) => kind !== "get"), []);
  assert.equal(storage.map.size, 0);
});

test("a key with no old name is a plain read", () => {
  const storage = memoryStorage([["dropin.other", "x"]]);
  assert.equal(readStorageItem(storage, "plain-key"), null);
  assert.deepEqual(storage.calls, [["get", "plain-key"]]);
});

test("storage that refuses writes still returns the old value and keeps it for next time", () => {
  const storage = memoryStorage([["dropin.noise-suppression", "0"]], { failWrites: true });
  assert.equal(readStorageItem(storage, "huddlecafe.noise-suppression"), "0");
  assert.equal(storage.map.get("dropin.noise-suppression"), "0", "not removed when the copy failed");
});

test("storage that refuses reads (private mode) throws to the caller exactly as getItem would", () => {
  // Callers already wrap getItem in try/catch with their own fallback (push
  // tells "refused" from "empty"), so the helper must not hide the refusal.
  const refused = new DOMException("denied", "SecurityError");
  const storage = { getItem() { throw refused; }, setItem() { throw refused; }, removeItem() { throw refused; } };
  assert.throws(() => readStorageItem(storage, "huddlecafe.presence"), (error) => error === refused);
});

test("removing a key removes its old name too, so a later read cannot bring the old value back", () => {
  const { removeStorageItem } = loadSource("src/lib/browser-storage.ts");
  const storage = memoryStorage([["dropin.push.owner", "a"], ["huddlecafe.push.owner", "b"]]);
  removeStorageItem(storage, "huddlecafe.push.owner");
  assert.equal(storage.map.size, 0);
  assert.equal(readStorageItem(storage, "huddlecafe.push.owner"), null);
});

// Value: protects=every browser storage key moved to the new name; fails_when=a new or missed key
// still starts with dropin. or dropin:; seam=none; no_claim=the two message names and the old database
// file name, which stay.
test("no browser storage key in the app still starts with dropin. or dropin:", () => {
  const kept = new Set(["dropin:open-dm", "dropin.office-session", "dropin.db"]);
  const hits = execFileSync("git", ["grep", "-n", "-o", "-E", "[\"'`]dropin[.:][A-Za-z.-]*", "--", "src", "public",
    // The helper names the old prefix on purpose.
    ":!src/lib/browser-storage.ts"], {
    cwd: root, encoding: "utf8",
  }).trim().split("\n").filter(Boolean);
  const unexpected = hits.filter((hit) => !kept.has(hit.replace(/^.*?:\d+:["'`]/, "")));
  assert.deepEqual(unexpected, []);
});
