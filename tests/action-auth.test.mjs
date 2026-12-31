import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { HTTP_METHODS, ROUTE_CONFIG, exportsOf, files, serverDirectives, signsIn } from "./support/server-exports.mjs";

// Every server action and API route is reachable by anyone on the internet, so
// each one finds out who is asking before it does anything: it calls
// getCurrentUser or getCurrentSession, which turn away a deactivated account
// (src/lib/auth/session.ts). The few that must work signed out are named here
// with the reason. What each signed-in call may then do in a workspace is the
// status walk's job (tests/status-walk.test.mjs).

// Server actions that work without a signed-in account.
const PUBLIC_ACTIONS = {
  "src/actions/auth.ts": {
    requestMagicLink: "signing in starts here",
    signInWithCode: "signing in with the emailed code; limited per inbox and client, and per link",
    loginAsAdmin: "development only; refuses outside NODE_ENV=development",
    loginAsSecondAdmin: "development only; refuses outside NODE_ENV=development",
  },
};

// Route handlers that answer without a signed-in account.
const PUBLIC_ROUTES = {
  ...Object.fromEntries(["src/app/api/admin/route.ts", "src/app/api/admin/[...path]/route.ts"].map(file => [file, Object.fromEntries(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].map(method => [method, "private bearer authentication in handleAdminRequest; real adapters tested in admin-api.test.mjs"]))])),
  "src/app/api/health/route.ts": { GET: "the liveness probe" },
  "src/app/api/auth/verify/route.ts": { POST: "signing in ends here" },
  "src/app/api/meeting-recordings/worker/route.ts": { POST: "private recorder bearer and lease authentication in meeting-recordings.test.mjs" },
};

// Value: protects=no server action answers a caller it has not identified; fails_when=an exported
// action skips getCurrentUser, or a non-function export appears in a "use server" file; why_new=the
// rule was a convention; seam=none; no_claim=what a signed-in caller may then do (status walk)
test("every server action finds out who is asking, unless it is named as public", () => {
  const sources = files(path.resolve("src"), /\.(ts|tsx)$/);
  const directives = new Map(sources.map((file) => [file, serverDirectives(file)]));
  const actionFiles = sources.filter((file) => directives.get(file).file);
  assert.ok(actionFiles.length >= 14, `found ${actionFiles.length} "use server" files`);
  const offenders = [];
  // An action declared inside a component escapes the export check below.
  for (const [file, found] of directives) if (found.inline) offenders.push(`${file}: an inline "use server" function`);
  let checked = 0;
  for (const file of actionFiles) {
    const { functions, local, other } = exportsOf(file);
    for (const name of other) offenders.push(`${file}: ${name} is not an exported function`);
    const publicHere = PUBLIC_ACTIONS[file] ?? {};
    for (const [name, entry] of functions) {
      checked++;
      if (!entry.async) offenders.push(`${file}: ${name} is not async`);
      if (Object.hasOwn(publicHere, name)) continue;
      if (!signsIn(name, local)) offenders.push(`${file}: ${name} never calls getCurrentUser or getCurrentSession`);
    }
    for (const name of Object.keys(publicHere)) {
      if (!functions.has(name)) offenders.push(`${file}: ${name} is listed as public but not exported`);
    }
  }
  assert.ok(checked >= 69, `checked ${checked} actions`);
  assert.deepEqual(offenders, []);
});

// Value: protects=no API route answers a caller it has not identified; fails_when=a route handler
// skips getCurrentUser; why_new=the rule was a convention; seam=none; no_claim=what it does next
test("every API route finds out who is asking, unless it is named as public", () => {
  const routes = files(path.resolve("src/app"), /^route\.(ts|tsx)$/);
  // The retired gate invite handler was removed; scan all ten remaining routes.
  assert.ok(routes.length >= 10, `found ${routes.length} routes`);
  const offenders = [];
  for (const file of routes) {
    const { functions, local, other } = exportsOf(file);
    for (const name of other) if (!ROUTE_CONFIG.has(name)) offenders.push(`${file}: ${name} is not a handler`);
    const publicHere = PUBLIC_ROUTES[file] ?? {};
    for (const name of functions.keys()) {
      if (!HTTP_METHODS.has(name)) offenders.push(`${file}: ${name} is not an HTTP method`);
      else if (!Object.hasOwn(publicHere, name) && !signsIn(name, local)) {
        offenders.push(`${file}: ${name} never calls getCurrentUser or getCurrentSession`);
      }
    }
    for (const name of Object.keys(publicHere)) {
      if (!functions.has(name)) offenders.push(`${file}: ${name} is listed as public but not exported`);
    }
  }
  for (const file of Object.keys(PUBLIC_ROUTES)) if (!routes.includes(file)) offenders.push(`${file} is listed but missing`);
  assert.deepEqual(offenders, []);
});
