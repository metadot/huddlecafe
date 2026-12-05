import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { measure, snapshot } from "../scripts/snapshot.mjs";
import { loader } from "./support/source-loader.mjs";

const removal = (dir) => loader({ "@/lib/chat-images": { chatImageDirectory: () => path.join(dir, "uploads") } })("src/lib/upload-removal.ts");

function dataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "upload-removal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "uploads"));
  const db = new Database(path.join(dir, "huddlecafe.db"));
  db.pragma("journal_mode = WAL");
  db.exec("create table chat_images (id text primary key, dm_message_id text, office_message_id text)");
  return { dir, db };
}

// Value: protects=an upload the copied database names is in the backup even when the app deletes it while the
// snapshot runs (created after the first link pass, deleted before the second); fails_when=the removal unlinks the
// file during a backup, so the archive misses a picture its database shows; why_new=10a prerequisite (the snapshot
// gap); seam=snapshot.mjs's hooks around the database copy and the app's removal helper; no_claim=the routes' own
// order of row and file (each deletes the row first)
test("an upload deleted while a backup runs is in the archive, and is deleted after", async (t) => {
  const { dir, db } = dataDir(t);
  const { removeUpload, flushPendingRemovals, PENDING_REMOVALS } = removal(dir);
  const image = path.join(dir, "uploads", "img-created-mid-backup");
  const result = await snapshot({ dataDir: dir, stage: "backup-stage-t1", hooks: {
    // Uploaded after the first link pass: the copy that follows names it.
    between: () => {
      fs.writeFileSync(image, "picture");
      db.prepare("insert into chat_images (id) values (?)").run("img-created-mid-backup");
    },
    // Deleted before the second pass, as the app does it: the row first, then the file.
    afterCopy: async () => {
      db.prepare("delete from chat_images where id = ?").run("img-created-mid-backup");
      await removeUpload(image);
    },
  } });
  const stage = path.join(dir, "backup-stage-t1");
  const copy = new Database(path.join(stage, "huddlecafe.db"), { readonly: true });
  t.after(() => copy.close());
  assert.equal(copy.prepare("select count(*) as n from chat_images where id = ?").get("img-created-mid-backup").n, 1, "the copy names it");
  assert.ok(result.files["uploads/img-created-mid-backup"], "and the archive has it");
  assert.equal(fs.readFileSync(path.join(stage, "uploads", "img-created-mid-backup"), "utf8"), "picture");
  assert.ok(fs.existsSync(image), "held while the stage exists");
  assert.equal(result.files[PENDING_REMOVALS], undefined, "the pending list is never archived");

  // The backup ends (the CLI removes its stage); the next removal, or the next start, does the held one.
  fs.rmSync(stage, { recursive: true });
  await flushPendingRemovals();
  assert.equal(fs.existsSync(image), false);
  assert.equal(fs.existsSync(path.join(dir, PENDING_REMOVALS)), false);
});

// Value: protects=the pending list only ever deletes files inside the data directory, and a removal with no backup
// running is immediate; fails_when=a damaged list deletes elsewhere, or removals wait without a backup;
// why_new=10a prerequisite; seam=the removal helper on a temporary data directory; no_claim=the routes
test("held removals never reach outside the data directory, and without a backup a removal is immediate", async (t) => {
  const { dir } = dataDir(t);
  const { removeUpload, flushPendingRemovals, PENDING_REMOVALS } = removal(dir);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const elsewhere = path.join(outside, "keep-me");
  fs.writeFileSync(elsewhere, "not ours");
  fs.writeFileSync(path.join(dir, PENDING_REMOVALS), `${elsewhere}\n${path.join(dir, "..", path.basename(outside), "keep-me")}\n`);
  await flushPendingRemovals();
  assert.ok(fs.existsSync(elsewhere), "a path outside the data directory is never deleted");

  const now = path.join(dir, "uploads", "deleted-at-once");
  fs.writeFileSync(now, "x");
  await removeUpload(now);
  assert.equal(fs.existsSync(now), false, "no backup running: deleted at once");
  await removeUpload(now); // already gone: no error
  await assert.rejects(removeUpload(path.join(dir, "huddlecafe.db")), /not an upload file/, "never anything but an upload");
});

