// Who runs this install and what sign-up policy it keeps, in plain JavaScript
// so the container's start script (scripts/migrate-production.mjs) can use it
// before the app exists. src/lib/instance-admins.ts and
// src/lib/instance-settings.ts build on it for the app.

/**
 * A configuration value as the operator meant it: surrounding space and one
 * pair of matching quotes removed. The start check and the app read every
 * value through this, so a value one accepts is the value the other uses.
 * @param {string | undefined | null} value
 */
export function configValue(value) {
  let text = String(value ?? "").trim();
  const quoted = text.match(/^(["'])([\s\S]*)\1$/);
  if (quoted) text = quoted[2].trim();
  return text;
}

/**
 * The addresses in INSTANCE_ADMINS: comma-separated, trimmed, lowercased,
 * each once. Empty entries are dropped, so "a@example.org," is one address.
 * @param {string | undefined | null} value
 * @returns {string[]}
 */
export function parseInstanceAdmins(value) {
  const addresses = configValue(value)
    .split(",")
    .map((address) => configValue(address).toLowerCase())
    .filter(Boolean);
  return [...new Set(addresses)];
}

// The rule sign-in applies (zod's email check in src/actions/auth.ts), so an
// address accepted here is one that can sign in. tests/instance.test.mjs keeps
// the two in step.
const ADDRESS = /^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$/;

/**
 * Whether an INSTANCE_ADMINS entry is an address sign-in accepts.
 * @param {string} address
 */
export function isAddress(address) {
  return ADDRESS.test(address);
}

/**
 * A limit such as MAX_WORKSPACES_PER_ACCOUNT: null when unset or empty (no
 * limit), the number when it is a whole number above zero, and NaN for
 * anything else, which the start check refuses.
 * @param {string | undefined | null} value
 * @returns {number | null}
 */
export function parseLimit(value) {
  const text = configValue(value);
  if (text === "") return null;
  return /^\d+$/.test(text) && Number(text) > 0 ? Number(text) : NaN;
}

/** Whether a table exists: a database migrated only part of the way may lack these. */
const hasTable = (sqlite, name) =>
  sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

/** The policy a missing settings row stands for: closed until an admin opens it. */
export const FAIL_CLOSED_SETTINGS = Object.freeze({
  signupPolicy: "invite_only",
  workspaceCreation: "admins",
});

/**
 * Put the one instance_settings row back if it has gone missing (migration
 * 0025 creates it; only a hand edit removes it). The new row is closed: invite
 * only, admins create workspaces, and `recreated_at` set so the health check
 * reports the install degraded until an instance admin saves the settings.
 * @param {import("better-sqlite3").Database} sqlite
 * @param {(line: string) => void} [write]
 * @returns {boolean} true when the row was recreated
 */
export function ensureInstanceSettings(sqlite, write = (line) => console.error(line)) {
  if (!hasTable(sqlite, "instance_settings")) return false;
  const now = Math.floor(Date.now() / 1000);
  const inserted = sqlite.prepare(
    `INSERT INTO instance_settings (id, install_id, signup_policy, workspace_creation, recreated_at, updated_at)
     SELECT 1, lower(hex(randomblob(16))), ?, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM instance_settings)`
  ).run(FAIL_CLOSED_SETTINGS.signupPolicy, FAIL_CLOSED_SETTINGS.workspaceCreation, now, now).changes;
  if (inserted === 0) return false;
  write(
    "error[INSTANCE_SETTINGS_RECREATED]: the instance settings were missing, so they were recreated closed: " +
      "only instance admins create workspaces. /api/health reports degraded until they are saved again."
  );
  write(
    "Fix: choose who creates workspaces, which also clears this: " +
      "node scripts/instance-settings.mjs --workspace-creation everyone (or admins), inside the app container (docs/OPERATIONS.md#instance-settings)."
  );
  return true;
}

/**
 * Set who may create workspaces, and mark the settings as saved by a person:
 * a row recreated at start stops reading as degraded. Creates the row (closed
 * otherwise) when it is missing.
 * @param {import("better-sqlite3").Database} sqlite
 * @param {"everyone" | "admins"} workspaceCreation
 */
export function saveWorkspaceCreation(sqlite, workspaceCreation) {
  if (workspaceCreation !== "everyone" && workspaceCreation !== "admins") {
    throw new Error(`workspace creation must be everyone or admins, not ${JSON.stringify(workspaceCreation)}`);
  }
  ensureInstanceSettings(sqlite, () => {});
  sqlite.prepare("UPDATE instance_settings SET workspace_creation = ?, recreated_at = NULL, updated_at = ? WHERE id = 1")
    .run(workspaceCreation, Math.floor(Date.now() / 1000));
}

/**
 * Set who may open an account: `invite_only` (only through a workspace's
 * invite) or `open` (anyone who can request a sign-in link). `domains` needs
 * its list of domains, so it is set on the Instance settings page (/admin),
 * which saves the lists too. Clears a recreated row's mark like any save.
 * @param {import("better-sqlite3").Database} sqlite
 * @param {"invite_only" | "open"} signupPolicy
 */
export function saveSignupPolicy(sqlite, signupPolicy) {
  if (signupPolicy !== "invite_only" && signupPolicy !== "open") {
    throw new Error(`sign-up policy must be invite_only or open, not ${JSON.stringify(signupPolicy)}`);
  }
  ensureInstanceSettings(sqlite, () => {});
  sqlite.prepare("UPDATE instance_settings SET signup_policy = ?, recreated_at = NULL, updated_at = ? WHERE id = 1")
    .run(signupPolicy, Math.floor(Date.now() / 1000));
}

/**
 * What the start log says about this install: its instance admins (counted,
 * never named; for INSTANCE_ADMINS, also how many already have an active
 * account, so a mistyped address shows as one that never signs in), who may
 * open an account and who may create workspaces. Runs once per start; the users table is scanned once.
 * @param {import("better-sqlite3").Database} sqlite
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]} nothing for a database from before instance admins
 */
export function instanceSummary(sqlite, env = process.env) {
  if (!hasTable(sqlite, "instance_settings")) return [];
  const listed = parseInstanceAdmins(env.INSTANCE_ADMINS);
  const withAccount = listed.length === 0 ? 0 : sqlite.prepare(
    `SELECT count(*) AS n FROM users WHERE status = 'active' AND lower(trim(email)) IN (${listed.map(() => "?").join(", ")})`
  ).get(...listed).n;
  // Grants that take effect: a bootstrap grant counts only in development (src/lib/instance-admins.ts).
  const stored = sqlite.prepare(
    "SELECT count(*) AS n FROM users WHERE status = 'active' AND (instance_admin_source = 'granted' OR (instance_admin_source = 'bootstrap' AND ?))"
  ).get(env.NODE_ENV === "development" ? 1 : 0).n;
  const row = sqlite.prepare("SELECT signup_policy, workspace_creation, recreated_at FROM instance_settings WHERE id = 1").get();
  const creation = row?.workspace_creation ?? FAIL_CLOSED_SETTINGS.workspaceCreation;
  return [
    `instance admins: ${listed.length} (env, ${withAccount} with an account), ${stored} (stored)`,
    `sign-up: ${row?.signup_policy ?? FAIL_CLOSED_SETTINGS.signupPolicy}`,
    `workspace creation: ${creation}${row?.recreated_at ? " (recreated at start; see error[INSTANCE_SETTINGS_RECREATED])" : ""}`,
  ];
}
