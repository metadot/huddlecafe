// The install's state on the host (spec: install directory and state):
// /etc/huddlecafe/install.conf, <install>/VERSION and <install>/.env.production,
// and the Compose command every operation runs.
import fs from "node:fs";
import path from "node:path";
import { CliError } from "./codes.mjs";

export const DEFAULTS = { configDir: "/etc/huddlecafe", installDir: "/opt/huddlecafe" };

/** Image variables the release Compose file reads, and VERSION's key for each. */
export const IMAGE_VARIABLES = {
  HUDDLECAFE_APP_IMAGE: "app_image",
  HUDDLECAFE_LIVEKIT_IMAGE: "livekit_image",
  HUDDLECAFE_CADDY_IMAGE: "caddy_image",
  HUDDLECAFE_REDIS_IMAGE: "redis_image",
};

/** key=value lines; blank lines and # comments skipped; one pair of quotes removed. Never executed. */
export function parseKeyValue(text) {
  const values = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at <= 0) continue;
    let value = line.slice(at + 1).trim();
    const quoted = value.match(/^(["'])(.*)\1$/);
    if (quoted) value = quoted[2];
    values[line.slice(0, at).trim()] = value;
  }
  return values;
}

function readOptional(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new CliError("HC_STATE_UNREADABLE", `${file} could not be read (${error.code ?? error.message}).`);
  }
}

/** The install as the CLI sees it; throws HC_NOT_INSTALLED when there is none. */
export function readInstall({ env = process.env } = {}) {
  const configDir = env.HC_CONFIG_DIR || DEFAULTS.configDir;
  const conf = parseKeyValue(readOptional(path.join(configDir, "install.conf")) ?? "");
  const installDir = conf.INSTALL_DIR || env.HC_INSTALL_DIR || DEFAULTS.installDir;
  const versionText = readOptional(path.join(installDir, "VERSION"));
  if (versionText === null || !fs.existsSync(path.join(installDir, "docker-compose.production.yml"))) {
    throw new CliError("HC_NOT_INSTALLED", `there is no Huddle Cafe install at ${installDir} (no VERSION or docker-compose.production.yml).`);
  }
  const version = parseKeyValue(versionText);
  return {
    configDir,
    installDir,
    conf,
    version,
    project: conf.COMPOSE_PROJECT || "huddlecafe",
    backupDir: conf.BACKUP_DIR || path.join(installDir, "backups"),
    envFile: path.join(installDir, ".env.production"),
  };
}

/**
 * Where `install` writes a new install: HC_INSTALL_DIR (the shim's --dir or
 * install.conf's INSTALL_DIR), refused when it already holds one.
 */
export function freshInstall({ env = process.env } = {}) {
  const configDir = env.HC_CONFIG_DIR || DEFAULTS.configDir;
  const conf = parseKeyValue(readOptional(path.join(configDir, "install.conf")) ?? "");
  const installDir = env.HC_INSTALL_DIR || conf.INSTALL_DIR || DEFAULTS.installDir;
  // An earlier attempt of this command (its journal names the directory) is undone by the rerun. One
  // restore --install stopped after writing VERSION is let through too: its rerun closes the record (found
  // in review; install's own rerun never undoes a finished install).
  const journal = readOptional(path.join(configDir, "journal"));
  const ours = journal !== null && /"op":\s*"(install|restore-install)"/.test(journal) && journal.includes(JSON.stringify(installDir));
  const restoring = ours && /"op":\s*"restore-install"/.test(journal);
  // Found in 10d: an install stopped between writing VERSION and closing its record had finished; its rerun
  // closes the record, as restore --install's does.
  const finishing = ours && /"op":\s*"install"/.test(journal);
  const versionText = readOptional(path.join(installDir, "VERSION"));
  if (versionText !== null && !restoring && !finishing) {
    const tag = parseKeyValue(versionText).tag;
    throw new CliError("HC_ALREADY_INSTALLED", `Huddle Cafe${tag ? ` ${tag}` : ""} is already installed at ${installDir}.`);
  }
  // An install made by hand has no VERSION: its files stop a new install. Found in review: an override
  // left there would be used unchecked.
  const existing = [".env.production", "docker-compose.production.yml", "docker-compose.override.yml"].find((name) => fs.existsSync(path.join(installDir, name)));
  if (existing && !ours) {
    throw new CliError("HC_ALREADY_INSTALLED", `${installDir} already holds an install (${existing}), made without the installer.`,
      { fix: "Keep that install and follow its own upgrade steps (docs/MANUAL-INSTALL.md#upgrade); the installer sets up new servers." });
  }
  return { configDir, installDir, conf, version: {}, project: "huddlecafe", backupDir: path.join(installDir, "backups"),
    envFile: path.join(installDir, ".env.production"), fresh: true };
}

/**
 * The images Compose runs: VERSION's digests, each overridable in install.conf
 * (an override disables digest pinning, so it is reported). Returns
 * { env, overridden: [names] }.
 */
export function imageEnvironment(install) {
  const env = {};
  const overridden = [];
  for (const [variable, key] of Object.entries(IMAGE_VARIABLES)) {
    if (install.conf[variable]) {
      env[variable] = install.conf[variable];
      overridden.push(variable);
    } else if (install.version[key]) {
      env[variable] = install.version[key];
    }
  }
  return { env, overridden };
}

/** `docker compose` arguments for the install, before the subcommand. */
export function composeArgs(install) {
  const args = ["compose", "-p", install.project, "--project-directory", install.installDir,
    "--env-file", install.envFile, "-f", path.join(install.installDir, "docker-compose.production.yml")];
  const override = path.join(install.installDir, "docker-compose.override.yml");
  if (fs.existsSync(override)) args.push("-f", override);
  return args;
}

/** The keys a release's VERSION holds; one without any of them was cut short (found in review). */
export const VERSION_KEYS = ["tag", "commit", "app_image", "cli_image", "livekit_image", "caddy_image", "redis_image"];

/** An image reference that ends whole: a full digest when it has one, otherwise a tag after its last path part. */
const wholeImage = (ref) => (ref.includes("@") ? /@sha256:[0-9a-f]{64}$/.test(ref) : /:[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(ref.split("/").at(-1)));

/**
 * True when the directory's VERSION is whole. VERSION is written last, so whole means finished. Found in review: every
 * key with a value, the last line ended (a cut in it would leave a value looking whole), and each pinned image's
 * reference ending in its digest or tag.
 */
export function wholeVersion(dir) {
  const text = readOptional(path.join(dir, "VERSION"));
  if (text === null || !text.endsWith("\n")) return false;
  const version = parseKeyValue(text);
  return VERSION_KEYS.every((key) => Boolean(version[key]))
    && ["cli_image", "livekit_image", "caddy_image", "redis_image"].every((key) => wholeImage(version[key]));
}

/**
 * Write VERSION whole or not at all (found in review): a new file of its own (never one already there, which could be
 * a link), flushed to disk, renamed over VERSION, and the directory flushed, so a power cut never leaves it cut short.
 */
export function writeVersion(dir, text) {
  const temp = path.join(dir, `.VERSION.${process.pid}.${Date.now()}`);
  const fd = fs.openSync(temp, "wx", 0o644);
  try {
    // Every byte: writeFileSync on a descriptor writes until done (found in review: writeSync may take a part).
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, path.join(dir, "VERSION"));
  const dirFd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(dirFd);
  } finally {
    fs.closeSync(dirFd);
  }
}
