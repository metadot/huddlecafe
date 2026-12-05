// `huddlecafe backup` (spec: backup and restore). One archive holds everything
// a restore needs, while the app keeps running:
//
//   huddlecafe-<time>.tar.gz (mode 600, in BACKUP_DIR or --dest, mode 700)
//     manifest.json        format 1: where it came from, versions, checksums
//     data.tar             the app's data volume: a consistent database copy,
//                          uploads and push keys (scripts/snapshot.mjs)
//     caddy-sites.tar      /data/sites-enabled from the Caddy volume, if any
//     config/              .env.production, VERSION, release.json,
//                          install.conf, the Compose files, Caddyfile and the
//                          LiveKit config
//
// The newest --keep (7) of these are kept; other files in the directory are
// never touched. --copy-to (or BACKUP_COPY_TO) also copies the archive to
// another server with scp, checking its host key; a failed copy keeps the local
// archive and exits 12.
import fs from "node:fs";
import path from "node:path";
import { CliError, EXIT } from "./codes.mjs";
import { compose, services } from "./commands.mjs";
import { parseEnvFile } from "../check-production-env.mjs";
import { sha256File as sha256 } from "./sha256.mjs";

export const FORMAT = 1;
export const ARCHIVE = /^huddlecafe-\d{8}T\d{6}Z(?:-\d+)?\.tar\.gz$/;
/** A backup's work directory in the destination (fs.mkdtempSync adds six characters). */
const WORK = /^\.huddlecafe-backup-[A-Za-z0-9]{6}$/;
const DATA_DIR = "/app/data";
const SSH_DIR = "/root/.ssh";
// [user@]host:path, nothing an option or a second argument could hide in.
const COPY_TO = /^(?:([A-Za-z0-9._-]+)@)?([A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\]):([A-Za-z0-9._/~-]*)$/;

const stampOf = (now) => now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export function parseCopyTo(value) {
  const match = String(value ?? "").match(COPY_TO);
  if (!match || String(value).startsWith("-")) throw new CliError("HC_USAGE", "--copy-to takes user@host:path, such as backup@vault.example.com:/srv/backups.");
  return { user: match[1] ?? null, host: match[2].replace(/^\[|\]$/g, ""), path: match[3], target: String(value) };
}

/** Run `argv` in a service: exec when it is running, else a one-off container from its image. */
export function inService(context, running, service, argv, options = {}) {
  const sub = running.has(service)
    ? ["exec", "-T", service, ...argv]
    : ["run", "--rm", "--no-deps", "-T", "--entrypoint", argv[0], service, ...argv.slice(1)];
  return compose(context, sub, options);
}

const lastLine = (text) => String(text ?? "").trim().split("\n").at(-1) ?? "";

