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

const redirect = loadSource("src/lib/redirect.ts");

const SITE = "https://office.example.com";

// Where a browser on the site would actually go if handed this value: the
// WHATWG parser drops TAB, CR and LF anywhere and strips leading and trailing
// C0 controls and spaces, so "/\t/evil.example" reads as "//evil.example".
const landsOn = (value) => new URL(value, `${SITE}/auth/verify`).origin;

// Every ASCII control character, and space, in the places that matter: between
// the two slashes, before them and after them.
function adversarialPaths() {
  const values = [];
  for (let code = 0; code <= 0x20; code += 1) values.push(String.fromCharCode(code));
  values.push("\x7f");
  const paths = [];
  for (const c of values) {
    paths.push(`/${c}/evil.example/x`, `${c}//evil.example`, `/${c}${c}/evil.example`, `//${c}evil.example`);
  }
  paths.push("/\t\\evil.example", "/\\/evil.example", "\\\\evil.example", "/\n\r/evil.example");
  return paths;
}

// Value: protects=after signing in, the browser only ever goes to a page of this
// site; fails_when=a path with a control character between its slashes ("/" TAB "/evil.example")
// passes the check, because browsers drop TAB/CR/LF while parsing and read it as "//evil.example";
// why_new=found in review; seam=none; no_claim=how each caller uses the result (tests/auth.test.mjs,
// tests/site-access.test.mjs)
test("a redirect never leaves the site, whatever control characters the path carries", () => {
  for (const unsafe of adversarialPaths()) {
    const kept = redirect.safeRedirectPath(unsafe);
    if (kept !== null) assert.equal(landsOn(kept), SITE, JSON.stringify(unsafe));
  }
  // The concrete attack, refused outright rather than repaired.
  assert.equal(redirect.safeRedirectPath("/\t/evil.example/session-expired"), null);
  assert.equal(redirect.safeRedirectPath("/ok\u0000/x"), null, "no control character is kept anywhere");
  assert.equal(redirect.safeRedirectPath("/ok\x7f"), null);
});

// Value: protects=a path whose dot segments collapse into "//host" is refused, not handed on; fails_when=
// the check returns the resolved path without looking at it again, so "/..//evil.example" comes back as
// "//evil.example", which a browser reads as another site; why_new=found in review, the resolution the
// control-character fix added produced exactly that; seam=none; no_claim=callers (they only follow
// what this returns)
test("dot segments that collapse into a protocol-relative path are refused", () => {
  const collapsing = [
    "/..//evil.example", "/.//evil.example", "/%2e%2e//evil.example", "/%2E//evil.example",
    "/a/..//evil.example", "/a/b/../..//evil.example/x?y#z", "/./..//evil.example",
  ];
  for (const unsafe of collapsing) {
    assert.equal(redirect.safeRedirectPath(unsafe), null, unsafe);
  }
  for (const fine of ["/a/../b", "/./workspace/x", "/join/abc/../def"]) {
    const kept = redirect.safeRedirectPath(fine);
    assert.ok(kept !== null && landsOn(kept) === SITE, fine);
  }
});

// Value: protects=the invite and deep-link destinations keep working after the redirect checks got
// stricter; fails_when=the stricter check refuses or rewrites an ordinary local path, query or
// fragment, and invitees land on an empty home screen; why_new=found in review (the companion of the
// control-character test); seam=none; no_claim=paths longer than 512 characters
test("ordinary local paths still redirect where they say", () => {
  for (const local of ["/", "/join/abc123", "/workspace/abc?x=1", "/workspace/abc/chat/c1#m2", "/chat/a.b"]) {
    assert.equal(redirect.safeRedirectPath(local), local, local);
  }
  for (const foreign of [null, undefined, 42, "", "https://evil.example", "//evil.example", "/\\evil", "evil"]) {
    assert.equal(redirect.safeRedirectPath(foreign), null, String(foreign));
  }
});

// Value: protects=the development login follows the same redirect rule as the magic link;
// fails_when=the login page keeps its own copy of the old check, which lets "/" TAB "/evil.example"
// through; why_new=found in review; seam=none (a source check: the page is a client component
// welded to the router); no_claim=the production paths, covered above
test("the login page uses the shared redirect check, not a copy of its own", () => {
  const page = readFileSync(path.join(root, "src/app/login/page.tsx"), "utf8");
  assert.match(page, /safeRedirectPath\(/);
  assert.doesNotMatch(page, /startsWith\("\/\/"\)/, "an inline copy of the old check");
});
