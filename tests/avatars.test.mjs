import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { eq } from "drizzle-orm";
import ts from "typescript";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";

function loadSource(relativePath, dependencies = {}) {
  const filename = path.resolve(relativePath);
  const require = createRequire(filename);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(
    (name) => Object.hasOwn(dependencies, name) ? dependencies[name] : require(name), sourceModule, sourceModule.exports,
  );
  return sourceModule.exports;
}

const schema = loadSource("src/lib/db/schema.ts");
const images = loadSource("src/lib/chat-images.ts", { "@/lib/db/schema": schema });
const avatars = loadSource("src/lib/avatars.ts", { "@/lib/chat-images": images });

/** A PNG signature and IHDR header declaring `width` x `height`. */
function png(width = 256, height = 256) {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}

function fixture(t, { beforeRead = null, failReads = () => false } = {}) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "huddlecafe-avatars-"));
  const previous = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(directory, "dropin.db");
  const sqlite = new Database(":memory:");
  applyMigrations(sqlite, path.resolve("drizzle"));
  const db = drizzle(sqlite, { schema });
  t.after(() => {
    sqlite.close();
    rmSync(directory, { recursive: true, force: true });
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
  });
  db.insert(schema.users).values(["a", "b", "c"].map((id) => ({ id, email: `${id}@example.com`, name: id.toUpperCase() }))).run();
  db.insert(schema.workspaces).values({ id: "ws", name: "Team", slug: "team", inviteCode: "team", ownerId: "a" }).run();
  db.insert(schema.workspaceMembers).values([{ workspaceId: "ws", userId: "a", role: "owner" }, { workspaceId: "ws", userId: "c" }]).run();

  let actor = "a";
  const dependencies = {
    "@/lib/db": { db }, "@/lib/db/schema": schema, "@/lib/chat-images": images, "@/lib/avatars": avatars,
    "@/lib/auth": { getCurrentUser: async () => actor ? { id: actor } : null },
  };
  // Reads outside a transaction can be made to fail (the sweep's, say).
  const flaky = new Proxy(db, { get: (target, prop) => {
    if (prop === "select" && failReads()) return () => { throw new Error("database closed"); };
    const value = Reflect.get(target, prop);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const own = loadSource("src/app/api/avatar/route.ts", { ...dependencies, "@/lib/db": { db: flaky } });
  // A seam for "something happens while the picture is being read".
  const fsPromises = createRequire(import.meta.url)("node:fs/promises");
  const served = loadSource("src/app/api/avatars/[userId]/route.ts", { ...dependencies,
    "node:fs/promises": { ...fsPromises, readFile: async (file, ...rest) => {
      if (beforeRead) { const hook = beforeRead; beforeRead = null; await hook(file); }
      return fsPromises.readFile(file, ...rest);
    } } });
  return {
    db, directory,
    as: (id) => { actor = id; },
    upload: (bytes, type = "image/png") => {
      const body = new FormData();
      body.set("file", new File([bytes], "me.png", { type }));
      return own.POST(new Request("http://localhost/api/avatar", { method: "POST", body }));
    },
    remove: () => own.DELETE(new Request("http://localhost/api/avatar", { method: "DELETE" })),
    get: (userId, headers = {}) => served.GET(new Request(`http://localhost/api/avatars/${userId}`, { headers }), { params: Promise.resolve({ userId }) }),
    avatarUrl: (id) => db.select().from(schema.users).where(eq(schema.users.id, id)).get().avatarUrl,
    /** Every stored picture of this person (one per upload until replaced). */
    files: (id) => {
      const folder = path.join(directory, "uploads", "avatars");
      return existsSync(folder) ? readdirSync(folder).filter((name) => name.startsWith(`${id}.`)) : [];
    },
    sqlite,
  };
}

// Value: protects=an uploaded picture is stored on the data volume and the
// account points at a versioned address every avatar in the app already
// reads (resolvedAvatarUrl); fails_when=the file lands elsewhere, the account
// keeps its old picture, or a replacement reuses the address (caches would
// keep showing the old face); why_new=profile pictures are new; seam=real
// migrations in a temp DATABASE_PATH; no_claim=the browser-side crop
test("uploading a picture stores it and points the account at a fresh address", async (t) => {
  const f = fixture(t);
  const first = await f.upload(png());
  assert.equal(first.status, 201);
  const { avatarUrl } = await first.json();
  assert.match(avatarUrl, /^\/api\/avatars\/a\?v=[A-Za-z0-9_-]+$/);
  assert.equal(f.avatarUrl("a"), avatarUrl);
  assert.equal(f.files("a").length, 1, "on the volume beside the database");

  const second = await (await f.upload(png())).json();
  assert.notEqual(second.avatarUrl, avatarUrl, "a new picture gets a new address");
  assert.equal(f.files("a").length, 1, "and the one it replaced is gone");
});

// Value: protects=only real raster pictures within sensible bounds are kept;
// fails_when=an SVG or HTML file is stored as a face, or a huge file fills the
// disk; why_new=as above; seam=as above
test("only PNG, JPEG, GIF and WebP pictures within the size limits are kept", async (t) => {
  const f = fixture(t);
  const svg = await f.upload(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"), "image/svg+xml");
  assert.equal(svg.status, 415);
  assert.equal((await f.upload(png(5000, 5000))).status, 415, "too many pixels for a face");
  const huge = new Uint8Array(avatars.AVATAR_MAX_BYTES + 1);
  huge.set(png());
  assert.equal((await f.upload(huge)).status, 413);
  assert.equal(f.avatarUrl("a"), null, "nothing was kept");
  f.as(null);
  assert.equal((await f.upload(png())).status, 401);
});

// Value: protects=a face is shown to its owner and to people who share a
// workspace with them, served
// as an image and nothing else; fails_when=a stranger can fetch anyone's
// picture by id, a path escapes the avatars folder, or the bytes are served
// sniffable; why_new=as above; seam=as above
test("a picture is served to its owner and colleagues, and to nobody else", async (t) => {
  const f = fixture(t);
  await f.upload(png());
  const mine = await f.get("a");
  assert.equal(mine.status, 200);
  assert.equal(mine.headers.get("content-type"), "image/png");
  assert.equal(mine.headers.get("x-content-type-options"), "nosniff");
  assert.match(mine.headers.get("content-security-policy"), /sandbox/);

  f.as("c");
  assert.equal((await f.get("a")).status, 200, "a colleague sees it");
  f.as("b");
  assert.equal((await f.get("a")).status, 404, "someone who shares no workspace does not");
  assert.equal((await f.get("../dropin.db")).status, 404, "an id never becomes a path");
  f.as(null);
  assert.equal((await f.get("a")).status, 401);
});

// Value: protects=removing a picture deletes the file and returns the
// account to Gravatar or initials; fails_when=the file lingers or the account
// keeps pointing at a missing image (a broken face everywhere); why_new=as above
test("removing a picture deletes it and the account falls back", async (t) => {
  const f = fixture(t);
  await f.upload(png());
  assert.equal((await f.remove()).status, 204);
  assert.equal(f.avatarUrl("a"), null);
  assert.deepEqual(f.files("a"), []);
  assert.equal((await f.get("a")).status, 404);
});

const widthOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset).getUint32(16);

// Value: protects=the account, not whatever is on disk, says which picture
// is shown, and two saves at once never mix their bytes; fails_when=a
// picture the account no longer points at is still served, or two tabs
// saving together leave a garbled face (found in review);
// why_new=as above; seam=real migrations, concurrent route calls
test("the account decides which picture is served, and two saves at once never mix", async (t) => {
  const f = fixture(t);
  const [one, two] = await Promise.all([f.upload(png(64, 64)), f.upload(png(128, 128))]);
  const urls = [(await one.json()).avatarUrl, (await two.json()).avatarUrl];
  const kept = f.avatarUrl("a");
  assert.ok(urls.includes(kept), "one of them won");
  const shown = new Uint8Array(await (await f.get("a")).arrayBuffer());
  assert.equal(widthOf(shown), kept === urls[0] ? 64 : 128, "and it is the one shown, whole");
  assert.equal(f.files("a").length, 1, "the other is not left behind");

  f.db.update(schema.users).set({ avatarUrl: null }).where(eq(schema.users.id, "a")).run();
  assert.equal((await f.get("a")).status, 404, "a file the account does not point at is never served");
});

// Value: protects=a colleague's request for a picture that is replaced
// while it is being read gets the new picture, not a 404 and initials;
// fails_when=the read of the replaced file fails and the route answers 404
// (found in review); why_new=as above; seam=a read hook that
// lands a new upload between resolving the version and reading the file
test("a picture replaced mid-read is served as the new one", async (t) => {
  let f;
  f = fixture(t, { beforeRead: async () => { f.as("a"); await f.upload(png(64, 64)); f.as("c"); } });
  await f.upload(png(128, 128));
  f.as("c");
  const answer = await f.get("a");
  assert.equal(answer.status, 200, "not a 404");
  assert.equal(widthOf(new Uint8Array(await answer.arrayBuffer())), 64, "the picture the account now names");
});

// Value: protects=pictures orphaned by a crash between writing and the
// account swap do not pile up forever, and a sweep never takes an upload
// still in flight; fails_when=nothing ever deletes them, or the sweep
// deletes a fresh file another save is about to point the account at
// (found in review); why_new=as above; seam=files aged by utimes
test("old orphaned pictures are swept on the next save, fresh ones are left", async (t) => {
  const f = fixture(t);
  await f.upload(png());
  const folder = path.join(f.directory, "uploads", "avatars");
  const hourAgo = new Date(Date.now() - 60 * 60_000);
  for (const name of ["a.orphanOld01", "a.orphanOld02.part"]) {
    writeFileSync(path.join(folder, name), "x");
    utimesSync(path.join(folder, name), hourAgo, hourAgo);
  }
  writeFileSync(path.join(folder, "a.inFlight01"), "x");
  writeFileSync(path.join(folder, "c.someoneElse"), "x");
  utimesSync(path.join(folder, "c.someoneElse"), hourAgo, hourAgo);
  await f.upload(png(64, 64));
  const version = f.avatarUrl("a").split("v=")[1];
  assert.deepEqual(f.files("a").sort(), [`a.${version}`, "a.inFlight01"].sort(), "old orphans gone, a fresh file kept");
  assert.ok(existsSync(path.join(folder, "c.someoneElse")), "nobody else's pictures are touched");
});

// Value: protects=a save that fails leaves nothing live; fails_when=the file
// is published before the account is updated and stays served after the
// user was told it failed (found in review); why_new=as above;
// seam=a trigger that refuses the account update
test("a picture that could not be saved is not left on disk", async (t) => {
  const f = fixture(t);
  f.sqlite.exec("CREATE TRIGGER refuse BEFORE UPDATE OF avatar_url ON users BEGIN SELECT RAISE(ABORT, 'locked'); END;");
  assert.equal((await f.upload(png())).status, 503);
  assert.equal(f.avatarUrl("a"), null);
  assert.deepEqual(f.files("a"), [], "nothing to serve");
});

// Value: protects=a browser asks again on every use, so losing access (or a
// removed picture) loses the cached copy too, while an unchanged picture
// costs only a 304; fails_when=a year-long immutable copy keeps showing a
// face its viewer may no longer see (found in review, the chat
// images' pattern); why_new=as above; seam=as above
test("a picture is revalidated on every use", async (t) => {
  const f = fixture(t);
  await f.upload(png());
  const first = await f.get("a");
  assert.equal(first.headers.get("cache-control"), "private, no-cache");
  const etag = first.headers.get("etag");
  assert.ok(etag, "with a version to revalidate against");
  assert.equal((await f.get("a", { "if-none-match": etag })).status, 304, "unchanged: no bytes");
  await f.upload(png(64, 64));
  assert.equal((await f.get("a", { "if-none-match": etag })).status, 200, "a new picture is sent");
  f.as("b");
  assert.equal((await f.get("a", { "if-none-match": etag })).status, 404, "and nobody outside gets even a 304");
});

const crop = loadSource("src/lib/avatar-crop.ts");

// Value: protects=the square you see in the crop frame is the square that is
// saved: centred to begin with, zoom narrows it around the middle, and you
// can never drag the picture so far that the frame shows nothing; fails_when=
// a landscape photo is squashed or cut off-centre, zoom crops the wrong part,
// or dragging leaves an empty edge in the saved face; why_new=profile
// pictures are cropped in the browser; seam=pure maths; no_claim=canvas drawing
test("the crop frame and the saved square agree, and the picture always fills the frame", () => {
  assert.deepEqual(crop.cropRect(1000, 1000, 200, 1, 0, 0), { sx: 0, sy: 0, side: 1000 });
  assert.deepEqual(crop.cropRect(2000, 1000, 200, 1, 0, 0), { sx: 500, sy: 0, side: 1000 }, "a landscape photo is cut square, from the middle");
  assert.deepEqual(crop.cropRect(2000, 1000, 200, 2, 0, 0), { sx: 750, sy: 250, side: 500 }, "zoom narrows around the middle");
  // At zoom 1 the 2000x1000 picture is shown 400x200 in a 200 frame: 100px of slack each side, none vertically.
  assert.deepEqual(crop.clampOffset(2000, 1000, 200, 1, 500, 50), { dx: 100, dy: 0 });
  assert.deepEqual(crop.cropRect(2000, 1000, 200, 1, 100, 0), { sx: 0, sy: 0, side: 1000 }, "dragged fully right shows the left edge");
});

/**
 * The picture setting called as a function, its useState slots seeded in
 * order (source, zoom, offset, busy, error) and every set recorded.
 */
function renderSetting(seeds = []) {
  const filename = path.resolve("src/components/workspace/profile-picture-setting.tsx");
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  });
  const require = createRequire(filename);
  const React = require("react");
  const element = (tag) => function Stub({ children, ...props }) { return React.createElement(tag, props, children); };
  const sets = [];
  const effects = [];
  let slot = 0;
  const stubs = {
    react: { ...React, useRef: (value) => ({ current: value }), useState: (value) => {
      const index = slot++;
      const initial = index < seeds.length ? seeds[index] : typeof value === "function" ? value() : value;
      return [initial, (next) => sets.push([index, next])];
    } },
    "next/navigation": { useRouter: () => ({ refresh() {} }) },
    "@/components/ui/avatar": { Avatar: element("span"), AvatarFallback: element("span"), AvatarImage: element("img") },
    "@/components/ui/button": { Button: element("button") },
    "@/components/ui/dialog": Object.fromEntries(["Dialog", "DialogContent", "DialogDescription", "DialogFooter", "DialogHeader", "DialogTitle"].map((name) => [name, element("div")])),
    "@/lib/avatar-crop": crop,
    "@/lib/avatar": { avatarTint: () => "", initials: (name) => name.slice(0, 1) },
  };
  stubs.react.useEffect = (fn) => { effects.push(fn); };
  const component = { exports: {} };
  new Function("require", "module", "exports", outputText)((name) => stubs[name] ?? require(name), component, component.exports);
  const nodesOf = (tree) => Array.isArray(tree) ? tree.flatMap(nodesOf)
    : React.isValidElement(tree) ? [tree, ...nodesOf(tree.props.children)] : [];
  const tree = component.exports.ProfilePictureSetting({ userId: "a", name: "Alex", avatarUrl: null, uploaded: false });
  const textOf = (node) => typeof node === "string" ? node : Array.isArray(node) ? node.map(textOf).join("")
    : React.isValidElement(node) ? textOf(node.props.children) : "";
  /** Run the effects and return their cleanups, as an unmount would call them. */
  const mount = () => effects.splice(0).map((fn) => fn()).filter((cleanup) => typeof cleanup === "function");
  return { all: nodesOf(tree), sets, textOf, mount };
}

