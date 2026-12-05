import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();

// Value: protects=the home page's redirect to the first workspace is an HTTP 307 from the server;
// fails_when=a loading.tsx wraps "/" again, so redirect() is streamed and the browser does a hard
// navigation (200 status, plus Next's "Rendered more hooks" Router error in dev); why_new=no test
// covered route boundaries; seam=none; no_claim=the redirect itself (checked in the browser)
test("the home page redirect is not wrapped in a loading boundary", () => {
  const home = readFileSync(path.join(root, "src/app/(main)/page.tsx"), "utf8");
  assert.match(home, /redirect\(/, "the home page still redirects to a workspace");

  for (const boundary of ["src/app/loading.tsx", "src/app/(main)/loading.tsx"]) {
    assert.equal(
      existsSync(path.join(root, boundary)),
      false,
      `${boundary} would stream the home page and turn its redirect into a client-side navigation`
    );
  }
});

// Value: protects=the app shell is exactly the viewport so the fixed voice panel sits at the bottom of
// the columns; fails_when=a min-height makes the page scroll and the panel covers list items on short
// screens; why_new=the shell had min-h-[800px]; seam=none; no_claim=visual layout (checked in a browser)
test("the app shell never grows past the viewport", () => {
  const layout = readFileSync(path.join(root, "src/app/(main)/layout.tsx"), "utf8");
  const panel = readFileSync(path.join(root, "src/components/chat/chat-panel.tsx"), "utf8");
  const styles = readFileSync(path.join(root, "src/app/globals.css"), "utf8");
  assert.match(layout, /<ChatPanelProvider\b/, "the shared provider owns the viewport shell");
  assert.match(panel, /className="chat-shell\b/);
  assert.match(styles, /\.chat-shell\s*\{[^}]*height:\s*100dvh/s);
  assert.doesNotMatch(layout, /min-h-\[/, "a minimum height lets the page scroll under the voice panel");
});

// scripts/check-shape.mjs is only worth running if it rejects the things it was written
// for. Each string below shipped in this repository at some point and was meant to be
// caught; the first one is the example quoted in the rule's own comment, and the rule as
// first written did not match it.
test("the shape checker rejects the patterns it exists to catch", async () => {
  const { readFileSync } = await import("node:fs");
  const checker = readFileSync("scripts/check-shape.mjs", "utf8");
  const rules = [...checker.matchAll(/id:\s*"([^"]+)",\s*(?:\/\/[^\n]*\n\s*)*re:\s*(\/.*\/[gi]*)/g)]
    .map(([, id, literal]) => {
      const body = literal.slice(1, literal.lastIndexOf("/"));
      const flags = literal.slice(literal.lastIndexOf("/") + 1);
      return { id, re: new RegExp(body, flags.replace("g", "") + "g") };
    });
  assert.ok(rules.length >= 5, `expected the rules to parse, got ${rules.length}`);
  const matches = (sample) => rules.some((r) => { r.re.lastIndex = 0; return r.re.test(sample); });

  for (const sample of [
    'style={{ backgroundColor: "#1a1f2e" }}',
    'context.fillStyle = "#7aa2f7"',
    'context.strokeStyle = "#000"',
    '<stop stopColor="#fff" />',
    'className="rounded-[10px]"',
    'className="rounded border border-slate-700"',
    'className="bg-accent text-accent-ink hover:bg-accent/85"',
    'className="border border-alert bg-alert/10 text-alert"',
    'className="h-12 w-12 rounded-full bg-accent/15"',
    // the pairing an earlier version of the hue rule could never match, because its
    // backreference asked for a bg-accent-text/NN that does not exist
    'className="bg-accent/15 text-accent-text"',
    'className="bg-open/[0.07] text-open"',
    'className="bg-shut/5"',
    // modifier forms an earlier version of the rule accepted straight through
    'className="bg-open/[15%] text-open"',
    'className="bg-open/[var(--a)]"',
    'className="bg-shut/(--alpha)"',
    'className="bg-accent-hover/20"',
    'className="bg-accent-text/15 text-accent-text"',
    'className="bg-raised text-ink hover:bg-line"',
  ]) {
    assert.ok(matches(sample), `expected the checker to reject: ${sample}`);
  }

  // and does not cry wolf over the shapes the system actually uses
  for (const sample of [
    'className="rounded-sm border border-line bg-surface text-ink"',
    'className="bg-accent text-accent-ink hover:bg-accent-hover"',
    'className="bg-raised text-ink"',
    'className="border border-open text-open"',
    // not hue tints: a neutral surface and an on-fill ink
    'className="bg-raised/50 text-ink-3"',
    'className="bg-accent-ink/20"',
    // a real 1px rule, which is what --line is for
    'className="h-px flex-1 bg-line"',
    'style={{ background: avatarTint(seed) }}',
  ]) {
    assert.ok(!matches(sample), `expected the checker to allow: ${sample}`);
  }
});

// The flat-hover scan expands the branches of a cn() call, and both directions of that
// matter: missing a real one lets a dead hover ship, and inventing one that can never
// occur fails CI for a hover that works. Four ternaries were falsely flagged by the
// first version, and a `!x && ...` guard by the second.
test("the flat-hover scan models which classes can apply at once", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync("scripts/check-shape.mjs", "utf8");
  const start = source.indexOf("function classCombinations(body)");
  const end = source.indexOf("\n}", source.indexOf("function conditionKey(condition)")) + 2;
  const scan = await import(
    "data:text/javascript," + encodeURIComponent(source.slice(start, end) + "\nexport { classCombinations };")
  );

  const isFlat = (body) =>
    scan.classCombinations(body).some(
      (combo) =>
        new RegExp('(?:^|[\\s"\'`])bg-raised(?![-\\w/])').test(combo) &&
        new RegExp("hover:bg-raised(?![-\\w/])").test(combo)
    );

  for (const [body, expected, why] of [
    ['cn("bg-raised hover:bg-raised")', true, "same state"],
    ['cn(sel ? "bg-raised hover:bg-raised" : "x")', true, "same branch"],
    ['cn(\n "hover:bg-raised x",\n sel ? "bg-raised" : "bg-surface"\n)', true, "across lines of one cn()"],
    ['cn(a && "bg-raised", b && "hover:bg-raised")', true, "independent conditions can co-occur"],
    ['cn(sel ? "bg-raised" : "x", sel ? "y" : "hover:bg-raised")', false, "opposite branches of one condition"],
    ['cn(open && "bg-raised", !open && "hover:bg-raised")', false, "a condition and its negation"],
  ]) {
    assert.equal(isFlat(body), expected, why);
  }
});
// Value: protects=a mistyped or stale workspace URL lands on the workspace home instead of a 404;
// fails_when=a workspace page/layout answers notFound(), a bad slug 404s instead of going to "/", or an
// unmatched subpath has no route to redirect it; why_new=no test executed the workspace pages' failure
// branches; seam=next/navigation redirect/notFound are throwing stubs; no_claim=HTTP status or browser
// rendering of the redirect (checked in the browser)
function loadPage(relativePath, dependencies = {}) {
  const filename = path.join(root, relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => (Object.hasOwn(dependencies, name) ? dependencies[name] : name === "@/lib/workspace-pages" ? { resolveWorkspaceForPage: dependencies["@/actions/workspaces"].resolveWorkspace } : name === "@/components/workspace/workspace-state-notice" ? { WorkspaceStateNotice: () => null } : require(name)),
    sourceModule,
    sourceModule.exports
  );
  return sourceModule.exports;
}

const navigation = {
  redirect(target) { throw new Error(`redirect:${target}`); },
  notFound() { throw new Error("404"); },
};
const slugStub = { workspacePath: (slug, ...segments) => ["/workspace", slug, ...segments].join("/") };
const goodWorkspace = { success: true, data: { id: "ws1", slug: "team", name: "Team", canonical: true } };
const badWorkspace = { success: false, error: "Workspace not found" };

test("unmatched and missing workspace URLs redirect to the workspace home", async () => {
  // A bad office under a good workspace goes to that workspace's home.
  let officeResult = { success: false, error: "Office not found" };
  const { default: OfficePage } = loadPage("src/app/(main)/workspace/[workspaceSlug]/(floor)/office/[officeId]/page.tsx", {
    "@/lib/auth": { getCurrentUser: async () => ({ id: "u1" }) },
    "@/actions/workspaces": { resolveWorkspace: async () => goodWorkspace },
    "@/actions/offices": { getOffice: async () => officeResult },
    "@/components/office/office-room": { OfficeRoom: () => null },
    "@/components/office/floor-transition": { FloorTransition: () => null },
    "@/lib/place-words": { officeTitle: () => "Office" },
    "@/lib/slug": slugStub,
    "next/navigation": navigation,
  });
  const officeParams = Promise.resolve({ workspaceSlug: "team", officeId: "gone" });
  await assert.rejects(OfficePage({ params: officeParams }), /redirect:\/workspace\/team$/, "a missing office lands on the workspace home");

  // An office belonging to another workspace is not this workspace's room either.
  officeResult = { success: true, data: { id: "o1", workspaceId: "other", ownerId: null, doorState: "open", description: null } };
  await assert.rejects(OfficePage({ params: officeParams }), /redirect:\/workspace\/team$/, "another workspace's office lands on this workspace's home");

  // A bad workspace slug goes to "/", which sends the person to their first workspace.
  const { default: FloorPage } = loadPage("src/app/(main)/workspace/[workspaceSlug]/(floor)/page.tsx", {
    "@/lib/auth": { getCurrentUser: async () => ({ id: "u1" }) },
    "@/actions/workspaces": { resolveWorkspace: async () => badWorkspace },
    "@/actions/offices": { getOffices: async () => [] },
    "@/components/office/room-directory": { RoomDirectory: () => null },
    "@/components/office/floor-transition": { FloorTransition: () => null },
    "@/lib/slug": slugStub,
    "next/navigation": navigation,
  });
  await assert.rejects(FloorPage({ params: Promise.resolve({ workspaceSlug: "nope" }) }), /redirect:\/$/, "a missing workspace goes to the root");

  // A URL with no matching route under a workspace is caught and sent home;
  // under a bad slug it goes to the root instead.
  let workspaceResult = goodWorkspace;
  const { default: CatchAllPage } = loadPage("src/app/(main)/workspace/[workspaceSlug]/[...rest]/page.tsx", {
    "@/lib/auth": { getCurrentUser: async () => ({ id: "u1" }) },
    "@/actions/workspaces": { resolveWorkspace: async () => workspaceResult },
    "@/lib/slug": slugStub,
    "next/navigation": navigation,
  });
  const restParams = Promise.resolve({ workspaceSlug: "team", rest: ["no", "such", "page"] });
  await assert.rejects(CatchAllPage({ params: restParams }), /redirect:\/workspace\/team$/, "an unmatched subpath lands on the workspace home");
  workspaceResult = badWorkspace;
  await assert.rejects(CatchAllPage({ params: restParams }), /redirect:\/$/, "an unmatched subpath of a missing workspace goes to the root");
});

test("ordinary workspace routes redirect; the membership presentation guard conceals unavailable workspaces", () => {
  const dir = path.join(root, "src/app/(main)/workspace/[workspaceSlug]");
  const files = readdirSync(dir, { recursive: true }).filter((name) => /\.tsx?$/.test(String(name)));
  assert.ok(files.length > 0, "the workspace routes were found");
  for (const name of files) {
    const source = readFileSync(path.join(dir, String(name)), "utf8");
    if (["layout.tsx", "suspended/page.tsx"].includes(String(name))) {
      assert.match(source, /memberWorkspaceStateForSegment/, "only the minimal membership guard may conceal a workspace; tested in workspace-presentation.test.mjs");
      continue;
    }
    assert.doesNotMatch(source, /\bnotFound\b/, `${name} should redirect to the workspace home, not 404`);
  }
});

// Found in review: the workspace chat layout never synced the theme, so entering
// another workspace's chat by client navigation kept the previous palette
// (the root layout is reused and no floor layout is mounted there).
test("the workspace chat layout syncs its workspace theme", () => {
  const layout = readFileSync(path.join(root, "src/app/(main)/workspace/[workspaceSlug]/chat/layout.tsx"), "utf8");
  assert.match(layout, /ThemeSync/, "chat mounts ThemeSync like the floor and settings layouts");
  assert.match(layout, /effectiveTheme\(/, "with the member's effective theme");
});
