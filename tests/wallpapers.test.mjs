import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { onboardingFixture } from "./support/onboarding-fixture.mjs";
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
    upload: (officeId, bytes, type = "image/png", { card, mood } = {}) => {
      const body = new FormData();
      body.set("file", new File([bytes], "wall.png", { type }));
      if (card) body.set("card", new File([card], "card", { type }));
      if (mood) body.set("mood", mood);
      return route.POST(new Request(url(officeId), { method: "POST", body }), context(officeId));
    },
    get: (officeId, headers = {}) => route.GET(new Request(url(officeId), { headers }), context(officeId)),
    getCard: (officeId, headers = {}) => route.GET(new Request(`${url(officeId)}?v=x&size=card`, { headers }), context(officeId)),
    wall: (id) => db.select().from(schema.offices).where(eq(schema.offices.id, id)).get()?.wallpaper,
    files: () => (existsSync(folder) ? readdirSync(folder).sort() : []),
  };
}

// Value: protects=every photo the picker or a new room can name is really in the build, with
// its small version; fails_when=an id is renamed on one side only, which would hang an empty
// wall in new rooms; seam=the files in public/; no_claim=what the photos look like
test("every stock photo ships with the app, full size, card and thumbnail", () => {
  const ids = wallpapers.STOCK_PHOTOS.map((photo) => photo.id);
  assert.equal(ids.length, 20);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) {
    for (const address of [wallpapers.photoAddress(id), wallpapers.photoThumbAddress(id), wallpapers.photoCardAddress(id)]) {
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
  assert.deepEqual(parseWallpaper("upload:abc_-1"), { kind: "upload", version: "abc_-1", mood: null });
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
// over the set; seam=real schema and tenancy code; no_claim=the other ways (next test)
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

// Value: protects=no new room is ever bare: a new workspace's shared room, its owner's, a joining teammate's and the
// development rooms all start with a photo; fails_when=one of them is made with a plain wall or a pattern, or a new way of
// making a room goes round the schema's default; seam=stubbed session, and a search of the source for the last part
test("rooms made with a workspace, by joining one and by the seed all start with a random photo", async (t) => {
  const f = onboardingFixture(t);
  f.sqlite.exec("DELETE FROM offices");
  const actions = f.load()("src/actions/workspaces.ts");
  assert.equal((await actions.createWorkspace(form({ name: "Fresh Team" }))).success, true);
  assert.equal((await f.load("member")("src/actions/workspaces.ts").joinWorkspaceByInvite("code")).success, true);
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  t.after(() => { if (env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = env; });
  loader({ "./schema": schema, "./tenancy": tenancy })("src/lib/db/seed.ts").seedDevelopmentData(f.db);
  const rooms = f.sqlite.prepare("SELECT name, wallpaper FROM offices").all();
  assert.ok(rooms.length >= 6, `only ${rooms.length} rooms`);
  for (const { name, wallpaper } of rooms) assert.equal(wallpapers.parseWallpaper(wallpaper)?.kind, "photo", `${name} has ${wallpaper}`);

  const files = ["src", "scripts"].flatMap((root) => readdirSync(root, { recursive: true }).map((file) => path.join(root, file)))
    .filter((file) => /\.(ts|tsx|mts|mjs)$/.test(file));
  const makers = files.filter((file) => /insert\((schema\.)?offices\)|INSERT (OR \w+ )?INTO [`"]?offices\b/i.test(readFileSync(file, "utf8"))).sort();
  assert.deepEqual(makers, ["src/actions/offices.ts", "src/actions/workspaces.ts", "src/lib/db/seed.ts", "src/lib/db/tenancy.ts"], "a new way of making a room: cover it here");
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

/** `count` RGBA pixels of one colour. */
const paint = (count, r, g, b, a = 255) => Array.from({ length: count }, () => [r, g, b, a]).flat();

// Value: protects=a card takes the colour a person would name for its picture; fails_when=the hue
// is an average (red and green giving brown), a grey picture is tinted, or a strong one is louder
// than a ground may be; seam=flat pixels; no_claim=how it looks (the browser)
test("a picture's mood is its strongest colour, as strong as the picture is colourful", () => {
  const { moodOf, MOOD_MAX_CHROMA } = plain("src/lib/mood.ts");
  const near = (hue, wanted) => Math.min(Math.abs(hue - wanted), 360 - Math.abs(hue - wanted)) < 12;
  const blue = moodOf(paint(100, 40, 90, 200));
  assert.ok(near(blue.hue, 263), `blue came out at ${blue.hue}`);
  assert.equal(blue.chroma, MOOD_MAX_CHROMA);
  const door = moodOf([...paint(90, 120, 120, 120), ...paint(10, 200, 30, 30)]);
  assert.ok(near(door.hue, 28), `a red door in a grey street came out at ${door.hue}`);
  assert.ok(door.chroma > 0 && door.chroma < MOOD_MAX_CHROMA, "and the street keeps it quiet");
  const split = moodOf([...paint(60, 200, 30, 30), ...paint(40, 30, 160, 60)]);
  assert.ok(near(split.hue, 28), `red over green came out at ${split.hue}, a mixture`);
  for (const grey of [paint(50, 128, 128, 128), paint(50, 0, 0, 0), paint(50, 255, 255, 255), paint(50, 200, 0, 0, 0), []]) {
    assert.deepEqual(moodOf(grey), { hue: 0, chroma: 0 });
  }
});

// Value: protects=every bundled wallpaper tints its card, and an upload's mood survives being
// stored; fails_when=a new photo has no mood, or a made-up one in the value is believed;
// seam=none; no_claim=whether the literals still match the files (scripts/photo-moods.mts)
test("each wallpaper has a mood, and an upload carries its own", () => {
  const { STOCK_PHOTOS, MOTION_PATTERNS, wallpaperMood, uploadWallpaper, parseWallpaper } = wallpapers;
  const { MOOD_MAX_CHROMA } = plain("src/lib/mood.ts");
  for (const value of [...STOCK_PHOTOS.map(({ id }) => `photo:${id}`), ...MOTION_PATTERNS.map(({ id }) => `motion:${id}`)]) {
    const mood = wallpaperMood(value);
    assert.ok(mood && mood.hue >= 0 && mood.hue < 360 && mood.chroma > 0 && mood.chroma <= MOOD_MAX_CHROMA, `${value} has ${JSON.stringify(mood)}`);
  }
  assert.equal(uploadWallpaper("abc", { hue: 210, chroma: 0.064 }), "upload:abc:210.64");
  assert.deepEqual(parseWallpaper("upload:abc:210.64"), { kind: "upload", version: "abc", mood: { hue: 210, chroma: 0.064 } });
  assert.equal(uploadWallpaper("abc", null), "upload:abc");
  assert.equal(uploadWallpaper("abc", { hue: 999, chroma: 4 }), "upload:abc");
  assert.equal(wallpaperMood("upload:abc:360.10"), null);
  assert.equal(wallpaperMood("upload:abc:10.91"), null, "stronger than any picture gives");
  assert.equal(parseWallpaper("upload:abc:360.10").version, "abc", "the picture still hangs");
  assert.equal(parseWallpaper("upload:abc:x"), null);
  assert.equal(wallpaperMood(null), null);
});

// Value: protects=a floor of uploads loads card-sized pictures, not twenty full ones; fails_when=the
// small copy is not kept, outlives its picture, is taken unchecked, or a room without one goes
// blank; seam=header-only PNGs in a real folder; no_claim=the browser making the copy
test("an upload brings a small copy and a mood for its card", async (t) => {
  const app = world(t);
  const made = await app.upload("tess-office", png(), "image/png", { card: png(640, 400, 7), mood: "210 0.064" });
  assert.equal(made.status, 201, await made.clone().text());
  assert.match((await made.json()).wallpaper, /^upload:[A-Za-z0-9_-]+:210\.64$/);
  assert.equal(app.files().length, 2);
  const card = await app.getCard("tess-office");
  const full = await app.get("tess-office");
  assert.deepEqual(new Uint8Array(await card.arrayBuffer()), png(640, 400, 7));
  assert.deepEqual(new Uint8Array(await full.arrayBuffer()), png());
  assert.notEqual(card.headers.get("etag"), full.headers.get("etag"));
  assert.equal((await app.getCard("tess-office", { "if-none-match": card.headers.get("etag") })).status, 304);
  app.as("xena");
  assert.equal((await app.getCard("tess-office")).status, 404);

  // Another room's upload sweeps the folder; both files are on a wall, so both stay.
  const old = new Date(Date.now() - 60 * 60_000);
  for (const name of app.files()) utimesSync(path.join(app.folder, name), old, old);
  app.as("adam");
  assert.equal((await app.upload("common", png())).status, 201);
  assert.equal(app.files().length, 3);
  assert.deepEqual(new Uint8Array(await (await app.getCard("common")).arrayBuffer()), png(), "with no small copy, the picture itself");

  app.as("tess");
  const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");
  for (const bad of [svg, png(3000, 400), new Uint8Array(wallpapers.WALLPAPER_CARD.maxBytes + 1)]) {
    assert.equal((await app.upload("tess-office", png(), "image/png", { card: bad })).status, 415);
  }
  assert.match((await (await app.upload("tess-office", png(), "image/png", { mood: "12; red" })).json()).wallpaper, /^upload:[^:]+$/, "a mood that is not one is none");
  assert.equal(app.files().length, 2, "the replaced picture took its small copy along");
});

// Value: protects=a tuned pattern is stored, shared and compared as one short value, and nothing out
// of range gets near the shader; fails_when=an untouched pattern gains a second spelling, a value a
// slider cannot make is accepted, or a later build's extra setting blanks the wall; seam=none
test("a moving wallpaper keeps the settings its sliders were left at", () => {
  const { MOTION_CONTROLS, MOTION_DEFAULTS, motionWallpaper, parseWallpaper, isPickableWallpaper, wallpaperMood } = wallpapers;
  assert.equal(motionWallpaper("tide", MOTION_DEFAULTS), "motion:tide");
  assert.deepEqual(parseWallpaper("motion:tide").settings, MOTION_DEFAULTS);
  for (const { key, min, max, step } of MOTION_CONTROLS) {
    assert.ok(MOTION_DEFAULTS[key] >= min && MOTION_DEFAULTS[key] <= max, key);
    for (const edge of [min, max]) {
      const settings = { ...MOTION_DEFAULTS, [key]: edge };
      const value = motionWallpaper("tide", settings);
      assert.deepEqual(parseWallpaper(value)?.settings, settings, `${key} at ${edge}: ${value}`);
      assert.equal(isPickableWallpaper(value), true, value);
      assert.ok(value.length < 80);
    }
    // One step past either end is not a setting.
    for (const wrong of [min - step, max + step]) {
      assert.equal(isPickableWallpaper(motionWallpaper("tide", { ...MOTION_DEFAULTS, [key]: wrong })), false, `${key} at ${wrong}`);
    }
  }
  const tuned = motionWallpaper("tide", { ...MOTION_DEFAULTS, speed: 0.05 });
  assert.equal(parseWallpaper(`${tuned}.7`).settings.speed, 0.05, "a setting this build does not know is left alone");
  for (const bad of ["motion:tide:", "motion:tide:x", "motion:tide:1..2", "motion:tide:9999", `motion:tide:${"1.".repeat(40)}1`, "motion:nope:20"]) assert.equal(isPickableWallpaper(bad), false, bad);
  // Two spellings of one wall would make the picker think something had changed.
  assert.equal(isPickableWallpaper("motion:tide:10"), false);
  // A value saved before a pattern's colour could change is still that wall's one spelling.
  assert.equal(motionWallpaper("tide", { ...MOTION_DEFAULTS, speed: 0.2 }), "motion:tide:20.20.50.0.100.3.100.0.0.0");
  // The card turns, and fades, with the picture.
  assert.equal(wallpaperMood(motionWallpaper("tide", { ...MOTION_DEFAULTS, hue: 200 })).hue, (217 + 200) % 360);
  assert.equal(wallpaperMood(motionWallpaper("tide", { ...MOTION_DEFAULTS, intensity: 0 })).chroma, 0);
  assert.equal(wallpaperMood("motion:tide").chroma, 0.09);
});

// Value: protects=a floor card's still of a moving wallpaper follows its Dot size, as the room itself does; fails_when=only
// the room changes when Dot size is tuned; seam=the size the still is drawn at; no_claim=the drawing (checked in a browser)
test("a moving wallpaper's still is drawn in fewer, bigger dots as Dot size grows", () => {
  const { MOTION_DEFAULTS, stillSize } = wallpapers;
  assert.deepEqual(stillSize(160, 64, MOTION_DEFAULTS), { width: 160, height: 64 }, "as given until it is tuned");
  assert.deepEqual(stillSize(160, 64, { ...MOTION_DEFAULTS, dot: 6 }), { width: 80, height: 32 });
  assert.deepEqual(stillSize(160, 64, { ...MOTION_DEFAULTS, dot: 2 }), { width: 240, height: 96 });
  assert.deepEqual(stillSize(1, 1, { ...MOTION_DEFAULTS, dot: 10 }), { width: 1, height: 1 }, "never nothing");
  assert.match(readFileSync("src/components/office/pattern-still.tsx", "utf8"), /stillSize\(width, height, settings\)/);
});

// Value: protects=the pace a room starts at is a background's, not a screen saver's;
// fails_when=the default creeps back up; seam=none; no_claim=how it feels (the browser)
test("moving wallpapers start slow", () => {
  assert.ok(wallpapers.MOTION_DEFAULTS.speed <= 0.1);
  assert.equal(wallpapers.MOTION_CONTROLS.find(({ key }) => key === "speed").min, 0, "and can be stopped");
});

// Value: protects=a deleted room's picture does not stay on disk waiting for somebody else's upload;
// fails_when=only an upload sweeps; seam=the sweep as the server's timer calls it, file times by hand
test("a deleted room's picture goes without anyone uploading another", async (t) => {
  const app = world(t);
  await app.upload("tess-office", png(), "image/png", { card: png(640, 400, 7) });
  app.as("olivia");
  await app.upload("common", png(), "image/png", { card: png(640, 400, 7) });
  assert.equal(app.files().length, 4);
  const old = new Date(Date.now() - 60 * 60_000);
  for (const name of app.files()) utimesSync(path.join(app.folder, name), old, old);
  assert.equal((await app.actions.deleteOffice("common")).success, true);
  const { sweepWallpapers } = loader({ "@/lib/db/schema": schema })("src/lib/wallpaper-files.ts");
  await sweepWallpapers(app.db);
  assert.equal(app.files().length, 2);
  assert.ok(app.files().every((name) => name.startsWith("tess-office.")), "the picture still on a wall is kept");
  assert.match(readFileSync("src/instrumentation.ts", "utf8"), /sweepWallpapers\(db\)/, "and the server does this on its own");
});

// Value: protects=a pattern's colour can be any on the wheel while its light and dark stay put, and its card agrees;
// fails_when=a turn changes how light a colour is, leaves the screen's range, or lands away from the card's hue;
// seam=none; no_claim=how it looks (the browser)
test("a moving wallpaper's colours turn to any hue and stay as light as they were", () => {
  const { patternColors } = plain("src/lib/wallpaper-shader.ts");
  const { moodOf } = plain("src/lib/mood.ts");
  const { MOTION_PATTERNS, MOTION_DEFAULTS, motionWallpaper, wallpaperMood } = wallpapers;
  const rgb = (hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  const luminance = (hex) => rgb(hex).map((c) => ((c / 255 + 0.055) / 1.055) ** 2.4).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  for (const pattern of MOTION_PATTERNS) {
    assert.deepEqual([...patternColors(pattern, MOTION_DEFAULTS)], pattern.colors, "its own until it is turned");
    for (let hue = 30; hue < 360; hue += 30) {
      const settings = { ...MOTION_DEFAULTS, hue };
      const colors = [...patternColors(pattern, settings)];
      colors.forEach((color, i) => {
        assert.match(color, /^#[0-9a-f]{6}$/);
        assert.ok(Math.abs(luminance(color) - luminance(pattern.colors[i])) < 0.09, `${pattern.id} turned ${hue}: ${pattern.colors[i]} became ${color}`);
      });
      assert.ok(luminance(colors[0]) < luminance(colors[1]) && luminance(colors[1]) < luminance(colors[2]) && luminance(colors[2]) < luminance(colors[3]), "still dark to light");
      if (pattern.id === "ink") continue; // Grey has no hue to follow.
      const seen = moodOf(colors.flatMap((color) => [...rgb(color), 255])).hue;
      const away = Math.abs(((seen - wallpaperMood(motionWallpaper(pattern.id, settings)).hue + 540) % 360) - 180);
      // Not exact: a screen shows some hues weaker, so another of the four can come out strongest.
      assert.ok(away <= 40, `${pattern.id} turned ${hue}: the card is ${away} degrees off`);
    }
  }
});

// Value: protects=every room from before wallpapers gets a moving one in a colour of its own, once, and no chosen wall is
// touched; fails_when=a plain room stays plain, a photo or an upload is replaced, rooms share one colour, or a value the
// picker would refuse is stored; seam=none, the real migrations
test("rooms with a plain wall are given a moving wallpaper in a random colour", (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "huddlecafe-moving-walls-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const before = path.join(directory, "before");
  cpSync("drizzle", before, { recursive: true });
  const journal = JSON.parse(readFileSync(path.join(before, "meta/_journal.json"), "utf8"));
  journal.entries = journal.entries.filter(({ idx }) => idx <= 42);
  writeFileSync(path.join(before, "meta/_journal.json"), JSON.stringify(journal));
  const sqlite = new Database(":memory:");
  t.after(() => sqlite.close());
  applyMigrations(sqlite, before);
  sqlite.exec("INSERT INTO users (id,email,name,created_at) VALUES ('u','u@example.com','Uma',1); INSERT INTO workspaces (id,name,slug,invite_code,owner_id,created_at) VALUES ('ws','Team','team','code','u',1);");
  const add = sqlite.prepare("INSERT INTO offices (id,workspace_id,name,created_at,wallpaper) VALUES (?,'ws','Room',1,?)");
  const chosen = { photo: "photo:lake", tuned: "motion:tide:20.20.50.0.100.3.100.0.0.0", upload: "upload:abc:120.40" };
  for (const [id, value] of Object.entries(chosen)) add.run(id, value);
  for (let i = 0; i < 300; i++) add.run(`plain-${i}`, null);
  applyMigrations(sqlite, path.resolve("drizzle"));
  const walls = () => Object.fromEntries(sqlite.prepare("SELECT id, wallpaper FROM offices").all().map(({ id, wallpaper }) => [id, wallpaper]));
  const after = walls();
  for (const [id, value] of Object.entries(chosen)) assert.equal(after[id], value);
  const given = Object.entries(after).filter(([id]) => id.startsWith("plain-")).map(([, value]) => value);
  const patterns = new Set(), hues = new Set();
  for (const value of given) {
    const wall = wallpapers.parseWallpaper(value);
    assert.equal(wall?.kind, "motion", String(value));
    assert.equal(wallpapers.isPickableWallpaper(value), true, `the picker's own spelling: ${value}`);
    assert.deepEqual({ ...wall.settings, hue: 0 }, wallpapers.MOTION_DEFAULTS, "only its colour is random");
    patterns.add(wall.pattern.id);
    hues.add(wall.settings.hue);
  }
  // Ink is left out: it is grey, so no colour would show.
  assert.deepEqual([...patterns].sort(), wallpapers.MOTION_PATTERNS.map(({ id }) => id).filter((id) => id !== "ink").sort());
  assert.ok(hues.size > 150, `${hues.size} colours in 300 rooms`);
  // A wall made plain afterwards stays plain.
  sqlite.prepare("UPDATE offices SET wallpaper = NULL WHERE id = 'plain-0'").run();
  applyMigrations(sqlite, path.resolve("drizzle"));
  assert.equal(walls()["plain-0"], null);
});
