// `huddlecafe update [--to <tag>]` (spec: update). Moves the install to another
// release, checking it on this server before anyone sees it, and puts the old
// one back when it does not pass.
//
// Plan (nothing changes): the target release's files are fetched and checked
// against its SHA256SUMS; the span, a downgrade, the huddlecafe command's
// version, image overrides and local edits of the release files are checked;
// the images are pulled, the free space measured, and the deploy check run on
// the new settings. Then a preview, and a confirmation.
//
// Execute: the updating page goes up; the app stops; the data is copied into the
// data volume (kept there for a rollback) and packed as a pre-update archive; the
// new release files take the old ones' place (kept aside); the new app starts as
// a candidate that no user reaches, and is checked: its health on 127.0.0.1, the
// app host through Caddy with the gate's bypass cookie, the gate without it, and
// LiveKit's API over TLS. Then the commit: VERSION, a normal restart, the page
// comes down. A failure before the commit puts the snapshot, the files and the
// old release back (exit 10). An interrupted update is rolled back by the next
// `update`, or finished when it had committed.
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeArchive, inService, neededBytes, caddySitesKb } from "./backup.mjs";
import { CliError, EXIT } from "./codes.mjs";
import { checkCaddyAsResolved, compose, clearInterruptedRecreates, services } from "./commands.mjs";
import { checkRelease, renderVersionFile } from "./install-checks.mjs";
import { finishJournal, readJournal, recordStep } from "./journal.mjs";
import { compareTags, formatTime, helper, maintenance, must, stopApp, volumes, waitHealthy } from "./restore.mjs";
import { keepLastGoodOrWarn } from "./env-file.mjs";
import { redact } from "./runlog.mjs";
import { imageEnvironment, parseKeyValue, readInstall } from "./state.mjs";
import { parseEnvFile } from "../check-production-env.mjs";
import { checkResolvedCaddy, RELEASE_ORIGIN, releaseIdentity, releaseOrigin, sameOrigin } from "./test-harness.mjs";

/** The release files the install runs, tracked against the release's checksums. */
export const TRACKED = ["docker-compose.production.yml", "Caddyfile", "livekit.production.yaml"];
const RELEASE_FILES = [...TRACKED, "release.json"];
const PRE_UPDATE = /^huddlecafe-\d{8}T\d{6}Z-pre-v\d+\.\d+\.\d+\.tar\.gz$/;
const MiB = 1024 * 1024;

const stampOf = (now) => now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const lastLine = (value) => String(value ?? "").trim().split("\n").at(-1) ?? "";
const sha = (text) => createHash("sha256").update(text).digest("hex");
const minor = (tag) => String(tag ?? "").match(/^v(\d+\.\d+)\.\d+$/)?.[1] ?? null;

/** SHA256SUMS text as { name: hash }. */
export function parseSums(text) {
  return Object.fromEntries(String(text ?? "").split("\n").map((line) => line.trim().split(/\s+\*?/))
    .filter(([hash, name]) => /^[0-9a-f]{64}$/.test(hash ?? "") && name).map(([hash, name]) => [name, hash]));
}

/**
 * The target release's files, each checked against its SHA256SUMS: { tag, release, sums, files }.
 * Without `tag`, the latest; its files are then read by the tag its release.json names, so a
 * release published in between cannot mix in.
 */
/** Where this install's releases come from (the test harness's server, the installed release's origin, or the public repository). */
const originOf = (context) => releaseOrigin(context.env, context.install?.version?.origin);

export async function fetchRelease(context, tag = null) {
  const origin = originOf(context);
  const base = (t) => (t ? `${origin}/releases/download/${t}` : `${origin}/releases/latest/download`);
  const get = async (t, name) => {
    const text = await context.hooks.fetchText(`${base(t)}/${name}`);
    if (text === null) throw new CliError("HC_UPDATE_RELEASE", `${name} of ${t ?? "the latest release"} could not be downloaded from ${originOf(context)}.`);
    return text;
  };
  const sumsText = await get(tag, "SHA256SUMS");
  const sums = parseSums(sumsText);
  const files = {};
  const check = (name, text) => {
    if (!sums[name] || sha(text) !== sums[name]) throw new CliError("HC_UPDATE_RELEASE", `${name} does not match the release's SHA256SUMS.`);
    files[name] = text;
  };
  check("release.json", await get(tag, "release.json"));
  let release;
  try { release = checkRelease(JSON.parse(files["release.json"])); } catch (error) {
    throw error instanceof CliError ? new CliError("HC_UPDATE_RELEASE", error.message) : new CliError("HC_UPDATE_RELEASE", "the release's release.json does not read.");
  }
  if (tag && release.tag !== tag) throw new CliError("HC_UPDATE_RELEASE", `the release's release.json names ${release.tag}, not ${tag}.`);
  // A release names where it was published; one served from elsewhere is not followed (the harness's local
  // server serves CI's own releases, whatever they name).
  const identity = releaseIdentity(context.install?.version?.origin);
  if (!sameOrigin(release.origin ?? RELEASE_ORIGIN, identity)) {
    throw new CliError("HC_RELEASE_ORIGIN", `${release.tag} names ${release.origin ?? RELEASE_ORIGIN} as its origin, but this install's releases come from ${identity}; nothing was changed.`);
  }
  for (const name of TRACKED) check(name, await get(release.tag, name));
  return { tag: release.tag, release, sums, files };
}

