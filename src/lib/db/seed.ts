import { and, eq, isNull, like, desc } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { nanoid } from "nanoid";
import * as schema from "./schema";
import { ensureTenantOffice } from "./tenancy";
import { uniqueSlug } from "../slug";

export function developmentWorkspace(store: Pick<BetterSQLite3Database<typeof schema>, "select">) {
  return store.select().from(schema.workspaces).where(eq(schema.workspaces.id, "dev-workspace")).get()
    ?? store.select().from(schema.workspaces).where(like(schema.workspaces.id, "dev-workspace-%"))
      .orderBy(desc(schema.workspaces.createdAt), desc(schema.workspaces.id)).limit(1).get();
}

export const developmentSharedRoomId = (workspaceId: string, index: number) =>
  workspaceId === "dev-workspace" ? `dev-office-${index}` : `${workspaceId}-shared-${index}`;

/** Add starter data once while preserving accounts, edits, and unrelated data. */
export function seedDevelopmentData(db: BetterSQLite3Database<typeof schema>) {
  if (process.env.NODE_ENV !== "development") {
    throw new Error("Development seeds are only available with NODE_ENV=development.");
  }

  return db.transaction((tx) => {
    const emptyInstall = !tx.select({ id: schema.users.id }).from(schema.users).limit(1).get();
    // Admin owns the workspace and Alex is a second admin, so two browsers can
    // be two admins with one click each on the login page.
    const seedUsers = [
      { id: "dev-admin", email: "admin@huddlecafe.local", previousEmail: "admin@dropin.local", name: "Admin", role: "user" as const },
      { id: "dev-alex", email: "alex@huddlecafe.local", previousEmail: "alex@dropin.local", name: "Alex", role: "admin" as const },
      { id: "dev-sam", email: "sam@huddlecafe.local", previousEmail: "sam@dropin.local", name: "Sam", role: "user" as const },
    ];
    const members = seedUsers.map((user) => {
      // A seed account may already exist under its fixed id (with an email from an
      // earlier seed) or under its email (an account someone created by hand).
      // Reuse the fixed id or either email; never strand a legacy login account.
      const existing =
        tx.select().from(schema.users).where(eq(schema.users.id, user.id)).get() ??
        tx.select().from(schema.users).where(eq(schema.users.email, user.email)).get() ??
        tx.select().from(schema.users).where(eq(schema.users.email, user.previousEmail)).get();
      return existing ??
        tx.insert(schema.users).values({ id: user.id, email: user.email, name: user.name }).returning().get();
    });
    const admin = members[0];
    // The fixed development Admin must be able to manage this install even
    // when INSTANCE_ADMINS is empty. Other seed accounts get no such grant.
    tx.update(schema.users).set({ instanceAdminSource: "granted" })
      .where(eq(schema.users.id, admin.id)).run();
    const fixedWorkspaceId = "dev-workspace";
    const existingWorkspace = developmentWorkspace(tx);
    // Deleted IDs remain immutable history. A replacement gets a fresh development
    // identity; repeated seeds find that identity even after its name/slug changes.
    const retired = tx.select({ sequence: schema.workspaceHistoryEvents.sequence }).from(schema.workspaceHistoryEvents)
      .where(eq(schema.workspaceHistoryEvents.workspaceId, fixedWorkspaceId)).limit(1).get();
    const workspaceId = existingWorkspace?.id ?? (retired ? `dev-workspace-${nanoid(10)}` : fixedWorkspaceId);
    const createdWorkspace = tx.insert(schema.workspaces).values({
      id: workspaceId,
      name: "Huddle Cafe Dev",
      slug: existingWorkspace?.slug ?? uniqueSlug("dev-workspace", (candidate) =>
        !!tx.select({ id: schema.workspaces.id }).from(schema.workspaces).where(eq(schema.workspaces.slug, candidate)).get()),
      inviteCode: nanoid(10),
      ownerId: admin.id,
      createdBy: admin.id,
    }).onConflictDoNothing({ target: schema.workspaces.id }).run().changes > 0;
    if (createdWorkspace && emptyInstall) {
      // Initialize local development; subsequent seeds preserve policy edits.
      tx.update(schema.instanceSettings).set({ signupPolicy: "open", workspaceCreation: "everyone" })
        .where(eq(schema.instanceSettings.id, 1)).run();
    }
    const workspace = tx.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get()!;

    // The role comes from the seed entry, not the account's id: an account the
    // seed reused by email (say, one a development login created first) keeps
    // its own id but is still that seed person.
    for (const [index, member] of members.entries()) {
      tx.insert(schema.workspaceMembers).values({
        workspaceId,
        userId: member.id,
        role: workspace.ownerId === member.id ? "owner" : seedUsers[index].role,
      }).onConflictDoNothing().run();
    }
    // Shared rooms first, then everyone's own office after them.
    const rooms = ["Common Room", "Theater", "Focus"];
    const sharedRoomId = (index: number) => developmentSharedRoomId(workspaceId, index);
    for (const [sortOrder, name] of rooms.entries()) {
      tx.insert(schema.offices).values({
        id: sharedRoomId(sortOrder),
        workspaceId,
        name,
        sortOrder,
      }).onConflictDoNothing({ target: schema.offices.id }).run();
    }
    // Invitees land in the Common Room, as in a workspace created in the app.
    // Only fills a gap, so re-seeding never overrides a later choice.
    tx.update(schema.workspaces).set({ defaultOfficeId: sharedRoomId(0) })
      .where(and(eq(schema.workspaces.id, workspaceId), isNull(schema.workspaces.defaultOfficeId))).run();
    // Every tenant has a room. Idempotent, so re-seeding never mints a second
    // office for anyone; a member made a visitor since (their room deleted)
    // stays one, without a room.
    for (const member of members) {
      const membership = tx.select({ tenancy: schema.workspaceMembers.tenancy })
        .from(schema.workspaceMembers)
        .where(and(
          eq(schema.workspaceMembers.workspaceId, workspaceId),
          eq(schema.workspaceMembers.userId, member.id),
        ))
        .get();
      if (membership?.tenancy === "tenant") {
        ensureTenantOffice(tx, { workspaceId, userId: member.id, name: member.name });
      }
    }
    // A knock-first door on Admin's office gives a second browser something to
    // knock on. Only on a new workspace: an existing database keeps its doors,
    // and an office repaired above keeps ensureTenantOffice's open default.
    if (createdWorkspace) {
      tx.update(schema.offices).set({ doorState: "ask" }).where(and(
        eq(schema.offices.workspaceId, workspaceId),
        eq(schema.offices.ownerId, admin.id),
      )).run();
    }
    return { workspaceId, workspaceSlug: workspace.slug, adminEmail: admin.email };
  });
}
