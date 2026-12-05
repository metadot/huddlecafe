// `huddlecafe restore <archive>` and `huddlecafe restore --undo <id>` (spec:
// restore), onto an install that runs. `restore --install` (a server with no
// install) is restore-install.mjs, with the checks here.
//
// Plan (nothing stopped, nothing replaced): the archive is unpacked into a
// private staging directory, refusing any name outside it, links and devices;
// every file is checked against the manifest's checksums, the database with
// integrity_check, the archive's images are pulled by digest, its Compose,
// Caddy and LiveKit files are checked against the release's own, an override
// against an allowlist. Then a preview, and a confirmation.
//
// Execute: the updating page goes up, the app stops, and the current data,
// Caddy sites and config move aside into pre-restore-<time> (in the data
// volume, the Caddy volume and the install directory); the archive's take
// their place; every session, unused sign-in link and queued sign-in mail is
// dropped; the archive's release starts. Any failure puts everything back and
// starts the install as it was (exit 10). `--undo pre-restore-<time>` puts the
// replaced state back and discards what came after.
//
// Each move is recorded by marker files, so an interrupted swap is always put
// back the right way: originals are never deleted until all of them are aside.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CliError, EXIT } from "./codes.mjs";
import { compose, clearInterruptedRecreates } from "./commands.mjs";
import { withoutVersionKeys } from "./install-checks.mjs";
import { keepLastGoodOrWarn } from "./env-file.mjs";
import { finishJournal, readJournal, recordStep } from "./journal.mjs";
import { imageEnvironment, parseKeyValue, readInstall } from "./state.mjs";
import { secretValues } from "./runlog.mjs";
import { sha256File } from "./sha256.mjs";
import { extractEntry, gunzipLimited, listTar, writeCanonical } from "./tar.mjs";
import { parseEnvFile } from "../check-production-env.mjs";
import { applyFresh, planFresh } from "./restore-install.mjs";
import { checkResolvedCaddy, RELEASE_ORIGIN, releaseIdentity, releaseOrigin, sameOrigin } from "./test-harness.mjs";

/** Config files a restore puts back; install.conf stays this server's own. */
export const CONFIG_FILES = [".env.production", "VERSION", "release.json", "docker-compose.production.yml", "docker-compose.override.yml", "Caddyfile", "livekit.production.yaml"];
/** Files a release ships, compared with that release's SHA256SUMS. */
const RELEASE_FILES = ["docker-compose.production.yml", "Caddyfile", "livekit.production.yaml"];
const REQUIRED = ["manifest.json", "data.tar", "config/.env.production", "config/VERSION", "config/docker-compose.production.yml", "config/Caddyfile"];
const OUTER = /^(manifest\.json|data\.tar|caddy-sites\.tar|config|config\/(\.env\.production|VERSION|release\.json|install\.conf|docker-compose\.production\.yml|docker-compose\.override\.yml|Caddyfile|livekit\.production\.yaml|livekit-config\.yaml))$/;
export const ASIDE = /^pre-restore-\d{8}T\d{6}Z$/;
const READY_MS = 5 * 60 * 1000;
const GiB = 1024 * 1024 * 1024;

const stampOf = (now) => now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const lastLine = (value) => String(value ?? "").trim().split("\n").at(-1) ?? "";
const versionParts = (tag) => String(tag ?? "").match(/^v(\d+)\.(\d+)\.(\d+)$/)?.slice(1).map(Number) ?? null;
/** -1, 0 or 1; null when either is not a vX.Y.Z tag. */
export function compareTags(a, b) {
  const x = versionParts(a);
  const y = versionParts(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// The data volume's top level, minus what is never moved: other runs' work,
// earlier asides and the database's old leftovers.
// failed-*.db* keeps a failed database with its log files (found in review of update).
const KEEP = "pre-restore-*|backup-stage-*|restore-stage-*|failed-*.db*|*.pre-*";
const EACH = (dir) => `"${dir}"/* "${dir}"/.[!.]* "${dir}"/..?*`;

/** Stage the archive's data, move the current data aside, move the staged data in. stdin: data.tar. */
export const SWAP_DATA = `set -eu
cd /app/data
stage="restore-stage-$ID"
rm -rf "$stage"; mkdir "$stage"
tar -xf - -C "$stage"
mkdir -p "$ASIDE"
for f in * .[!.]* ..?*; do [ -e "$f" ] || continue; case "$f" in ${KEEP}) continue ;; esac; mv "$f" "$ASIDE/"; done
touch "$ASIDE/.restore-out"
for f in ${EACH("$stage")}; do [ -e "$f" ] || continue; mv "$f" .; done
rmdir "$stage"
touch "$ASIDE/.restore-in"`;

/** Put the aside data back: when every original was aside, what is there now is discarded first. */
export const PUT_BACK_DATA = `set -eu
cd /app/data
rm -rf restore-stage-*
[ -d "$ASIDE" ] || exit 0
if [ -e "$ASIDE/.restore-out" ]; then
  for f in * .[!.]* ..?*; do [ -e "$f" ] || continue; case "$f" in ${KEEP}) continue ;; esac; rm -rf "$f"; done
  # Gone before anything moves back, so a second run never deletes what came back.
  rm -f "$ASIDE/.restore-out"
fi
for f in ${EACH("$ASIDE")}; do [ -e "$f" ] || continue; case "$(basename "$f")" in .restore-out|.restore-in) continue ;; esac; mv "$f" .; done
rm -rf "$ASIDE"`;

/** The Caddy sites: the current ones aside, the archive's (stdin, when it has some) in. */
export const SWAP_SITES = `set -eu
cd /data
mkdir -p "$ASIDE"
if [ -d sites-enabled ]; then mv sites-enabled "$ASIDE/"; fi
touch "$ASIDE/.restore-out"
if [ "$HAS_SITES" = 1 ]; then tar -xf - -C /data; fi`;

export const PUT_BACK_SITES = `set -eu
cd /data
[ -d "$ASIDE" ] || exit 0
if [ -e "$ASIDE/.restore-out" ]; then rm -rf sites-enabled; rm -f "$ASIDE/.restore-out"; fi
if [ -d "$ASIDE/sites-enabled" ]; then mv "$ASIDE/sites-enabled" .; fi
rm -rf "$ASIDE"`;

/** Drop every session, unused sign-in link and unsent sign-in mail (run in the app image, before traffic). */
export const SIGN_OUT = `const db = require("better-sqlite3")("/app/data/huddlecafe.db");
for (const sql of ["DELETE FROM sessions", "DELETE FROM magic_links WHERE used = 0",
  "DELETE FROM mail_outbox WHERE kind = 'signin' AND sent_at IS NULL AND given_up_at IS NULL"]) {
  try { db.exec(sql); } catch (error) { if (!/no such table/.test(error.message)) throw error; }
}
db.close();
console.log("signed out");`;

const INTEGRITY = `const db = require("better-sqlite3")("/check/huddlecafe.db", { fileMustExist: true });
const result = db.pragma("integrity_check", { simple: true });
if (result !== "ok") { console.error("integrity_check: " + String(result).slice(0, 200)); process.exit(1); }
db.prepare("SELECT count(*) AS n FROM users").get();
db.close();
console.log("ok");`;

/**
 * The volumes the stack really mounts, from Compose's own view of the install
 * (found in review: an override may rename them); the project's defaults otherwise.
 */
export function volumes(context) {
  const result = compose(context, ["config", "--format", "json"], { capture: true });
  let parsed = {};
  try { parsed = result.status === 0 ? JSON.parse(result.stdout) : {}; } catch { parsed = {}; }
  // Found in review: the volume a service really mounts at its data path, which an override may change
  // without touching the declaration.
  const name = (service, target, key) => {
    const mount = (parsed.services?.[service]?.volumes ?? []).find((entry) => entry.target === target && entry.type === "volume");
    const source = mount?.source ?? key;
    return parsed.volumes?.[source]?.name ?? `${context.install.project}_${source}`;
  };
  return { app: name("app", "/app/data", "app_data"), caddy: name("caddy", "/data", "caddy_data") };
}

/** A one-off container on a volume, from a local image: `docker run --rm` with stdin from a file. */
export function helper(context, { image, volumeName, mount, script, shell = "sh", env = {}, stdinFile, workdir }) {
  const args = ["run", "--rm", ...(stdinFile ? ["-i"] : []), "-v", `${volumeName}:${mount}`, ...(workdir ? ["-w", workdir] : []),
    ...Object.keys(env).flatMap((name) => ["-e", `${name}=${env[name]}`]), "--entrypoint", shell, image, shell === "node" ? "-e" : "-c", script];
  return context.run("docker", args, { capture: true, ...(stdinFile ? { stdinFile } : {}) });
}

export function must(result, code, what) {
  if (result.status !== 0) throw new CliError(code, `${what} failed: ${lastLine(result.stderr) || `exit ${result.status}`}.`);
  return result;
}

/** A small entry's bytes, as text. */
function readEntry(tarFile, entry) {
  const buf = Buffer.alloc(entry.size);
  const fd = fs.openSync(tarFile, "r");
  try { fs.readSync(fd, buf, 0, entry.size, entry.offset); } finally { fs.closeSync(fd); }
  return buf.toString("utf8");
}

/** Hash a byte range of a file. */
function hashRange(file, start, size) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    if (size === 0) return resolve(hash.digest("hex"));
    fs.createReadStream(file, { start, end: start + size - 1 }).on("data", (chunk) => hash.update(chunk)).on("error", reject).on("end", () => resolve(hash.digest("hex")));
  });
}

