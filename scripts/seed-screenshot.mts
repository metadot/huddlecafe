// Development only: migrate, run the development seed, then add the invented
// people the README screenshots show. Safe to run again.
import nextEnv from "@next/env";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import * as schema from "../src/lib/db/schema";
import { seedDevelopmentData } from "../src/lib/db/seed";
import { SCREENSHOT_PEOPLE, screenshotSeats, screenshotEmail, seedScreenshotData } from "../src/lib/db/screenshot-seed";
import { withWorkspaceHistory, workspaceHistoryClient } from "../src/lib/db/workspace-history.mjs";
import { applyMigrations } from "../src/lib/db/apply-migrations.mjs";
import { adoptLegacyDatabase } from "../src/lib/db/legacy-database.mjs";

const { loadEnvConfig } = nextEnv;

// Checked before any env file is read or any database is opened.
if (process.env.NODE_ENV && process.env.NODE_ENV !== "development") {
  console.error("The screenshot seed requires NODE_ENV=development or unset. No database was changed.");
  process.exit(1);
}
Object.assign(process.env, { NODE_ENV: "development" });
loadEnvConfig(process.cwd(), true);

// The same database the app and `pnpm db:seed` use.
const dbPath = process.env.DATABASE_PATH || "./data/huddlecafe.db";
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
// Before the open below, which would otherwise create an empty database beside an old dropin.db.
adoptLegacyDatabase(dbPath);
const sqlite = new Database(dbPath);
const db = withWorkspaceHistory(drizzle(workspaceHistoryClient(sqlite), { schema }), sqlite);

try {
  applyMigrations(sqlite, path.join(process.cwd(), "drizzle"));
  const { workspaceSlug } = seedDevelopmentData(db);
  const { added, people, workspaceId } = seedScreenshotData(db);
  console.log(`Screenshot people ready in /workspace/${workspaceSlug}: ${added} added, ${people} in all.`);
  const rooms = new Map(db.select({ id: schema.offices.id, name: schema.offices.name }).from(schema.offices).all()
    .map((room) => [room.id, room.name]));
  console.log("Being in a room is live, so sign these people in (links land in Mailpit) and walk them in:");
  for (const seat of screenshotSeats(workspaceId)) {
    const person = SCREENSHOT_PEOPLE.find((candidate) => candidate.id === seat.userId);
    console.log(`  ${person?.name} <${screenshotEmail(seat.userId)}> -> ${rooms.get(seat.officeId) ?? seat.officeId}`);
  }
} finally {
  sqlite.close();
}