/** The current release's checksums: the staged release when it is that one, else downloaded. */
async function currentSums(context, tag) {
  const staged = path.join(context.install.configDir, "release");
  try {
    // Found in review: that tag from this install's own repository, not another's of the same tag, each file read
    // once and the release.json bytes checked against those checksums (a bootstrap may replace the directory).
    const stagedSums = parseSums(fs.readFileSync(path.join(staged, "SHA256SUMS"), "utf8"));
    const stagedJson = fs.readFileSync(path.join(staged, "release.json"), "utf8");
    const stagedRelease = JSON.parse(stagedJson);
    if (stagedSums["release.json"] === sha(stagedJson) && stagedRelease.tag === tag && sameOrigin(stagedRelease.origin ?? RELEASE_ORIGIN, releaseIdentity(context.install?.version?.origin))) return stagedSums;
  } catch { /* none staged */ }
  const text = await context.hooks.fetchText(`${originOf(context)}/releases/download/${tag}/SHA256SUMS`);
  if (text === null) throw new CliError("HC_UPDATE_RELEASE", `the checksums of the running release ${tag} could not be downloaded, so local edits cannot be checked.`);
  return parseSums(text);
}

/** A LiveKit API token (HS256) allowed to list rooms, valid one minute. */
export function livekitToken(key, secret, now = Date.now()) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ iss: key, nbf: Math.floor(now / 1000) - 5, exp: Math.floor(now / 1000) + 60, video: { roomList: true } })}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

/** The validation deadline: the healthcheck's 5-minute start period, plus a minute per 200 MB of database. */
const deadlineFor = (dbBytes) => 5 * 60_000 + Math.ceil(dbBytes / (200 * MiB)) * 60_000;

/**
 * Put the data back from the snapshot in the volume. Found in review: only the entries the
 * snapshot holds are replaced (each current one moved aside first), so nothing the snapshot
 * leaves out (an operator's own copies, old databases) is touched; the new release's database
 * is kept as failed-<time>.db. The stage is renamed away whole at the end, so a rerun at any
 * point either finishes the move or finds nothing to do.
 */
export const ROLLBACK_DATA = `set -eu
cd /app/data
aside="update-failed-$STAMP"
# Found in review: a volume without this update's snapshot (nor a sign it was already put back) is the wrong one.
if [ ! -d "$STAGE" ] && [ ! -d "$STAGE-done" ] && [ ! -d "$aside" ] && [ ! -e "failed-$STAMP.db" ]; then
  echo "the update's snapshot $STAGE is not in this volume" >&2
  exit 3
fi
rm -rf "$STAGE-done"
if [ -d "$STAGE" ]; then
  mkdir -p "$aside"
  # The new release's log files and its pre-migration copy (found in review: a later attempt must take its own).
  for f in huddlecafe.db-wal huddlecafe.db-shm huddlecafe.db-journal huddlecafe.db.pre-*; do if [ -e "$f" ]; then mv "$f" "$aside/"; fi; done
  for f in "$STAGE"/* "$STAGE"/.[!.]* "$STAGE"/..?*; do
    [ -e "$f" ] || continue
    n=$(basename "$f")
    if [ -e "$n" ] && [ ! -e "$aside/$n" ]; then mv "$n" "$aside/"; fi
    rm -rf "$n"
    mv "$f" .
  done
  mv "$STAGE" "$STAGE-done"
  rm -rf "$STAGE-done"
fi
[ -d "$aside" ] || exit 0
for f in "$aside"/huddlecafe.db*; do if [ -e "$f" ]; then mv "$f" "failed-$STAMP.db$(basename "$f" | sed 's/^huddlecafe\\.db//')"; fi; done
rm -rf "$aside"`;

/** A snapshot left by an update stopped before it finished copying: removed, the data is untouched. */
export const DROP_STAGE = `set -eu
rm -rf "/app/data/$STAGE"`;

/** Steps after which the snapshot is whole and the data may have changed: a rollback puts the snapshot back. */
const DATA_STEPS = ["files", "candidate", "validate"];

/** After a commit: the snapshot goes, and only the newest two failed databases and pre-migration copies stay. */
export const CLEAN_DATA = `set -eu
cd /app/data
rm -rf "$STAGE"
for pattern in 'failed-*.db' '*.pre-*'; do
  n=0
  for f in $(ls -1t $pattern 2>/dev/null); do n=$((n + 1)); if [ "$n" -gt 2 ]; then rm -rf "$f"; fi; done
done
# A failed database's log files go with it (found in review).
for f in failed-*.db-wal failed-*.db-shm failed-*.db-journal; do if [ -e "$f" ] && [ ! -e "\${f%-*}" ]; then rm -f "$f"; fi; done`;

/** The release files aside (hard links), the new ones renamed over them: never a moment without one. */
function swapFiles(installDir, aside, files, { stamp, localEdits }) {
  const dir = path.join(installDir, aside);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of RELEASE_FILES) {
    const target = path.join(installDir, name);
    const kept = path.join(dir, name);
    if (fs.existsSync(target) && !fs.existsSync(kept)) fs.linkSync(target, kept);
    // Spec: a replaced local edit keeps a copy beside the file.
    if (localEdits.includes(name) && fs.existsSync(target)) fs.copyFileSync(target, `${target}.local-${stamp}`);
    fs.writeFileSync(`${target}.update-new`, files[name], { mode: 0o644 });
    fs.renameSync(`${target}.update-new`, target);
  }
}

