import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { loader } from "./support/source-loader.mjs";

const plain = loader({});
const schema = plain("src/lib/db/schema.ts");
const wallpapers = plain("src/lib/wallpapers.ts");
const tenancy = loader({ "@/lib/db/schema": schema, "./schema": schema })("src/lib/db/tenancy.ts");

/** A PNG signature and IHDR header declaring `width` x `height`; `tail` tells two apart. */
function png(width = 1600, height = 1000, tail = 0) {
  const bytes = new Uint8Array(34);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  bytes[33] = tail;
  return bytes;
}

// "ws": Olivia owns it, Adam is an admin, Tess and Uma each have an office, Vic only visits.
// "other": Xena, a stranger to all of them.
function world(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "huddlecafe-wallpapers-"));
  const previous = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(directory, "huddlecafe.db");
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  applyMigrations(sqlite, path.resolve("drizzle"));
  const db = drizzle(sqlite, { schema });
  t.after(() => {
    sqlite.close();
    rmSync(directory, { recursive: true, force: true });
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
  });
  const people = ["olivia", "adam", "tess", "uma", "vic", "xena"];
  db.insert(schema.users).values(people.map((id) => ({ id, email: `${id}@example.com`, name: id }))).run();
  db.insert(schema.workspaces).values([
    { id: "ws", name: "Team", slug: "team", inviteCode: "team", ownerId: "olivia" },
    { id: "other", name: "Other", slug: "other", inviteCode: "other", ownerId: "xena" },
  ]).run();
  db.insert(schema.workspaceMembers).values([
    { workspaceId: "ws", userId: "olivia", role: "owner" }, { workspaceId: "ws", userId: "adam", role: "admin" },
    { workspaceId: "ws", userId: "tess" }, { workspaceId: "ws", userId: "uma" }, { workspaceId: "ws", userId: "vic" },
    { workspaceId: "other", userId: "xena", role: "owner" },
  ]).run();
  db.insert(schema.offices).values([
    { id: "tess-office", workspaceId: "ws", name: "Tess", ownerId: "tess", wallpaper: null },
    { id: "common", workspaceId: "ws", name: "Common Room", wallpaper: null },
  ]).run();

  let actor = "tess";
  const load = loader({
    "@/lib/db": { db }, "@/lib/db/schema": schema,
    "@/lib/auth": { getCurrentUser: async () => (actor ? { id: actor, name: actor } : null) },
    "@/lib/livekit": { getOfficeRoomName: (id) => `office-${id}` },
    "@/lib/livekit/eviction": { askSessionsToMove: async () => ({}), closeRooms: async () => {}, scheduleRoomClosures: () => {} },
    "@/lib/room-radio/store": { radioOnAir: () => false },
    "next/cache": { revalidatePath: () => {} },
  });
  const route = load("src/app/api/offices/[officeId]/wallpaper/route.ts");
  const folder = path.join(directory, "uploads", "wallpapers");
  const context = (officeId) => ({ params: Promise.resolve({ officeId }) });
  const url = (officeId) => `http://localhost/api/offices/${officeId}/wallpaper`;
  return {
    db, sqlite, folder, directory,
    actions: load("src/actions/offices.ts"),
    as: (id) => { actor = id; },
    upload: (officeId, bytes, type = "image/png") => {
      const body = new FormData();
      body.set("file", new File([bytes], "wall.png", { type }));
      return route.POST(new Request(url(officeId), { method: "POST", body }), context(officeId));
    },
    get: (officeId, headers = {}) => route.GET(new Request(url(officeId), { headers }), context(officeId)),
    wall: (id) => db.select().from(schema.offices).where(eq(schema.offices.id, id)).get()?.wallpaper,
    files: () => (existsSync(folder) ? readdirSync(folder).sort() : []),
  };
}

