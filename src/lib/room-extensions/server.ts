import { and, asc, eq } from "drizzle-orm";
import type { db } from "@/lib/db";
import {
  offices,
  officeExtensions,
  officeStopwatches,
} from "@/lib/db/schema";
import { officeAccess } from "@/lib/access";
import { CATALOG_BUILD, ROOM_EXTENSION_CATALOG, manifestFor } from "./catalog";
import { roomExtensionsEnabled } from "./config";
import { supportedSelection, validateSelections } from "./validation";
import {
  failure,
  type ExtensionResult,
  type RoomExtensionsSnapshot,
  type Selection,
} from "./types";
type Database = Pick<typeof db, "select" | "insert" | "update" | "delete">;
/**
 * The office and the actor's effective role in its workspace, or undefined when
 * the office is missing or the actor has no access to its workspace
 * (src/lib/access: not a member, deactivated, or the workspace suspended).
 */
export function roomAuthority(tx: Database, actorId: string, officeId: string) {
  const found = officeAccess(tx, actorId, officeId);
  if (!found?.access.ok) return undefined;
  return { office: found.office, controllerName: found.tenantName, role: found.access.role };
}
export function canControlRoom(
  authority: NonNullable<ReturnType<typeof roomAuthority>>,
  actorId: string,
) {
  return (
    authority.office.ownerId === actorId ||
    authority.role === "owner" ||
    authority.role === "admin"
  );
}
function selectionsIn(tx: Database, officeId: string) {
  return tx
    .select()
    .from(officeExtensions)
    .where(eq(officeExtensions.officeId, officeId))
    .orderBy(asc(officeExtensions.sortOrder))
    .all()
    .map((row) => {
      let config: Record<string, unknown> = {};
      let readable = true;
      try {
        config = JSON.parse(row.config);
        if (!config || Array.isArray(config) || typeof config !== "object")
          readable = false;
      } catch {
        readable = false;
      }
      if (!readable) config = {};
      const entry = {
        extensionId: row.extensionId,
        displayName: row.displayName,
        configVersion: row.configVersion,
        config,
        revision: row.revision,
        instanceRevision: row.instanceRevision,
      };
      return { ...entry, available: readable && supportedSelection(entry) };
    });
}
/** Four statements, no LiveKit calls, no write on read. Doors govern admission, membership governs data. */
export function readRoomExtensions(
  tx: Database,
  actorId: string,
  officeId: string,
): ExtensionResult {
  const authority = roomAuthority(tx, actorId, officeId);
  if (!authority)
    return failure("not_found", "This room is no longer available.");
  const { office } = authority;
  const selections = selectionsIn(tx, officeId);
  const timer = tx
    .select()
    .from(officeStopwatches)
    .where(eq(officeStopwatches.officeId, officeId))
    .get();
  const enabled = roomExtensionsEnabled();
  return {
    success: true,
    data: {
      officeId,
      workspaceId: office.workspaceId,
      actorId,
      build: CATALOG_BUILD,
      availability: enabled
        ? selections.length
          ? "ready"
          : "empty"
        : "disabled",
      canControl: enabled && canControlRoom(authority, actorId),
      controllerName: authority.controllerName,
      fields: {
        occupancyVisibility: office.occupancyVisibility,
        name: office.name,
        description: office.description,
        placeWord: office.placeWord,
      },
      revisions: {
        occupancyVisibility: office.occupancyVisibilityRevision,
        name: office.nameRevision,
        description: office.descriptionRevision,
        placeWord: office.placeWordRevision,
      },
      extensionsRevision: office.extensionsRevision,
      catalog: enabled ? ROOM_EXTENSION_CATALOG : [],
      selections,
      stopwatch: timer
        ? {
            accumulatedMs: timer.accumulatedMs,
            startedAtMs: timer.startedAtMs,
            revision: timer.revision,
          }
        : null,
      serverNowMs: Date.now(),
    },
  };
}
export function applySelectionDiff(
  tx: Database,
  officeId: string,
  expectedRevision: number,
  selections: Selection[],
): ExtensionResult<number> {
  if (!roomExtensionsEnabled())
    return failure(
      "disabled",
      "Room extensions are temporarily unavailable. Your saved choices are kept.",
    );
  const current = selectionsIn(tx, officeId);
  const validated = validateSelections(selections, current);
  if (!validated.success) return validated;
  const unchanged =
    current.length === selections.length &&
    current.every((old, index) => {
      const next = selections[index];
      return (
        old.extensionId === next.extensionId &&
        old.configVersion === next.configVersion &&
        JSON.stringify(old.config) === JSON.stringify(next.config)
      );
    });
  if (unchanged) return { success: true, data: expectedRevision };
  const revision = expectedRevision + 1;
  for (const old of current)
    if (!selections.some((next) => next.extensionId === old.extensionId))
      tx.delete(officeExtensions)
        .where(
          and(
            eq(officeExtensions.officeId, officeId),
            eq(officeExtensions.extensionId, old.extensionId),
          ),
        )
        .run();
  selections.forEach((entry, sortOrder) => {
    const old = current.find((x) => x.extensionId === entry.extensionId);
    if (old) {
      const configChanged =
        old.configVersion !== entry.configVersion ||
        JSON.stringify(old.config) !== JSON.stringify(entry.config);
      tx.update(officeExtensions)
        .set({
          sortOrder,
          ...(configChanged ? {
            configVersion: entry.configVersion,
            config: JSON.stringify(entry.config),
          } : {}),
          revision: old.revision + (configChanged ? 1 : 0),
        })
        .where(
          and(
            eq(officeExtensions.officeId, officeId),
            eq(officeExtensions.extensionId, entry.extensionId),
          ),
        )
        .run();
    } else {
      tx.insert(officeExtensions)
        .values({
          officeId,
          extensionId: entry.extensionId,
          configVersion: entry.configVersion,
          config: JSON.stringify(entry.config),
          sortOrder,
          displayName: manifestFor(entry.extensionId)!.title,
          instanceRevision: revision,
        })
        .run();
      if (entry.extensionId === "stopwatch")
        tx.insert(officeStopwatches).values({ officeId }).run();
    }
  });
  tx.update(offices)
    .set({ extensionsRevision: revision })
    .where(eq(offices.id, officeId))
    .run();
  return { success: true, data: revision };
}
/** Safe fixed vocabulary only; never log submitted fields, config, credentials or error messages. */
export function unexpectedFailure(
  operation: "read" | "save" | "stopwatch",
  officeId: string,
  cause?: unknown,
) {
  const diagnosticId = crypto.randomUUID();
  console.error("[room-extensions]", {
    operation,
    officeId,
    code: "failed",
    diagnosticId,
    build: CATALOG_BUILD,
    stack:
      cause instanceof Error
        ? cause.stack
            ?.split("\n")
            .slice(1, 5)
            .map((line) => line.replace(/\([^)]*\)/g, "(location)"))
        : undefined,
  });
  return {
    ...failure(
      "failed",
      operation === "read"
        ? "We couldn’t load the room. Check again shortly."
        : "We couldn’t save the change. Your changes are still here.",
    ),
    diagnosticId,
  };
}
export function conflict(current: RoomExtensionsSnapshot, fields: string[]) {
  return {
    ...failure(
      "conflict",
      "This room changed while you were editing. Your changes are still here.",
    ),
    current,
    conflictingFields: fields,
  };
}
