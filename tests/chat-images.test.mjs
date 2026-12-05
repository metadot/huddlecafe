import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
/** A PNG signature and IHDR header declaring `width` x `height`; enough for the server's checks. */
function png(width = 640, height = 480) {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}
const PNG = png();

function fixture(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "huddlecafe-images-"));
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
  db.insert(schema.users).values(["a", "b", "c", "d"].map((id) => ({ id, email: `${id}@example.com`, name: id.toUpperCase() }))).run();
  db.insert(schema.workspaces).values({ id: "ws", name: "Team", slug: "team", inviteCode: "team", ownerId: "a" }).run();
  db.insert(schema.workspaceMembers).values([{ workspaceId: "ws", userId: "a", role: "owner" }, { workspaceId: "ws", userId: "c" }]).run();
  db.insert(schema.offices).values({ id: "office", workspaceId: "ws", name: "Project room" }).run();
  db.insert(schema.conversations).values({ id: "ab", participant1Id: "a", participant2Id: "b" }).run();
  db.insert(schema.messages).values({ id: "dm1", conversationId: "ab", senderId: "a", content: "", deliverySequence: 1 }).run();
  db.insert(schema.officeMessages).values({ id: "om1", officeId: "office", senderId: "a", content: "", deliverySequence: 1 }).run();

  let actor = "a";
  const dependencies = {
    "@/lib/db": { db }, "@/lib/db/schema": schema, "@/lib/chat-images": images,
    "@/lib/auth": { getCurrentUser: async () => actor ? { id: actor } : null },
  };
  const upload = loadSource("src/app/api/chat/images/route.ts", dependencies);
  const one = loadSource("src/app/api/chat/images/[id]/route.ts", dependencies);
  const params = (id) => ({ params: Promise.resolve({ id }) });
  return {
    db, directory,
    as: (id) => { actor = id; },
    post: (bytes, fields = {}) => {
      const body = new FormData();
      body.set("file", new File([bytes], "shot.png", { type: "image/png" }));
      for (const [key, value] of Object.entries(fields)) body.set(key, value);
      return upload.POST(new Request("http://localhost/api/chat/images", { method: "POST", body }));
    },
    get: (id, headers = {}) => one.GET(new Request(`http://localhost/api/chat/images/${id}`, { headers }), params(id)),
    remove: (id) => one.DELETE(new Request(`http://localhost/api/chat/images/${id}`, { method: "DELETE" }), params(id)),
    files: () => existsSync(path.join(directory, "uploads")) ? readdirSync(path.join(directory, "uploads")) : [],
  };
}