// Value: protects=every photo the picker or a new room can name is really in the build, with
// its small version; fails_when=an id is renamed on one side only, which would hang an empty
// wall in new rooms; seam=the files in public/; no_claim=what the photos look like
test("every stock photo ships with the app, full size and thumbnail", () => {
  const ids = wallpapers.STOCK_PHOTOS.map((photo) => photo.id);
  assert.equal(ids.length, 20);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) {
    for (const address of [wallpapers.photoAddress(id), wallpapers.photoThumbAddress(id)]) {
      const file = path.join("public", address);
      assert.ok(existsSync(file), `${file} is missing`);
      assert.ok(statSync(file).size < 400_000, `${file} is too heavy to load on entering a room`);
    }
  }
});

// Value: protects=a stored value means one thing, and one from a newer or older build reads as a
// plain wall rather than a broken picture; fails_when=an unknown id or a path-like version is
// accepted; seam=none; no_claim=how each kind is drawn
test("a stored wallpaper is a known photo, a known pattern or an upload, else a plain wall", () => {
  const { parseWallpaper, isPickableWallpaper } = wallpapers;
  assert.equal(parseWallpaper("photo:lake").photo.id, "lake");
  assert.equal(parseWallpaper("motion:tide").pattern.id, "tide");
  assert.deepEqual(parseWallpaper("upload:abc_-1"), { kind: "upload", version: "abc_-1" });
  for (const value of [null, undefined, "", "lake", "photo:", "photo:nope", "motion:lake", "upload:", "upload:../../x", "upload:a/b", "url:https://example.com/x.png", 7]) {
    assert.equal(parseWallpaper(value), null, String(value));
  }
  // Only the upload route names an upload; picking one by hand would point a room at no file.
  assert.equal(isPickableWallpaper(null), true);
  assert.equal(isPickableWallpaper("photo:lake"), true);
  assert.equal(isPickableWallpaper("motion:ink"), true);
  assert.equal(isPickableWallpaper("upload:abc"), false);
  assert.equal(isPickableWallpaper("photo:nope"), false);
});

// Value: protects=the requested default: a new room, personal or shared, starts with a random
// stock photo; fails_when=one way of making a room skips the default, or the draw is not spread
// over the set; seam=real schema and tenancy code; no_claim=rooms made before this (next test)
test("every new room starts with a random stock photo", async (t) => {
  const { randomWallpaper, parseWallpaper, STOCK_PHOTOS } = wallpapers;
  assert.equal(randomWallpaper(() => 0), `photo:${STOCK_PHOTOS[0].id}`);
  assert.equal(randomWallpaper(() => 0.9999), `photo:${STOCK_PHOTOS.at(-1).id}`);

  const app = world(t);
  app.db.transaction((tx) => tenancy.ensureTenantOffice(tx, { workspaceId: "ws", userId: "uma", name: "Uma" }));
  const uma = app.db.select().from(schema.offices).where(eq(schema.offices.ownerId, "uma")).get();
  assert.equal(parseWallpaper(uma?.wallpaper)?.kind, "photo", `Uma's room has ${uma?.wallpaper}`);

  app.as("olivia");
  const made = await app.actions.createOffice(form({ workspaceId: "ws", name: "Theater" }));
  assert.equal(made.success, true, JSON.stringify(made));
  const theater = app.db.select().from(schema.offices).where(eq(schema.offices.name, "Theater")).get();
  assert.equal(parseWallpaper(theater.wallpaper)?.kind, "photo");

  const drawn = new Set(Array.from({ length: 200 }, () => randomWallpaper()));
  assert.ok(drawn.size > 10, "the draw should reach most of the set");
});

function form(fields) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

// Value: protects=rooms people already have do not change look on an upgrade; fails_when=the
// migration gives old rows a value; seam=raw SQL insert, as a row from before the column
test("a room from before wallpapers keeps its plain wall", (t) => {
  const app = world(t);
  app.sqlite.prepare("INSERT INTO offices (id, workspace_id, name, created_at) VALUES ('old', 'ws', 'Old', 1)").run();
  assert.equal(app.wall("old"), null);
});

