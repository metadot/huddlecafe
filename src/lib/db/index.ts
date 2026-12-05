import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema";
import path from "path";
import fs from "fs";
import { applyMigrations } from "./apply-migrations.mjs";
import { adoptLegacyDatabase } from "./legacy-database.mjs";
import { withWorkspaceHistory, workspaceHistoryClient, confirmWorkspaceHistory } from "./workspace-history.mjs";

// `next build` imports route modules in parallel workers to collect page
// data. Opening the real file there makes the workers race for the WAL switch
// ("database is locked"), and the build never reads data, so use memory.
const isBuild = process.env.NEXT_PHASE === "phase-production-build";

// Get database path from environment or use default
const dbPath = isBuild ? ":memory:" : process.env.DATABASE_PATH || "./data/huddlecafe.db";

// `pnpm dev` reaches the database here without the migrate command, so an old
// dropin.db must be adopted here too, before opening creates an empty file.
adoptLegacyDatabase(dbPath);

// Ensure the data directory exists
const dbDir = path.dirname(dbPath);
if (!isBuild && !fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

// Create SQLite database connection
const sqlite = new Database(dbPath);

// Enable WAL mode for better concurrent access
sqlite.pragma("journal_mode = WAL");
// Cascading room extensions and existing room data rely on this in every mode.
sqlite.pragma("foreign_keys = ON");

// Create Drizzle ORM instance
export const db = withWorkspaceHistory(drizzle(workspaceHistoryClient(sqlite), { schema }), sqlite);

// Fresh development checkouts need the schema before the first auth query.
// Drizzle tracks applied migrations, so this is safe across dev server reloads.
if (process.env.NODE_ENV === "development") {
  applyMigrations(sqlite, path.join(process.cwd(), "drizzle"));
}
if (!isBuild) confirmWorkspaceHistory(sqlite);

// Export types
export * from "./schema";

