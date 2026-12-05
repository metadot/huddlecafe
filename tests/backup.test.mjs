import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseCopyTo, prune } from "../scripts/cli/backup.mjs";
import { main } from "../scripts/cli/main.mjs";
import { newOpId } from "../scripts/cli/ops.mjs";
import { snapshot } from "../scripts/snapshot.mjs";

// `huddlecafe backup` against a stand-in docker that runs the real snapshot
// script, tar and rm on a temporary data directory (the app's volume) and a
// temporary Caddy data directory. Real Compose and containers are not claimed.

const root = process.cwd();
const mode = (file) => statSync(file).mode & 0o777;
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

function dataDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-data-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, "huddlecafe.db"));
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT); CREATE TABLE images (name TEXT)");
  db.prepare("INSERT INTO users (email) VALUES (?)").run("ops@example.com");
  db.prepare("INSERT INTO images (name) VALUES (?)").run("a.png");
  db.close();
  mkdirSync(path.join(dir, "uploads", "chat"), { recursive: true });
  writeFileSync(path.join(dir, "uploads", "chat", "a.png"), "picture a");
  writeFileSync(path.join(dir, "vapid.json"), '{"publicKey":"p"}');
  writeFileSync(path.join(dir, "failed-20261101.db"), "old");
  writeFileSync(path.join(dir, "dropin.db.pre-migrate"), "old");
  return dir;
}

// Value: protects=the snapshot copies the database online (rows written meanwhile included) and every other data
// file, links each file present before or after the database copy (so the copy never names a missing upload), skips
// the database's own files and leftovers, and removes itself on failure; fails_when=one link pass is dropped, an
// excluded file is copied, or a failed snapshot leaves its stage; why_new=new snapshot step; seam=a hook between the
// link passes; no_claim=a busy production database
test("the snapshot links uploads around an online database copy, skipping leftovers", async (t) => {
  const dir = dataDir(t);
  writeFileSync(path.join(dir, "uploads", "chat", "c.png.part"), "half written");
  writeFileSync(path.join(dir, "upload.part"), "half written");
  const result = await snapshot({ dataDir: dir, stage: "backup-stage-t1", hooks: {
    between: () => {
      // While the snapshot runs: a picture replaced (old one deleted, new one written) and recorded.
      unlinkSync(path.join(dir, "uploads", "chat", "a.png"));
      writeFileSync(path.join(dir, "uploads", "chat", "b.png"), "picture b");
      const db = new Database(path.join(dir, "huddlecafe.db"));
      db.prepare("INSERT INTO images (name) VALUES (?)").run("b.png");
      db.close();
    },
  } });
  const stage = path.join(dir, "backup-stage-t1");
  assert.deepEqual(Object.keys(result.files).sort(), ["huddlecafe.db", "uploads/chat/a.png", "uploads/chat/b.png", "vapid.json"]);
  assert.equal(readFileSync(path.join(stage, "uploads", "chat", "b.png"), "utf8"), "picture b", "added after the first pass: linked by the second");
  assert.ok(!existsSync(path.join(stage, "uploads", "chat", "c.png.part")) && !existsSync(path.join(stage, "upload.part")), "found in review: uploads still being written are skipped");
  assert.equal(readFileSync(path.join(stage, "uploads", "chat", "a.png"), "utf8"), "picture a", "deleted after the first pass: still in the snapshot");
  const copy = new Database(path.join(stage, "huddlecafe.db"), { readonly: true });
  assert.deepEqual(copy.prepare("SELECT name FROM images ORDER BY name").all().map((row) => row.name), ["a.png", "b.png"]);
  copy.close();
  assert.equal(result.files["vapid.json"], sha(path.join(dir, "vapid.json")));
  assert.equal(statSync(path.join(stage, "vapid.json")).ino, statSync(path.join(dir, "vapid.json")).ino, "hard-linked, not copied");

  await assert.rejects(snapshot({ dataDir: dir, database: "missing.db", stage: "backup-stage-t2" }));
  assert.ok(!existsSync(path.join(dir, "backup-stage-t2")), "a failed snapshot removes its stage");
  await assert.rejects(snapshot({ dataDir: dir, stage: "../escape" }), /--stage takes a name/);

  const cli = spawnSync(process.execPath, [path.join(root, "scripts/snapshot.mjs"), "--stage", "backup-stage-t3"],
    { encoding: "utf8", env: { ...process.env, DATABASE_PATH: path.join(dir, "huddlecafe.db") } });
  assert.equal(cli.status, 0, cli.stderr);
  assert.ok(JSON.parse(cli.stdout.trim().split("\n").at(-1)).files["huddlecafe.db"]);
});

