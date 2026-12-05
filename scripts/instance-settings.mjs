// Show or set this install's settings from a shell, for the operator.
//
//   node scripts/instance-settings.mjs                                  show them
//   node scripts/instance-settings.mjs --workspace-creation everyone    everyone may create workspaces
//   node scripts/instance-settings.mjs --workspace-creation admins      only instance admins may
//   node scripts/instance-settings.mjs --signup-policy invite_only      accounts open only by invite
//   node scripts/instance-settings.mjs --signup-policy open             anyone may open an account
//
// Setting a value also clears the mark a settings row recreated at start
// carries, so /api/health stops answering degraded. In production run it inside
// the app container (make prod-instance, make prod-workspace-creation).
import Database from "better-sqlite3";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { instanceSummary, saveSignupPolicy, saveWorkspaceCreation } from "../src/lib/instance.mjs";

export function run(argv, { dbPath = process.env.DATABASE_PATH || "./data/huddlecafe.db", env = process.env, out = console.log } = {}) {
  const SETTERS = { "--workspace-creation": saveWorkspaceCreation, "--signup-policy": saveSignupPolicy };
  const flag = argv[0];
  if (argv.length > 0 && (!Object.hasOwn(SETTERS, flag) || argv.length !== 2)) {
    throw new Error("Usage: node scripts/instance-settings.mjs [--workspace-creation everyone|admins | --signup-policy invite_only|open]");
  }
  if (!fs.existsSync(dbPath)) throw new Error(`No database at ${dbPath}; set DATABASE_PATH.`);
  const sqlite = new Database(dbPath);
  try {
    const migrated = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'instance_settings'").get();
    if (!migrated) throw new Error(`The database at ${dbPath} has no instance settings yet; start the app once so it migrates.`);
    if (argv.length === 2) {
      SETTERS[flag](sqlite, argv[1]);
      out(`Saved: ${flag === "--signup-policy" ? "sign-up" : "workspace creation"} is now ${argv[1]}.`);
    }
    // The save above is done whatever happens here: a summary that cannot be
    // read is a warning, never a failure an operator would retry.
    try {
      for (const line of instanceSummary(sqlite, env)) out(line);
    } catch (error) {
      out(`warning: could not read the summary: ${error.message}`);
    }
  } finally {
    sqlite.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
