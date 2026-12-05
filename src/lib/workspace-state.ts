import { eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { instanceSettings, offices, workspaces } from "@/lib/db/schema";
import { workspacePresentationRows } from "@/lib/access";
import { effectiveTheme } from "@/lib/effective-theme";
import { OFFICE_ROOM_PREFIX } from "@/lib/livekit";
import { readSettingsLinkConfig } from "@/lib/workspace-settings-link.mjs";
import { readAuthMetadata } from "@/lib/auth-metadata.mjs";
import type { MemberWorkspaceState } from "./workspace-state-types";

function states(userId: string, ids: string[]): MemberWorkspaceState[] {
  const rows = workspacePresentationRows(db, userId, ids);
  if (!rows.length) return [];
  const contact = readAuthMetadata().contact || db.select({ contact: instanceSettings.signupContact }).from(instanceSettings).where(eq(instanceSettings.id, 1)).get()?.contact || null;
  const config = rows.some((row) => row.role === "owner" && !row.suspendedAt) ? readSettingsLinkConfig() : null;
  return rows.map((row) => ({ id: row.id, readerId: userId, name: row.name, slug: row.slug,
    theme: effectiveTheme(row.memberTheme, row.theme), role: row.role,
    status: row.suspendedAt ? "suspended" : row.roomsClosedAt ? "closed" : "open",
    reason: row.suspendedAt ? row.suspendedReason : null, contact: row.suspendedAt ? contact : null,
    notice: !row.suspendedAt && row.role !== "user" && row.noticeText !== null ? { text: row.noticeText,
      link_url: row.role === "owner" ? row.noticeLinkUrl : null, link_label: row.noticeLinkLabel ?? "Open" } : null,
    settingsLinkLabel: !row.suspendedAt && row.role === "owner" ? config?.label ?? null : null,
  }));
}

export function memberWorkspaceState(userId: string, workspaceId: string): MemberWorkspaceState | null {
  return states(userId, [workspaceId])[0] ?? null;
}
export function memberWorkspaceStateForSegment(userId: string, segment: string): MemberWorkspaceState | null {
  const row = db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.slug, segment)).get()
    ?? db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, segment)).get();
  return row ? memberWorkspaceState(userId, row.id) : null;
}
export function memberStatesForRooms(userId: string, roomNames: string[]): Record<string, MemberWorkspaceState> {
  const ids = roomNames.filter((room) => room.startsWith(OFFICE_ROOM_PREFIX)).map((room) => room.slice(OFFICE_ROOM_PREFIX.length));
  if (!ids.length) return {};
  const rooms = db.select({ id: offices.id, workspaceId: offices.workspaceId }).from(offices).where(inArray(offices.id, ids)).all();
  const byWorkspace = new Map(states(userId, [...new Set(rooms.map((room) => room.workspaceId))]).map((state) => [state.id, state]));
  const result: Record<string, MemberWorkspaceState> = {};
  for (const room of rooms) { const state = byWorkspace.get(room.workspaceId); if (state) result[`${OFFICE_ROOM_PREFIX}${room.id}`] = state; }
  return result;
}
