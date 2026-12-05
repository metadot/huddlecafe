// `huddlecafe restore --install <archive>` (spec: restore): a backup archive
// becomes the install of a server that has none. The shim has already run the
// install's host checks and Docker setup, and staged nothing new: the CLI is the
// release the bootstrap staged in /etc/huddlecafe/release/.
//
// Plan (nothing written): the archive is checked exactly as `restore` checks it
// (names, types, checksums, the database, its images against its release, its
// settings), the volumes it would create must not exist yet, the DNS names it
// uses are looked up, and a preview asks.
//
// Execute: the archive's settings are written with this server's CLI image and
// install.conf, the volumes created and filled from the checked tars, everyone
// signed out, the install started and waited for as `install` does. Any failure
// before it answers removes everything this command set up, volumes included
// (they did not exist before), and exits 10. VERSION is written last, so an
// interrupted attempt never looks installed; a rerun removes it first.
import fs from "node:fs";
import path from "node:path";
import { CliError, EXIT } from "./codes.mjs";
import { compose, linkText, mintLoginLink } from "./commands.mjs";
import { applyEnvUpdates, keepLastGoodOrWarn } from "./env-file.mjs";
import { checkPublicIp, classifyRecord, installConfUpdates, withoutVersionKeys } from "./install-checks.mjs";
import { envCheck, existingStack, lookupHosts, readiness, readStagedRelease, volumeGuard, waitForDns } from "./install.mjs";
import { finishJournal, readJournal, recordStep } from "./journal.mjs";
import { writeSecret } from "./ops.mjs";
import {
  archiveImageEnv, askTrust, checkOverride, compareTags, CONFIG_FILES, formatTime, helper, livekitDestination, must, pullImages, signOut, unpack, untrustedFiles,
  volumeNamesOf, volumes,
} from "./restore.mjs";
import { secretValues } from "./runlog.mjs";
import { imageEnvironment, parseKeyValue, VERSION_KEYS, wholeVersion, writeVersion } from "./state.mjs";
import { parseEnvFile } from "../check-production-env.mjs";
import { releaseOrigin } from "./test-harness.mjs";


/** Fill a new, empty data volume from the checked data.tar (stdin). */
export const FILL_DATA = `set -eu
cd /app/data
tar -xf -`;

/** Fill a new Caddy volume with the checked sites (stdin). */
export const FILL_SITES = `set -eu
tar -xf - -C /data`;

/** The names in `names` Docker already has. */
function existingVolumes(context, names) {
  const list = context.run("docker", ["volume", "ls", "--format", "{{.Name}}"], { capture: true });
  if (list.status !== 0) throw new CliError("HC_COMPOSE_FAILED", `docker volume ls failed (exit ${list.status}).`);
  const have = new Set(String(list.stdout).split("\n").map((line) => line.trim()).filter(Boolean));
  return names.filter((name) => have.has(name));
}

function refuseVolumes(names) {
  if (!names.length) return;
  throw new CliError("HC_RESTORE_VOLUMES", `the Docker volume${names.length > 1 ? "s" : ""} ${names.join(", ")} already exist${names.length > 1 ? "" : "s"} on this server.`,
    { fix: `A restore onto a new server creates them. Look inside first (docker run --rm -v ${names[0]}:/v alpine ls -la /v), and remove them (docker volume rm ${names.join(" ")}) only if nothing there is needed.` });
}

/** The install as state.mjs reads it once written, before VERSION is (it is written last). */
function installState(context, plan, versionText) {
  const { configDir } = context.install;
  const conf = parseKeyValue(fs.readFileSync(path.join(configDir, "install.conf"), "utf8"));
  return { configDir, installDir: plan.installDir, conf, version: parseKeyValue(versionText), project: "huddlecafe",
    backupDir: conf.BACKUP_DIR || path.join(plan.installDir, "backups"), envFile: path.join(plan.installDir, ".env.production") };
}

/**
 * Remove what an attempt set up: the stack and its volumes (which did not exist
 * before), the files it wrote, install.conf as it was. Kept, with the journal,
 * when Docker cannot remove them, so a rerun can.
 */
