import assert from "node:assert/strict";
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

const { gravatarUrl, resolvedAvatarUrl } = loadSource("src/lib/gravatar.ts");

// SHA-256 of the trimmed, lowercased address, per Gravatar's hash spec.
const KNOWN = "84059b07d4be67b806386c0aad8070a23f18836bbaae342275dc0a83414c32ee";

test("gravatarUrl hashes the trimmed, lowercased email with SHA-256", () => {
  assert.equal(gravatarUrl("MyEmailAddress@example.com"), `https://www.gravatar.com/avatar/${KNOWN}?s=160&d=404`);
  assert.equal(gravatarUrl("  MyEmailAddress@Example.COM  "), `https://www.gravatar.com/avatar/${KNOWN}?s=160&d=404`);
});

test("gravatarUrl asks for a 404 instead of a placeholder when no photo exists", () => {
  // d=404 is what lets the avatar component fall back to the initials tile.
  assert.match(gravatarUrl("nobody@huddlecafe.local"), /[?&]d=404(&|$)/);
});

test("gravatarUrl honours a requested size", () => {
  assert.match(gravatarUrl("a@b.co", 80), /[?&]s=80(&|$)/);
});

test("resolvedAvatarUrl prefers a stored photo", () => {
  assert.equal(
    resolvedAvatarUrl({ email: "MyEmailAddress@example.com", avatarUrl: "https://example.com/me.png" }),
    "https://example.com/me.png"
  );
});

test("resolvedAvatarUrl falls back to Gravatar when no photo is stored", () => {
  assert.equal(
    resolvedAvatarUrl({ email: "MyEmailAddress@example.com", avatarUrl: null }),
    `https://www.gravatar.com/avatar/${KNOWN}?s=160&d=404`
  );
  assert.equal(
    resolvedAvatarUrl({ email: "MyEmailAddress@example.com" }),
    `https://www.gravatar.com/avatar/${KNOWN}?s=160&d=404`
  );
});

test("resolvedAvatarUrl stays null without an email to look up", () => {
  assert.equal(resolvedAvatarUrl({ email: null, avatarUrl: null }), null);
  assert.equal(resolvedAvatarUrl({ email: "  ", avatarUrl: null }), null);
  assert.equal(resolvedAvatarUrl({}), null);
});

// GRAVATAR_ENABLED follows ROOM_EXTENSIONS_ENABLED: unset or "true" is on,
// "false" is off, and anything else is off too and warns once.
function withGravatarSetting(value, run) {
  const previous = process.env.GRAVATAR_ENABLED;
  const warn = console.warn;
  const warnings = [];
  if (value === undefined) delete process.env.GRAVATAR_ENABLED;
  else process.env.GRAVATAR_ENABLED = value;
  console.warn = (...args) => warnings.push(args);
  try {
    // A fresh module, so the warn-once flag starts clear.
    run(loadSource("src/lib/gravatar.ts"), warnings);
  } finally {
    console.warn = warn;
    if (previous === undefined) delete process.env.GRAVATAR_ENABLED;
    else process.env.GRAVATAR_ENABLED = previous;
  }
}

test("GRAVATAR_ENABLED=false resolves an account with no stored picture to null", () => {
  withGravatarSetting("false", ({ resolvedAvatarUrl }, warnings) => {
    assert.equal(resolvedAvatarUrl({ email: "MyEmailAddress@example.com", avatarUrl: null }), null);
    assert.equal(resolvedAvatarUrl({ email: "MyEmailAddress@example.com" }), null);
    assert.deepEqual(warnings, [], "false is a valid value and must not warn");
  });
});

test("GRAVATAR_ENABLED=false still shows a stored picture", () => {
  withGravatarSetting("false", ({ resolvedAvatarUrl }) => {
    assert.equal(
      resolvedAvatarUrl({ email: "MyEmailAddress@example.com", avatarUrl: "/api/avatars/u1?v=abc" }),
      "/api/avatars/u1?v=abc"
    );
  });
});

test("GRAVATAR_ENABLED unset or true keeps Gravatar lookups on", () => {
  for (const value of [undefined, "true"]) {
    withGravatarSetting(value, ({ resolvedAvatarUrl }, warnings) => {
      assert.equal(
        resolvedAvatarUrl({ email: "MyEmailAddress@example.com", avatarUrl: null }),
        `https://www.gravatar.com/avatar/${KNOWN}?s=160&d=404`,
        `GRAVATAR_ENABLED=${value}`
      );
      assert.deepEqual(warnings, []);
    });
  }
});

test(".env.example documents GRAVATAR_ENABLED with its default", () => {
  const template = readFileSync(path.join(root, ".env.example"), "utf8");
  assert.match(template, /^GRAVATAR_ENABLED=true$/m);
});

test("an invalid GRAVATAR_ENABLED turns lookups off and warns once, naming the accepted values", () => {
  withGravatarSetting("no", ({ resolvedAvatarUrl }, warnings) => {
    assert.equal(resolvedAvatarUrl({ email: "MyEmailAddress@example.com", avatarUrl: null }), null);
    assert.equal(resolvedAvatarUrl({ email: "someone@example.com", avatarUrl: null }), null);
    assert.equal(warnings.length, 1, "warns once, not on every avatar");
    const text = JSON.stringify(warnings[0]);
    assert.match(text, /GRAVATAR_ENABLED/);
    assert.match(text, /"true"|\btrue\b/);
    assert.match(text, /"false"|\bfalse\b/);
  });
});