/** The old release files back, each renamed over the new one. Safe to run twice. */
function putBackFiles(installDir, aside) {
  const dir = path.join(installDir, aside);
  for (const name of RELEASE_FILES) {
    fs.rmSync(path.join(installDir, `${name}.update-new`), { force: true });
    if (fs.existsSync(path.join(dir, name))) fs.renameSync(path.join(dir, name), path.join(installDir, name));
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/** The deploy check (scripts/check-production-env.mjs) in `appImage`, on the settings in `composeFiles` as they will run. */
function settingsCheck(context, composeFiles, env, appImage) {
  const { install } = context;
  const config = context.run("docker", ["compose", "-p", install.project, "--project-directory", install.installDir, "--env-file", install.envFile,
    ...composeFiles.flatMap((file) => ["-f", file]), "config", "--format", "json"], { capture: true, env });
  if (config.status !== 0) throw new CliError("HC_ENV_CHECK", `the new release's settings do not load: ${lastLine(config.stderr)}`);
  // Found in review: checked here, in the plan, so a refused setting stops the update before anything changes.
  let resolved;
  try { resolved = JSON.parse(config.stdout); } catch { throw new CliError("HC_ENV_CHECK", "docker compose config did not print the settings it resolved."); }
  checkResolvedCaddy(resolved, install.envFile, context.env);
  const dir = path.resolve(install.installDir);
  // Found in review: the LiveKit file Compose mounts (from LIVEKIT_CONFIG or an override) is checked where it
  // is, mounted alone; the release's image gets no network.
  let livekit = null;
  try {
    const bind = (JSON.parse(config.stdout).services?.livekit?.volumes ?? []).find((mount) => mount.type === "bind" && mount.target === "/etc/livekit.yaml");
    if (bind?.source && !path.resolve(dir, bind.source).startsWith(`${dir}/`)) livekit = path.resolve(dir, bind.source);
  } catch { livekit = null; }
  // As root (found in review): the env file is root's own, mode 600; the image is read-only and offline.
  const check = context.run("docker", ["run", "--rm", "-i", "--user", "0:0", "--network", "none", "--read-only", "-v", `${dir}:${dir}:ro`, ...(livekit ? ["-v", `${livekit}:${livekit}:ro`] : []),
    "-v", `${install.envFile}:/run/huddlecafe/env:ro`, "--entrypoint", "node", appImage,
    "scripts/check-production-env.mjs", "--raw-env", "/run/huddlecafe/env"], { capture: true, input: config.stdout });
  if (check.status !== 0) {
    for (const line of String(check.stderr).split("\n").filter(Boolean)) context.out.line(`  ${redact(line, context.secrets ?? [])}`);
    throw new CliError("HC_ENV_CHECK", "the deploy check refused the settings with the new release (above); nothing was changed.");
  }
  try { return JSON.parse(config.stdout); } catch { return {}; }
}

export const update = {
  name: "update",
  mutating: true,
  ownsJournal: true,
  summary: "Update Huddle Cafe to the latest release (or --to <tag>).",
  usage: "huddlecafe update [--to <tag>] [flags]",
  flags: [
    ["--to <vX.Y.Z>", "the release to update to (default: the latest)"],
    ["--yes", "skip the confirmation (unattended)"],
    ["--replace-local-edits", "replace edited release files (a copy is kept)"],
    ["--json", "print one result object on stdout"],
  ],
  async plan(context) {
    const { install, flags, out, prompt } = context;
    const journal = readJournal(install.configDir);
    if (journal) {
      if (journal.op !== "update") throw new CliError("HC_JOURNAL_UNFINISHED", `an earlier ${journal.op} stopped at step ${journal.step}; nothing was changed by this command.`);
      // Spec: an interrupted update is reconciled first (abort-only before the commit). Found in review: it
      // may also be one still running, so what happens is decided, and said, under the lock.
      out.line(`${out.mark.warn} An update to ${journal.to} is recorded as unfinished; once it holds the lock, this one finishes it or puts ${journal.from} back.`);
      return { reconcile: true };
    }
    if (imageEnvironment(install).overridden.length) {
      throw new CliError("HC_UPDATE_OVERRIDE", `install.conf names its own images (${imageEnvironment(install).overridden.join(", ")}), so an update could not change them.`);
    }
    const from = install.version.tag;
    if (!minor(from)) throw new CliError("HC_UPDATE_NOT_RELEASE", `this install runs ${from ?? "no recorded release"}, not a published release.`);
    if (flags.to !== undefined && !minor(flags.to)) throw new CliError("HC_USAGE", "--to takes a release tag, such as v0.2.1.");
    out.line(`Checking ${flags.to ?? "the latest release"}…`);
    const target = await fetchRelease(context, flags.to ?? null);
    const to = target.tag;
    const order = compareTags(to, from);
    if (order === 0) return { noop: true, tag: from };
    if (order === -1) {
      throw new CliError("HC_UPDATE_DOWNGRADE", `${to} is older than this install (${from}); its database may not open it.`,
        { fix: `To go back, restore an archive taken on ${to}: sudo huddlecafe restore <archive>` });
    }
    const span = target.release.upgrade_from ?? [];
    if (minor(from) !== minor(to) && !span.includes(minor(from))) {
      const via = [...span].sort((a, b) => compareTags(`v${b}.0`, `v${a}.0`))[0];
      throw new CliError("HC_UPDATE_SPAN", `${to} updates only from ${span.length ? span.map((v) => `${v}.x`).join(" or ") : "its own minor release"}, not from ${from}.`,
        { fix: via ? `Update to the latest v${via}.x first: sudo huddlecafe update --to v${via}.<latest patch>` : "Read the release notes for the way up." });
    }
    const shim = Number(context.env.HC_SHIM_VERSION ?? 0);
    const needs = target.release.min_shim === null || target.release.min_shim === undefined ? 0 : Number(target.release.min_shim);
    // A min_shim that is not a number is not satisfied by any command (found in review).
    let shimHandoff = null;
    if (!Number.isFinite(needs) || needs > shim) {
      const manual = { fix: `Install the new command first: download ${originOf(context)}/releases/download/${to}/huddlecafe, check it against that release's SHA256SUMS, and install it as /usr/local/bin/huddlecafe.` };
      if (!Number.isFinite(needs) || context.env.HC_SHIM_UPDATED === "1") {
        throw new CliError("HC_UPDATE_SHIM", `${to} needs version ${target.release.min_shim} of the huddlecafe command; this one is ${shim || "older"}.`, manual);
      }
      // Spec: self-update. The release's command, checked against its SHA256SUMS, is handed to the shim, which
      // installs it and runs this update again with it; nothing else changes first.
      const text = await context.hooks.fetchText(`${originOf(context)}/releases/download/${to}/huddlecafe`);
      if (text === null || !target.sums.huddlecafe || sha(text) !== target.sums.huddlecafe) {
        throw new CliError("HC_UPDATE_RELEASE", `the huddlecafe command of ${to} ${text === null ? "could not be downloaded" : "does not match the release's SHA256SUMS"}.`);
      }
      const offered = Number(text.match(/^SHIM_VERSION=(\d+)$/m)?.[1] ?? NaN);
      if (!(offered >= needs)) throw new CliError("HC_UPDATE_SHIM", `${to} needs version ${needs} of the huddlecafe command, and its own is ${Number.isFinite(offered) ? offered : "unreadable"}.`, manual);
      // Found in review: handed over only after every other check passed, and with the operator's yes.
      shimHandoff = { text, offered };
    }
    // Spec: local edits of the release files are refused; the override file, LIVEKIT_CONFIG and Caddy sites are the places for them.
    const sums = await currentSums(context, from);
    const localEdits = TRACKED.filter((name) => {
      const file = path.join(install.installDir, name);
      return !fs.existsSync(file) || sha(fs.readFileSync(file)) !== sums[name];
    });
    if (localEdits.length && !flags["replace-local-edits"]) {
      throw new CliError("HC_UPDATE_LOCAL_EDITS", `${localEdits.join(", ")} ${localEdits.length > 1 ? "differ" : "differs"} from ${from}'s own, and an update replaces ${localEdits.length > 1 ? "them" : "it"}.`,
        { fix: "Move the change to docker-compose.override.yml, your own LIVEKIT_CONFIG or a Caddy site in /data/sites-enabled/, or pass --replace-local-edits (a copy is kept)." });
    }

    out.line("Downloading the release's images…");
    for (const name of ["app", "cli", "livekit", "caddy", "redis"]) {
      const ref = target.release.images[name];
      if (context.run("docker", ["image", "inspect", ref], { capture: true }).status === 0) continue;
      if (context.run("docker", ["pull", "--quiet", ref], { capture: true }).status !== 0) throw new CliError("HC_IMAGE_PULL", `the ${name} image ${ref} could not be downloaded.`);
    }

    // Spec: room for the snapshot in the data volume and twice the data for the pre-update archive.
    const running = new Set(services(context).filter((svc) => svc.state === "running").map((svc) => svc.service));
    // Found in review: measured as the backup measures (what the archive holds, the database's logical size) when the
    // running release can; one from before --measure is sized with du, df and stat as before.
    const measured = inService(context, running, "app", ["node", "scripts/snapshot.mjs", "--measure"], { capture: true });
    let dataKb; let volumeFreeKb; let dbBytes;
    const unreadable = (detail) => new CliError("HC_COMPOSE_FAILED", `the data volume's size could not be read: ${detail}`);
    if (measured.status === 0) {
      let sizes;
      try {
        sizes = JSON.parse(lastLine(measured.stdout));
      } catch {
        throw unreadable("the measurement was not readable");
      }
      [dataKb, volumeFreeKb, dbBytes] = [Math.ceil(sizes.data / 1024), Math.floor(sizes.free / 1024), sizes.db];
      // Found in review: a measurement missing a field is refused, never compared as NaN (which passes every check).
      if (![dataKb, volumeFreeKb, dbBytes].every(Number.isFinite)) throw unreadable("the measurement was incomplete");
    } else if (measured.status === 2) {
      // A release from before --measure answers with a usage error: sized with du, df and stat as before.
      const size = inService(context, running, "app", ["sh", "-c", "du -sk /app/data | cut -f1; df -Pk /app/data | awk 'NR == 2 {print $4}'; stat -c %s /app/data/huddlecafe.db"], { capture: true });
      [dataKb, volumeFreeKb, dbBytes] = String(size.stdout).trim().split("\n").map(Number);
      if (size.status !== 0 || ![dataKb, volumeFreeKb, dbBytes].every(Number.isFinite)) throw unreadable(lastLine(size.stderr));
    } else if (measured.status === 3) {
      throw new CliError("HC_UPDATE_NO_SPACE", "the app's data volume is full, so it could not be measured.",
        { fix: "Free some space (old archives in the backup directory, unused images: docker image prune), then run the update again." });
    } else {
      // Found in review: any other failure (the database unreadable) refuses, as backup does.
      throw unreadable(lastLine(measured.stderr));
    }
    // Found in review: the pre-update archive carries the Caddy sites too, as backup counts them.
    const sitesKb = caddySitesKb(context, running);
    if (sitesKb === null) throw unreadable("the size of the Caddy sites could not be read");
    fs.mkdirSync(install.backupDir, { recursive: true, mode: 0o700 });
    const backupFree = (() => { const s = fs.statfsSync(install.backupDir); return s.bavail * s.bsize; })();
    // The snapshot's copy and the new release's own pre-migration copy (found in review), and the archive; on
    // one filesystem (the same free space seen from both sides, found in review) they add up.
    const shared = Math.abs(volumeFreeKb * 1024 - backupFree) <= Math.max(backupFree, 1) * 0.01;
    // Found in review: the pre-update archive is written by backup's own code, so the same floor (twice the data
    // and a margin) is checked here, before anything stops, rather than only when that archive is packed.
    const archiveBytes = neededBytes((dataKb + sitesKb) * 1024);
    // Found in review: the data volume's floor is also the backup's own (the copy and a margin), whichever is larger.
    const volumeBytes = Math.max(dbBytes * 2.2, dbBytes + 64 * MiB);
    if (shared ? backupFree < volumeBytes + archiveBytes : volumeFreeKb * 1024 < volumeBytes || backupFree < archiveBytes) {
      throw new CliError("HC_UPDATE_NO_SPACE", `an update needs ${Math.ceil(volumeBytes / MiB)} MB free in the data volume and ${Math.ceil(archiveBytes / MiB)} MB in ${install.backupDir}; there are ${Math.floor(volumeFreeKb / 1024)} MB and ${Math.floor(backupFree / MiB)} MB.`,
        { fix: "Free some space (old archives in the backup directory, unused images: docker image prune), then run the update again." });
    }

    // Found in an earlier change (mail settings): the deploy check runs on the new settings before anything stops.
    const staging = fs.mkdtempSync(path.join(install.installDir, ".update-"));
    try {
      for (const name of TRACKED) fs.writeFileSync(path.join(staging, name), target.files[name], { mode: 0o644 });
      const env = imageEnvironment({ conf: install.conf, version: parseKeyValue(renderVersionFile(target.release)) }).env;
      const override = path.join(install.installDir, "docker-compose.override.yml");
      const resolved = settingsCheck(context, [path.join(staging, "docker-compose.production.yml"), ...(fs.existsSync(override) ? [override] : [])], env, target.release.images.app);
      // Found in review: an image set in the override wins over the release's too.
      const pinned = Object.entries({ app: "app", livekit: "livekit", caddy: "caddy", redis: "redis" })
        .filter(([service, name]) => resolved.services?.[service]?.image && resolved.services[service].image !== target.release.images[name]).map(([service]) => service);
      if (pinned.length) throw new CliError("HC_UPDATE_OVERRIDE", `docker-compose.override.yml sets its own image for ${pinned.join(", ")}, so an update could not change ${pinned.length > 1 ? "them" : "it"}.`);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }

    // A new Redis restarts the call server too (docker-compose.production.yml: depends_on, restart).
    const changesCalls = target.release.images.livekit !== install.version.livekit_image
      || target.release.images.redis !== install.version.redis_image
      || !fs.existsSync(path.join(install.installDir, "livekit.production.yaml"))
      || sha(target.files["livekit.production.yaml"]) !== sha(fs.readFileSync(path.join(install.installDir, "livekit.production.yaml")));
    const minutes = Math.max(2, Math.round(deadlineFor(dbBytes) / 60_000 / 2));
    out.line("");
    out.line(`Update Huddle Cafe ${from} → ${to}:`);
    out.line(`  What changed: ${originOf(context)}/releases (every release from ${from} to ${to})`);
    out.line(`  People see an updating page for about ${minutes} minutes; nothing they do is lost.`);
    if (changesCalls) out.line(`  ${out.mark.warn} Live calls drop: the call server restarts.`);
    out.line(`  The data is backed up first, to ${install.backupDir}; a failed update puts ${from} back.`);
    if (localEdits.length) out.line(`  ${out.mark.warn} ${localEdits.join(", ")} will be replaced (a .local-<time> copy is kept).`);
    if (shimHandoff) {
      out.line(`  ${to} needs version ${needs} of the huddlecafe command (this one is ${shim || "older"}): the release's own is installed first,`);
      out.line("  then the update checks again with it and asks before it starts.");
      if (!flags.yes) {
        const answer = await prompt.choose("Install the new huddlecafe command and continue?", ["yes", "no"], { flag: "--yes", fallback: "no" });
        if (answer !== "yes") throw new CliError("HC_USAGE", "stopped before anything was changed.");
      }
      const ops = path.join(install.configDir, "ops");
      fs.mkdirSync(ops, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(ops, `${context.opId}.shim`), shimHandoff.text, { mode: 0o600 });
      // Found in review: the run with the new command checks this same release, not whatever is latest then.
      fs.writeFileSync(path.join(ops, `${context.opId}.shim-tag`), `${to}\n`, { mode: 0o600 });
      return { shimUpdate: true, shim_version: shimHandoff.offered };
    }
    if (!flags.yes) {
      const answer = await prompt.choose("Update now?", ["yes", "no"], { flag: "--yes", fallback: "no" });
      if (answer !== "yes") throw new CliError("HC_USAGE", "stopped before anything was changed.");
    }
    return { from, fromCommit: install.version.commit ?? null, origin: originOf(context), to, release: { tag: target.release.tag, commit: target.release.commit, images: target.release.images, ...(target.release.origin ? { origin: target.release.origin } : {}) }, files: Object.fromEntries(RELEASE_FILES.map((name) => [name, target.files[name]])),
      sums: target.sums, localEdits, dbBytes };
  },
  async execute(context, plan, { now = new Date() } = {}) {
    if (plan.reconcile) return reconcile(context);
    // A huddlecafe command that does not know the handoff ran the plan's execute: nothing is changed.
    if (plan.shimUpdate) {
      fs.rmSync(path.join(context.install.configDir, "ops", `${context.opId}.shim`), { force: true });
      fs.rmSync(path.join(context.install.configDir, "ops", `${context.opId}.shim-tag`), { force: true });
      throw new CliError("HC_UPDATE_SHIM", `this update needs version ${plan.shim_version} of the huddlecafe command, which this one could not install itself.`,
        { fix: "Download the release's huddlecafe asset, check it against its SHA256SUMS and install it as /usr/local/bin/huddlecafe, then run the update again." });
    }
    if (plan.noop) {
      context.out.line(`${context.out.mark.ok} Huddle Cafe ${plan.tag} is the latest release; nothing to update.`);
      return { from: plan.tag, to: plan.tag, updated: false };
    }
    return apply(context, plan, now);
  },
};

/**
 * Caddy's CI-only setting under the lock, on every start this update can make (found in review): the new
 * release's Compose file with today's override and settings, as the candidate and as the release it becomes,
 * and the files on disk as they are, which a rollback starts again.
 */
function checkTargetCaddy(context, before, plan) {
  const unchanged = { code: "HC_ENV_CHECK", unchanged: "nothing was changed" };
  checkCaddyAsResolved(context, before, { env: imageEnvironment(before).env, what: `${plan.from}'s settings, which a rollback starts again`, ...unchanged });
  // Found in review: in the CLI container's own temporary directory, never the install's, so a killed run leaves
  // nothing on the host and no clean-up ever touches an operator's files (Compose resolves paths against the
  // project directory, not the file's).
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "huddlecafe.update-check-"));
  try {
    const composeFile = path.join(staging, "docker-compose.production.yml");
    fs.writeFileSync(composeFile, plan.files["docker-compose.production.yml"], { mode: 0o644 });
    const env = imageEnvironment({ conf: before.conf, version: parseKeyValue(renderVersionFile(plan.release)) }).env;
    for (const candidate of [true, false]) {
      checkCaddyAsResolved(context, before, { composeFile, env: candidate ? { ...env, HUDDLECAFE_CANDIDATE: "1" } : env,
        what: `the new release's settings${candidate ? " as the candidate" : ""}`, ...unchanged });
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function apply(context, plan, now) {
  const { out } = context;
  const before = context.install;
  const { configDir, installDir } = before;
  // The plan ran before the lock: another operation may have stopped part-way since.
  const open = readJournal(configDir);
  if (open) throw new CliError("HC_JOURNAL_UNFINISHED", `an earlier ${open.op} stopped at step ${open.step}; nothing was changed by this command.`);
  for (const name of RELEASE_FILES) {
    if (sha(plan.files[name]) !== plan.sums[name]) throw new CliError("HC_UPDATE_RELEASE", `${name} in the plan does not match the release's SHA256SUMS; nothing was changed.`);
  }
  // Found in review: the plan ran before the lock, against the release running then.
  if (before.version.tag !== plan.from || (plan.fromCommit && before.version.commit !== plan.fromCommit)) {
    throw new CliError("HC_UPDATE_STALE", `the install runs ${before.version.tag ?? "another release"} now, not ${plan.from} as planned; nothing was changed.`);
  }
  // Found in review: and still gets its releases from where the plan downloaded this one (VERSION's origin= may
  // have been corrected while the plan waited for the lock).
  if (plan.origin !== undefined && !sameOrigin(originOf(context), plan.origin)) {
    throw new CliError("HC_UPDATE_STALE", `the install's releases come from ${originOf(context)} now, not ${plan.origin} as planned; nothing was changed.`);
  }
  // Found in review: the plan checked the settings before the lock; .env.production or an override may have
  // changed while this waited, so Caddy's CI-only setting is checked again on what the candidate will start:
  // the new release's Compose file, today's override and settings, and the candidate's environment.
  checkTargetCaddy(context, before, plan);
  clearInterruptedRecreates(context);
  const stamp = stampOf(now);
  const record = { op: "update", from: plan.from, to: plan.to, install_dir: installDir, aside: `pre-update-${stamp}`, stage: `backup-stage-update-${stamp}`, stamp,
    archive: path.join(before.backupDir, `huddlecafe-${stamp}-pre-${plan.from}.tar.gz`), commit_was: before.version.commit ?? null,
    // Found in review: the next run redoes the commit from this, and rolls back into the volume the snapshot is in.
    version_text: renderVersionFile(plan.release), app_volume: volumes(context).app, caddy_volume: volumes(context).caddy };
  let reached = null;
  const step = (name) => { reached = name; recordStep(configDir, { ...record, step: name, reached: name }); };
  const versionText = renderVersionFile(plan.release);
  const after = { ...before, version: parseKeyValue(versionText) };
  step("gate");
  try {
    maintenance(installDir, true);
    out.line("Updating: people see the updating page from now on.");
    step("stop");
    must(compose(context, ["stop", "app"], { capture: true }), "HC_COMPOSE_FAILED", "stopping the app");
    step("snapshot");
    fs.mkdirSync(before.backupDir, { recursive: true, mode: 0o700 });
    await writeArchive(context, { dest: before.backupDir, name: path.basename(record.archive), now, running: new Set(), stage: record.stage, keepStage: true });
    fs.chmodSync(record.archive, 0o600);
    step("files");
    // Which services mount a file that changes (found in review: a single-file mount keeps the old file until recreated).
    const recreate = [["Caddyfile", "caddy"], ["livekit.production.yaml", "livekit"]]
      .filter(([name]) => !fs.existsSync(path.join(installDir, name)) || sha(fs.readFileSync(path.join(installDir, name))) !== sha(plan.files[name])).map(([, service]) => service);
    swapFiles(installDir, record.aside, plan.files, { stamp, localEdits: plan.localEdits ?? [] });
    context.install = after;
    // Found in review: the new settings must mount the volumes the data is in, or the candidate would start empty.
    const mounted = volumes(context);
    if (mounted.app !== record.app_volume || mounted.caddy !== record.caddy_volume) {
      throw new CliError("HC_START_FAILED", `the new release's settings mount ${mounted.app} and ${mounted.caddy}, not the volumes this install keeps its data in (${record.app_volume}, ${record.caddy_volume}).`);
    }
    step("candidate");
    out.line(`Starting ${plan.to} where only this command can reach it…`);
    // Spec: the candidate flag reaches the app through Compose for this start only, never .env.production.
    const candidateEnv = { ...imageEnvironment(after).env, HUDDLECAFE_CANDIDATE: "1" };
    must(compose(context, ["up", "-d", "--remove-orphans"], { capture: true, env: candidateEnv }), "HC_COMPOSE_FAILED", "starting the new release");
    if (recreate.length) must(compose(context, ["up", "-d", "--no-deps", "--force-recreate", ...recreate], { capture: true, env: candidateEnv }), "HC_COMPOSE_FAILED", `restarting ${recreate.join(" and ")} with the new settings`);
    step("validate");
    await validate(context, plan);
  } catch (error) {
    await rollback(context, { ...record, reached }, before, error.message);
  }

  // The commit: from here a failure is reported, never undone (spec).
  step("commit");
  writeVersion(installDir, versionText);
  context.install = readInstall({ env: context.env });
  return finishCommit(context, record, plan);
}

/** VERSION through a temporary file and a rename: never a half-written one (found in review). */
function writeVersion(installDir, text) {
  const file = path.join(installDir, "VERSION");
  fs.writeFileSync(`${file}.update-new`, text, { mode: 0o644 });
  fs.renameSync(`${file}.update-new`, file);
}

/** The new release, checked where only this command can reach it (spec: validate). */
async function validate(context, plan) {
  const { hooks, out, install } = context;
  const env = parseEnvFile(fs.readFileSync(install.envFile, "utf8"));
  out.line("Checking the new release (health, the gate, calls)…");
  await waitHealthy(context, plan.release.commit, deadlineFor(plan.dbBytes ?? 0));
  const detail = compose(context, ["exec", "-T", "app", "node", "scripts/health-detail.mjs"], { capture: true });
  let health = {};
  try { health = JSON.parse(lastLine(detail.stdout)); } catch { health = {}; }
  if (health.status !== "ok") throw new CliError("HC_START_FAILED", `the new release reports ${health.status ?? "no health"}${health.reason ? ` (${health.reason})` : ""}.`);
  const bypass = fs.readFileSync(path.join(install.installDir, "maintenance", "bypass"), "utf8").trim();
  const app = env.APP_DOMAIN;
  // Found in review: Caddy and LiveKit may still be starting (recreated on new files); each check gets a minute.
  const settle = async (probe, passes) => {
    let answer;
    for (let tries = 0; tries < 12; tries++) {
      answer = await probe();
      if (passes(answer)) return answer;
      await hooks.sleep(5000);
    }
    return answer;
  };
  const fromNew = (answer) => {
    const got = String(answer.body?.commit ?? "");
    return Boolean(answer.ok && got && (got.startsWith(plan.release.commit) || plan.release.commit.startsWith(got)));
  };
  const through = await settle(() => hooks.probe(`https://${app}/api/health`, { host: app, cookie: `hc_probe=${bypass}`, env: context.env }), fromNew);
  if (!fromNew(through)) {
    throw new CliError("HC_START_FAILED", `https://${app} did not answer from the new release through Caddy (${through.error ?? `HTTP ${through.status}`}).`);
  }
  const gated = await settle(() => hooks.probe(`https://${app}/api/health`, { host: app, env: context.env }), (answer) => answer.status === 503);
  if (gated.status !== 503) throw new CliError("HC_START_FAILED", `the updating page did not hold people back at https://${app} (${gated.error ?? `HTTP ${gated.status}`}).`);
  const livekit = env.LIVEKIT_DOMAIN;
  const rooms = await settle(() => hooks.probe(`https://${livekit}/twirp/livekit.RoomService/ListRooms`, { host: livekit, env: context.env, post: {}, token: livekitToken(env.LIVEKIT_API_KEY ?? "", env.LIVEKIT_API_SECRET ?? "", hooks.now()) }), (answer) => answer.ok);
  if (!rooms.ok) throw new CliError("HC_START_FAILED", `the call server at https://${livekit} did not answer an authenticated request (${rooms.error ?? `HTTP ${rooms.status}`}).`);
}

/** Restart without the candidate flag, take the page down, tidy up. A failure now is reported, not undone. */
async function finishCommit(context, record, plan = null) {
  const { out, install } = context;
  const vols = volumes(context);
  const env = imageEnvironment(install).env;
  try {
    must(compose(context, ["up", "-d", "--remove-orphans"], { capture: true }), "HC_COMPOSE_FAILED", "restarting the app as the new release");
    await waitHealthy(context, install.version.commit);
  } catch (error) {
    // Found in review: the candidate (no call-access sweep) may still be the one running, so the page stays
    // up and the journal stays open until a normal start is checked; the next update finishes it.
    throw new CliError("HC_UPDATE_AFTER_COMMIT", `${record.to} passed its checks and is now the install, but restarting it normally failed (${error.message}). The updating page stays up.`,
      { fix: `Read sudo huddlecafe logs and fix the cause, then run sudo huddlecafe update again: it finishes the update (it is never undone now). The pre-update archive is ${record.archive}.` });
  }
  maintenance(install.installDir, false);
  fs.rmSync(path.join(install.installDir, record.aside), { recursive: true, force: true });
  keepLastGoodOrWarn(context, install.envFile);
  // Spec: the newest two pre-update archives are kept, apart from the nightly ones.
  const kept = fs.readdirSync(install.backupDir).filter((name) => PRE_UPDATE.test(name)).sort().reverse();
  for (const name of kept.slice(2)) fs.rmSync(path.join(install.backupDir, name), { force: true });
  // Found in review: a failed cleanup keeps the record, so the next update retries it.
  const cleaned = helper(context, { image: env.HUDDLECAFE_APP_IMAGE, volumeName: vols.app, mount: "/app/data", script: CLEAN_DATA, env: { STAGE: record.stage } });
  if (cleaned.status !== 0) {
    context.exitCode = EXIT.partial;
    context.partial = new CliError("HC_UPDATE_CLEANUP", `Running ${record.to}, but the copy of the old data (${record.stage}) could not be removed from the data volume: ${lastLine(cleaned.stderr) || `exit ${cleaned.status}`}.`,
      { fix: "Run sudo huddlecafe update again: it finishes tidying up. Until then other commands that change the install wait for it." });
    out.error(context.partial.code, context.partial.message, context.partial.fix);
    return { from: record.from, to: record.to, updated: true, archive: record.archive, cleanup: "failed" };
  }
  finishJournal(install.configDir);
  out.line(`${out.mark.ok} Running ${record.to}.`);
  out.line(`  The pre-update archive is ${record.archive}.`);
  return { from: record.from, to: record.to, updated: true, archive: record.archive, ...(plan ? {} : { finished: true }) };
}

/**
 * Put the old release back: stop the app, the snapshot back into the data volume (the
 * failed database kept), the old files back, the old images started. Exit 10, or 11.
 */
async function rollback(context, record, before, why, { interrupted = false } = {}) {
  const { out } = context;
  const { installDir, configDir } = before;
  out.line(`${out.mark.fail} ${why} Putting ${record.from} back…`);
  // `reached` stays the last step the update itself reached, through a rollback that stops too.
  recordStep(configDir, { ...record, step: "rollback", reached: record.reached });
  const env = imageEnvironment(before).env;
  try {
    stopApp(context, context.install);
    putBackFiles(installDir, record.aside);
    context.install = before;
    // Found in review: into the volume the snapshot was taken in, never one the new settings name.
    const volume = record.app_volume ?? volumes(context).app;
    // Found in review: a snapshot is put back only once it was whole; before that the data was never touched.
    const data = DATA_STEPS.includes(record.reached);
    must(helper(context, { image: env.HUDDLECAFE_APP_IMAGE, volumeName: volume, mount: "/app/data", script: data ? ROLLBACK_DATA : DROP_STAGE, env: { STAGE: record.stage, STAMP: record.stamp } }),
      "HC_UPDATE_ROLLBACK_FAILED", data ? "putting the data back" : "removing the unfinished snapshot");
    must(compose(context, ["up", "-d", "--force-recreate", "--remove-orphans"], { capture: true }), "HC_UPDATE_ROLLBACK_FAILED", `starting ${record.from}`);
    await waitHealthy(context, record.commit_was);
  } catch (error) {
    throw new CliError("HC_UPDATE_ROLLBACK_FAILED", `the update to ${record.to} failed (${why}) and putting ${record.from} back failed too (${error.message}).`,
      { fix: "Fix the cause (often Docker itself), then run sudo huddlecafe update again: it finishes putting the old release back first." });
  }
  maintenance(installDir, false);
  finishJournal(configDir);
  const taken = fs.existsSync(record.archive) ? fs.statSync(record.archive).mtime : null;
  const ago = taken ? Math.max(0, Math.round((Date.now() - taken.getTime()) / 60_000)) : null;
  const kept = DATA_STEPS.includes(record.reached);
  const what = interrupted ? `The update to ${record.to} stopped part-way (${why}).` : `${record.to} failed its health check (${why}).`;
  if (!kept) {
    throw new CliError("HC_UPDATE_ROLLED_BACK", `${what} Nothing had changed the data yet; you are on ${record.from}.`,
      { fix: "Next: sudo huddlecafe status. The run log has the details." });
  }
  throw new CliError("HC_UPDATE_ROLLED_BACK", `${what} Restored the backup taken at ${taken ? formatTime(taken.toISOString(), Intl.DateTimeFormat().resolvedOptions().timeZone) : "the start"}${ago !== null ? ` (${ago} min ago)` : ""}; you are on ${record.from}. The failed database is kept as failed-${record.stamp}.db in the data volume.`,
    { fix: "Next: sudo huddlecafe status. The run log has the details; the release may need a fix before you try again." });
}

/** An update that stopped part-way: rolled back before its commit, finished after it. */
async function reconcile(context) {
  const { out } = context;
  const journal = readJournal(context.install.configDir);
  if (journal && journal.op !== "update") throw new CliError("HC_JOURNAL_UNFINISHED", `an earlier ${journal.op} stopped at step ${journal.step}; nothing was changed by this command.`);
  if (!journal) {
    out.line(`${out.mark.ok} The update that was running has finished; nothing was left to do. Run sudo huddlecafe update again for a newer release.`);
    return { reconciled: false };
  }
  clearInterruptedRecreates(context);
  out.line(journal.step === "commit" ? `${out.mark.warn} The update to ${journal.to} had committed; this finishes it.`
    : `${out.mark.warn} An update to ${journal.to} stopped at step ${journal.step}; this puts ${journal.from} back.`);
  if (journal.step === "commit") {
    // VERSION may not have been written yet: the journal holds it.
    if (journal.version_text && fs.readFileSync(path.join(journal.install_dir, "VERSION"), "utf8") !== journal.version_text) writeVersion(journal.install_dir, journal.version_text);
    context.install = readInstall({ env: context.env });
    // Found in review: Caddy's CI-only setting checked on what finishing starts, before anything is stopped.
    checkCaddyAsResolved(context, context.install, { env: imageEnvironment(context.install).env, what: `${journal.to}'s settings` });
    return finishCommit(context, journal);
  }
  // VERSION is written only at the commit: the install as read now is the old release.
  const before = readInstall({ env: context.env });
  // Found in review: and on what the rollback starts, the old release's Compose file (still set aside when the
  // files were swapped), before anything is stopped.
  const aside = path.join(before.installDir, journal.aside ?? "", "docker-compose.production.yml");
  checkCaddyAsResolved(context, before, { composeFile: journal.aside && fs.existsSync(aside) ? aside : undefined,
    env: imageEnvironment(before).env, what: `${journal.from}'s settings` });
  await rollback(context, journal, before, `at step ${journal.reached ?? journal.step}`, { interrupted: true });
  return null;
}