function removeAttempt(context, record, why) {
  const { configDir } = context.install;
  const dir = record.install_dir;
  context.log?.write(`remove restore --install attempt: ${why}`);
  const again = { exit: EXIT.recoveryFailed, fix: "Start Docker if it stopped, then run sudo huddlecafe restore --install <archive> again: it removes this attempt first." };
  // Found in review: the containers go by the settings on disk (or their Compose labels when those do not
  // load); the volumes go by name, only those this attempt created, never whatever the settings declare.
  let down = { status: 1 };
  if (fs.existsSync(path.join(dir, "docker-compose.production.yml")) && fs.existsSync(path.join(dir, ".env.production"))) {
    const files = ["-f", path.join(dir, "docker-compose.production.yml"), ...(fs.existsSync(path.join(dir, "docker-compose.override.yml")) ? ["-f", path.join(dir, "docker-compose.override.yml")] : [])];
    down = context.run("docker", ["compose", "-p", "huddlecafe", "--project-directory", dir, "--env-file", path.join(dir, ".env.production"), ...files, "down"], { capture: true });
  }
  if (down.status !== 0) {
    const ids = context.run("docker", ["ps", "-a", "-q", "--filter", "label=com.docker.compose.project=huddlecafe"], { capture: true });
    const list = String(ids.stdout ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
    if (ids.status !== 0 || (list.length && context.run("docker", ["rm", "-f", ...list], { capture: true }).status !== 0)) {
      throw new CliError("HC_RESTORE_ROLLBACK_FAILED", `the containers the restore set up could not be removed after ${why}`, again);
    }
  }
  // Found in review: a failed listing here leaves the attempt half removed, which is exit 11, not 1.
  let left;
  try {
    left = existingVolumes(context, record.volumes ?? []);
  } catch (error) {
    throw new CliError("HC_RESTORE_ROLLBACK_FAILED", `the volumes the restore set up could not be listed after ${why}: ${error.message}`, again);
  }
  if (left.length && context.run("docker", ["volume", "rm", ...left], { capture: true }).status !== 0) {
    throw new CliError("HC_RESTORE_ROLLBACK_FAILED", `the volumes ${left.join(", ")} could not be removed after ${why}`, again);
  }
  for (const name of CONFIG_FILES) {
    fs.rmSync(path.join(dir, name), { force: true });
    fs.rmSync(path.join(dir, `${name}.restore-new`), { force: true });
  }
  if (record.livekit) fs.rmSync(record.livekit, { force: true });
  const confFile = path.join(configDir, "install.conf");
  if (record.conf_before === null) fs.rmSync(confFile, { force: true });
  else if (typeof record.conf_before === "string") fs.writeFileSync(confFile, record.conf_before, { mode: 0o600 });
  if (record.staging) fs.rmSync(record.staging, { recursive: true, force: true });
  finishJournal(configDir);
}

/** The archive's settings and this server's install.conf; VERSION is returned, written last. */
function writeFresh(context, plan, content) {
  const { configDir } = context.install;
  const dir = plan.installDir;
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  for (const sub of ["maintenance", "logs", "backups"]) fs.mkdirSync(path.join(dir, sub), { recursive: true, mode: sub === "maintenance" ? 0o755 : 0o700 });
  for (const name of CONFIG_FILES) {
    const source = path.join(content, "config", name);
    if (name === "VERSION" || !fs.existsSync(source)) continue;
    const mode = name === ".env.production" ? 0o600 : 0o644;
    fs.copyFileSync(source, path.join(dir, name));
    fs.chmodSync(path.join(dir, name), mode);
  }
  // Found in review: an archive without livekit.production.yaml (it ran with LIVEKIT_CONFIG) gets the release's,
  // checked against its SHA256SUMS, so LiveKit has a config when LIVEKIT_CONFIG is dropped.
  if (!fs.existsSync(path.join(content, "config", "livekit.production.yaml"))) {
    fs.copyFileSync(path.join(configDir, "release", "livekit.production.yaml"), path.join(dir, "livekit.production.yaml"));
    fs.chmodSync(path.join(dir, "livekit.production.yaml"), 0o644);
  }
  // An external LIVEKIT_CONFIG moves into the install (or is dropped when the archive lacks it).
  if (Object.keys(plan.envUpdates ?? {}).length) {
    const envFile = path.join(dir, ".env.production");
    fs.writeFileSync(envFile, applyEnvUpdates(fs.readFileSync(envFile, "utf8"), plan.envUpdates), { mode: 0o600 });
  }
  if (plan.livekitTarget) {
    fs.mkdirSync(path.dirname(plan.livekitTarget), { recursive: true });
    fs.copyFileSync(path.join(content, "config", "livekit-config.yaml"), plan.livekitTarget);
    fs.chmodSync(plan.livekitTarget, 0o644);
  }
  // The CLI image (it gets the Docker socket) is this server's own, never the archive's; --image
  // replaces the app image of a source build.
  // Found in review: nor where its releases come from (the origin= line): this server's installer's, never the
  // archive's, which could otherwise send the next update's host command and images to another repository.
  let version = withoutVersionKeys(fs.readFileSync(path.join(content, "config", "VERSION"), "utf8"), ["cli_image", "origin"]);
  version = `${version}cli_image=${plan.release.images.cli}\n`;
  if (plan.release.origin) version = `${version}origin=${plan.release.origin}\n`;
  if (plan.image) version = `${withoutVersionKeys(version, ["app_image"])}app_image=${plan.image}\n`;
  const confFile = path.join(configDir, "install.conf");
  const before = fs.existsSync(confFile) ? fs.readFileSync(confFile, "utf8") : "";
  fs.writeFileSync(confFile, applyEnvUpdates(before, installConfUpdates({ installDir: dir, publicIp: plan.publicIp }, before)), { mode: 0o600 });
  return version;
}

export async function planFresh(context) {
  const { install: target, flags, positional, prompt, out } = context;
  if (flags.undo !== undefined) throw new CliError("HC_USAGE", "--install restores onto a new server; --undo puts back an install's own restore. Use one.");
  const release = readStagedRelease(target.configDir);
  const journal = readJournal(target.configDir);
  if (journal && !(journal.op === "restore-install" && journal.install_dir === target.installDir)) {
    throw new CliError("HC_JOURNAL_UNFINISHED", `an earlier ${journal.op}${journal.install_dir ? ` into ${journal.install_dir}` : ""} stopped at step ${journal.step}; nothing was changed by this command.`);
  }
  // Found in review: an attempt that wrote VERSION had finished; only its record was left open. Closing it is
  // all there is to do (removing it would delete a finished, maybe live, install).
  // Whole, as install counts it: VERSION is written last, so a whole one means the restore had finished (found in review).
  if (journal?.step === "finish" && wholeVersion(target.installDir)) {
    out.line("The earlier restore onto this server had finished; only its record was left open. This closes it and changes nothing else.");
    return { fresh: true, finishOnly: true, installDir: target.installDir, journalSeen: JSON.stringify(journal) };
  }
  // Found in review: VERSION there but cut short (an older release wrote it in place) beside the record: most likely a
  // finished restore. Refused here, never removed (and never planned only to be refused under the lock every time).
  if (journal && fs.existsSync(path.join(target.installDir, "VERSION"))) {
    throw new CliError("HC_JOURNAL_UNFINISHED", `${target.installDir}/VERSION is there but incomplete, beside an open restore record; nothing was changed.`,
      { fix: "Check sudo huddlecafe status. If the app answers, the restore had finished: keep it and ask for help with the run log. If it does not, remove VERSION and run the same command again: it removes that attempt." });
  }
  // Found in review: an attempt that had started may have served users since (a restart brings it back); removing
  // it is never unattended.
  if (["start", "finish"].includes(journal?.step) && flags.yes) {
    throw new CliError("HC_JOURNAL_UNFINISHED", `an earlier restore onto this server had started the install (step ${journal.step}); it may hold data written since, and removing it deletes that.`,
      { fix: "Copy out anything you need from it, then run the same command again without --yes and confirm." });
  }
  if (journal) out.line(`${out.mark.warn} An earlier restore onto this server stopped at step ${journal.step}; this one removes it first.`);
  existingStack(context, journal);
  const archive = positional[0];
  if (!archive || !path.isAbsolute(archive)) throw new CliError("HC_USAGE", "restore --install takes the archive's path: huddlecafe restore --install /root/huddlecafe-<time>.tar.gz");
  if (!fs.existsSync(archive) || !fs.statSync(archive).isFile()) throw new CliError("HC_USAGE", `${archive} is not a file this command can read.`);
  if (flags.image !== undefined && !/^[a-z0-9][^\s]*$/.test(flags.image)) throw new CliError("HC_USAGE", "--image takes an image reference.");
  const publicIp = checkPublicIp(flags["public-ip"] ?? await prompt.text("This server's public IPv4 address", { flag: "--public-ip", check: checkPublicIp }));
  out.line(`Restoring onto this server, in ${target.installDir}.`);

  // The release's app image checks the archive's database (the CLI has no SQLite).
  if (context.run("docker", ["image", "inspect", release.images.app], { capture: true }).status !== 0
    && context.run("docker", ["pull", "--quiet", release.images.app], { capture: true }).status !== 0) {
    throw new CliError("HC_IMAGE_PULL", `the app image ${release.images.app} could not be downloaded.`);
  }
  fs.mkdirSync(target.installDir, { recursive: true, mode: 0o755 });
  for (const name of fs.readdirSync(target.installDir)) {
    const dir = path.join(target.installDir, name);
    if (/^\.restore-/.test(name) && Date.now() - fs.statSync(dir).mtimeMs > 86_400_000) fs.rmSync(dir, { recursive: true, force: true });
  }
  const staging = path.join(target.installDir, `.restore-${context.opId}`);
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    out.line("Checking the archive (every file against its checksum, the database with SQLite)…");
    const { manifest, version, hasSites, siteFiles } = await unpack(context, archive, staging, release.images.app);
    const content = path.join(staging, "content");
    // Found in review: the archive's secrets are masked from here on, before any check could echo one.
    const archivedEnv = parseEnvFile(fs.readFileSync(path.join(content, "config", ".env.production"), "utf8"));
    context.secrets.push(...secretValues(archivedEnv));
    // Found in review: the restore writes this VERSION (with this server's CLI image), and only a whole one lets a
    // stopped restore be finished; an archive whose VERSION lacks a key could never be closed.
    const lacking = VERSION_KEYS.filter((key) => key !== "cli_image" && !(key === "app_image" && flags.image) && !version[key]);
    if (lacking.length) throw new CliError("HC_RESTORE_ARCHIVE", `the archive's VERSION has no ${lacking.join(", ")}; nothing was changed.`);
    if (compareTags(version.tag, release.tag) === 1) {
      throw new CliError("HC_RESTORE_NEWER", `the archive comes from Huddle Cafe ${version.tag}, newer than this installer (${release.tag}).`,
        { fix: `Use the installer of ${version.tag}: curl -fsSL ${releaseOrigin(context.env, release.origin)}/releases/download/${version.tag}/install.sh | sudo bash -s -- restore ${archive}` });
    }
    const imageEnv = archiveImageEnv(target, version, { cli: release.images.cli, app: flags.image });
    const checked = checkOverride(context, content, { env: imageEnv });
    const { volumeNames } = checked;
    let { outside } = checked;
    // An earlier attempt's own volumes go with it; any other is refused, never overwritten.
    refuseVolumes(existingVolumes(context, volumeNames).filter((name) => !(journal?.volumes ?? []).includes(name)));
    // Found in review: the earlier attempt's own volume holds a database too; it is not another install.
    volumeGuard(context, release, journal?.volumes ?? []);
    const untrusted = await untrustedFiles(context, content, version, release.origin);
    const hasLivekit = fs.existsSync(path.join(content, "config", "livekit-config.yaml"));
    const livekitValue = archivedEnv.LIVEKIT_CONFIG;
    let livekitTarget = hasLivekit ? livekitDestination(target.installDir, livekitValue) : null;
    const envUpdates = {};
    let livekitNote = null;
    // Found in review: a LIVEKIT_CONFIG outside the install is not on this server; it moves into the install
    // (the archive holds its content), or is dropped when the archive does not hold it.
    if (livekitValue && !livekitTarget) {
      if (hasLivekit) {
        livekitTarget = path.join(target.installDir, "livekit-config.yaml");
        envUpdates.LIVEKIT_CONFIG = livekitTarget;
        livekitNote = `The archive's LIVEKIT_CONFIG (${livekitValue}) is restored as ${livekitTarget}, and .env.production points there.`;
      } else {
        envUpdates.LIVEKIT_CONFIG = null;
        livekitNote = `${out.mark.warn} The archive's LIVEKIT_CONFIG (${livekitValue}) is not in the archive: LiveKit starts with the release's config. Copy your file into ${target.installDir} and set LIVEKIT_CONFIG once restored.`;
      }
      // Only LiveKit's own mount of it (found in review: another service binding the same path is still asked about).
      outside = outside.filter((mount) => mount !== `livekit mounts ${livekitValue}`);
    }
    for (const mount of outside) untrusted.files.push(`a host path outside the install (${mount})`);
    if (livekitTarget && fs.existsSync(livekitTarget) && livekitTarget !== journal?.livekit) {
      throw new CliError("HC_ALREADY_INSTALLED", `${livekitTarget} already exists; a restore onto a new server never writes over a file it did not create.`,
        { fix: `Move it away, or restore with --dir into an empty directory.` });
    }
    await askTrust(context, { content, untrusted, siteFiles, livekitTarget, livekitValue, tag: version.tag });
    out.line("Getting the archive's images…");
    pullImages(context, version, flags.image);

    const appDomain = archivedEnv.APP_DOMAIN;
    const livekitDomain = archivedEnv.LIVEKIT_DOMAIN;
    if (!appDomain || !livekitDomain) throw new CliError("HC_RESTORE_ARCHIVE", "the archive's .env.production names no APP_DOMAIN or LIVEKIT_DOMAIN.");
    out.line("");
    out.line("In your provider's control panel (now, or once this server is ready to take over):");
    out.line(`  DNS       A  ${appDomain}  ->  ${publicIp}`);
    out.line(`            A  ${livekitDomain}  ->  ${publicIp}`);
    out.line("  Firewall  allow 80/tcp, 443/tcp, 443/udp, 7881/tcp and 7882/udp to this server");
    const wait = flags["dns-wait"] ?? "0";
    if (!/^\d+$/.test(String(wait)) || Number(wait) > 120) throw new CliError("HC_USAGE", "--dns-wait takes a number of minutes from 0 to 120.");
    // A move usually points DNS here after the restore: not pointing here yet is a warning, not a refusal.
    let dnsReady = true;
    try {
      await waitForDns(context, { hosts: [appDomain, livekitDomain], publicIp, waitMinutes: Number(wait) });
    } catch (error) {
      if (error.code !== "HC_DNS_NOT_READY") throw error;
      dnsReady = false;
    }

    const source = manifest.source ?? {};
    const lines = [
      "",
      `Restore ${path.basename(archive)}, made ${formatTime(manifest.created_at, manifest.timezone)}, onto this server:`,
      `  from    ${source.app_domain ?? "?"} (project ${source.project ?? "?"}, ${source.install_dir ?? "?"})`,
      `  onto    this server, ${target.installDir} (project huddlecafe), answering at ${appDomain}`,
      `  version Huddle Cafe ${version.tag ?? "?"} (this installer is ${release.tag})`,
    ];
    if (source.install_dir && source.install_dir !== target.installDir) lines.push(`  The archive's install directory ${source.install_dir} maps to ${target.installDir}.`);
    if (livekitNote) lines.push(`  ${livekitNote}`);
    if (["start", "finish"].includes(journal?.step)) {
      lines.push(`  ${out.mark.warn} The earlier attempt had started the install: removing it deletes anything written to it since.`);
    }
    if (!dnsReady) lines.push(`  ${out.mark.warn} ${appDomain} and ${livekitDomain} do not point here yet: the install waits for them (exit 7) until they do.`);
    lines.push(
      "Everyone is signed out, unused sign-in links stop working and queued sign-in mail is dropped.",
      "Mail goes out with the archive's settings; they are not tested here.",
      "Stop the old server once DNS points here, or both send mail and reminders.",
    );
    for (const line of lines) out.line(line);
    if (!flags.yes) {
      const answer = await prompt.choose("Go ahead?", ["yes", "no"], { flag: "--yes", fallback: "no" });
      if (answer !== "yes") throw new CliError("HC_USAGE", "stopped before anything was changed.");
    }
    const confFile = path.join(target.configDir, "install.conf");
    return { fresh: true, archive, staging, installDir: target.installDir, journalStep: journal?.step ?? null, journalStaging: journal?.staging ?? null, release: { tag: release.tag, commit: release.commit, images: release.images, ...(release.origin !== undefined ? { origin: release.origin } : {}) },
      tag: version.tag ?? null, commit: version.commit ?? null, created_at: manifest.created_at, timezone: manifest.timezone ?? null, image: flags.image ?? null,
      hasSites, livekitTarget, envUpdates, volumeNames, outside, publicIp, appDomain, livekitDomain, interactive: prompt.isTTY,
      confBefore: journal && "conf_before" in journal ? journal.conf_before : fs.existsSync(confFile) ? fs.readFileSync(confFile, "utf8") : null };
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

export async function applyFresh(context, plan) {
  const { out } = context;
  const { configDir } = context.install;
  const dir = plan.installDir;
  if (plan.finishOnly) {
    // Found in review: under the lock, still the record and the whole VERSION the plan saw, or nothing is reported done.
    const open = readJournal(configDir);
    if ((open ? JSON.stringify(open) : null) !== plan.journalSeen || !wholeVersion(dir)) {
      throw new CliError("HC_PLAN_STALE", `the earlier restore's record changed since the plan (${open ? `now ${open.op} at step ${open.step}` : "it is closed"}); nothing was changed.`);
    }
    // Found in review: the stopped attempt's unpacked archive (its database and settings) goes with its record.
    if (typeof open.staging === "string" && path.dirname(open.staging) === dir && /^\.restore-/.test(path.basename(open.staging))) fs.rmSync(open.staging, { recursive: true, force: true });
    finishJournal(configDir);
    out.line(`${out.mark.ok} The restore onto this server is complete: sudo huddlecafe status shows it.`);
    return { state: "finished" };
  }
  // The CLI image written into VERSION is the staged release's: it must still be the plan's.
  const staged = readStagedRelease(configDir);
  // Found in review: the images and origin too, so another repository's release of the same tag is refused.
  const same = (release) => JSON.stringify([release.tag, release.commit, release.images, release.origin ?? null]);
  if (same(staged) !== same(plan.release)) {
    fs.rmSync(plan.staging, { recursive: true, force: true });
    throw new CliError("HC_NO_RELEASE", `the staged release changed since the plan (${staged.tag}, planned ${plan.release.tag}); nothing was changed.`);
  }
  // Found in review (restore): the plan ran before the lock. An earlier attempt here is removed first.
  const journal = readJournal(configDir);
  if (journal && !(journal.op === "restore-install" && journal.install_dir === dir)) {
    throw new CliError("HC_JOURNAL_UNFINISHED", `an earlier ${journal.op} stopped at step ${journal.step}; nothing was changed by this command.`);
  }
  // Found in review: the plan's guard on a started attempt, again under the lock. An attempt that moved on since the
  // plan (or finished: VERSION) is not the one the operator was asked about, so it is never removed on that answer.
  // Its staging directory names the operation, so another attempt stopped at the same step is not taken for it.
  if (journal && (journal.step !== plan.journalStep || (journal.staging ?? null) !== plan.journalStaging || fs.existsSync(path.join(dir, "VERSION")))) {
    fs.rmSync(plan.staging, { recursive: true, force: true });
    throw new CliError("HC_PLAN_STALE", `the earlier restore onto this server changed since the plan (now at step ${journal.step}, planned ${plan.journalStep ?? "none"}${(journal.staging ?? null) !== plan.journalStaging ? ", another attempt" : ""}); nothing was changed.`);
  }
  if (journal) removeAttempt(context, journal, "an earlier restore onto this server stopped part-way");
  existingStack(context, null);
  refuseVolumes(existingVolumes(context, plan.volumeNames));
  const content = path.join(plan.staging, "content");
  context.secrets.push(...secretValues(parseEnvFile(fs.readFileSync(path.join(content, "config", ".env.production"), "utf8"))));
  const record = { op: "restore-install", install_dir: dir, conf_before: plan.confBefore, livekit: plan.livekitTarget, volumes: plan.volumeNames, staging: plan.staging };
  const step = (name) => recordStep(configDir, { ...record, step: name });
  let versionText;
  try {
    step("write");
    versionText = writeFresh(context, plan, content);
    context.install = installState(context, plan, versionText);
    const appImage = imageEnvironment(context.install).env.HUDDLECAFE_APP_IMAGE;
    out.line("Checking the settings…");
    // Found in review: the settings on disk, resolved as they will run, must use the volumes the plan checked.
    const resolved = compose(context, ["config", "--format", "json"], { capture: true });
    let parsed = null;
    try { parsed = resolved.status === 0 ? JSON.parse(resolved.stdout) : null; } catch { parsed = null; }
    const names = parsed ? volumeNamesOf(parsed, "huddlecafe") : null;
    if (!names || names.join(" ") !== [...plan.volumeNames].sort().join(" ")) {
      throw new CliError("HC_RESTORE_OVERRIDE", `the restored settings resolve to other volumes (${names?.join(", ") ?? "none"}) than were checked (${plan.volumeNames.join(", ")}).`);
    }
    // And no host path outside the install that was not asked about (the .env.production rewrite included).
    const unasked = [];
    for (const [name, service] of Object.entries(parsed.services ?? {})) {
      for (const mount of service.volumes ?? []) {
        const bind = `${name} mounts ${mount.source}`;
        if (mount.type === "bind" && !path.resolve(dir, mount.source ?? "").startsWith(`${dir}/`) && !(plan.outside ?? []).includes(bind)) unasked.push(bind);
      }
    }
    for (const kind of ["secrets", "configs"]) {
      for (const [name, definition] of Object.entries(parsed[kind] ?? {})) {
        if (definition?.file && !path.resolve(dir, definition.file).startsWith(`${dir}/`)) unasked.push(`${kind} ${name}: ${definition.file}`);
      }
    }
    if (unasked.length) throw new CliError("HC_RESTORE_OVERRIDE", `the restored settings mount host paths outside the install that were not checked (${unasked.join("; ")}).`);
    envCheck(context, { images: { app: appImage } });
    step("volumes");
    out.line("Putting the archive's data in place…");
    must(compose(context, ["up", "--no-start"], { capture: true }), "HC_COMPOSE_FAILED", "creating the containers and volumes");
    const vols = volumes(context);
    must(helper(context, { image: appImage, volumeName: vols.app, mount: "/app/data", script: FILL_DATA, stdinFile: path.join(plan.staging, "data.tar") }),
      "HC_RESTORE_FAILED", "putting the data in place");
    if (plan.hasSites) {
      must(helper(context, { image: imageEnvironment(context.install).env.HUDDLECAFE_CADDY_IMAGE, volumeName: vols.caddy, mount: "/data", script: FILL_SITES,
        stdinFile: path.join(plan.staging, "caddy-sites.tar") }), "HC_RESTORE_FAILED", "putting the Caddy sites in place");
    }
    step("sign-out");
    signOut(context, appImage, vols);
    step("start");
    out.line(`Starting Huddle Cafe ${plan.tag ?? ""}…`);
    must(compose(context, ["up", "-d"], { capture: true }), "HC_COMPOSE_FAILED", "starting the restored install");
  } catch (error) {
    removeAttempt(context, record, error.message);
    throw new CliError("HC_RESTORE_ROLLED_BACK", `the restore failed (${error.message}); everything it set up was removed.`,
      { fix: "Read the reason above and the run log, fix it, then run the same command again." });
  }
  const commit = plan.image || imageEnvironment(context.install).overridden.includes("HUDDLECAFE_APP_IMAGE") ? null : plan.commit;
  let ready = await readiness(context, { appDomain: plan.appDomain, commit });
  // Found in review: readiness reaches the app only; calls go to the LiveKit name, which may still point at the
  // old server. Done means both names point here; until then the install waits for them (exit 7).
  if (ready.state === "ready" && plan.livekitDomain) {
    const hosts = [plan.appDomain, plan.livekitDomain];
    const { results } = await lookupHosts(hosts, context.hooks.lookup);
    const elsewhere = hosts.filter((host) => classifyRecord(results[host], plan.publicIp).state !== "ok");
    // Found in review: AAAA records no resolver answered for are said, as install says them.
    for (const host of hosts.filter((name) => results[name].aaaaUnchecked)) context.out.line(`${context.out.mark.warn} ${host}: its AAAA records could not be checked (no resolver answered for them); remove any that do not point here.`);
    if (elsewhere.length) ready = { state: "awaiting", reason: `${elsewhere.join(" and ")} ${elsewhere.length > 1 ? "do" : "does"} not point here yet` };
  }
  if (ready.state === "failed") {
    const logs = compose(context, ["logs", "--no-color", "--tail", "40", "app"], { capture: true });
    for (const line of String(logs.stdout).split("\n").filter(Boolean)) context.log?.write(`app: ${line}`);
    removeAttempt(context, record, ready.reason);
    throw new CliError("HC_RESTORE_ROLLED_BACK", `the restored install did not start (${ready.reason}); everything it set up was removed.`,
      { fix: `Read the app's log lines in the run log${context.log?.path ? ` (${context.log.path})` : ""}, fix the cause, then run the same command again.` });
  }
  // Found in review: a stop between these two leaves VERSION and the journal; the rerun closes the record.
  step("finish");
  // Found in review: whole or not at all, as install writes it.
  writeVersion(dir, versionText);
  keepLastGoodOrWarn(context, path.join(dir, ".env.production"));
  finishJournal(configDir);
  fs.rmSync(plan.staging, { recursive: true, force: true });
  const app = `https://${plan.appDomain}`;
  if (ready.state === "degraded") {
    throw new CliError("HC_START_FAILED", `Huddle Cafe ${plan.tag} is restored and running at ${app}, but reports degraded.`,
      { fix: "Sign in with sudo huddlecafe login-link, check the Instance settings page (/admin), then sudo huddlecafe status." });
  }
  out.line("");
  if (ready.state === "ready") {
    out.line(`${out.mark.ok} Restored: Huddle Cafe ${plan.tag} as of ${formatTime(plan.created_at, plan.timezone)} is running at ${app}`);
    // The restore is done either way (found in review): a link that cannot be made is not a failure.
    let link = null;
    if (plan.interactive) {
      try { link = mintLoginLink(context, null); } catch (error) { context.log?.write(`login link: ${error.message}`); }
    }
    if (link) {
      writeSecret(configDir, context.opId, linkText(link));
      out.line(`  Sign in with the link below (valid until ${link.expires_at.slice(11, 16)} UTC, once). Lost it? sudo huddlecafe login-link`);
    } else {
      out.line("  Sign in: sudo huddlecafe login-link");
    }
    out.line("  Everyone else signs in again by email.");
  } else {
    context.exitCode = EXIT.awaiting;
    out.line(`${out.mark.warn} Restored, waiting for DNS or the certificate for ${app} (${ready.reason})`);
    out.line("  Point the DNS records here; once sudo huddlecafe status shows DNS ok and a certificate, run: sudo huddlecafe login-link");
  }
  out.line("  Firewall: allow 80/tcp, 443/tcp, 443/udp, 7881/tcp and 7882/udp in your provider's control panel.");
  out.line("  Stop the old server once DNS points here, or both send mail and reminders.");
  out.line("  Commands: sudo huddlecafe status, sudo huddlecafe backup, sudo huddlecafe login-link");
  return { state: ready.state, tag: plan.tag, app, archive: plan.archive };
}
