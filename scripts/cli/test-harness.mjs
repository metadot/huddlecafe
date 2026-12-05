// The test harness: switches that let the real-Docker CI job install, update
// and restore on a GitHub runner, which has no public DNS name, cannot get a
// public certificate and has no GitHub release built from the pull request.
//
// They exist only while <config dir>/test-harness exists. No production server
// has that file, so without it every function here returns the production
// value (tests/test-harness.test.mjs checks that). huddlecafe status names the
// file loudly while it is there.
//
//   RELEASE_ORIGIN=http://127.0.0.1:8099   releases come from this server on this
//                                          host, not GitHub
//   TLS=hostname-only                      the HTTPS checks accept a certificate
//                                          from any issuer for the right name
//   CADDY=local_certs                      install has Caddy issue certificates
//                                          itself (no ACME on a runner)
//
// scripts/release/install.sh reads RELEASE_ORIGIN from the same file.

import fs from "node:fs";
import path from "node:path";
import { CliError } from "./codes.mjs";
import { DEFAULTS, parseKeyValue } from "./state.mjs";

export const RELEASE_ORIGIN = "https://github.com/metadot/huddlecafe";
export const HARNESS_FILE = "test-harness";

const KEYS = {
  // Only this host: the file names where a root-run install or update gets its release and checksums.
  RELEASE_ORIGIN: (value) => /^https?:\/\/127\.0\.0\.1(:\d+)?(\/[^\s]*)?$/.test(value),
  TLS: (value) => value === "hostname-only",
  CADDY: (value) => value === "local_certs",
};

/** The harness settings, or null when <config dir>/test-harness does not exist (every production server). */
export function testHarness(env = process.env) {
  const file = path.join(env.HC_CONFIG_DIR || DEFAULTS.configDir, HARNESS_FILE);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new CliError("HC_TEST_HARNESS", `${file} exists but cannot be read (${error.code}).`);
  }
  // The file itself (not a link), owned by whoever runs huddlecafe (root) and written by nobody else.
  if (!stat.isFile()) throw new CliError("HC_TEST_HARNESS", `${file} is not a plain file.`);
  if (process.getuid && stat.uid !== process.getuid()) throw new CliError("HC_TEST_HARNESS", `${file} is not owned by root.`);
  if (stat.mode & 0o022) throw new CliError("HC_TEST_HARNESS", `${file} is writable by other users.`);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new CliError("HC_TEST_HARNESS", `${file} exists but cannot be read (${error.code}).`);
  }
  const values = parseKeyValue(text);
  for (const [key, value] of Object.entries(values)) {
    if (!KEYS[key]) throw new CliError("HC_TEST_HARNESS", `${file} sets ${key}, which is not a test harness setting.`);
    if (!KEYS[key](value)) throw new CliError("HC_TEST_HARNESS", `${file} sets ${key}=${value}, which is not allowed.`);
  }
  return { file, origin: values.RELEASE_ORIGIN?.replace(/\/+$/, "") ?? null, tls: values.TLS ?? null, caddy: values.CADDY ?? null };
}

/** A release's own origin as release.json and VERSION carry it: a GitHub repository's address, nothing else. */
export const GITHUB_ORIGIN = /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/** Two origins name the same repository (GitHub's names ignore case). */
export const sameOrigin = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/**
 * Where releases are downloaded from: the harness's local server on a CI runner, else the origin the installed
 * (or staged) release names, else the public repository. A release published from another repository (a private
 * rehearsal) names that repository, so install, update and restore follow it.
 */
export function releaseOrigin(env = process.env, installed = null) {
  const harness = testHarness(env)?.origin;
  if (harness) return harness;
  // Found in review: only an install that names no origin at all (made before origins existed) gets the
  // public repository; an empty or damaged line is refused, never silently replaced.
  if (installed === null || installed === undefined) return RELEASE_ORIGIN;
  if (!GITHUB_ORIGIN.test(installed)) {
    throw new CliError("HC_RELEASE_ORIGIN", `the installed release names ${JSON.stringify(installed)} as its origin, which is not a GitHub repository's address.`);
  }
  return installed;
}

/**
 * The repository an install's releases must name (found in review): its recorded origin, else the public one. Unlike
 * releaseOrigin, never the harness's local server, which only serves CI's releases (they name the public repository).
 */
export function releaseIdentity(installed = null) {
  if (installed === null || installed === undefined) return RELEASE_ORIGIN;
  if (!GITHUB_ORIGIN.test(installed)) {
    throw new CliError("HC_RELEASE_ORIGIN", `the installed release names ${JSON.stringify(installed)} as its origin, which is not a GitHub repository's address.`);
  }
  return installed;
}

/**
 * HUDDLECAFE_CADDY_GLOBAL becomes Caddy configuration (the Caddyfile's global options). Only the
 * harness's own value may reach a start: on any other server, or from a restored archive, it is refused.
 */
export function checkCaddyGlobal(value, where, env = process.env) {
  if (value === undefined || value === "") return;
  const harness = testHarness(env);
  if (harness?.caddy && value === harness.caddy) return;
  throw new CliError("HC_TEST_HARNESS", `${where} set HUDDLECAFE_CADDY_GLOBAL, which only the project's CI job uses (it becomes Caddy configuration).`,
    { fix: `Remove HUDDLECAFE_CADDY_GLOBAL from ${where}, then run the command again.` });
}

/**
 * The same check on what Compose resolved (`docker compose config --format json`): found in review, the
 * value can come from .env.production in any form Compose reads, or from an override, so only Compose's
 * own reading of Caddy's environment decides.
 */
export function checkResolvedCaddy(config, where, env = process.env) {
  const environment = config?.services?.caddy?.environment;
  const value = Array.isArray(environment)
    ? environment.find((entry) => String(entry).startsWith("HUDDLECAFE_CADDY_GLOBAL="))?.slice("HUDDLECAFE_CADDY_GLOBAL=".length)
    : environment?.HUDDLECAFE_CADDY_GLOBAL;
  checkCaddyGlobal(value === null ? "null" : value, where, env);
}