// Value: protects=the same file can be chosen again after it failed to load
// (or after any pick): the input forgets each choice as it is made;
// fails_when=re-picking a file under the same name fires no change event and
// nothing happens (found in review); why_new=as above;
// seam=the component called as a function with stubbed hooks and UI
test("choosing a picture clears the file input, so the same file can be chosen again", () => {
  const picker = renderSetting().all.find((node) => node.props.type === "file");
  const target = { files: [], value: "C:\\fakepath\\me.png" };
  picker.props.onChange({ target });
  assert.equal(target.value, "", "the choice is forgotten as soon as it is read");
});

const landscape = { url: "blob:x", width: 1000, height: 500 };

// Value: protects=each arrow key moves the picture its own way, as dragging
// does; fails_when=ArrowRight slides the picture left (found in
// review); why_new=as above; seam=as above
test("the arrow keys move the picture the way they point", () => {
  const offsetSet = (key) => {
    const { all, sets } = renderSetting([landscape, 1, { dx: 0, dy: 0 }, false, null]);
    all.find((node) => node.props.role === "img").props.onKeyDown({ key, shiftKey: false, preventDefault() {} });
    return sets.find(([index]) => index === 2)[1];
  };
  assert.ok(offsetSet("ArrowRight").dx > 0, "right moves it right, as dragging right does");
  assert.ok(offsetSet("ArrowLeft").dx < 0, "left moves it left");
});

