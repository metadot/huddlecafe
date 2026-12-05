import { and, eq } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema";
import { ensureTenantOffice } from "./tenancy";
import { developmentWorkspace, developmentSharedRoomId } from "./seed";

type Door = (typeof schema.offices.$inferSelect)["doorState"];

/**
 * Invented people for the README screenshots: no real person's name or face.
 * Their addresses are on the local domain, so a Gravatar lookup 404s and each
 * face is an initials tile.
 */
export const SCREENSHOT_PEOPLE: {
  id: string;
  name: string;
  sign: string;
  door: Door;
  status: { text: string; emoji: string };
}[] = [
  { id: "shot-mara", name: "Mara Okonkwo-Lind", sign: "Studio", door: "open", status: { text: "Sketching the new onboarding", emoji: "🎨" } },
  { id: "shot-theo", name: "Theo Varga", sign: "Workshop", door: "ask", status: { text: "Heads down until 3", emoji: "🎧" } },
  { id: "shot-priya", name: "Priya Ashdown", sign: "Lab", door: "open", status: { text: "Pairing, come say hi", emoji: "👋" } },
  { id: "shot-jonah", name: "Jonah Bellweather", sign: "Den", door: "closed", status: { text: "Interviewing", emoji: "🗣️" } },
  { id: "shot-ines", name: "Ines Okafor-Hale", sign: "Desk", door: "open", status: { text: "Release notes", emoji: "📝" } },
  { id: "shot-kenji", name: "Kenji Moreau", sign: "Garage", door: "ask", status: { text: "Fixing the build", emoji: "🔧" } },
  { id: "shot-lucia", name: "Lucia Thornbury", sign: "Nook", door: "open", status: { text: "Back from lunch", emoji: "🥗" } },
  { id: "shot-omar", name: "Omar Fairlie", sign: "Treehouse", door: "closed", status: { text: "Out until Monday", emoji: "🌴" } },
  { id: "shot-wren", name: "Wren Castellanos", sign: "Corner", door: "ask", status: { text: "Writing", emoji: "✍️" } },
  { id: "shot-nadia", name: "Nadia Brightwater", sign: "Hideout", door: "open", status: { text: "Planning Q3", emoji: "🗺️" } },
];

/**
 * Who sits in which shared room for the floor shot. Being in a room is live
 * LiveKit state, not a row, so the seed cannot place anyone: sign in as these
 * people (the magic link lands in Mailpit) and walk them in.
 */
const seats = [
  { userId: "shot-mara", room: 0 },
  { userId: "shot-priya", room: 0 },
  { userId: "shot-lucia", room: 0 },
  { userId: "shot-ines", room: 1 },
  { userId: "shot-nadia", room: 1 },
];
export const screenshotSeats = (workspaceId: string) => seats.map(({ userId, room }) => ({ userId, officeId: developmentSharedRoomId(workspaceId, room) }));
export const SCREENSHOT_SEATS = screenshotSeats("dev-workspace");

export const screenshotEmail = (id: string) => `${id.replace(/^shot-/, "")}@huddlecafe.local`;

/**
 * Add the screenshot people to the development workspace, once. Run after
 * `seedDevelopmentData`, which makes that workspace. A person, sign, door or
 * status that already exists is left as it is, so edits survive a re-run.
 */
export function seedScreenshotData(db: BetterSQLite3Database<typeof schema>) {
  if (process.env.NODE_ENV !== "development") {
    throw new Error("Development seeds are only available with NODE_ENV=development.");
  }

  return db.transaction((tx) => {
    const workspace = developmentWorkspace(tx);
    if (!workspace) {
      throw new Error("Run the development seed first: the screenshot seed adds people to its workspace.");
    }
    const workspaceId = workspace.id;

    let added = 0;
    for (const person of SCREENSHOT_PEOPLE) {
      const email = screenshotEmail(person.id);
      let user =
        tx.select().from(schema.users).where(eq(schema.users.id, person.id)).get() ??
        tx.select().from(schema.users).where(eq(schema.users.email, email)).get();
      if (!user) {
        user = tx.insert(schema.users).values({
          id: person.id,
          email,
          name: person.name,
          statusText: person.status.text,
          statusEmoji: person.status.emoji,
        }).returning().get();
        added++;
      }

      tx.insert(schema.workspaceMembers).values({ workspaceId, userId: user.id, role: "user" })
        .onConflictDoNothing().run();
      const membership = tx.select({ tenancy: schema.workspaceMembers.tenancy })
        .from(schema.workspaceMembers)
        .where(and(eq(schema.workspaceMembers.workspaceId, workspaceId), eq(schema.workspaceMembers.userId, user.id)))
        .get();
      if (membership?.tenancy !== "tenant") continue;

      const hadOffice = tx.select({ id: schema.offices.id }).from(schema.offices)
        .where(and(eq(schema.offices.workspaceId, workspaceId), eq(schema.offices.ownerId, user.id)))
        .get();
      const officeId = ensureTenantOffice(tx, { workspaceId, userId: user.id, name: user.name });
      if (!hadOffice) {
        tx.update(schema.offices).set({ placeWord: person.sign, doorState: person.door })
          .where(eq(schema.offices.id, officeId)).run();
      }
    }
    return { workspaceId, added, people: SCREENSHOT_PEOPLE.length };
  });
}