// Value: protects=the pending list deletes only upload files, whatever it holds (a list restored with an archive
// could name the database); a list a crashed removal claimed is picked up again; a failed removal stays listed; a
// stage left by a killed backup does not hold removals forever; fails_when=a listed database or settings file is
// deleted at start, held removals are stranded, or one dead stage stops every deletion; why_new=found in review
// (10a); seam=the removal helper on a temporary data directory; no_claim=restore's own archive checks
test("the removal list deletes only uploads, survives a crash, keeps failures, and outlives a dead stage", async (t) => {
  const { dir } = dataDir(t);
  const { removeUpload, flushPendingRemovals, PENDING_REMOVALS, STALE_STAGE_MS } = removal(dir);
  const database = path.join(dir, "huddlecafe.db");
  fs.mkdirSync(path.join(dir, "uploads", "avatars"));
  const image = path.join(dir, "uploads", "an-old-chat-image");
  const avatar = path.join(dir, "uploads", "avatars", "user1.v2");
  fs.writeFileSync(image, "x");
  fs.writeFileSync(avatar, "x");
  fs.writeFileSync(path.join(dir, ".env.production"), "SECRET=x");
  // A list as an archive could bring back, and a claim a crashed removal left behind.
  fs.writeFileSync(path.join(dir, PENDING_REMOVALS), `${database}\n${path.join(dir, ".env.production")}\n${image}\n`);
  fs.writeFileSync(path.join(dir, `${PENDING_REMOVALS}.123.456`), `${avatar}\n`);
  await flushPendingRemovals();
  assert.ok(fs.existsSync(database), "the database is never deleted");
  assert.ok(fs.existsSync(path.join(dir, ".env.production")), "nor any file but an upload");
  assert.equal(fs.existsSync(image), false);
  assert.equal(fs.existsSync(avatar), false, "a crashed removal's claim is done too");
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith(PENDING_REMOVALS)), []);

  // A stage older than a backup can take was left by one that was killed: removals are not held by it.
  const stage = path.join(dir, "backup-stage-killed");
  fs.mkdirSync(stage);
  const old = new Date(Date.now() - STALE_STAGE_MS - 60_000);
  fs.utimesSync(stage, old, old);
  const later = path.join(dir, "uploads", "deleted-after-a-dead-stage");
  fs.writeFileSync(later, "x");
  await removeUpload(later);
  assert.equal(fs.existsSync(later), false);
});

// Value: protects=an unsent chat image whose row the copy names but whose file had not landed (the upload writes
// its row first) is either linked once it lands or left out of the copy, so a restore never shows it missing; a sent
// image is never touched; fails_when=an archive names an upload it does not hold; why_new=found in review (10a);
// seam=snapshot.mjs's hooks; no_claim=the upload route's own timing
test("a chat image whose row came before its file is linked if it landed, or left out of the copy", async (t) => {
  for (const lands of [true, false]) {
    const { dir, db } = dataDir(t);
    const image = path.join(dir, "uploads", "row-before-the-file");
    const result = await snapshot({ dataDir: dir, stage: "backup-stage-t2", hooks: {
      between: () => db.prepare("insert into chat_images (id) values (?)").run("row-before-the-file"),
      afterSecondPass: () => { if (lands) fs.writeFileSync(image, "picture"); },
    } });
    const copy = new Database(path.join(dir, "backup-stage-t2", "huddlecafe.db"), { readonly: true });
    const named = copy.prepare("select count(*) as n from chat_images where id = ?").get("row-before-the-file").n;
    copy.close();
    if (lands) {
      assert.equal(named, 1);
      assert.ok(result.files["uploads/row-before-the-file"], "linked once it landed");
    } else {
      assert.equal(named, 0, "an upload that had not finished is left out of the copy");
      assert.equal(result.files["uploads/row-before-the-file"], undefined);
    }
  }
});


// Value: protects=a chat image's file whose row the copy no longer has (deleted between the first pass and the copy,
// its removal held) is dropped from the stage, while a file the copy names and an avatar stay; fails_when=a restore
// brings back a picture its owner deleted; why_new=found in review (10a); seam=snapshot.mjs's hooks; no_claim=the
// routes' own order of row and file
test("a chat image deleted before the copy is not in the archive, and one the copy names is", async (t) => {
  const { dir, db } = dataDir(t);
  const { removeUpload } = removal(dir);
  fs.mkdirSync(path.join(dir, "uploads", "avatars"));
  fs.writeFileSync(path.join(dir, "uploads", "avatars", "user-1.png"), "face");
  for (const id of ["deleted-before-copy", "kept-in-the-copy"]) {
    fs.writeFileSync(path.join(dir, "uploads", id), "picture");
    db.prepare("insert into chat_images (id, dm_message_id) values (?, 'm1')").run(id);
  }
  const result = await snapshot({ dataDir: dir, stage: "backup-stage-t3", hooks: {
    between: async () => {
      db.prepare("delete from chat_images where id = ?").run("deleted-before-copy");
      await removeUpload(path.join(dir, "uploads", "deleted-before-copy"));
    },
  } });
  assert.equal(result.files["uploads/deleted-before-copy"], undefined, "a deleted image is not archived");
  assert.ok(result.files["uploads/kept-in-the-copy"]);
  assert.ok(result.files["uploads/avatars/user-1.png"], "avatars are not chat images");
  assert.ok(fs.existsSync(path.join(dir, "uploads", "deleted-before-copy")), "the live file waits for the backup to end");
});

