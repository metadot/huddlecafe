import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { applyMigrations } from "../../src/lib/db/apply-migrations.mjs";
import { loader } from "./source-loader.mjs";

export function onboardingFixture(t) {
  const sqlite = new Database(":memory:");
  t.after(() => sqlite.close());
  applyMigrations(sqlite, "drizzle");
  sqlite.pragma("foreign_keys = ON");
  const schema = loader({})("src/lib/db/schema.ts");
  const db = drizzle(sqlite, { schema });
  db.insert(schema.users).values(["owner", "member", "other"].map((id) => ({ id, email: `${id}@example.com`, name: id, createdAt: new Date(0) }))).run();
  sqlite.exec("UPDATE instance_settings SET workspace_creation='everyone';");
  db.insert(schema.workspaces).values({ id: "ws", slug: "team", name: "Team", inviteCode: "code", ownerId: "owner", firstTeamPending: true }).run();
  db.insert(schema.workspaceMembers).values({ workspaceId: "ws", userId: "owner", role: "owner" }).run();
  db.insert(schema.offices).values({ id: "common", workspaceId: "ws", name: "Common Room", sortOrder: 0 }).run();
  sqlite.exec("UPDATE workspaces SET default_office_id='common' WHERE id='ws'");
  const load = (userId = "owner", extra = {}) => loader({
    "@/lib/db": { db }, "@/lib/db/schema": schema,
    "@/lib/auth": { getCurrentUser: async () => db.select().from(schema.users).all().find((user) => user.id === userId) ?? null },
    "@/lib/livekit/eviction": {}, "@/lib/livekit/workspace-effects": {},
    "next/cache": { revalidatePath() {} }, ...extra,
  });
  return { db, sqlite, schema, load };
}
