import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();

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

const { clientIp, createRateLimiter, takeAll } = loadSource("src/lib/rate-limit.ts");
const MINUTE = 60_000;

// Value: protects=the limit counts what happened in the last window and nothing older, and a
// request refused by one limit is not counted against another; fails_when=old hits never expire
// (a person stays locked out for good), or a refusal from the overall ceiling still uses up the
// caller's own allowance; why_new=found in review (the app had no limit across requests);
// seam=the injected clock; no_claim=the limits each action picks (tests/auth.test.mjs)
test("a limit counts a sliding window and counts nothing it refuses", () => {
  let now = 0;
  const each = createRateLimiter({ limit: 2, windowMs: 15 * MINUTE, now: () => now });
  const overall = createRateLimiter({ limit: 3, windowMs: 15 * MINUTE, now: () => now });
  const take = (key) => takeAll([[each, key], [overall, "all"]]);

  assert.equal(take("a"), true);
  now = 5 * MINUTE;
  assert.equal(take("a"), true);
  assert.equal(take("a"), false, "a's own limit");
  assert.equal(take("b"), true, "b has its own allowance");
  assert.equal(take("c"), false, "the overall ceiling");
  assert.equal(each.hasRoom("c"), true, "the refusal did not count against c");

  now = 15 * MINUTE; // the first hit has left the window
  assert.equal(take("a"), true);
  assert.equal(take("a"), false);
  now = 20 * MINUTE + 1;
  assert.equal(take("c"), true);
});

// Value: protects=memory stays bounded however many addresses knock; fails_when=every address
// ever seen keeps an entry for the life of the process; why_new=found in review; seam=the injected
// clock and maxKeys; no_claim=which address a request comes from (below)
test("a limit forgets keys once there are too many", () => {
  let now = 0;
  const limiter = createRateLimiter({ limit: 1, windowMs: MINUTE, now: () => now, maxKeys: 3 });
  for (const key of ["a", "b", "c", "d"]) limiter.hit(key);
  assert.equal(limiter.size(), 3);
  assert.equal(limiter.hasRoom("a"), true, "the oldest key went first");
  assert.equal(limiter.hasRoom("d"), false);
  now = 2 * MINUTE;
  limiter.hit("e");
  assert.equal(limiter.size(), 1, "expired keys are dropped before anything live");
});

// Value: protects=a client cannot pick its own address for the limit by sending X-Forwarded-For;
// fails_when=the first entry is used, which the client writes, so every guess counts against a new
// made-up address; why_new=found in review; seam=a Headers object; no_claim=that the proxy in
// front sets the header (Caddy replaces it with the peer address unless told to trust upstreams)
test("the client address is the last X-Forwarded-For entry, the one the proxy wrote", () => {
  const from = (value) => clientIp(new Headers(value === undefined ? {} : { "x-forwarded-for": value }));
  assert.equal(from("203.0.113.7"), "203.0.113.7");
  assert.equal(from("198.51.100.1, 203.0.113.7"), "203.0.113.7");
  assert.equal(from(" 2001:db8::1 "), "2001:db8:0:0::/64");
  assert.equal(from(undefined), null);
  assert.equal(from(" , "), null);
  assert.equal(from("x".repeat(500)).length, 64, "a key is never longer than an address");
});

// Value: protects=one IPv6 connection counts as one client, so it cannot spread requests over the
// addresses of its own /64 to get a fresh allowance each time, or to push other keys out of a full
// limiter; and pushing a live key out takes far more distinct clients than one person has;
// fails_when=each IPv6 address is its own key, or the default cap is small enough to flood; why_new=
// found in review, a limiter capped at 10,000 keys evicted a victim's live key once that many new
// ones arrived, which rotated IPv6 sources make cheap; seam=a Headers object and the limiter's size;
// no_claim=which networks hand out a /64 per customer (most do)
test("an IPv6 client is counted by its /64, and a full limiter takes many clients to flood", () => {
  const from = (value) => clientIp(new Headers({ "x-forwarded-for": value }));
  const keys = new Set(["2001:db8:1:2::1", "2001:db8:1:2::ffff", "2001:DB8:1:2:abcd:ef01:2345:6789", "2001:0db8:0001:0002::7"].map(from));
  assert.deepEqual([...keys], ["2001:db8:1:2::/64"], "one key for one /64");
  assert.notEqual(from("2001:db8:1:3::1"), from("2001:db8:1:2::1"), "a neighbouring /64 is another client");
  assert.equal(from("::ffff:203.0.113.7"), "203.0.113.7", "an IPv4-mapped address is its IPv4 address");
  assert.equal(from("::1"), "0:0:0:0::/64");
  assert.equal(from("not-an-address"), "not-an-address", "anything else is kept as it is, capped");

  let now = 0;
  const limiter = createRateLimiter({ limit: 1, windowMs: MINUTE, now: () => now });
  limiter.hit("victim");
  for (let i = 0; i < 50_000; i += 1) limiter.hit(`client-${i}`);
  assert.equal(limiter.hasRoom("victim"), false, "fifty thousand other clients do not reset a live key");
});