// Value: protects=who may redecorate: the tenant in their own room, the owner and admins in any;
// fails_when=a colleague or an outsider changes a wall, or an upload is named by hand;
// seam=stubbed session and LiveKit; no_claim=uploads (below)
test("the tenant and whoever runs the workspace choose a room's wallpaper, nobody else", async (t) => {
  const app = world(t);
  const set = (office, value) => app.actions.setRoomWallpaper(office, value);
  assert.deepEqual(await set("tess-office", "motion:tide"), { success: true });
  assert.equal(app.wall("tess-office"), "motion:tide");
  for (const id of ["olivia", "adam"]) {
    app.as(id);
    assert.equal((await set("tess-office", "photo:lake")).success, true, id);
    assert.equal((await set("common", "photo:beach")).success, true, id);
  }
  for (const id of ["uma", "xena", null]) {
    app.as(id);
    assert.equal((await set("tess-office", "motion:ink")).success, false, String(id));
    assert.equal((await set("common", "motion:ink")).success, false, String(id));
  }
  assert.equal(app.wall("tess-office"), "photo:lake");
  app.as("tess");
  for (const value of ["upload:abc", "photo:nope", "https://example.com/a.png", 4, undefined, { kind: "photo" }]) {
    assert.equal((await set("tess-office", value)).success, false, JSON.stringify(value));
  }
  assert.deepEqual(await set("tess-office", null), { success: true });
  assert.equal(app.wall("tess-office"), null);
});

// Value: protects=everyone in the room sees a new wallpaper without a reload; fails_when=the
// polled feed leaves it out or shows it to an outsider; seam=stubbed radio store
test("the door feed carries each room's wallpaper to members", async (t) => {
  const app = world(t);
  await app.actions.setRoomWallpaper("tess-office", "motion:tide");
  app.as("vic");
  const seen = await app.actions.getOfficeDoors("ws");
  assert.deepEqual(seen["tess-office"], { doorState: "open", wallpaper: "motion:tide" });
  assert.deepEqual(seen.common, { doorState: "open", wallpaper: null });
  app.as("xena");
  assert.deepEqual(await app.actions.getOfficeDoors("ws"), {});
});

// Value: protects=an uploaded picture is stored beside the database, shown to the workspace and
// replaced cleanly; fails_when=the file lands elsewhere, the old one is left behind, or a
// stranger can fetch it; seam=real files in a temp data directory; no_claim=the browser-side shrink
test("an uploaded picture is the room's wallpaper, for its workspace only", async (t) => {
  const app = world(t);
  const first = await app.upload("tess-office", png());
  assert.equal(first.status, 201, await first.clone().text());
  const { wallpaper } = await first.json();
  assert.equal(app.wall("tess-office"), wallpaper);
  assert.equal(wallpapers.parseWallpaper(wallpaper).kind, "upload");
  assert.equal(app.files().length, 1);

  app.as("vic");
  const seen = await app.get("tess-office");
  assert.equal(seen.status, 200);
  assert.equal(seen.headers.get("content-type"), "image/png");
  assert.equal(seen.headers.get("cache-control"), "private, no-cache");
  assert.equal(seen.headers.get("x-content-type-options"), "nosniff");
  assert.match(seen.headers.get("content-security-policy"), /default-src 'none'/);
  assert.deepEqual(new Uint8Array(await seen.arrayBuffer()), png());
  assert.equal((await app.get("tess-office", { "if-none-match": seen.headers.get("etag") })).status, 304);

  app.as("xena");
  assert.equal((await app.get("tess-office", { "if-none-match": seen.headers.get("etag") })).status, 404);
  app.as(null);
  assert.equal((await app.get("tess-office")).status, 401);

  app.as("tess");
  const second = await app.upload("tess-office", png(1600, 1000, 1));
  assert.notEqual((await second.json()).wallpaper, wallpaper);
  assert.equal(app.files().length, 1, "the replaced picture is deleted");
  assert.deepEqual(new Uint8Array(await (await app.get("tess-office")).arrayBuffer()), png(1600, 1000, 1));

  // Choosing a photo instead takes the picture down, on disk too.
  assert.equal((await app.actions.setRoomWallpaper("tess-office", "photo:lake")).success, true);
  assert.deepEqual(app.files(), []);
  assert.equal((await app.get("tess-office")).status, 404);
});