/** Unpack and check the archive into `staging` (the database in `appImage`); returns { manifest, version, hasSites, siteFiles }. */
export async function unpack(context, archive, staging, appImage = imageEnvironment(context.install).env.HUDDLECAFE_APP_IMAGE) {
  const free = (() => { try { const s = fs.statfsSync(staging); return s.bavail * s.bsize; } catch { return 64 * GiB; } })();
  const limit = Math.max(0, Math.floor((free - GiB) / 2));
  const outer = path.join(staging, "archive.tar");
  await gunzipLimited(archive, outer, limit);
  const entries = listTar(outer);
  const seen = new Set();
  for (const entry of entries) {
    if (!OUTER.test(entry.name) || (entry.type === "dir") !== (entry.name === "config") || seen.has(entry.name)) {
      throw new CliError("HC_RESTORE_ARCHIVE", "the archive holds something a backup never does; it is not a huddlecafe backup.");
    }
    seen.add(entry.name);
  }
  for (const name of REQUIRED) if (!seen.has(name)) throw new CliError("HC_RESTORE_ARCHIVE", `the archive has no ${name}; it is not a complete huddlecafe backup.`);
  for (const entry of entries) if (entry.type === "file") await extractEntry(outer, entry, path.join(staging, "content", entry.name));
  fs.rmSync(outer);
  const content = path.join(staging, "content");

  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(content, "manifest.json"), "utf8")); } catch { manifest = null; }
  if (manifest?.format !== 1) throw new CliError("HC_RESTORE_FORMAT", `the archive's format is ${manifest?.format ?? "unreadable"}; this huddlecafe reads format 1.`);
  const listed = Object.keys(manifest.files ?? {});
  const present = entries.filter((entry) => entry.type === "file" && entry.name !== "manifest.json").map((entry) => entry.name);
  if (listed.length !== present.length || present.some((name) => !listed.includes(name))) throw new CliError("HC_RESTORE_CHECKSUM", "the archive's files are not the ones its manifest lists.");
  for (const name of present) {
    if (await sha256File(path.join(content, name)) !== manifest.files[name]) throw new CliError("HC_RESTORE_CHECKSUM", `${name} in the archive does not match its checksum.`);
  }

  // The default LiveKit config is needed unless the archive's settings point elsewhere (as backup requires it).
  if (!parseEnvFile(fs.readFileSync(path.join(content, "config", ".env.production"), "utf8")).LIVEKIT_CONFIG && !seen.has("config/livekit.production.yaml")) {
    throw new CliError("HC_RESTORE_ARCHIVE", "the archive has no config/livekit.production.yaml; it is not a complete huddlecafe backup.");
  }
  const dataTar = path.join(content, "data.tar");
  const all = listTar(dataTar);
  // Found in review: names a restore never moves (other runs' work, old database copies) must not come in either.
  if (all.some((entry) => /^(pre-restore-|backup-stage-|restore-stage-)|^failed-.*\.db$|\.pre-/.test(entry.name.split("/")[0]))) {
    throw new CliError("HC_RESTORE_ARCHIVE", "the archive's data holds names a backup never writes.");
  }
  const data = all.filter((entry) => entry.type === "file");
  const expected = manifest.data?.files ?? {};
  if (data.length !== Object.keys(expected).length || !data.some((entry) => entry.name === "huddlecafe.db")) throw new CliError("HC_RESTORE_CHECKSUM", "the archive's data is not what its manifest lists.");
  for (const entry of data) {
    if (expected[entry.name] === undefined || await hashRange(dataTar, entry.offset, entry.size) !== expected[entry.name]) {
      throw new CliError("HC_RESTORE_CHECKSUM", "a data file in the archive does not match its checksum.");
    }
  }
  const sitesTar = path.join(content, "caddy-sites.tar");
  const hasSites = fs.existsSync(sitesTar);
  const sites = hasSites ? listTar(sitesTar) : [];
  if (sites.some((entry) => entry.name !== "sites-enabled" && !entry.name.startsWith("sites-enabled/"))) {
    throw new CliError("HC_RESTORE_ARCHIVE", "the archive's Caddy sites hold something outside sites-enabled/.");
  }
  // What the volumes receive is a tar written here from the checked entries, never the archive's own.
  await writeCanonical(dataTar, all, path.join(staging, "data.tar"));
  if (hasSites) await writeCanonical(sitesTar, sites, path.join(staging, "caddy-sites.tar"));

  // The database, checked by SQLite itself in the app image (the CLI has no SQLite).
  const check = path.join(staging, "check");
  await extractEntry(dataTar, data.find((entry) => entry.name === "huddlecafe.db"), path.join(check, "huddlecafe.db"));
  // As root, read-only: the staged copy is private to root, and the app image runs as another user.
  const result = context.run("docker", ["run", "--rm", "--user", "0:0", "-v", `${check}:/check:ro`, "-w", "/app", "--entrypoint", "node", appImage, "-e", INTEGRITY], { capture: true });
  fs.rmSync(check, { recursive: true, force: true });
  if (result.status !== 0) throw new CliError("HC_RESTORE_DATABASE", `the archive's database fails SQLite's check (${lastLine(result.stderr) || `exit ${result.status}`}).`);

  return { manifest, version: parseKeyValue(fs.readFileSync(path.join(content, "config", "VERSION"), "utf8")), hasSites, siteFiles: sites.filter((entry) => entry.type === "file") };
}