// Value: protects=with the app holding a WAL-mode database open, the snapshot never links the live -wal/-shm into
// its stage (a restored copy beside them would replay the live log) and its copy still holds the rows only in the
// -wal; fails_when=the -wal/-shm exclusion is dropped or the copy misses unchecked rows; why_new=the first snapshot
// test uses a rollback-journal database, so no -wal exists there; seam=none; no_claim=a busy production database
test("the snapshot of a WAL database open in the app takes its log rows but never its -wal or -shm", async (t) => {
  const dir = dataDir(t);
  const live = new Database(path.join(dir, "huddlecafe.db"));
  t.after(() => live.close());
  live.pragma("journal_mode = WAL");
  live.pragma("wal_autocheckpoint = 0");
  live.prepare("INSERT INTO users (email) VALUES (?)").run("new@example.com");
  assert.ok(existsSync(path.join(dir, "huddlecafe.db-wal")) && existsSync(path.join(dir, "huddlecafe.db-shm")), "fixture: the app's log is live");

  const result = await snapshot({ dataDir: dir, stage: "backup-stage-wal" });
  const stage = path.join(dir, "backup-stage-wal");
  for (const suffix of ["-wal", "-shm"]) {
    const staged = path.join(stage, `huddlecafe.db${suffix}`);
    assert.ok(!existsSync(staged) || statSync(staged).ino !== statSync(path.join(dir, `huddlecafe.db${suffix}`)).ino, `the live ${suffix} is not linked in`);
  }
  assert.deepEqual(Object.keys(result.files).sort(), ["huddlecafe.db", "uploads/chat/a.png", "vapid.json"]);
  assert.deepEqual(readdirSync(stage).filter((name) => name.startsWith("huddlecafe.db")), ["huddlecafe.db"], "no -wal or -shm beside the copy");
  const copy = new Database(path.join(stage, "huddlecafe.db"), { readonly: true });
  assert.deepEqual(copy.prepare("SELECT email FROM users ORDER BY id").all().map((row) => row.email), ["ops@example.com", "new@example.com"]);
  copy.close();
  assert.equal(live.prepare("SELECT count(*) AS n FROM users").get().n, 2, "the app's database is unchanged");
});

/** An install whose app volume is `data`; docker is a stand-in that runs the real commands on it. */
function server(t, { appRunning = true, known = 0, scp = 0, scpErr = "", snapshotExit = null, conf = "", freeBytes, measure, sitesFail = false } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "huddlecafe-backup-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const configDir = path.join(base, "etc");
  const installDir = path.join(base, "opt");
  const caddyData = path.join(base, "caddy-data");
  for (const dir of [configDir, installDir, path.join(caddyData, "sites-enabled")]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(caddyData, "sites-enabled", "blog.caddy"), "blog.example.com { respond ok }\n");
  writeFileSync(path.join(configDir, "install.conf"), `INSTALL_DIR=${installDir}\n${conf}`);
  writeFileSync(path.join(installDir, "VERSION"), "tag=v0.2.0\ncommit=0123456789abcdef0123456789abcdef01234567\napp_image=ghcr.io/metadot/huddlecafe@sha256:aa\n");
  for (const name of ["docker-compose.production.yml", "Caddyfile", "livekit.production.yaml"]) writeFileSync(path.join(installDir, name), `${name}\n`);
  writeFileSync(path.join(installDir, ".env.production"), "APP_DOMAIN=office.example.com\nLIVEKIT_DOMAIN=livekit.office.example.com\nLIVEKIT_API_SECRET=s3cret-value-123456\n");
  const data = dataDir(t);
  const calls = [];
  const run = (program, args, options = {}) => {
    calls.push({ program, args });
    const exec = (command, commandArgs, env = {}) => {
      const fd = options.stdoutFile ? openSync(options.stdoutFile, "w", 0o600) : null;
      try {
        return spawnSync(command, commandArgs, { encoding: "utf8", env: { ...process.env, ...env }, stdio: fd === null ? "pipe" : ["ignore", fd, "pipe"] });
      } finally {
        if (fd !== null) closeSync(fd);
      }
    };
    if (program === "tar") return exec("tar", args);
    if (program === "ssh-keygen") return { status: known, stdout: "", stderr: "" };
    if (program === "scp") return { status: scp, stdout: "", stderr: scpErr };
    const at = args.findIndex((arg) => ["ps", "exec", "run"].includes(arg));
    const sub = args[at];
    if (sub === "ps") {
      const state = appRunning ? "running" : "exited";
      return { status: 0, stdout: `${JSON.stringify({ Service: "app", State: state })}\n${JSON.stringify({ Service: "caddy", State: "running" })}\n`, stderr: "" };
    }
    let rest = args.slice(at + 1).filter((arg) => arg !== "-T");
    let service;
    let argv;
    if (sub === "exec") [service, ...argv] = rest;
    else {
      const entry = rest.indexOf("--entrypoint");
      service = rest[entry + 2];
      argv = [rest[entry + 1], ...rest.slice(entry + 3)];
    }
    if (service === "app") {
      // The measurement before the copy, as a test sets it (or the real one, below).
      if (argv[0] === "node" && argv.includes("--measure") && measure === "unsupported") return { status: 2, stdout: "", stderr: "--stage takes a name starting backup-stage-\n" };
      if (argv[0] === "node" && argv.includes("--measure") && measure) return { status: 0, stdout: `${JSON.stringify(measure)}\n`, stderr: "" };
      if (argv[0] === "node") {
        if (snapshotExit !== null) return { status: snapshotExit, stdout: "", stderr: "error[SNAPSHOT_NO_SPACE]: the data volume is full.\n" };
        return exec(process.execPath, [path.join(root, "scripts/snapshot.mjs"), ...argv.slice(2)], { DATABASE_PATH: path.join(data, "huddlecafe.db") });
      }
      return exec(argv[0], argv.slice(1).map((arg) => arg.replaceAll("/app/data", data)));
    }
    // sitesFail: the Caddy sites' size cannot be read.
    if (service === "caddy" && sitesFail && argv[2].includes("du -sk")) return { status: 1, stdout: "", stderr: "du: permission denied\n" };
    if (service === "caddy") return exec("sh", ["-c", argv[2].replace("cd /data", `cd ${caddyData}`)]);
    throw new Error(`unexpected docker call: ${args.join(" ")}`);
  };
  const lines = { out: "", err: "" };
  const out = { line: (l) => { lines.err += `${l}\n`; }, error: (code, message, fix) => { lines.err += `error[${code}]: ${message}\n${fix ? `Fix: ${fix}\n` : ""}`; }, mark: { ok: "OK", fail: "FAIL", warn: "WARN" } };
  const backup = async (flags = []) => {
    const op = newOpId("backup");
    const env = { HC_CONFIG_DIR: configDir };
    const stdout = { write: (text) => { lines.out += text; } };
    const planned = await main(["backup", ...flags, "--phase", "plan", "--op", op], { env, run, out, stdout, freeBytes });
    if (planned !== 0) return { exit: planned, op };
    return { exit: await main(["backup", ...flags.filter((flag) => flag === "--json"), "--phase", "execute", "--op", op], { env, run, out, stdout, freeBytes }), op };
  };
  return { base, configDir, installDir, data, calls, lines, backup, dest: path.join(installDir, "backups") };
}

