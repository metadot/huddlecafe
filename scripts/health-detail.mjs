// Say why /api/health answers "degraded", which the public answer leaves out:
//
//   docker compose exec app node scripts/health-detail.mjs
//
// Prints one JSON line: {"status":"ok"} or {"status":"degraded","reason":…,
// "fix":…}. It opens the database read-only and changes nothing. Exit codes:
// 0 read (healthy or degraded); 1 the database could not be read.
import Database from "better-sqlite3";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { DEGRADED_FIX, degradedReason } from "../src/lib/health.mjs";

/** { status, reason?, fix? } for the database at dbPath; throws when it cannot be read. */
export function healthDetail(dbPath = process.env.DATABASE_PATH || "./data/huddlecafe.db") {
  const sqlite = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const table = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'instance_settings'").get();
    const settings = table ? sqlite.prepare("SELECT recreated_at FROM instance_settings WHERE id = 1").get() : undefined;
    const reason = degradedReason(settings);
    const candidate = process.env.HUDDLECAFE_CANDIDATE === "1" ? { candidate: true } : {};
    return reason ? { status: "degraded", reason, fix: DEGRADED_FIX, ...candidate } : { status: "ok", ...candidate };
  } finally {
    sqlite.close();
  }
}

function main() {
  try {
    console.log(JSON.stringify(healthDetail()));
  } catch (error) {
    console.log(JSON.stringify({ status: "unreadable", reason: "DATABASE_UNREADABLE" }));
    console.error(`error[HEALTH_DATABASE]: the database could not be read (${error.code ?? error.message}).`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main();