/** Every image the archive's release runs, here or pulled by digest. */
export function pullImages(context, version, appOverride) {
  // Not the CLI image: the install keeps its own.
  const images = { app: appOverride ?? version.app_image, livekit: version.livekit_image, caddy: version.caddy_image, redis: version.redis_image };
  for (const [name, ref] of Object.entries(images)) {
    if (!ref) throw new CliError("HC_RESTORE_IMAGE", `the archive's VERSION names no ${name} image.`);
    if (context.run("docker", ["image", "inspect", ref], { capture: true }).status === 0) continue;
    if (!/@sha256:[0-9a-f]{64}$/.test(ref) || context.run("docker", ["pull", "--quiet", ref], { capture: true }).status !== 0) {
      throw new CliError("HC_RESTORE_IMAGE", `the ${name} image ${ref} is not on this server and could not be pulled.`,
        name === "app" ? { fix: "Check the server can reach the registry; for an install built from source, pass --image <a local app image> (docker image ls)." } : undefined);
    }
  }
  return images;
}

/** The archive's release files that differ from (or cannot be checked against) that release's SHA256SUMS. */
export async function untrustedFiles(context, content, version, origin = context.install?.version?.origin) {
  const tag = version.tag;
  let sums = null;
  let releaseJson = null;
  const staged = path.join(context.install.configDir, "release");
  // Where this server's releases come from (found in review: on a fresh server, the staged installer's), and the
  // repository they must name (the same, except under the CI harness, whose local server serves public releases).
  const from = releaseOrigin(context.env, origin);
  const identity = releaseIdentity(origin);
  // Found in review: a release counts only when its release.json (checked against those checksums) names the
  // archive's tag and this server's repository; until then none of its checksums clears any file.
  const vouches = (sumsText, jsonText) => {
    const listed = String(sumsText).split("\n").map((line) => line.trim().split(/\s+\*?/)).find(([, name]) => name === "release.json")?.[0];
    if (jsonText === null || listed !== createHash("sha256").update(jsonText).digest("hex")) return false;
    try {
      const named = JSON.parse(jsonText);
      return named.tag === tag && sameOrigin(named.origin ?? RELEASE_ORIGIN, identity);
    } catch { return false; }
  };
  try {
    // Found in review: each file read once, the release.json bytes checked against those checksums, and only
    // that tag from the same repository counts (a bootstrap may replace the directory meanwhile).
    const stagedSums = fs.readFileSync(path.join(staged, "SHA256SUMS"), "utf8");
    const stagedJson = fs.readFileSync(path.join(staged, "release.json"), "utf8");
    if (vouches(stagedSums, stagedJson)) {
      sums = stagedSums;
      releaseJson = stagedJson;
    }
  } catch { /* none staged */ }
  if (sums === null && versionParts(tag)) {
    const downloaded = await context.hooks.fetchText(`${from}/releases/download/${tag}/SHA256SUMS`);
    const downloadedJson = downloaded === null ? null : await context.hooks.fetchText(`${from}/releases/download/${tag}/release.json`);
    if (downloaded !== null && vouches(downloaded, downloadedJson)) {
      sums = downloaded;
      releaseJson = downloadedJson;
    }
  }
  const known = Object.fromEntries(String(sums ?? "").split("\n").map((line) => line.trim().split(/\s+\*?/)).filter(([hash, name]) => /^[0-9a-f]{64}$/.test(hash ?? "") && name).map(([hash, name]) => [name, hash]));
  const out = [];
  for (const name of RELEASE_FILES) {
    const file = path.join(content, "config", name);
    if (!fs.existsSync(file)) continue;
    if (known[name] !== await sha256File(file)) out.push(name);
  }
  if (fs.existsSync(path.join(content, "config", "docker-compose.override.yml"))) out.push("docker-compose.override.yml");
  // Found in review: VERSION picks the images that run. They must be the ones that release
  // names in its release.json, itself checked against SHA256SUMS. (The CLI image is never
  // taken from an archive: the install keeps its own.)
  let images = null;
  if (releaseJson !== null) {
    try { images = JSON.parse(releaseJson).images ?? null; } catch { images = null; }
  }
  if (!images || ["app", "livekit", "caddy", "redis"].some((name) => version[`${name}_image`] !== images[name])) out.push("VERSION (its images)");
  return { files: out, checked: sums !== null };
}

/**
 * An override may change settings, never widen what the stack can reach:
 * no privileged, pid, host network, added capabilities, devices, or a host
 * path outside the install directory.
 */
/** The named volumes a resolved Compose config uses, as Docker names them. */
export function volumeNamesOf(parsed, project) {
  const names = new Set(["app_data", "caddy_data"].map((key) => parsed.volumes?.[key]?.name ?? `${project}_${key}`));
  for (const [key, definition] of Object.entries(parsed.volumes ?? {})) names.add(definition?.name ?? `${project}_${key}`);
  return [...names].sort();
}

/**
 * The image variables Compose gets when the archive's release runs here (found in
 * review: settings may interpolate them, so the check must resolve them as execution will).
 */
export function archiveImageEnv(install, version, { cli, app }) {
  return imageEnvironment({ conf: install.conf ?? {}, version: { ...version, cli_image: cli, ...(app ? { app_image: app } : {}) } }).env;
}