/** Bytes free to root's processes on the directory's filesystem, or null when it cannot be read. */
export function freeBytes(dir) {
  try {
    const stats = fs.statfsSync(dir);
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
}

/**
 * The room a backup needs in its destination before it packs: the data is packed once (data.tar) and then
 * compressed beside it, so about twice its size, and a margin for the settings and the filesystem.
 */
export const neededBytes = (dataBytes) => 2 * dataBytes + 256 * 1024 * 1024;

/**
 * The Caddy sites' size in KB (0 when there are none), or null when it cannot be read. Found in review: a failed
 * reading is never taken for no sites, which would leave their room out of the check.
 */
export function caddySitesKb(context, running) {
  const read = inService(context, running, "caddy", ["sh", "-c", "cd /data && if [ -d sites-enabled ]; then du -sk sites-enabled; else echo 0; fi"], { capture: true });
  const kb = read.status === 0 ? String(read.stdout ?? "").trim().split(/\s/)[0] : "";
  return /^\d+$/.test(kb) ? Number(kb) : null;
}

/** True when the directory's filesystem is (nearly) full: a failed write there is reported as no space. */
function nearlyFull(dir) {
  try {
    const stats = fs.statfsSync(dir);
    return stats.bavail * stats.bsize < 64 * 1024 * 1024;
  } catch {
    return false;
  }
}

/** An archive name's order: its time, then its same-second number (none before -1 before -2 before -10). */
const orderOf = (name) => {
  const [, stamp, n] = name.match(/^huddlecafe-(\d{8}T\d{6}Z)(?:-(\d+))?\.tar\.gz$/);
  return [stamp, Number(n ?? 0)];
};

/** Keep the newest `keep` archives this command wrote, and never `current`; return the names removed. */
export function prune(dest, keep, current = null) {
  const ours = fs.readdirSync(dest).filter((name) => ARCHIVE.test(name) && name !== current).sort((a, b) => {
    const [sa, na] = orderOf(a);
    const [sb, nb] = orderOf(b);
    return sa === sb ? na - nb : sa < sb ? -1 : 1;
  });
  // The archive just written counts as the newest, whatever the clock said before.
  const removed = ours.slice(0, Math.max(0, ours.length - (current ? keep - 1 : keep)));
  for (const name of removed) fs.rmSync(path.join(dest, name), { force: true });
  return removed;
}

/** The config files an archive carries: [archive name, source path]. */
function configFiles(install, envValues) {
  const dir = install.installDir;
  const files = [
    [".env.production", install.envFile],
    ["VERSION", path.join(dir, "VERSION")],
    ["release.json", path.join(dir, "release.json")],
    ["install.conf", path.join(install.configDir, "install.conf")],
    ["docker-compose.production.yml", path.join(dir, "docker-compose.production.yml")],
    ["docker-compose.override.yml", path.join(dir, "docker-compose.override.yml")],
    ["Caddyfile", path.join(dir, "Caddyfile")],
    ["livekit.production.yaml", path.join(dir, "livekit.production.yaml")],
  ];
  if (envValues.LIVEKIT_CONFIG) files.push(["livekit-config.yaml", path.resolve(dir, envValues.LIVEKIT_CONFIG)]);
  return files;
}

const required = (archived, envValues) => [".env.production", "VERSION", "docker-compose.production.yml", "Caddyfile"].includes(archived)
  || (archived === "livekit.production.yaml" && !envValues.LIVEKIT_CONFIG);

/**
 * Write the install's archive `name` into `dest` (spec: archive format 1): the data
 * snapshot in the app's data volume as `stage`, packed, then the Caddy sites and the
 * config files. `keepStage` leaves the snapshot in the volume (an update rolls back
 * from it). Returns { archive, warnings }.
 */
export async function writeArchive(context, { dest, name, now, running, stage, keepStage = false }) {
  const { install, out } = context;
  const archive = path.join(dest, name);
  const work = fs.mkdtempSync(path.join(dest, ".huddlecafe-backup-"));
  fs.chmodSync(work, 0o700);
  // The archive's contents, apart from where the archive itself is written: GNU tar
  // fails on an archive that grows inside the directory it packs.
  const content = path.join(work, "content");
  fs.mkdirSync(content, { mode: 0o700 });
  const envValues = fs.existsSync(install.envFile) ? parseEnvFile(fs.readFileSync(install.envFile, "utf8")) : {};
  const files = {};
  const warnings = [];
  const failWrite = (what, detail) => {
    if (nearlyFull(dest)) throw new CliError("HC_BACKUP_NO_SPACE", `${dest} is full; ${what} could not be written.`);
    throw new CliError("HC_BACKUP_FAILED", `${what} failed${detail ? `: ${detail}` : ""}.`);
  };
  const mb = (bytes) => `${Math.ceil(bytes / 1024 / 1024)} MB`;
  // Found in review: a destination whose free space cannot be read is refused, never a check skipped.
  const destFreeNow = () => {
    const free = (context.freeBytes ?? freeBytes)(dest);
    if (!Number.isFinite(free)) throw new CliError("HC_BACKUP_FAILED", `the free space in ${dest} could not be read.`);
    return free;
  };
  // What the copy is measured as before it is made (null for a release that cannot measure), and the Caddy sites.
  let before = null;
  let sitesBytes = 0;
  try {
    // Found in review: room is checked before the database copy too, which is made on the data volume, so a backup
    // never fills the volume the app is still writing to; the destination's floor is the same as after the copy.
    const measured = inService(context, running, "app", ["node", "scripts/snapshot.mjs", "--measure"], { capture: true });
    // Found in review: an app image from before --measure (an archive of an older release, restored) answers with a
    // usage error; its backups and updates go on, checked only after the copy, and the operator is told.
    if (measured.status === 2) {
      out.line(`${out.mark.warn} This release's app cannot measure its data before the copy; the room is checked after it.`);
    } else if (measured.status === 3) {
      throw new CliError("HC_BACKUP_NO_SPACE", "the app's data volume is full, so it could not be measured.");
    } else if (measured.status !== 0) {
      // A measurement that failed is a refusal, never a check skipped (found in review).
      throw new CliError("HC_BACKUP_FAILED", `the data volume could not be measured: ${lastLine(measured.stderr)}`);
    } else {
      let sizes;
      try {
        sizes = JSON.parse(lastLine(measured.stdout));
      } catch {
        sizes = {};
      }
      // Found in review: a measurement missing a field is refused, never compared as NaN (which passes every check).
      if (![sizes.data, sizes.free, sizes.db].every(Number.isFinite)) throw new CliError("HC_BACKUP_FAILED", "the data volume's measurement was incomplete.");
      if (sizes.free < sizes.db + 64 * 1024 * 1024) {
        throw new CliError("HC_BACKUP_NO_SPACE", `the app's data volume has ${mb(sizes.free)} free; copying the database (${mb(sizes.db)}) needs about ${mb(sizes.db + 64 * 1024 * 1024)} there, so nothing was written.`);
      }
      // The Caddy sites go in the archive too (found in review). On one disk for both, the database copy's room is
      // checked again after the copy, against what is left (free space alone cannot tell two disks from one).
      const sitesKb = caddySitesKb(context, running);
      if (sitesKb === null) throw new CliError("HC_BACKUP_FAILED", "the size of the Caddy sites could not be read.");
      sitesBytes = sitesKb * 1024;
      const destFree = destFreeNow();
      const needed = neededBytes(sizes.data + sitesBytes);
      before = { free: destFree, data: sizes.data, db: sizes.db };
      if (destFree < needed) {
        throw new CliError("HC_BACKUP_NO_SPACE", `${dest} has ${mb(destFree)} free; this backup needs about ${mb(needed)} there (the data is ${mb(sizes.data + sitesBytes)}, packed and then compressed beside it), so nothing was written.`);
      }
    }
    out.line(`Copying the database and uploads${running.has("app") ? " (the app keeps running)" : ""}…`);
    const snap = inService(context, running, "app", ["node", "scripts/snapshot.mjs", "--stage", stage], { capture: true });
    let snapshot;
    try {
      if (snap.status === 3) throw new CliError("HC_BACKUP_NO_SPACE", "the app's data volume is full, so the database could not be copied.");
      // Not failWrite: a failed copy (quick_check) must not read as a full backup disk.
      if (snap.status !== 0) throw new CliError("HC_BACKUP_FAILED", `the database copy failed: ${lastLine(snap.stderr)}`);
      snapshot = JSON.parse(lastLine(snap.stdout));
      // Spec: nightly backup, a free-space floor before packing. Refused before anything is written, so a nightly run
      // that would fill the disk is recorded as failed (HC_BACKUP_NO_SPACE) rather than filling it.
      // Found in review: on one disk for the data and the archives, the database copy already took its room from what
      // is free now, and the stage (with it) is removed once data.tar is written, before the compressed archive is; so
      // the copy is not counted twice. One disk is seen as the free space falling by the copy (half its size or more).
      const free = destFreeNow();
      const total = Math.max(snapshot.bytes, before?.data ?? 0) + sitesBytes;
      const shared = before !== null && before.free - free > before.db / 2;
      const freed = shared && !keepStage ? before.db : 0;
      const needed = total + Math.max(0, total - freed) + 256 * 1024 * 1024;
      if (free < needed) {
        throw new CliError("HC_BACKUP_NO_SPACE", `${dest} has ${mb(free)} free; this backup needs about ${mb(needed)} there (the data is ${mb(total)}, packed and then compressed beside it), so nothing was written.`);
      }
      const data = path.join(content, "data.tar");
      const packed = inService(context, running, "app", ["tar", "-C", `${DATA_DIR}/${stage}`, "-cf", "-", "."], { stdoutFile: data });
      if (packed.status !== 0) failWrite("packing the data", lastLine(packed.stderr));
      files["data.tar"] = await sha256(data);
    } finally {
      if (!keepStage) inService(context, running, "app", ["rm", "-rf", `${DATA_DIR}/${stage}`], { capture: true });
    }

    const sites = path.join(content, "caddy-sites.tar");
    const packedSites = inService(context, running, "caddy", ["sh", "-c", "cd /data && if [ -d sites-enabled ]; then tar -cf - sites-enabled; fi"], { stdoutFile: sites });
    if (packedSites.status !== 0) failWrite("packing the Caddy sites", lastLine(packedSites.stderr));
    if (fs.statSync(sites).size === 0) fs.rmSync(sites);
    else files["caddy-sites.tar"] = await sha256(sites);

    fs.mkdirSync(path.join(content, "config"), { mode: 0o700 });
    for (const [archived, source] of configFiles(install, envValues)) {
      try {
        fs.copyFileSync(source, path.join(content, "config", archived));
        files[`config/${archived}`] = await sha256(path.join(content, "config", archived));
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "EACCES") failWrite(`copying ${archived}`, error.code);
        if (archived === "livekit-config.yaml") warnings.push(`LIVEKIT_CONFIG (${envValues.LIVEKIT_CONFIG}) is outside what huddlecafe can read; back it up yourself.`);
        // Found in review: a file the install runs with must be in the archive, or a
        // restore elsewhere could not start it. The default LiveKit config is needed
        // unless LIVEKIT_CONFIG points elsewhere; the override and release.json are optional.
        else if (required(archived, envValues)) failWrite(`copying ${archived}`, error.code);
      }
    }
    const manifest = {
      format: FORMAT,
      created_at: now.toISOString(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      source: { app_domain: envValues.APP_DOMAIN ?? null, livekit_domain: envValues.LIVEKIT_DOMAIN ?? null, project: install.project, install_dir: install.installDir },
      version: { tag: install.version.tag ?? null, commit: install.version.commit ?? null, app_image: install.version.app_image ?? null },
      livekit_config: envValues.LIVEKIT_CONFIG ?? null,
      data: { bytes: snapshot.bytes, files: snapshot.files },
      files,
    };
    fs.writeFileSync(path.join(content, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });

    // Inside the work directory, so nothing half-written ever sits beside the archives.
    const partial = path.join(work, `${name}.partial`);
    const packedAll = context.run("tar", ["-czf", partial, "-C", content, "."], { capture: true });
    if (packedAll.status !== 0) {
      fs.rmSync(partial, { force: true });
      failWrite("writing the archive", lastLine(packedAll.stderr));
    }
    fs.chmodSync(partial, 0o600);
    fs.renameSync(partial, archive);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return { archive, warnings };
}

export const backup = {
  name: "backup",
  mutating: true,
  summary: "Back up the data, settings and Caddy sites into one archive.",
  usage: "huddlecafe backup [flags]",
  flags: [
    ["--dest <dir>", "where to keep it (default: BACKUP_DIR)"],
    ["--keep <n>", "how many of these backups to keep there (7)"],
    ["--copy-to <user@host:path>", "also copy it to another server with scp"],
    ["--schedule", "apply BACKUP_AT (HH:MM or off) to the nightly run"],
    ["--json", "print one result object on stdout"],
  ],
  plan(context) {
    const { flags, install, run, out } = context;
    // Found in review: these belong to the huddlecafe command on the host; reaching the CLI, they must not back up.
    if (flags.schedule || flags.nightly) throw new CliError("HC_USAGE", "--schedule and --nightly are handled by the huddlecafe command on the host.", { fix: "Run sudo huddlecafe backup --schedule with version 2 or later of the huddlecafe command." });
    const dest = flags.dest ?? install.backupDir;
    if (!path.isAbsolute(dest)) throw new CliError("HC_USAGE", "--dest takes an absolute path, such as /var/backups/huddlecafe.");
    const keep = flags.keep ?? "7";
    if (!/^\d+$/.test(keep) || Number(keep) < 1 || Number(keep) > 1000) throw new CliError("HC_USAGE", "--keep takes a number of backups from 1 to 1000.");
    const copyValue = flags["copy-to"] ?? install.conf.BACKUP_COPY_TO ?? null;
    const copyTo = copyValue ? parseCopyTo(copyValue) : null;
    if (copyTo) {
      // Checked before anything is written: scp would refuse an unknown host key anyway.
      const known = run("ssh-keygen", ["-F", copyTo.host, "-f", path.join(SSH_DIR, "known_hosts")], { capture: true });
      if (known.status !== 0) {
        throw new CliError("HC_COPY_HOST_KEY", `${copyTo.host} is not in ${SSH_DIR}/known_hosts, so its identity cannot be checked.`,
          { fix: `Add its key after checking the fingerprint with its owner: ssh-keyscan ${copyTo.host} >> ${SSH_DIR}/known_hosts` });
      }
      out.line(`${out.mark.warn} The archive holds the install's secrets (sign-in sessions, SMTP password, keys): keep ${copyTo.host} as private as this server.`);
    }
    return { dest, keep: Number(keep), copyTo: copyTo?.target ?? null };
  },
  async execute(context, plan, { now = new Date() } = {}) {
    const { out, opId } = context;
    const dest = plan.dest;
    try {
      // Only a directory this command creates gets its mode set; an existing one is the operator's.
      if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
      if (!fs.statSync(dest).isDirectory()) throw Object.assign(new Error(), { code: "ENOTDIR" });
    } catch (error) {
      throw new CliError("HC_BACKUP_DEST", `${dest} could not be created or used (${error.code}).`);
    }
    // Under the lock no other backup runs: anything a killed one left (its stage on the data
    // volume holds a full database copy) is swept first.
    // Only this command's own work directories: a shared --dest may hold others' files.
    for (const name of fs.readdirSync(dest)) if (WORK.test(name)) fs.rmSync(path.join(dest, name), { recursive: true, force: true });
    let name = `huddlecafe-${stampOf(now)}.tar.gz`;
    for (let n = 1; fs.existsSync(path.join(dest, name)); n++) name = `huddlecafe-${stampOf(now)}-${n}.tar.gz`;
    const running = new Set(services(context).filter((svc) => svc.state === "running").map((svc) => svc.service));
    inService(context, running, "app", ["sh", "-c", `rm -rf ${DATA_DIR}/backup-stage-*`], { capture: true });
    const { archive, warnings } = await writeArchive(context, { dest, name, now, running, stage: `backup-stage-${opId.slice(-6)}-${process.pid}` });
    const bytes = fs.statSync(archive).size;
    out.line(`${out.mark.ok} Backup saved: ${archive} (${(bytes / 1024 / 1024).toFixed(1)} MB)`);
    for (const warning of warnings) out.line(`${out.mark.warn} ${warning}`);
    const removed = prune(dest, plan.keep, name);
    if (removed.length) out.line(`  Removed ${removed.length} older backup${removed.length === 1 ? "" : "s"} (keeping ${plan.keep}).`);

    let copy = null;
    if (plan.copyTo) {
      const target = parseCopyTo(plan.copyTo);
      const scp = context.run("scp", ["-q", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "--", archive, target.target], { capture: true });
      if (scp.status === 0) {
        copy = "copied";
        out.line(`${out.mark.ok} Copied to ${target.target}`);
      } else {
        copy = "failed";
        context.exitCode = EXIT.partial;
        const hostKey = /host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(String(scp.stderr));
        // Found in review: the --json result says so too (result "partial", the code and the retry).
        context.partial = new CliError("HC_COPY_FAILED", `Local backup saved; off-server copy failed (${hostKey ? "the host key did not match" : `scp exit ${scp.status}: ${lastLine(scp.stderr)}`}).`,
          { fix: `Fix the cause, then copy it again: scp -o StrictHostKeyChecking=yes ${archive} ${target.target}` });
        out.error(context.partial.code, context.partial.message, context.partial.fix);
      }
    }
    return { archive, bytes, removed, copy, warnings };
  },
};
