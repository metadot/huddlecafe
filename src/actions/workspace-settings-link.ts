"use server";

import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
import { getCurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { users, workspaces } from "@/lib/db/schema";
import { workspaceAccess } from "@/lib/access";
import { readSettingsLinkConfig, workspaceSettingsUrl } from "@/lib/workspace-settings-link.mjs";

export type SettingsLinkResult = { success: true; url: string } | { success: false; code: string; error: string; requestId?: string };

/** Fresh activation only: never put an expiring bearer URL into server-rendered markup. */
export async function getWorkspaceSettingsLink(workspaceId: string): Promise<SettingsLinkResult> {
  const requestId = nanoid(12);
  try {
    const user = await getCurrentUser();
    if (!user) return { success: false, code: "UNAUTHENTICATED", error: "Sign in again to open settings." };
    return db.transaction((tx): SettingsLinkResult => {
      const access = workspaceAccess(tx, user.id, workspaceId);
      if (!access.ok) return { success: false, code: access.reason === "suspended" ? "WORKSPACE_SUSPENDED" : "OWNER_PROTECTED", error: "Settings are unavailable. Ask the workspace operator." };
      const workspace = tx.select({ ownerId: workspaces.ownerId }).from(workspaces).where(eq(workspaces.id, workspaceId)).get();
      const owner = tx.select({ email: users.email, status: users.status }).from(users).where(eq(users.id, user.id)).get();
      if (!workspace || workspace.ownerId !== user.id || !owner || owner.status !== "active") return { success: false, code: "OWNER_PROTECTED", error: "Only the current owner can open these settings." };
      const config = readSettingsLinkConfig();
      if (!config) throw new Error("SETTINGS_NOT_CONFIGURED");
      return { success: true, url: workspaceSettingsUrl(config, { workspaceId, email: owner.email }) };
    });
  } catch {
    console.error(JSON.stringify({ service: "workspace_settings_handoff", request_id: requestId, outcome: "SETTINGS_HANDOFF_FAILED" }));
    return { success: false, code: "SETTINGS_HANDOFF_FAILED", error: "Couldn’t open settings. Try again.", requestId };
  }
}