export function checkOverride(context, content, { env = {} } = {}) {
  const config = path.join(content, "config");
  const override = fs.existsSync(path.join(config, "docker-compose.override.yml"));
  // Found in review: relative paths resolve from the install directory, as they will when it runs.
  const result = context.run("docker", ["compose", "-p", context.install.project, "--project-directory", context.install.installDir, "--env-file", path.join(config, ".env.production"),
    "-f", path.join(config, "docker-compose.production.yml"), ...(override ? ["-f", path.join(config, "docker-compose.override.yml")] : []), "config", "--format", "json"], { capture: true, env });
  if (result.status !== 0) throw new CliError("HC_RESTORE_OVERRIDE", `the archive's docker-compose.override.yml does not load: ${lastLine(result.stderr)}`);
  let parsed;
  try { parsed = JSON.parse(result.stdout); } catch { throw new CliError("HC_RESTORE_OVERRIDE", "the archive's docker-compose.override.yml does not load."); }
  // Found in review: an archive from the CI job (or one made to look like it) would bring Caddy configuration in.
  checkResolvedCaddy(parsed, "the archive's settings", context.env);
  const problems = [];
  const outside = [];
  const inside = (source) => source.startsWith(`${context.install.installDir}/`);
  for (const [name, service] of Object.entries(parsed.services ?? {})) {
    if (service.privileged) problems.push(`${name}: privileged`);
    if (service.pid) problems.push(`${name}: pid ${service.pid}`);
    for (const key of ["network_mode", "ipc", "uts", "userns_mode", "cgroup"]) if (String(service[key] ?? "").startsWith("host")) problems.push(`${name}: ${key} host`);
    for (const key of ["cap_add", "devices", "security_opt", "volumes_from", "device_cgroup_rules"]) if ((service[key] ?? []).length) problems.push(`${name}: ${key}`);
    for (const mount of service.volumes ?? []) {
      if (mount.type !== "bind") continue;
      const source = path.resolve(context.install.installDir, mount.source ?? "");
      if (!inside(source)) outside.push(`${name} mounts ${mount.source}`);
    }
  }
  // A named volume can be a host path in disguise (driver_opts device), and so can a secret or a config file.
  for (const [name, definition] of Object.entries(parsed.volumes ?? {})) {
    if (definition?.driver_opts && Object.keys(definition.driver_opts).length) problems.push(`volume ${name}: driver_opts`);
    if (definition?.driver && definition.driver !== "local") problems.push(`volume ${name}: driver ${definition.driver}`);
  }
  for (const kind of ["secrets", "configs"]) {
    for (const [name, definition] of Object.entries(parsed[kind] ?? {})) {
      if (definition?.file && !inside(path.resolve(context.install.installDir, definition.file))) problems.push(`${kind} ${name}: ${definition.file}`);
    }
  }
  // Found in review: data goes into the volumes the install mounts now; the archive's settings must mount the same,
  // at the same places, and no volume from elsewhere.
  for (const [service, target, key] of [["app", "/app/data", "app_data"], ["caddy", "/data", "caddy_data"]]) {
    const mount = (parsed.services?.[service]?.volumes ?? []).find((entry) => entry.target === target);
    if (Array.isArray(parsed.services?.[service]?.volumes) && (!mount || mount.type !== "volume" || mount.source !== key)) problems.push(`${service} does not keep its data in ${key}`);
  }
  for (const [name, definition] of Object.entries(parsed.volumes ?? {})) if (definition?.external) problems.push(`volume ${name}: external`);
  // A new server creates the archive's volumes (none may exist yet); an install keeps its own.
  const now = context.install.fresh ? null : volumes(context);
  for (const [key, current] of now ? [["app_data", now.app], ["caddy_data", now.caddy]] : []) {
    const theirs = parsed.volumes?.[key]?.name;
    if (theirs && theirs !== current) problems.push(`volume ${key} is ${theirs}, not ${current}`);
  }
  if (problems.length) throw new CliError("HC_RESTORE_OVERRIDE", `the archive's Compose settings widen what the stack can reach (${problems.join("; ")}).`);
  // A host path outside the install (an external LIVEKIT_CONFIG, say) may be the operator's own: asked about, like changed files.
  // The named volumes the archive's settings use, as Docker names them (a new server creates them).
  return { outside, volumeNames: volumeNamesOf(parsed, context.install.project) };
}

/**
 * The archive's settings no release vouches for, or that differ from its release's:
 * shown and asked about on a terminal, refused under --yes without --trust-archive-config.
 */
export async function askTrust(context, { content, untrusted, siteFiles, livekitTarget, livekitValue, tag }) {
  const { out, flags, install } = context;
  // Found in review: operator-managed Caddy sites and a custom LiveKit file run as settings
  // too (a site can serve any file Caddy reads), and no release copy exists to check them.
  const unchecked = [];
  if (siteFiles.length) unchecked.push(`Caddy sites (${siteFiles.map((entry) => entry.name).join(", ")})`);
  if (livekitTarget) unchecked.push(`LiveKit config for ${livekitValue}`);
  if (!untrusted.files.length && !unchecked.length) return;
  const why = untrusted.checked ? `differ from Huddle Cafe ${tag}'s own` : `could not be checked against Huddle Cafe ${tag}'s own`;
  const reasons = [
    ...(untrusted.files.length ? [`the archive's ${untrusted.files.join(", ")} ${why}`] : []),
    ...(unchecked.length ? [`the archive holds ${unchecked.join(" and ")}, which no release can vouch for`] : []),
  ].join("; ");
  if (flags["trust-archive-config"]) return;
  if (flags.yes || !context.prompt.isTTY) {
    throw new CliError("HC_RESTORE_UNTRUSTED_CONFIG", `${reasons}.`,
      { fix: "Read them first (in the archive's config/ and caddy-sites.tar), then pass --trust-archive-config to use them." });
  }
  out.line(`${out.mark.warn} ${reasons[0].toUpperCase()}${reasons.slice(1)}. What would change:`);
  const show = (from, to, name) => {
    const diff = context.run("diff", ["-uN", from, to], { capture: true });
    const shown = String(diff.stdout).split("\n");
    for (const line of shown.slice(0, 60)) out.line(`  ${line}`);
    if (shown.length > 60) out.line(`  … ${shown.length - 60} more lines: read config/${name} in the archive.`);
  };
  for (const name of untrusted.files) if (CONFIG_FILES.includes(name)) show(path.join(install.installDir, name), path.join(content, "config", name), name);
  if (livekitTarget) show(livekitTarget, path.join(content, "config", "livekit-config.yaml"), "livekit-config.yaml");
  for (const entry of siteFiles) {
    out.line(`  ${entry.name} (from the archive's caddy-sites.tar):`);
    const shown = (entry.size > 64 * 1024 ? "" : readEntry(path.join(content, "caddy-sites.tar"), entry)).split("\n");
    for (const line of shown.slice(0, 60)) out.line(`    ${line}`);
    if (entry.size > 64 * 1024 || shown.length > 60) out.line(`    … read it in the archive's caddy-sites.tar.`);
  }
  const answer = await context.prompt.choose("Use the archive's copies?", ["yes", "no"], { flag: "--trust-archive-config", fallback: "no" });
  if (answer !== "yes") throw new CliError("HC_USAGE", "stopped before anything was changed.");
}