const archives = (dir) => readdirSync(dir).filter((name) => /^huddlecafe-\d{8}T\d{6}Z(-\d+)?\.tar\.gz$/.test(name));

// Value: protects=one archive (mode 600, in a 700 directory) holds the manifest (format 1, source, versions), a
// data.tar with the consistent database and uploads, the Caddy sites and every config file, each matching its
// checksum; the app's stage is removed and nothing partial is left; fails_when=a part is missing, a checksum is wrong,
// a file is readable by others, or a stage or partial file stays behind; why_new=new backup command; seam=stand-in
// docker running real commands; no_claim=Compose and containers
test("a backup writes one private archive with the data, the Caddy sites and the settings", async (t) => {
  const s = server(t);
  const result = await s.backup(["--json"]);
  assert.equal(result.exit, 0, s.lines.err);
  const [name] = archives(s.dest);
  const archive = path.join(s.dest, name);
  assert.equal(mode(archive), 0o600);
  assert.equal(mode(s.dest), 0o700);
  assert.deepEqual(readdirSync(s.dest), [name], "no partial file or work directory left");
  assert.deepEqual(readdirSync(s.data).filter((entry) => entry.startsWith("backup-stage-")), [], "the app's stage is removed");
  assert.match(s.lines.err, /OK Backup saved: .*huddlecafe-\d{8}T\d{6}Z\.tar\.gz/);
  // Found in review: GNU tar fails on an archive growing inside the directory it packs.
  const pack = s.calls.find((call) => call.program === "tar" && call.args[0] === "-czf");
  assert.ok(path.relative(pack.args[3], pack.args[1]).startsWith(".."), `the archive is written outside what tar packs: ${pack.args.join(" ")}`);

  const out = mkdtempSync(path.join(tmpdir(), "huddlecafe-extract-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  assert.equal(spawnSync("tar", ["-xzf", archive, "-C", out]).status, 0);
  const manifest = JSON.parse(readFileSync(path.join(out, "manifest.json"), "utf8"));
  assert.equal(manifest.format, 1);
  assert.deepEqual(manifest.source, { app_domain: "office.example.com", livekit_domain: "livekit.office.example.com", project: "huddlecafe", install_dir: s.installDir });
  assert.equal(manifest.version.tag, "v0.2.0");
  assert.deepEqual(Object.keys(manifest.files).sort(), ["caddy-sites.tar", "config/.env.production", "config/Caddyfile", "config/VERSION",
    "config/docker-compose.production.yml", "config/install.conf", "config/livekit.production.yaml", "data.tar"]);
  for (const [file, hash] of Object.entries(manifest.files)) assert.equal(sha(path.join(out, file)), hash, file);
  const data = path.join(out, "data");
  mkdirSync(data);
  assert.equal(spawnSync("tar", ["-xf", path.join(out, "data.tar"), "-C", data]).status, 0);
  for (const [file, hash] of Object.entries(manifest.data.files)) assert.equal(sha(path.join(data, file)), hash, file);
  assert.ok(!existsSync(path.join(data, "failed-20261101.db")) && !existsSync(path.join(data, "dropin.db.pre-migrate")));
  const db = new Database(path.join(data, "huddlecafe.db"), { readonly: true });
  assert.equal(db.prepare("SELECT email FROM users").get().email, "ops@example.com");
  db.close();
  assert.match(spawnSync("tar", ["-tf", path.join(out, "caddy-sites.tar")], { encoding: "utf8" }).stdout, /sites-enabled\/blog\.caddy/);
  const parsed = JSON.parse(readFileSync(path.join(s.configDir, "ops", `${result.op}.result.json`), "utf8"));
  assert.equal(parsed.data.archive, archive);
  assert.equal(parsed.data.copy, null);
  assert.ok(!readFileSync(path.join(s.configDir, "ops", `${result.op}.result.json`), "utf8").includes("s3cret"));
});

// Value: protects=with the app stopped the backup uses one-off containers, --keep removes only this command's oldest
// archives (never files the operator put there, such as the manual script's archives), and a full volume fails with
// HC_BACKUP_NO_SPACE leaving no archive; fails_when=a stopped app breaks the backup, retention deletes foreign files
// or keeps too many, or a failure leaves partial files; why_new=new backup command; seam=stand-in docker; no_claim=a
// real full disk
test("retention keeps the newest, never others' files; a stopped app and a full volume are handled", async (t) => {
  const s = server(t, { appRunning: false });
  mkdirSync(s.dest, { recursive: true });
  for (let day = 10; day < 19; day++) writeFileSync(path.join(s.dest, `huddlecafe-202611${day}T033000Z.tar.gz`), "old");
  writeFileSync(path.join(s.dest, "huddlecafe-20240101-120000.tar.gz"), "the manual script's");
  writeFileSync(path.join(s.dest, "pre-update-20261120T000000Z.tar.gz"), "an update's");
  const result = await s.backup(["--keep", "3"]);
  assert.equal(result.exit, 0, s.lines.err);
  assert.ok(s.calls.some((call) => call.args.includes("--entrypoint") && call.args.includes("--no-deps")), "a one-off container while the app is stopped");
  const kept = archives(s.dest).sort();
  assert.equal(kept.length, 3);
  assert.ok(kept.includes("huddlecafe-20261118T033000Z.tar.gz") && kept.includes("huddlecafe-20261117T033000Z.tar.gz"));
  assert.ok(existsSync(path.join(s.dest, "huddlecafe-20240101-120000.tar.gz")) && existsSync(path.join(s.dest, "pre-update-20261120T000000Z.tar.gz")));
  assert.match(s.lines.err, /Removed 7 older backups \(keeping 3\)/);
  assert.deepEqual(prune(s.dest, 3), [], "nothing more to remove");

  const full = server(t, { snapshotExit: 3 });
  const failed = await full.backup();
  assert.equal(failed.exit, 1);
  assert.match(full.lines.err, /error\[HC_BACKUP_NO_SPACE\]: the app's data volume is full/);
  assert.deepEqual(readdirSync(full.dest), [], "nothing left from the attempt");

  const bad = server(t);
  assert.equal((await bad.backup(["--keep", "0"])).exit, 2);
  assert.equal((await bad.backup(["--dest", "relative/dir"])).exit, 2);
});

const extract = (t, archive) => {
  const out = mkdtempSync(path.join(tmpdir(), "huddlecafe-extract-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  assert.equal(spawnSync("tar", ["-xzf", archive, "-C", out]).status, 0);
  return { out, manifest: JSON.parse(readFileSync(path.join(out, "manifest.json"), "utf8")) };
};

// Value: protects=a LIVEKIT_CONFIG huddlecafe can read is archived as config/livekit-config.yaml with its checksum,
// one it cannot read is a warning (the backup still succeeds), and an install without Caddy sites gets no
// caddy-sites.tar; fails_when=the external LiveKit config is left out, an unreadable one fails the backup or is
// silent, or an empty sites tar is archived; why_new=the archive test has no LIVEKIT_CONFIG and has sites;
// seam=stand-in docker; no_claim=the CLI container's mounts (a path outside them is simulated as missing)
test("the archive carries a readable LIVEKIT_CONFIG, warns about one it cannot read, and skips absent Caddy sites", async (t) => {
  const s = server(t);
  writeFileSync(path.join(s.installDir, "livekit.custom.yaml"), "port: 7880\n");
  writeFileSync(path.join(s.installDir, ".env.production"), "APP_DOMAIN=office.example.com\nLIVEKIT_CONFIG=./livekit.custom.yaml\n");
  rmSync(path.join(s.base, "caddy-data", "sites-enabled"), { recursive: true });
  assert.equal((await s.backup()).exit, 0, s.lines.err);
  const { out, manifest } = extract(t, path.join(s.dest, archives(s.dest)[0]));
  assert.equal(manifest.livekit_config, "./livekit.custom.yaml");
  assert.equal(manifest.files["config/livekit-config.yaml"], sha(path.join(s.installDir, "livekit.custom.yaml")));
  assert.equal(readFileSync(path.join(out, "config", "livekit-config.yaml"), "utf8"), "port: 7880\n");
  assert.ok(!("caddy-sites.tar" in manifest.files) && !existsSync(path.join(out, "caddy-sites.tar")), "no sites, no sites tar");

  const outside = server(t);
  writeFileSync(path.join(outside.installDir, ".env.production"), "APP_DOMAIN=office.example.com\nLIVEKIT_CONFIG=/srv/elsewhere/livekit.yaml\n");
  assert.equal((await outside.backup()).exit, 0, outside.lines.err);
  assert.match(outside.lines.err, /WARN LIVEKIT_CONFIG \(\/srv\/elsewhere\/livekit\.yaml\) is outside what huddlecafe can read; back it up yourself\./);
  const unread = extract(t, path.join(outside.dest, archives(outside.dest)[0])).manifest;
  assert.equal(unread.livekit_config, "/srv/elsewhere/livekit.yaml");
  assert.ok(!("config/livekit-config.yaml" in unread.files));
});

// Value: protects=a failed database copy or a missing required config file fails with HC_BACKUP_FAILED (exit 1),
// keeps no archive, partial file or work directory, and leaves no stage on the app's volume; fails_when=a failed
// snapshot is parsed as a result, a missing .env.production is skipped as optional, or a failure leaves files behind;
// why_new=only the full-volume failure is tested, and it fakes the snapshot; seam=stand-in docker; no_claim=a real
// container's failure output
test("a failed database copy or a missing required file fails the backup and leaves nothing", async (t) => {
  const noDb = server(t);
  unlinkSync(path.join(noDb.data, "huddlecafe.db"));
  assert.equal((await noDb.backup()).exit, 1, noDb.lines.err);
  // A database that cannot be opened now fails at the measurement before the copy, with the same code.
  assert.match(noDb.lines.err, /error\[HC_BACKUP_FAILED\]: the (database copy failed|data volume could not be measured): error\[SNAPSHOT_FAILED\]/);
  assert.deepEqual(readdirSync(noDb.dest), [], "nothing kept");
  assert.deepEqual(readdirSync(noDb.data).filter((entry) => entry.startsWith("backup-stage-")), []);

  const noEnv = server(t);
  unlinkSync(path.join(noEnv.installDir, ".env.production"));
  assert.equal((await noEnv.backup()).exit, 1, noEnv.lines.err);
  assert.match(noEnv.lines.err, /error\[HC_BACKUP_FAILED\]: copying \.env\.production failed: ENOENT\./);
  assert.deepEqual(readdirSync(noEnv.dest), [], "no archive, partial file or work directory");
  assert.deepEqual(readdirSync(noEnv.data).filter((entry) => entry.startsWith("backup-stage-")), [], "the app's stage is removed");
});

// Value: protects=--copy-to refuses an unknown host key before anything is written (naming ssh-keyscan), copies with
// strict host-key checking and no option injection, and a failed copy keeps the local archive and exits 12 with the
// scp command to retry; fails_when=an unknown host is trusted, a failed copy loses the archive or exits 0, or a value
// is taken as an option; why_new=new off-server copy; seam=stand-in ssh-keygen and scp; no_claim=a real SSH server
test("--copy-to checks the host key first, copies strictly, and a failed copy keeps the archive (exit 12)", async (t) => {
  assert.deepEqual(parseCopyTo("backup@vault.example.com:/srv/b"), { user: "backup", host: "vault.example.com", path: "/srv/b", target: "backup@vault.example.com:/srv/b" });
  for (const bad of ["-oProxyCommand=x:/p", "vault example.com:/b", "vault.example.com", "a@b:/c;rm"]) assert.throws(() => parseCopyTo(bad), /--copy-to takes/, bad);

  const unknown = server(t, { known: 1 });
  const refused = await unknown.backup(["--copy-to", "backup@vault.example.com:/srv/b"]);
  assert.equal(refused.exit, 3);
  assert.match(unknown.lines.err, /error\[HC_COPY_HOST_KEY\]: vault\.example\.com is not in \/root\/\.ssh\/known_hosts.*\nFix: .*ssh-keyscan vault\.example\.com >> \/root\/\.ssh\/known_hosts/);
  assert.ok(!existsSync(unknown.dest), "nothing written");

  const ok = server(t, { conf: "BACKUP_COPY_TO=backup@vault.example.com:/srv/b\n" });
  assert.equal((await ok.backup()).exit, 0, ok.lines.err);
  const scp = ok.calls.find((call) => call.program === "scp");
  assert.deepEqual(scp.args.slice(0, 6), ["-q", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "--"], "BACKUP_COPY_TO from install.conf, strictly");
  assert.match(ok.lines.err, /WARN The archive holds the install's secrets/);

  const down = server(t, { scp: 255, scpErr: "ssh: connect to host vault.example.com port 22: Connection refused\n" });
  const partial = await down.backup(["--copy-to", "backup@vault.example.com:/srv/b"]);
  assert.equal(partial.exit, 12, down.lines.err);
  assert.match(down.lines.err, /error\[HC_COPY_FAILED\]: Local backup saved; off-server copy failed \(scp exit 255: ssh: connect to host/);
  assert.match(down.lines.err, /Fix: Fix the cause, then copy it again: scp -o StrictHostKeyChecking=yes \S+huddlecafe-\d{8}T\d{6}Z\.tar\.gz backup@vault\.example\.com:\/srv\/b/);
  assert.equal(archives(down.dest).length, 1, "the local archive is kept");
  // Found in review: the --json result says partial, with the code and the retry.
  const saved = JSON.parse(readFileSync(path.join(down.configDir, "ops", `${partial.op}.result.json`), "utf8"));
  assert.deepEqual([saved.result, saved.code, saved.data.copy], ["partial", "HC_COPY_FAILED", "failed"]);
  assert.match(saved.fix, /^Fix the cause, then copy it again: scp -o StrictHostKeyChecking=yes /);

  // Value (extension): protects=a changed host key is named as such, not as a bare scp exit; fails_when=the host-key
  // pattern stops matching OpenSSH's message; why_new=only a refused connection is tested; seam=stand-in scp;
  // no_claim=OpenSSH's exact wording on every version
  const changed = server(t, { scp: 1, scpErr: "@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.\nlost connection\n" });
  assert.equal((await changed.backup(["--copy-to", "backup@vault.example.com:/srv/b"])).exit, 12, changed.lines.err);
  assert.match(changed.lines.err, /off-server copy failed \(the host key did not match\)/);
  assert.equal(archives(changed.dest).length, 1, "the local archive is kept");
});

// Value: protects=retention orders same-second archives by their number and never removes the archive just written
// (even when the clock had run ahead), a killed backup's leftovers (its stage with a database copy, partial files)
// are swept by the next run, and an existing --dest keeps its own mode; fails_when=a fresh backup is pruned, a stage
// stays on the data volume forever, or a shared directory is made root-only; why_new=found in review; seam=stand-in
// docker; no_claim=a real clock step
test("retention never drops the new archive, leftovers are swept, and an existing --dest keeps its mode", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-prune-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["huddlecafe-20261125T120000Z.tar.gz", "huddlecafe-20261125T120000Z-1.tar.gz", "huddlecafe-20261125T120000Z-2.tar.gz", "huddlecafe-20261125T120000Z-10.tar.gz"]) writeFileSync(path.join(dir, name), "x");
  assert.deepEqual(prune(dir, 1), ["huddlecafe-20261125T120000Z.tar.gz", "huddlecafe-20261125T120000Z-1.tar.gz", "huddlecafe-20261125T120000Z-2.tar.gz"], "-10 is the newest");
  writeFileSync(path.join(dir, "huddlecafe-20991231T000000Z.tar.gz"), "from a clock that ran ahead");
  writeFileSync(path.join(dir, "huddlecafe-20261125T130000Z.tar.gz"), "just written");
  assert.deepEqual(prune(dir, 1, "huddlecafe-20261125T130000Z.tar.gz").sort(), ["huddlecafe-20261125T120000Z-10.tar.gz", "huddlecafe-20991231T000000Z.tar.gz"]);
  assert.ok(existsSync(path.join(dir, "huddlecafe-20261125T130000Z.tar.gz")));

  const s = server(t);
  mkdirSync(path.join(s.data, "backup-stage-killed-1"));
  writeFileSync(path.join(s.data, "backup-stage-killed-1", "huddlecafe.db"), "a full copy left by a killed run");
  const shared = path.join(s.base, "shared");
  mkdirSync(path.join(shared, ".huddlecafe-backup-Ab12Cd"), { recursive: true });
  writeFileSync(path.join(shared, ".huddlecafe-backup-Ab12Cd", "data.tar"), "x");
  // Found in review: another job's files in a shared --dest are never swept.
  mkdirSync(path.join(shared, ".partial-their-job"));
  spawnSync("chmod", ["755", shared]);
  assert.equal((await s.backup(["--dest", shared])).exit, 0, s.lines.err);
  assert.deepEqual(readdirSync(s.data).filter((name) => name.startsWith("backup-stage-")), [], "the killed run's stage is gone");
  assert.deepEqual(readdirSync(shared).filter((name) => name.startsWith(".")), [".partial-their-job"], "its work directory is swept, another job's file is not");
  assert.equal(mode(shared), 0o755, "an existing directory keeps its mode");
});

// Value: protects=the database copy finishes while the app writes all the time (SQLite's step-wise backup starts over
// on every write from another connection and never ends on a busy install, holding the operation lock); fails_when=the
// copy goes back to small steps; why_new=found in the final review; seam=a second connection writing in a loop;
// no_claim=a production-sized database
test("the database copy finishes while another connection keeps writing", async (t) => {
  const dir = dataDir(t);
  const fill = new Database(path.join(dir, "huddlecafe.db"));
  fill.pragma("journal_mode = WAL");
  fill.exec("CREATE TABLE filler (x BLOB)");
  const insert = fill.prepare("INSERT INTO filler VALUES (?)");
  fill.transaction(() => { for (let i = 0; i < 4000; i++) insert.run(Buffer.alloc(4000)); })();
  let stop = false;
  const tick = () => { if (stop) return; insert.run(Buffer.alloc(10)); setImmediate(tick); };
  setImmediate(tick);
  t.after(() => { stop = true; fill.close(); });
  const deadline = new Promise((_, reject) => setTimeout(() => reject(new Error("the copy did not finish within 10 s")), 10_000).unref());
  const result = await Promise.race([snapshot({ dataDir: dir, stage: "backup-stage-busy" }), deadline]);
  stop = true;
  assert.ok(result.files["huddlecafe.db"]);
});

// Value: protects=a backup refuses to finish without a file the install runs with (the Caddyfile, the default LiveKit
// config unless LIVEKIT_CONFIG points elsewhere), so a restore elsewhere can start it; optional files may be absent;
// fails_when=a required file is skipped silently; why_new=found in review; seam=stand-in docker; no_claim=none
test("a backup without the Caddyfile or the LiveKit config the install uses fails", async (t) => {
  for (const name of ["Caddyfile", "livekit.production.yaml"]) {
    const s = server(t);
    rmSync(path.join(s.installDir, name));
    assert.equal((await s.backup()).exit, 1, name);
    assert.match(s.lines.err, new RegExp(`HC_BACKUP_FAILED\\]: copying ${name.replace(".", "\\.")} failed`));
    assert.deepEqual(archives(s.dest), []);
  }
  const external = server(t);
  rmSync(path.join(external.installDir, "livekit.production.yaml"));
  writeFileSync(path.join(external.installDir, "livekit-own.yaml"), "port: 7880\n");
  writeFileSync(path.join(external.installDir, ".env.production"), `${readFileSync(path.join(external.installDir, ".env.production"), "utf8")}LIVEKIT_CONFIG=./livekit-own.yaml\n`);
  assert.equal((await external.backup()).exit, 0, external.lines.err);
});

// Value: protects=a backup refuses before packing when its destination cannot hold about twice the data plus a
// margin, writes nothing, and says both sizes; fails_when=a nightly run fills the disk instead of failing cleanly;
// why_new=10a free-space floor; seam=the free-space reading; no_claim=a real full filesystem (the full-volume test)
test("a backup refuses before packing when the destination is short of space, and writes nothing", async (t) => {
  const tight = server(t, { freeBytes: () => 10 * 1024 * 1024 });
  const refused = await tight.backup();
  assert.equal(refused.exit, 1);
  assert.match(tight.lines.err, /error\[HC_BACKUP_NO_SPACE\]: .* has 10 MB free; this backup needs about \d+ MB there/);
  assert.deepEqual(archives(tight.dest), [], "nothing was written");
  // Found in review: refused before the database copy, which is made on the data volume the app is writing to.
  assert.ok(!tight.calls.some((call) => call.args.join(" ").includes("scripts/snapshot.mjs --stage")), "no database copy was made");
  assert.deepEqual(readdirSync(tight.dest).filter((name) => name.startsWith(".")), [], "no work directory left");
  const roomy = server(t, { freeBytes: () => 64 * 1024 * 1024 * 1024 });
  assert.equal((await roomy.backup()).exit, 0, roomy.lines.err);
  assert.equal(archives(roomy.dest).length, 1);
});

// Value: protects=a backup refuses before its copy when the data volume cannot hold that copy, counts the Caddy sites
// toward the archive, goes on (checked after its copy, with a warning) on an app too old to measure, never takes
// two disks with similar free space for one, and refuses --schedule reaching the CLI; fails_when=a backup fills the
// volume the app writes to, an older restored release can no longer back up or update, two roomy disks refuse, or
// --schedule backs up; why_new=found in review (10a); seam=the measurement and free-space readings; no_claim=a real
// full filesystem
test("a backup's room is checked before its copy, as the archive will need it", async (t) => {
  const MB = 1024 * 1024;
  const volume = server(t, { measure: { data: 300 * MB, free: 250 * MB, db: 200 * MB }, freeBytes: () => 64 * 1024 * MB });
  assert.equal((await volume.backup()).exit, 1);
  assert.match(volume.lines.err, /error\[HC_BACKUP_NO_SPACE\]: the app's data volume has 250 MB free; copying the database \(200 MB\) needs about 264 MB there/);
  assert.ok(!volume.calls.some((call) => call.args.join(" ").includes("scripts/snapshot.mjs --stage")), "no database copy was made");

  // Two disks, each with 1000 MB free: the data disk holds the copy (264 MB), the backup disk the archive (856 MB).
  const twoDisks = server(t, { measure: { data: 300 * MB, free: 1000 * MB, db: 200 * MB }, freeBytes: () => 1000 * MB });
  assert.equal((await twoDisks.backup()).exit, 0, twoDisks.lines.err);

  // The Caddy sites go in the archive: they count toward its room.
  const sites = server(t, { measure: { data: 0, free: 64 * 1024 * MB, db: 0 }, freeBytes: () => 256 * MB + MB });
  writeFileSync(path.join(sites.base, "caddy-data", "sites-enabled", "big.caddy"), Buffer.alloc(2 * MB));
  assert.equal((await sites.backup()).exit, 1);
  assert.match(sites.lines.err, /has 257 MB free; this backup needs about 2\d\d MB there/);

  // An app image from before --measure (a restored older release): the backup goes on, checked after its copy.
  const older = server(t, { measure: "unsupported" });
  assert.equal((await older.backup()).exit, 0, older.lines.err);
  assert.match(older.lines.err, /cannot measure its data before the copy; the room is checked after it/);

  // --schedule belongs to the huddlecafe command on the host; the CLI never backs up for it.
  const scheduled = server(t);
  assert.equal((await scheduled.backup(["--schedule"])).exit, 2);
  assert.match(scheduled.lines.err, /error\[HC_USAGE\]: --schedule and --nightly are handled by the huddlecafe command on the host/);
  assert.ok(!existsSync(scheduled.dest) || archives(scheduled.dest).length === 0, "nothing was backed up");
});

// Value: protects=on one disk for the data and the archives, the database copy is not counted twice after it is made
// (its room was taken from what is free, and it goes once data.tar is written), while a short disk is still refused;
// a free space or a measurement that cannot be read refuses rather than passing; a copy that fails after a good
// measurement is said as the copy's failure (no space, or failed); fails_when=a backup that fits one disk refuses
// every night, an unreadable reading lets a backup fill the disk, or a failed copy reads as a full disk; why_new=found
// in review (10a); seam=the measurement, the free-space readings and the copy's exit; no_claim=a real full filesystem
test("after its copy, a backup on one disk counts the copy once, and an unreadable reading refuses", async (t) => {
  const MB = 1024 * 1024;
  const readings = (...values) => () => (values.length > 1 ? values.shift() : values[0]);
  // 300 MB of data (a 200 MB database): 856 MB before the copy, then the copy takes 200 MB of the same disk.
  const oneDisk = server(t, { measure: { data: 300 * MB, free: 1000 * MB, db: 200 * MB }, freeBytes: readings(1000 * MB, 800 * MB) });
  assert.equal((await oneDisk.backup()).exit, 0, oneDisk.lines.err);
  const short = server(t, { measure: { data: 300 * MB, free: 1000 * MB, db: 200 * MB }, freeBytes: readings(1000 * MB, 600 * MB) });
  assert.equal((await short.backup()).exit, 1);
  assert.match(short.lines.err, /error\[HC_BACKUP_NO_SPACE\]: .* has 600 MB free; this backup needs about 65\d MB there/);
  assert.deepEqual(archives(short.dest), [], "nothing was written");

  const noReading = server(t, { measure: { data: MB, free: 1000 * MB, db: MB }, freeBytes: () => null });
  assert.equal((await noReading.backup()).exit, 1);
  assert.match(noReading.lines.err, /error\[HC_BACKUP_FAILED\]: the free space in .* could not be read/);
  const olderNoReading = server(t, { measure: "unsupported", freeBytes: () => null });
  assert.equal((await olderNoReading.backup()).exit, 1);
  assert.match(olderNoReading.lines.err, /error\[HC_BACKUP_FAILED\]: the free space in .* could not be read/);
  // Found in review: a failed reading of the Caddy sites' size is never taken for no sites.
  const noSites = server(t, { measure: { data: MB, free: 1000 * MB, db: MB }, freeBytes: () => 1000 * MB, sitesFail: true });
  assert.equal((await noSites.backup()).exit, 1);
  assert.match(noSites.lines.err, /error\[HC_BACKUP_FAILED\]: the size of the Caddy sites could not be read/);
  const incomplete = server(t, { measure: { data: MB, free: 1000 * MB }, freeBytes: () => 1000 * MB });
  assert.equal((await incomplete.backup()).exit, 1);
  assert.match(incomplete.lines.err, /error\[HC_BACKUP_FAILED\]: the data volume's measurement was incomplete/);
  assert.ok(!incomplete.calls.some((call) => call.args.join(" ").includes("scripts/snapshot.mjs --stage")), "no database copy was made");

  for (const [exit, said] of [[3, /error\[HC_BACKUP_NO_SPACE\]: the app's data volume is full, so the database could not be copied/], [1, /error\[HC_BACKUP_FAILED\]: the database copy failed/]]) {
    const copyFails = server(t, { measure: { data: MB, free: 1000 * MB, db: MB }, freeBytes: () => 1000 * MB, snapshotExit: exit });
    assert.equal((await copyFails.backup()).exit, 1);
    assert.match(copyFails.lines.err, said);
    assert.ok(copyFails.calls.some((call) => call.args.join(" ").includes("scripts/snapshot.mjs --stage")), "the copy was tried");
  }
});
