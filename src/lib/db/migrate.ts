import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { loadEnvConfig } from "@next/env";
import path from "path";
import fs from "fs";
import * as schema from "./schema";
import { seedDevelopmentData } from "./seed";
import { applyMigrations } from "./apply-migrations.mjs";
import { adoptLegacyDatabase } from "./legacy-database.mjs";
import { withWorkspaceHistory, workspaceHistoryClient } from "./workspace-history.mjs";

const shouldSeed = process.argv.includes("--seed");
if (shouldSeed) {
  if (process.env.NODE_ENV && process.env.NODE_ENV !== "development") {
    throw new Error("Development seeds require NODE_ENV=development or unset. No database was changed.");
  }
  Object.assign(process.env, { NODE_ENV: "development" });
}

// Match Next.js env precedence so migrations and the app use the same database.
loadEnvConfig(process.cwd(), process.env.NODE_ENV !== "production");

const dbPath = process.env.DATABASE_PATH || "./data/huddlecafe.db";
adoptLegacyDatabase(dbPath);

// Ensure the data directory exists
const dbDir = path.dirname(dbPath);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const sqlite = new Database(dbPath);
const db = withWorkspaceHistory(drizzle(workspaceHistoryClient(sqlite), { schema }), sqlite);

try {
  console.log(`Applying migrations to ${dbPath}...`);
  applyMigrations(sqlite, path.join(process.cwd(), "drizzle"));
  console.log("Migrations completed.");
  if (shouldSeed) {
    const seed = seedDevelopmentData(db);
    console.log(`Development data ready: /workspace/${seed.workspaceSlug} (${seed.adminEmail}).`);
  }
} finally {
  sqlite.close();
}