export function formatTime(iso, zone) {
  try {
    return new Intl.DateTimeFormat("en-GB", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      timeZone: zone || "UTC", timeZoneName: "short" }).format(new Date(iso));
  } catch {
    return iso;
  }
}

/** Swap config files on the host: the current ones aside (marker after all), the archive's in. */
/**
 * Swap config files on the host without a moment where VERSION or the Compose
 * file is missing (found in review: recovery needs them): each original is
 * hard-linked aside, then the archive's copy renamed over it. Files the archive
 * adds are listed first, so a put-back removes only those.
 */
function swapConfig(installDir, aside, content) {
  const dir = path.join(installDir, aside, "config");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const livekit = livekitTarget(installDir, aside);
  const pairs = CONFIG_FILES.map((name) => [path.join(content, "config", name), path.join(installDir, name), path.join(dir, name)]);
  if (livekit) pairs.push([path.join(content, "config", "livekit-config.yaml"), livekit, path.join(dir, "livekit-config.yaml")]);
  const added = pairs.filter(([source, target]) => fs.existsSync(source) && !fs.existsSync(target)).map(([, target]) => target);
  fs.writeFileSync(path.join(dir, ".restore-added"), `${JSON.stringify(added)}\n`, { mode: 0o600 });
  for (const [source, target, kept] of pairs) {
    if (fs.existsSync(target) && !fs.existsSync(kept)) fs.linkSync(target, kept);
    // Found in review: a file the archive lacks (this install's own override) must not stay on top of the archive's.
    if (!fs.existsSync(source)) { fs.rmSync(target, { force: true }); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, `${target}.restore-new`);
    fs.chmodSync(`${target}.restore-new`, path.basename(target) === ".env.production" ? 0o600 : 0o644);
    fs.renameSync(`${target}.restore-new`, target);
  }
  fs.writeFileSync(path.join(dir, ".restore-out"), "");
}

/**
 * Put the config back: each kept original renamed over what is there (one
 * step each, never a gap), files the archive added removed. Safe to run again.
 */
function putBackConfig(installDir, aside) {
  const dir = path.join(installDir, aside, "config");
  const livekit = livekitTarget(installDir, aside);
  let added = [];
  try { added = JSON.parse(fs.readFileSync(path.join(dir, ".restore-added"), "utf8")); } catch { /* none recorded */ }
  for (const file of added) fs.rmSync(file, { force: true });
  const pairs = CONFIG_FILES.map((name) => [path.join(dir, name), path.join(installDir, name)]);
  if (livekit) pairs.push([path.join(dir, "livekit-config.yaml"), livekit]);
  for (const [kept, target] of pairs) {
    fs.rmSync(`${target}.restore-new`, { force: true });
    if (fs.existsSync(kept)) fs.renameSync(kept, target);
  }
  fs.rmSync(path.join(installDir, aside), { recursive: true, force: true });
}

/**
 * Where the archive's own LIVEKIT_CONFIG file may be written, or null: a .yaml file
 * of its own inside the install, never another file of it (found in review).
 */
export function livekitDestination(installDir, value) {
  if (!value) return null;
  const file = path.resolve(installDir, value);
  const relative = path.relative(installDir, file);
  return file.startsWith(`${installDir}/`) && !CONFIG_FILES.includes(relative) && /\.ya?ml$/.test(relative)
    && !/^(backups|maintenance|logs|pre-restore-[^/]*|\.restore-[^/]*)(\/|$)/.test(relative) ? file : null;
}

/** Where a restore wrote the archive's own LIVEKIT_CONFIG file (inside the install), from its record. */
function livekitTarget(installDir, aside) {
  try {
    const target = JSON.parse(fs.readFileSync(path.join(installDir, aside, "restore.json"), "utf8")).livekit_config;
    return target && target.startsWith(`${installDir}/`) ? target : null;
  } catch {
    return null;
  }
}

export function maintenance(installDir, on) {
  const dir = path.join(installDir, "maintenance");
  if (on) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    // The bypass first, then the marker (spec: candidate mode).
    fs.writeFileSync(path.join(dir, "bypass"), randomBytes(24).toString("hex"), { mode: 0o644 });
    fs.writeFileSync(path.join(dir, "active"), "restore\n", { mode: 0o644 });
  } else {
    fs.rmSync(path.join(dir, "active"), { force: true });
    fs.rmSync(path.join(dir, "bypass"), { force: true });
  }
}

/** Stop the app; when Compose cannot load the config on disk, by its Compose labels. */
export function stopApp(context, install) {
  if (compose(context, ["stop", "app"], { capture: true }).status === 0) return;
  const ids = context.run("docker", ["ps", "-q", "--filter", `label=com.docker.compose.project=${install.project}`, "--filter", "label=com.docker.compose.service=app"], { capture: true });
  const list = String(ids.stdout ?? "").split("\n").filter(Boolean);
  if (ids.status !== 0 || (list.length && context.run("docker", ["stop", ...list], { capture: true }).status !== 0)) {
    throw new CliError("HC_RESTORE_ROLLBACK_FAILED", "the app could not be stopped, so nothing was put back under it.");
  }
}

/** An update that wrote its VERSION (step commit): a restore may replace it, and replaces its record. */
const committedUpdate = (journal) => journal?.op === "update" && journal.step === "commit";

/**
 * Found in review: an update stopped between recording its commit and writing VERSION has the new data and files
 * under the old VERSION; a restore (and its rollback) would pick the old images for them. `update` writes it first.
 */
function updateVersionWritten(install, journal) {
  if (!committedUpdate(journal) || !journal.version_text) return;
  const current = fs.existsSync(path.join(install.installDir, "VERSION")) ? fs.readFileSync(path.join(install.installDir, "VERSION"), "utf8") : null;
  if (current !== journal.version_text) {
    throw new CliError("HC_JOURNAL_UNFINISHED", `the update to ${journal.to} stopped before it wrote VERSION; nothing was changed by this command.`,
      { fix: "Run sudo huddlecafe update first: it writes VERSION and finishes or reports the update; then restore if you still need to." });
  }
}

/** An app image named in install.conf runs instead of VERSION's (found in review): its commit is not VERSION's. */
export const overridden = (install) => imageEnvironment(install).overridden.includes("HUDDLECAFE_APP_IMAGE");