// Value: protects=only lists this code claimed (the list, a pid, a time) are read and deleted, and only those names
// are left out of an archive; fails_when=another file whose name starts like the list (an operator's copy) is read as
// removals, deleted, or dropped from the backup; why_new=found in review (10a); seam=the removal helper and
// snapshot's exclusions; no_claim=the routes
test("only the removal list and its claims are read, deleted and left out of an archive", async (t) => {
  const { dir } = dataDir(t);
  const { flushPendingRemovals, PENDING_REMOVALS, CLAIMED } = removal(dir);
  const { excluded } = await import("../scripts/snapshot.mjs");
  const upload = path.join(dir, "uploads", "claimed-upload-1");
  fs.writeFileSync(upload, "picture");
  const other = path.join(dir, `${PENDING_REMOVALS}.bak`);
  fs.writeFileSync(other, `${upload}\n`);
  await flushPendingRemovals();
  assert.ok(fs.existsSync(upload), "a file named like the list is not a list");
  assert.ok(fs.existsSync(other), "and is not deleted");
  fs.writeFileSync(path.join(dir, `${PENDING_REMOVALS}.123.1700000000000`), `${upload}\n`);
  await flushPendingRemovals();
  assert.equal(fs.existsSync(upload), false, "a claim a crashed removal left is done");
  for (const name of [PENDING_REMOVALS, `${PENDING_REMOVALS}.123.1700000000000`]) assert.ok(excluded(name), name);
  assert.ok(CLAIMED.test(`${PENDING_REMOVALS}.123.1700000000000`));
  for (const name of [`${PENDING_REMOVALS}.bak`, `${PENDING_REMOVALS}.1.2.3`, `${PENDING_REMOVALS}x`]) assert.ok(!excluded(name) && !CLAIMED.test(name), name);
});

// Value: protects=a removal that fails stays on the list for the next pass; fails_when=a failed removal is dropped
// and the file stays on disk for good; why_new=found in review (10a); seam=the removal helper; no_claim=disk errors
test("a held removal that fails stays on the list", async (t) => {
  const { dir } = dataDir(t);
  const { flushPendingRemovals, PENDING_REMOVALS } = removal(dir);
  // An upload-named path that cannot be unlinked (a directory with something in it).
  const stuck = path.join(dir, "uploads", "stuck-upload-01");
  fs.mkdirSync(stuck);
  fs.writeFileSync(path.join(stuck, "x"), "x");
  fs.writeFileSync(path.join(dir, PENDING_REMOVALS), `${stuck}\n`);
  await flushPendingRemovals();
  assert.match(fs.readFileSync(path.join(dir, PENDING_REMOVALS), "utf8"), /stuck-upload-01/);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith(`${PENDING_REMOVALS}.`)), [], "the claim itself is gone");
});

// Value: protects=the measurement before a backup counts what the archive will hold: not the restore and migration
// asides or failed databases the snapshot leaves out, and the database as SQLite sees it, its -wal pages included;
// fails_when=backups refuse after a restore on a disk with room, or a large -wal passes a check the copy cannot fit;
// why_new=found in review (10a); seam=snapshot.mjs's measure; no_claim=the volume's free space itself
test("the measurement counts what the archive holds, the database's -wal pages included", (t) => {
  const { dir, db } = dataDir(t);
  db.exec("create table filler (body blob)");
  const insert = db.prepare("insert into filler (body) values (?)");
  db.pragma("wal_autocheckpoint = 0");
  for (let i = 0; i < 50; i++) insert.run(Buffer.alloc(16 * 1024));
  fs.writeFileSync(path.join(dir, "uploads", "a-real-upload"), Buffer.alloc(1000));
  fs.mkdirSync(path.join(dir, "pre-restore-20261120T000000Z"));
  fs.writeFileSync(path.join(dir, "pre-restore-20261120T000000Z", "big"), Buffer.alloc(5 * 1024 * 1024));
  fs.writeFileSync(path.join(dir, "huddlecafe.db.pre-0012"), Buffer.alloc(5 * 1024 * 1024));
  fs.writeFileSync(path.join(dir, "failed-20261120.db"), Buffer.alloc(5 * 1024 * 1024));
  const sizes = measure({ dataDir: dir });
  const logical = db.pragma("page_count", { simple: true }) * db.pragma("page_size", { simple: true });
  assert.ok(fs.statSync(path.join(dir, "huddlecafe.db")).size < logical, "most pages are still in the -wal");
  assert.equal(sizes.db, logical);
  assert.equal(sizes.data, logical + 1000, "the asides and failed databases are not counted");
  assert.ok(sizes.free > 0);
});