// Value: protects=only real raster images are stored and no id reaches a path; fails_when=an SVG or HTML file is served as an image, or an id walks out of the uploads folder; why_new=images are new; seam=none; no_claim=decoding the image
test("only PNG, JPEG, GIF and WebP pass the signature check, and ids never become paths", () => {
  assert.equal(images.sniffChatImage(PNG), "image/png");
  assert.equal(images.sniffChatImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(images.sniffChatImage(new TextEncoder().encode("GIF89a....")), "image/gif");
  assert.equal(images.sniffChatImage(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ")), "image/webp");
  for (const text of ["<svg xmlns='http://www.w3.org/2000/svg'/>", "<!doctype html><script>", "RIFF\0\0\0\0WAVEfmt ", ""]) {
    assert.equal(images.sniffChatImage(new TextEncoder().encode(text)), null, text);
  }
  assert.deepEqual(images.chatImageDimensions(png(640, 480), "image/png"), { width: 640, height: 480 });
  // Header + logical screen, an extension block, one frame, trailer.
  const gifOf = (screen, frame) => Uint8Array.from([
    ...new TextEncoder().encode("GIF89a"), screen[0] & 255, screen[0] >> 8, screen[1] & 255, screen[1] >> 8, 0, 0, 0,
    0x21, 0xf9, 4, 0, 0, 0, 0, 0,
    0x2c, 0, 0, 0, 0, frame[0] & 255, frame[0] >> 8, frame[1] & 255, frame[1] >> 8, 0, 2, 1, 0, 0,
    0x3b]);
  assert.deepEqual(images.chatImageDimensions(gifOf([320, 240], [320, 240]), "image/gif"), { width: 320, height: 240 });
  assert.deepEqual(images.chatImageDimensions(gifOf([1, 1], [10000, 6000]), "image/gif"), { width: 10000, height: 6000 },
    "a frame larger than its canvas is what the browser decodes");
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03]);
  assert.deepEqual(images.chatImageDimensions(jpeg, "image/jpeg"), { width: 640, height: 480 });
  const webp = new Uint8Array(30); webp.set(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8X")); webp.set([0x7f, 0x02, 0x00, 0xdf, 0x01, 0x00], 24);
  assert.deepEqual(images.chatImageDimensions(webp, "image/webp"), { width: 640, height: 480 });
  assert.equal(images.chatImageDimensions(Uint8Array.from([0xff, 0xd8, 0xff]), "image/jpeg"), null);
  // A phone photo: coded landscape, EXIF says rotate 90°, so it shows portrait.
  const exif = (orientation, bigEndian) => {
    const u16 = (n) => bigEndian ? [n >> 8, n & 255] : [n & 255, n >> 8];
    const u32 = (n) => bigEndian ? [0, 0, 0, n] : [n, 0, 0, 0];
    const tiff = [...(bigEndian ? [0x4d, 0x4d] : [0x49, 0x49]), ...u16(42), ...u32(8), ...u16(1), ...u16(0x0112), ...u16(3), ...u32(1), ...u16(orientation), 0, 0, ...u32(0)];
    const payload = [...new TextEncoder().encode("Exif"), 0, 0, ...tiff];
    return [0xff, 0xe1, (payload.length + 2) >> 8, (payload.length + 2) & 255, ...payload];
  };
  const photo = (orientation, bigEndian = false) => Uint8Array.from([0xff, 0xd8, ...exif(orientation, bigEndian),
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x0b, 0xd0, 0x0f, 0xc0, 0x03]);
  assert.deepEqual(images.chatImageDimensions(photo(6), "image/jpeg"), { width: 3024, height: 4032 });
  assert.deepEqual(images.chatImageDimensions(photo(8, true), "image/jpeg"), { width: 3024, height: 4032 });
  assert.deepEqual(images.chatImageDimensions(photo(1), "image/jpeg"), { width: 4032, height: 3024 });
  assert.deepEqual(images.chatImageDimensions(photo(3, true), "image/jpeg"), { width: 4032, height: 3024 });
  assert.ok(images.chatImagePath("V1StGXR8_Z5jdHi6B-myT").endsWith(path.join("uploads", "V1StGXR8_Z5jdHi6B-myT")));
  for (const id of ["../../etc/passwd", "a/b", "short", "x".repeat(65), "..%2f..%2fdropin.db"]) assert.equal(images.chatImagePath(id), null, id);
});

// Value: protects=an image is visible to exactly the people who can read its message; fails_when=an outsider guesses an id, or a removed member keeps seeing room images; why_new=images are new; seam=none; no_claim=browser caching after access ends
test("an image is visible to its uploader, then only to readers of its message", (t) => {
  const f = fixture(t);
  const add = (id, link = {}) => f.db.insert(schema.chatImages).values({ id, uploaderId: "a", mime: "image/png", size: 1, width: 1, height: 1, ...link }).run();
  add("unsent-xxxx");
  add("dm-image-xx", { dmMessageId: "dm1" });
  add("room-image-", { officeMessageId: "om1" });
  const sees = (user, id) => !!images.viewableChatImage(f.db, user, id);

  assert.deepEqual(["a", "b", "c", "d"].map((user) => sees(user, "unsent-xxxx")), [true, false, false, false]);
  assert.deepEqual(["a", "b", "c", "d"].map((user) => sees(user, "dm-image-xx")), [true, true, false, false]);
  assert.deepEqual(["a", "b", "c", "d"].map((user) => sees(user, "room-image-")), [true, false, true, false]);
  f.db.delete(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, "c")).run();
  assert.equal(sees("c", "room-image-"), false, "leaving the workspace ends access");
  f.db.delete(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, "a")).run();
  assert.equal(sees("a", "room-image-"), false, "even for the person who sent it");
  assert.equal(sees("a", "unsent-xxxx"), true, "an unsent upload is still its uploader's");
  assert.equal(sees("a", "missing-xxx"), false);
});