/** The app answers healthy on 127.0.0.1, from `commit` when one is given. */
export async function waitHealthy(context, commit, deadlineMs = READY_MS) {
  const { hooks } = context;
  const start = hooks.now();
  for (;;) {
    const answer = await hooks.probe("http://127.0.0.1:3000/api/health");
    const got = String(answer.body?.commit ?? "");
    if (answer.ok && answer.body?.ok && (!commit || (got && (got.startsWith(commit) || commit.startsWith(got))))) return;
    if (hooks.now() - start >= deadlineMs) throw new CliError("HC_START_FAILED", `the app did not answer healthy within ${Math.round(deadlineMs / 60000)} minutes${answer.error ? ` (${answer.error})` : ""}.`);
    await hooks.sleep(5000);
  }
}

/** Put a restore (or an interrupted one) back: config, Caddy sites, data; images stay. */
function putBack(context, { aside, appImage, caddyImage, vols }) {
  const { install } = context;
  // The volumes first; the host record goes last, so --undo always finds what it needs.
  must(helper(context, { image: caddyImage, volumeName: vols.caddy, mount: "/data", script: PUT_BACK_SITES, env: { ASIDE: aside } }), "HC_RESTORE_ROLLBACK_FAILED", "putting the Caddy sites back");
  must(helper(context, { image: appImage, volumeName: vols.app, mount: "/app/data", script: PUT_BACK_DATA, env: { ASIDE: aside } }), "HC_RESTORE_ROLLBACK_FAILED", "putting the data back");
  putBackConfig(install.installDir, aside);
}

export function signOut(context, appImage, vols) {
  must(helper(context, { image: appImage, volumeName: vols.app, mount: "/app/data", shell: "node", workdir: "/app", script: SIGN_OUT }), "HC_RESTORE_FAILED", "signing everyone out");
}

async function confirm(context, lines, { flag = "--yes" } = {}) {
  const { out, prompt, flags } = context;
  for (const line of lines) out.line(line);
  if (flags.yes) return;
  const answer = await prompt.choose("Go ahead?", ["yes", "no"], { flag, fallback: "no" });
  if (answer !== "yes") throw new CliError("HC_USAGE", "stopped before anything was changed.");
}