// Value: protects=a save under way cannot be cancelled into a picture the
// user thinks they discarded; fails_when=Cancel or Escape closes the dialog
// while the upload still lands and swaps the account (found in
// review); why_new=as above; seam=as above
test("the crop dialog stays open while its picture is being saved", () => {
  const { all, sets, textOf } = renderSetting([landscape, 1, { dx: 0, dy: 0 }, true, null]);
  const dialog = all.find((node) => typeof node.props.onOpenChange === "function");
  dialog.props.onOpenChange(false);
  assert.deepEqual(sets.filter(([index]) => index === 0), [], "Escape or a click outside does not close it");
  const cancel = all.find((node) => textOf(node).trim() === "Cancel" && node.props.onClick);
  assert.equal(cancel.props.disabled, true, "and Cancel waits");
});

// Value: protects=the crop dialog opens on the picture chosen last, even if
// an earlier, slower one finishes loading after it; fails_when=the earlier
// pick lands last and replaces the one the user meant (found in
// review); why_new=as above; seam=a fake Image whose loads finish when told
test("a picture chosen later wins over an earlier one that loads after it", async () => {
  const pending = [];
  const saved = { Image: globalThis.Image, create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  globalThis.Image = class { set src(url) { pending.push({ image: this, url }); } };
  let made = 0;
  URL.createObjectURL = () => `blob:${++made}`;
  URL.revokeObjectURL = () => {};
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const { all, sets } = renderSetting();
    const picker = all.find((node) => node.props.type === "file");
    picker.props.onChange({ target: { files: [new File(["a"], "big.jpg")], value: "x" } });
    picker.props.onChange({ target: { files: [new File(["b"], "small.jpg")], value: "x" } });
    Object.assign(pending[1].image, { naturalWidth: 200, naturalHeight: 200 });
    pending[1].image.onload();
    await tick();
    Object.assign(pending[0].image, { naturalWidth: 4000, naturalHeight: 3000 });
    pending[0].image.onload();
    await tick();
    assert.deepEqual(sets.filter(([index]) => index === 0).map(([, source]) => source?.url), ["blob:2"], "only the later pick opens");
  } finally {
    globalThis.Image = saved.Image;
    URL.createObjectURL = saved.create;
    URL.revokeObjectURL = saved.revoke;
  }
});