// Value: protects=uploads are checked, stored beside the database, served with safe headers and removable only while unsent; fails_when=a disguised file is stored, an outsider reads it, or a sender pulls an image out of a sent message; why_new=images are new; seam=auth mocked, real filesystem; no_claim=reverse-proxy body limits
test("the upload, view and delete routes enforce the same rules end to end", async (t) => {
  const f = fixture(t);
  const created = await f.post(PNG);
  assert.equal(created.status, 201);
  const { id } = await created.json();
  assert.deepEqual(f.files(), [id], "written beside the database, with no partial file left");
  const row = f.db.select().from(schema.chatImages).where(eq(schema.chatImages.id, id)).get();
  assert.equal(row.mime, "image/png");
  assert.equal(row.width, 640);

  assert.equal((await f.post(new TextEncoder().encode("<svg onload=alert(1)>"))).status, 415, "an SVG named .png is refused");
  assert.equal((await f.post(new Uint8Array(images.CHAT_IMAGE_MAX_BYTES + 1).fill(1))).status, 413, "too big, even without a Content-Length");
  const lied = await f.post(png(300, 200), { width: "640", height: "480" });
  assert.equal(lied.status, 201);
  const liedRow = f.db.select().from(schema.chatImages).where(eq(schema.chatImages.id, (await lied.json()).id)).get();
  assert.deepEqual([liedRow.width, liedRow.height], [300, 200], "the size comes from the file, never the form");
  assert.equal((await f.post(png(30_000, 30_000))).status, 415, "a decompression bomb is refused");
  assert.equal((await f.post(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).status, 415, "a signature with no readable size is refused");
  assert.equal(f.files().length, 2);

  const own = await f.get(id);
  assert.equal(own.status, 200);
  assert.equal(own.headers.get("content-type"), "image/png");
  assert.equal(own.headers.get("x-content-type-options"), "nosniff");
  assert.match(own.headers.get("content-security-policy"), /sandbox/);
  // Revalidated on every use, so losing access takes effect at once.
  assert.match(own.headers.get("cache-control"), /no-cache/);
  const etag = own.headers.get("etag");
  assert.ok(etag);
  assert.equal((await f.get(id, { "if-none-match": etag })).status, 304);
  assert.deepEqual(new Uint8Array(await own.arrayBuffer()), PNG);

  f.as("b");
  assert.equal((await f.get(id)).status, 404, "not yet sent, so nobody else may see it");
  assert.equal((await f.get(id, { "if-none-match": etag })).status, 404, "a cached copy is never confirmed to someone without access");
  assert.equal((await f.remove(id)).status, 404, "nor remove it");
  f.db.update(schema.chatImages).set({ dmMessageId: "dm1" }).where(eq(schema.chatImages.id, id)).run();
  assert.equal((await f.get(id)).status, 200, "the other participant sees it once sent");
  f.as("d");
  assert.equal((await f.get(id)).status, 404);
  assert.equal((await f.get("../dropin.db")).status, 404);

  f.as("a");
  assert.equal((await f.remove(id)).status, 404, "a sent image belongs to the conversation");
  assert.equal(f.files().filter((file) => file === id).length, 1);
  const second = await (await f.post(PNG)).json();
  assert.equal((await f.remove(second.id)).status, 204);
  assert.equal(f.files().includes(second.id), false);

  f.as(null);
  assert.equal((await f.post(PNG)).status, 401);
  assert.equal((await f.get(id)).status, 401);
});

// Value: protects=unsent uploads cannot pile up on disk; fails_when=pasting and abandoning images grows storage forever; why_new=images are new; seam=none; no_claim=files orphaned by cascaded message deletes
test("unsent uploads expire after a day and each person holds a bounded number", async (t) => {
  const f = fixture(t);
  const stale = await (await f.post(PNG)).json();
  f.db.update(schema.chatImages).set({ createdAt: new Date(Date.now() - images.CHAT_IMAGE_UNSENT_TTL_MS - 1000) })
    .where(eq(schema.chatImages.id, stale.id)).run();
  // A crash between write and rename leaves the claimed row and a .part file.
  const crashed = "crashed-upload-x";
  f.db.insert(schema.chatImages).values({ id: crashed, uploaderId: "a", mime: "image/png", size: 1, width: 1, height: 1,
    createdAt: new Date(Date.now() - images.CHAT_IMAGE_UNSENT_TTL_MS - 1000) }).run();
  mkdirSync(path.join(f.directory, "uploads"), { recursive: true });
  writeFileSync(path.join(f.directory, "uploads", `${crashed}.part`), "half");
  const fresh = await (await f.post(PNG)).json();
  assert.equal(f.db.select().from(schema.chatImages).where(eq(schema.chatImages.id, stale.id)).get(), undefined);
  assert.deepEqual(f.files(), [fresh.id], "the sweep removes half-written files too");

  // All at once: the cap must hold against a burst, not just one at a time.
  const burst = await Promise.all(Array.from({ length: images.CHAT_IMAGE_UNSENT_LIMIT + 5 }, () => f.post(PNG)));
  assert.equal(burst.filter((response) => response.status === 201).length, images.CHAT_IMAGE_UNSENT_LIMIT - 1);
  assert.equal(burst.filter((response) => response.status === 429).length, 6);
  assert.equal(f.files().length, images.CHAT_IMAGE_UNSENT_LIMIT, "refused uploads leave no file behind");
  f.as("b");
  assert.equal((await f.post(PNG)).status, 201, "the limit is per person");
});