export const restore = {
  name: "restore",
  mutating: true,
  ownsJournal: true,
  // --install runs where there is no install yet (and refuses where there is one).
  fresh: (flags) => Boolean(flags.install),
  summary: "Restore a backup archive, here or onto a new server, or undo it.",
  usage: "huddlecafe restore [--install] <archive> | --undo <pre-restore-…>",
  flags: [
    ["<archive>", "a huddlecafe backup archive (huddlecafe-<time>.tar.gz)"],
    ["--install", "restore onto a new server with no install yet"],
    ["--yes", "skip the confirmation (unattended)"],
    ["--trust-archive-config", "accept settings no release vouches for"],
    ["", "(an override's risky settings are still refused)"],
    ["--image <ref>", "the app image to run, for an archive of a source build"],
    ["--undo <pre-restore-…>", "put back what a restore replaced"],
    ["--dir <path>", "with --install: where (default /opt/huddlecafe)"],
    ["--public-ip <address>", "with --install: this server's public IPv4 (detected)"],
    ["--dns-wait <minutes>", "with --install: minutes to wait for DNS (0)"],
    ["--allow-low-memory", "with --install: on a server under 2 GB of memory"],
    ["--json", "print one result object on stdout"],
  ],
  async plan(context) {
    const { install, flags, positional, out } = context;
    if (flags.install) return planFresh(context);
    const journal = readJournal(install.configDir);
    if (flags.undo !== undefined) {
      const aside = flags.undo;
      if (!ASIDE.test(aside)) throw new CliError("HC_USAGE", "--undo takes the name a restore printed, such as pre-restore-20261125T103000Z.");
      if (journal && !(journal.op?.startsWith("restore") && journal.aside === aside)) {
        throw new CliError("HC_JOURNAL_UNFINISHED", `an earlier ${journal.op} stopped at step ${journal.step}; nothing was changed by this command.`);
      }
      const record = path.join(install.installDir, aside, "restore.json");
      // The journal names the aside of a restore (or undo) that stopped part-way: it may be put back
      // even when some of its parts already are.
      const unfinished = journal?.aside === aside;
      if (!unfinished && !fs.existsSync(path.join(install.installDir, aside, "config"))) throw new CliError("HC_RESTORE_UNDO", `there is no ${aside} in ${install.installDir} to put back.`);
      let info = {};
      try { info = JSON.parse(fs.readFileSync(record, "utf8")); } catch { /* an interrupted restore wrote none */ }
      await confirm(context, [
        `This puts back the install as it was before the restore of ${info.restored_at ? formatTime(info.restored_at, info.timezone) : "an interrupted restore"}${info.from_version ? ` (Huddle Cafe ${info.from_version})` : ""}.`,
        "Everything since that restore is discarded: messages, uploads and settings changes.",
        "Everyone is signed out, unused sign-in links stop working and queued sign-in mail is dropped.",
      ]);
      return { undo: aside };
    }

    // Found in review: an update that committed but could not restart normally is left for a restore of its
    // pre-update archive (or the update's own rerun); nothing else may run over an open journal.
    if (journal && !committedUpdate(journal)) throw new CliError("HC_JOURNAL_UNFINISHED", `an earlier ${journal.op} stopped at step ${journal.step}; nothing was changed by this command.`);
    updateVersionWritten(install, journal);
    if (journal) out.line(`${out.mark.warn} The update to ${journal.to} had committed but did not restart; this restore replaces it.`);
    const archive = positional[0];
    if (!archive || !path.isAbsolute(archive)) throw new CliError("HC_USAGE", "restore takes the archive's path: huddlecafe restore /opt/huddlecafe/backups/huddlecafe-<time>.tar.gz");
    if (!fs.existsSync(archive) || !fs.statSync(archive).isFile()) throw new CliError("HC_USAGE", `${archive} is not a file this command can read.`);
    // Staging a crashed plan left a day ago is swept.
    for (const name of fs.readdirSync(install.installDir)) {
      const dir = path.join(install.installDir, name);
      if (/^\.restore-/.test(name) && Date.now() - fs.statSync(dir).mtimeMs > 86_400_000) fs.rmSync(dir, { recursive: true, force: true });
    }
    const staging = path.join(install.installDir, `.restore-${context.opId}`);
    fs.mkdirSync(staging, { mode: 0o700 });
    try {
      out.line("Checking the archive (every file against its checksum, the database with SQLite)…");
      const { manifest, version, hasSites, siteFiles } = await unpack(context, archive, staging);
      const content = path.join(staging, "content");
      // The archive's own secrets are masked too (found in review of restore --install).
      context.secrets.push(...secretValues(parseEnvFile(fs.readFileSync(path.join(content, "config", ".env.production"), "utf8"))));
      const current = install.version.tag ?? null;
      if (compareTags(version.tag, current) === 1) {
        throw new CliError("HC_RESTORE_NEWER", `the archive comes from Huddle Cafe ${version.tag}, newer than this install (${current}).`,
          { fix: `Update this install to ${version.tag} or later first, then restore.` });
      }
      if (flags.image !== undefined && !/^[a-z0-9][^\s]*$/.test(flags.image)) throw new CliError("HC_USAGE", "--image takes an image reference.");
      // Checked before anything is pulled (found in review): an untrusted VERSION names the registries.
      const { outside: outsidePaths } = checkOverride(context, content, { env: archiveImageEnv(install, version, { cli: install.version.cli_image, app: flags.image }) });
      const untrusted = await untrustedFiles(context, content, version);
      for (const mount of outsidePaths) untrusted.files.push(`a host path outside the install (${mount})`);
      const archivedEnv = parseEnvFile(fs.readFileSync(path.join(content, "config", ".env.production"), "utf8"));
      await askTrust(context, { content, untrusted, siteFiles, livekitTarget: fs.existsSync(path.join(content, "config", "livekit-config.yaml")) ? livekitDestination(install.installDir, archivedEnv.LIVEKIT_CONFIG) : null, livekitValue: archivedEnv.LIVEKIT_CONFIG, tag: version.tag });
      const pullAfterTrust = () => pullImages(context, version, flags.image);

      out.line("Getting the archive's images…");
      pullAfterTrust();
      const env = fs.existsSync(install.envFile) ? parseEnvFile(fs.readFileSync(install.envFile, "utf8")) : {};
      const source = manifest.source ?? {};
      const lines = [
        "",
        `Restore ${path.basename(archive)}, made ${formatTime(manifest.created_at, manifest.timezone)}:`,
        `  from    ${source.app_domain ?? "?"} (project ${source.project ?? "?"}, ${source.install_dir ?? "?"})`,
        `  onto    ${env.APP_DOMAIN ?? "?"} (project ${install.project}, ${install.installDir})`,
        `  version Huddle Cafe ${version.tag ?? "?"} (this install runs ${current ?? "?"})`,
      ];
      if (source.install_dir && source.install_dir !== install.installDir) lines.push(`  The archive's install directory ${source.install_dir} maps to ${install.installDir}.`);
      if (source.project && source.project !== install.project) lines.push(`  Its Compose project ${source.project} maps to ${install.project}.`);
      if (archivedEnv.LIVEKIT_CONFIG && !livekitDestination(install.installDir, archivedEnv.LIVEKIT_CONFIG)) {
        lines.push(`  ${out.mark.warn} The archive's LIVEKIT_CONFIG (${archivedEnv.LIVEKIT_CONFIG}) is not restored: LiveKit uses whatever this server has there. Copy it back by hand if it differs.`);
      }
      if (source.app_domain && env.APP_DOMAIN && source.app_domain !== env.APP_DOMAIN) lines.push(`  ${out.mark.warn} The install will answer at ${source.app_domain}, the archive's address: point its DNS here.`);
      lines.push(
        "Messages and uploads created after this backup will be removed from the running install.",
        "Everyone is signed out, unused sign-in links stop working and queued sign-in mail is dropped.",
        "Accounts deactivated after this backup are active again until you deactivate them again.",
        "What it replaces is kept, and the command to put it back is printed at the end.",
      );
      await confirm(context, lines);
      return { archive, staging, origin: releaseOrigin(context.env, install.version.origin), created_at: manifest.created_at, timezone: manifest.timezone ?? null, tag: version.tag ?? null, commit: version.commit ?? null,
        image: flags.image ?? null, hasSites, from: current };
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  },
  async execute(context, plan, { now = new Date() } = {}) {
    if (plan.fresh) return applyFresh(context, plan);
    return plan.undo ? undo(context, plan.undo) : apply(context, plan, now);
  },
};

async function apply(context, plan, now) {
  const { out } = context;
  const install = context.install;
  const before = imageEnvironment(install).env;
  const images = { appImage: before.HUDDLECAFE_APP_IMAGE, caddyImage: before.HUDDLECAFE_CADDY_IMAGE };
  const vols = volumes(context);
  const aside = `pre-restore-${stampOf(now)}`;
  const content = path.join(plan.staging, "content");
  const step = (name) => recordStep(install.configDir, { op: "restore", step: name, aside, install_dir: install.installDir });
  // Found in review: the plan ran before the lock; another operation may have failed meanwhile.
  const journal = readJournal(install.configDir);
  if (journal && !committedUpdate(journal)) throw new CliError("HC_JOURNAL_UNFINISHED", `an earlier ${journal.op} stopped at step ${journal.step}; nothing was changed by this command.`);
  updateVersionWritten(install, journal);
  try {
    // Found in review: the archive was checked against this install's release origin in the plan; one corrected
    // in VERSION while the restore waited for the lock means it was checked against another repository.
    if (plan.origin !== undefined && !sameOrigin(releaseOrigin(context.env, install.version.origin), plan.origin)) {
      throw new CliError("HC_UPDATE_STALE", `the install's releases come from ${releaseOrigin(context.env, install.version.origin)} now, not ${plan.origin} as when the archive was checked; nothing was changed.`);
    }
    clearInterruptedRecreates(context);
  } catch (error) {
    fs.rmSync(plan.staging, { recursive: true, force: true });
    throw error;
  }
  // The record first, before anything moves, so --undo always finds it.
  const archivedEnv = parseEnvFile(fs.readFileSync(path.join(content, "config", ".env.production"), "utf8"));
  const livekitConfig = fs.existsSync(path.join(content, "config", "livekit-config.yaml")) ? livekitDestination(install.installDir, archivedEnv.LIVEKIT_CONFIG) : null;
  fs.mkdirSync(path.join(install.installDir, aside, "config"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(install.installDir, aside, "restore.json"), `${JSON.stringify({ archive: plan.archive, restored_at: now.toISOString(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, archive_created_at: plan.created_at, from_version: plan.from, to_version: plan.tag,
    livekit_config: livekitConfig }, null, 2)}\n`, { mode: 0o600 });
  try {
    step("maintenance");
    maintenance(install.installDir, true);
    must(compose(context, ["stop", "app"], { capture: true }), "HC_COMPOSE_FAILED", "stopping the app");
    step("data");
    out.line("Putting the archive's data in place…");
    must(helper(context, { image: images.appImage, volumeName: vols.app, mount: "/app/data", script: SWAP_DATA,
      env: { ASIDE: aside, ID: context.opId }, stdinFile: path.join(plan.staging, "data.tar") }), "HC_RESTORE_FAILED", "putting the data in place");
    step("sites");
    must(helper(context, { image: images.caddyImage, volumeName: vols.caddy, mount: "/data", script: SWAP_SITES,
      env: { ASIDE: aside, HAS_SITES: plan.hasSites ? "1" : "0" }, ...(plan.hasSites ? { stdinFile: path.join(plan.staging, "caddy-sites.tar") } : {}) }), "HC_RESTORE_FAILED", "putting the Caddy sites in place");
    step("config");
    // Found in review: the CLI image (it gets the Docker socket) is never taken from an archive: the install keeps
    // its own, and nor is where its releases come from (origin=), so an archive can never send the next update's
    // host command and images to another repository. Every such line goes, however written, and the final VERSION
    // is written in the staging copy so the swap publishes it whole (never the archive's for a moment). --image
    // replaces the app image of a source build.
    const staged = path.join(content, "config", "VERSION");
    let restored = withoutVersionKeys(fs.readFileSync(staged, "utf8"), ["cli_image", "origin"]);
    if (install.version.cli_image) restored = `${restored}cli_image=${install.version.cli_image}\n`;
    if (install.version.origin !== undefined) restored = `${restored}origin=${install.version.origin}\n`;
    if (plan.image) restored = `${withoutVersionKeys(restored, ["app_image"])}app_image=${plan.image}\n`;
    fs.writeFileSync(staged, restored);
    swapConfig(install.installDir, aside, content);
    step("sign-out");
    signOut(context, images.appImage, vols);
    step("start");
    context.install = readInstall({ env: context.env });
    // Found in review: the settings now on disk, resolved as they will run, must mount the volumes the data went into.
    const after = volumes(context);
    if (after.app !== vols.app || after.caddy !== vols.caddy) {
      throw new CliError("HC_RESTORE_OVERRIDE", `the restored settings mount ${after.app} and ${after.caddy}, not the volumes the data went into.`);
    }
    out.line(`Starting Huddle Cafe ${plan.tag ?? ""}…`);
    // Recreated, so Caddy and LiveKit mount the swapped files, not the old ones.
    must(compose(context, ["up", "-d", "--force-recreate"], { capture: true }), "HC_COMPOSE_FAILED", "starting the restored install");
    await waitHealthy(context, plan.image || overridden(context.install) ? null : plan.commit);
  } catch (error) {
    out.line(`${out.mark.fail} ${error.message} Putting the install back as it was…`);
    try {
      // Found in review: never swap data under a running app.
      stopApp(context, install);
      context.install = install;
      putBack(context, { aside, ...images, vols });
      context.install = readInstall({ env: context.env });
      must(compose(context, ["up", "-d", "--force-recreate"], { capture: true }), "HC_RESTORE_ROLLBACK_FAILED", "starting the install as it was");
      await waitHealthy(context, overridden(install) ? null : install.version.commit ?? null);
    } catch (rollback) {
      throw new CliError("HC_RESTORE_ROLLBACK_FAILED", `the restore failed (${error.message}) and putting the install back failed too (${rollback.message}).`,
        { fix: `Run sudo huddlecafe restore --undo ${aside} to try again; the journal keeps the operation until it succeeds.` });
    }
    maintenance(install.installDir, false);
    // Found in review: the committed update this restore was to replace is back, and so is its record, so
    // `huddlecafe update` can still finish it.
    if (committedUpdate(journal)) recordStep(install.configDir, Object.fromEntries(Object.entries(journal).filter(([key]) => key !== "at")));
    else finishJournal(install.configDir);
    fs.rmSync(plan.staging, { recursive: true, force: true });
    throw new CliError("HC_RESTORE_ROLLED_BACK", `the restore failed (${error.message}); the install is back as it was and running.`);
  }
  // Found in review: an update this restore replaced leaves its files aside and its snapshot; they go now.
  if (committedUpdate(journal)) {
    if (journal.aside && /^pre-update-\d{8}T\d{6}Z$/.test(journal.aside)) fs.rmSync(path.join(install.installDir, journal.aside), { recursive: true, force: true });
    // Its pre-migration copies are stale now: kept with what this restore replaced (undo brings them back).
    const stage = journal.stage && /^backup-stage-update-\d{8}T\d{6}Z$/.test(journal.stage) ? journal.stage : "";
    helper(context, { image: imageEnvironment(context.install).env.HUDDLECAFE_APP_IMAGE, volumeName: vols.app, mount: "/app/data", env: { STAGE: stage, ASIDE: aside },
      script: `set -eu\ncd /app/data\nif [ -n "$STAGE" ]; then rm -rf "$STAGE"; fi\nfor f in huddlecafe.db.pre-*; do if [ -e "$f" ]; then mkdir -p "$ASIDE"; mv "$f" "$ASIDE/"; fi; done` });
  }
  maintenance(install.installDir, false);
  keepLastGoodOrWarn(context, install.envFile);
  finishJournal(install.configDir);
  fs.rmSync(plan.staging, { recursive: true, force: true });
  out.line(`${out.mark.ok} Restored: Huddle Cafe ${plan.tag ?? "?"} as of ${formatTime(plan.created_at, plan.timezone)}. Everyone signs in again.`);
  out.line(`  What it replaced is kept as ${aside} (in ${install.installDir} and in the data volume).`);
  out.line(`  To put it back: sudo huddlecafe restore --undo ${aside}  (this also discards changes made after the restore)`);
  return { aside, tag: plan.tag, archive: plan.archive };
}

async function undo(context, aside) {
  const { out } = context;
  const install = context.install;
  const now = imageEnvironment(install).env;
  const images = { appImage: now.HUDDLECAFE_APP_IMAGE, caddyImage: now.HUDDLECAFE_CADDY_IMAGE };
  const vols = volumes(context);
  const journal = readJournal(install.configDir);
  if (journal && !(journal.op?.startsWith("restore") && journal.aside === aside)) {
    throw new CliError("HC_JOURNAL_UNFINISHED", `an earlier ${journal.op} stopped at step ${journal.step}; nothing was changed by this command.`);
  }
  clearInterruptedRecreates(context);
  recordStep(install.configDir, { op: "restore-undo", step: "put-back", aside, install_dir: install.installDir });
  try {
    maintenance(install.installDir, true);
    stopApp(context, install);
    putBack(context, { aside, ...images, vols });
    signOut(context, images.appImage, vols);
    context.install = readInstall({ env: context.env });
    must(compose(context, ["up", "-d", "--force-recreate"], { capture: true }), "HC_COMPOSE_FAILED", "starting the install");
    await waitHealthy(context, overridden(context.install) ? null : context.install.version.commit ?? null);
  } catch (error) {
    throw new CliError("HC_RESTORE_ROLLBACK_FAILED", `putting ${aside} back failed: ${error.message}`,
      { fix: `Read the run log, fix the cause, then run sudo huddlecafe restore --undo ${aside} again.`, exit: EXIT.recoveryFailed });
  }
  maintenance(install.installDir, false);
  // Found in review: the settings put back are the ones the install now runs with.
  keepLastGoodOrWarn(context, install.envFile);
  finishJournal(install.configDir);
  out.line(`${out.mark.ok} Put back the install as it was before the restore. Everyone signs in again.`);
  return { undone: aside };
}
