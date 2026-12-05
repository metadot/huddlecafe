import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const exists = (p) => existsSync(new URL(`../${p}`, import.meta.url));

const FLOOR = "src/app/(main)/workspace/[workspaceSlug]/(floor)";

// Value: protects=switching rooms never remounts the room list, so its polls,
// scroll position and voice panel survive, and the main view fades between
// rooms instead of snapping; fails_when=the sidebar goes back inside a page
// or a loading skeleton wraps the floor again.
test("the room list lives in the floor layout, not in each page", () => {
  assert.ok(exists(`${FLOOR}/layout.tsx`), "floor layout exists");
  const layout = read(`${FLOOR}/layout.tsx`);
  assert.match(layout, /OfficesSidebar/, "the layout owns the room list");
  assert.match(layout, /getOffices/, "and fetches the rooms once");

  for (const page of [`${FLOOR}/page.tsx`, `${FLOOR}/office/[officeId]/page.tsx`]) {
    assert.ok(exists(page), `${page} exists`);
    assert.doesNotMatch(read(page), /OfficesSidebar/, `${page} must not remount the room list`);
  }
  // The old page locations are gone (route group keeps the same URLs).
  assert.equal(exists("src/app/(main)/workspace/[workspaceSlug]/page.tsx"), false);
  assert.equal(exists("src/app/(main)/workspace/[workspaceSlug]/office/[officeId]/page.tsx"), false);
});

test("no loading skeleton wraps the floor or the workspace", () => {
  assert.equal(exists("src/app/(main)/workspace/[workspaceSlug]/loading.tsx"), false,
    "the skeleton that replaced the room list on every switch is gone");
  assert.equal(exists(`${FLOOR}/loading.tsx`), false,
    "switching keeps the current view until the next room is ready");
});

test("the main view transitions between rooms, keyed by path", () => {
  const t = read("src/components/office/floor-transition.tsx");
  assert.match(t, /"use client"/);
  assert.match(t, /usePathname/);
  assert.match(t, /key=\{pathname\}/, "a room switch remounts the view so it can settle in");
  assert.match(t, /initial=\{\{ opacity: 0/, "from an already-painting fade, not a blank page");
  for (const page of [`${FLOOR}/page.tsx`, `${FLOOR}/office/[officeId]/page.tsx`]) {
    assert.match(read(page), /FloorTransition/, `${page} wraps its main view`);
  }
});

test("the active-room marker glides in the persistent room list", () => {
  const sidebar = read("src/components/office/offices-sidebar.tsx");
  assert.match(sidebar, /layoutId="active-office"/, "the wall mark slides to the room you entered");
});

// Regression: switching rooms squeezed the destination row and stretched
// the one being left, with the occupant painted over the room below.
// Motion `layout` projects a height change as a scaleY on the row and
// FLIPs the occupant across its neighbours; rows must reflow instantly
// instead, and occupants may only fade.
test("room rows and occupants never use layout projection", () => {
  const sidebar = read("src/components/office/offices-sidebar.tsx");
  assert.doesNotMatch(sidebar, /motion\.div layout/, "room rows reflow, they do not stretch");
  assert.doesNotMatch(sidebar, /motion\.li layout/, "occupants fade, they do not fly across rooms");
  assert.match(sidebar, /motion\.li[^>]*initial=\{\{ opacity: 0/, "occupant entrance is a fade");
});