// Value: protects=a save that committed is reported as saved even if the
// tidy-up after it fails; fails_when=the sweep's account read throws after
// the swap and the user is told the picture could not be saved while it is
// live everywhere (found in review); why_new=as above;
// seam=a database whose reads outside a transaction fail on demand
test("a failed tidy-up after a save does not turn it into a failure", async (t) => {
  let broken = false;
  const f = fixture(t, { failReads: () => broken });
  broken = true;
  const saved = await f.upload(png());
  assert.equal(saved.status, 201, "the picture was saved");
  broken = false;
  assert.equal(f.avatarUrl("a"), (await saved.json()).avatarUrl);
});

// Value: protects=the picked file is let go when the settings page goes
// away, even mid-load; fails_when=leaving the page with the crop dialog open
// or a pick still loading leaks the file's blob for the rest of the session
// (found in review); why_new=as above; seam=the component called
// as a function, its effects run and cleaned up by hand, a fake Image
test("leaving the page lets go of the picked file", async () => {
  const revoked = [];
  const pending = [];
  const saved = { Image: globalThis.Image, create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  globalThis.Image = class { set src(url) { pending.push({ image: this, url }); } };
  URL.createObjectURL = () => "blob:loading";
  URL.revokeObjectURL = (url) => revoked.push(url);
  try {
    const open = renderSetting([landscape, 1, { dx: 0, dy: 0 }, false, null]);
    for (const cleanup of open.mount()) cleanup();
    assert.ok(revoked.includes(landscape.url), "the picture in the crop dialog is released");

    const loading = renderSetting();
    const cleanups = loading.mount();
    loading.all.find((node) => node.props.type === "file").props.onChange({ target: { files: [new File(["a"], "a.jpg")], value: "x" } });
    for (const cleanup of cleanups) cleanup();
    Object.assign(pending[0].image, { naturalWidth: 10, naturalHeight: 10 });
    pending[0].image.onload();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(revoked.includes("blob:loading"), "a pick that finishes after the page left is released");
    assert.deepEqual(loading.sets.filter(([index]) => index === 0), [], "and opens nothing");
  } finally {
    globalThis.Image = saved.Image;
    URL.createObjectURL = saved.create;
    URL.revokeObjectURL = saved.revoke;
  }
});

// Value: protects=what is saved is what was on screen when Save was
// pressed: while the picture is being saved, it cannot be moved or zoomed;
// fails_when=a drag, an arrow key or the zoom changes the preview after
// Save while the upload keeps the earlier crop (found in review);
// why_new=as above; seam=the component called as a function, state seeded
test("the crop is locked while the picture is being saved", () => {
  const { all, sets } = renderSetting([landscape, 1, { dx: 0, dy: 0 }, true, null]);
  const frame = all.find((node) => node.props.role === "img");
  frame.props.onKeyDown({ key: "ArrowRight", shiftKey: false, preventDefault() {} });
  frame.props.onPointerDown({ currentTarget: { setPointerCapture() {} }, pointerId: 1, clientX: 0, clientY: 0 });
  frame.props.onPointerMove({ clientX: 50, clientY: 0 });
  assert.deepEqual(sets.filter(([index]) => index === 1 || index === 2), [], "neither moved nor zoomed");
  assert.equal(all.find((node) => node.props.type === "range").props.disabled, true, "the zoom waits too");
});