// Value: protects=the disk and every viewer's browser: only real, sanely sized pictures, only
// from someone who may decorate the room; fails_when=an SVG, a huge canvas or a colleague's
// upload is stored; seam=header-only PNGs; no_claim=decoding the picture
test("an upload is refused before anything is written", async (t) => {
  const app = world(t);
  const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
  assert.equal((await app.upload("tess-office", svg, "image/png")).status, 415);
  assert.equal((await app.upload("tess-office", png(5000, 100))).status, 415);
  assert.equal((await app.upload("tess-office", new Uint8Array(wallpapers.WALLPAPER_MAX_BYTES + 1))).status, 413);
  assert.equal((await app.upload("missing", png())).status, 404);
  app.as("uma");
  assert.equal((await app.upload("tess-office", png())).status, 403);
  app.as("xena");
  assert.equal((await app.upload("tess-office", png())).status, 404);
  app.as(null);
  assert.equal((await app.upload("tess-office", png())).status, 401);
  assert.deepEqual(app.files(), []);
  assert.equal(app.wall("tess-office"), null);
});

// Value: protects=the data volume does not fill with pictures nobody can see; fails_when=a
// deleted room's file, or one left by a crash, stays for good, or a save in flight is swept;
// seam=file times set by hand
test("an upload sweeps old pictures no room names", async (t) => {
  const app = world(t);
  assert.equal((await app.upload("tess-office", png())).status, 201);
  const [mine] = app.files();
  const old = new Date(Date.now() - 60 * 60_000);
  mkdirSync(app.folder, { recursive: true });
  for (const name of ["gone-office.aaaa", "common.bbbb", "common.cccc.part"]) {
    writeFileSync(path.join(app.folder, name), "x");
    utimesSync(path.join(app.folder, name), old, old);
  }
  utimesSync(path.join(app.folder, mine), old, old);
  writeFileSync(path.join(app.folder, "common.fresh"), "x");
  app.as("adam");
  assert.equal((await app.upload("common", png())).status, 201);
  const left = app.files();
  assert.ok(left.includes(mine), "a picture on a wall is kept");
  assert.ok(left.includes("common.fresh"), "one still being saved is kept");
  assert.equal(left.length, 3, left.join());
});

// Value: protects=a backup restored later still finds the picture its database names;
// fails_when=upload-removal refuses the new folder, or deletes while a snapshot runs;
// seam=a hand-made stage directory; no_claim=the snapshot itself (tests of scripts/snapshot.mjs)
test("a wallpaper replaced during a backup is deleted after it", async (t) => {
  const app = world(t);
  await app.upload("tess-office", png());
  const [before] = app.files();
  mkdirSync(path.join(app.directory, "backup-stage-1"));
  await app.upload("tess-office", png(1600, 1000, 1));
  assert.ok(app.files().includes(before));
  assert.match(readFileSync(path.join(app.directory, "removals-pending.txt"), "utf8"), new RegExp(before));
});

// Value: protects=your own save shows at once and does not flicker back while the feed is a poll
// behind, and somebody else's later change still wins; fails_when=a stale poll takes the new
// wallpaper down, or your save hides everyone else's; seam=none; no_claim=the polling
test("a wallpaper you just saved shows until the feed has news", () => {
  const { hungWallpaper } = wallpapers;
  assert.equal(hungWallpaper("photo:lake", null), "photo:lake");
  const saved = { value: "motion:tide", over: "photo:lake" };
  assert.equal(hungWallpaper("photo:lake", saved), "motion:tide");
  assert.equal(hungWallpaper("motion:tide", saved), "motion:tide");
  assert.equal(hungWallpaper("photo:beach", saved), "photo:beach");
  assert.equal(hungWallpaper("photo:lake", { value: null, over: "photo:lake" }), null, "taking it down counts too");
});
