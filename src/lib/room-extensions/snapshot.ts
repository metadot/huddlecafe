import type { RoomExtensionsSnapshot } from "./types";
/** Authority always comes from the fresh read, independently of database revisions. */
export function mergeSnapshot(
  old: RoomExtensionsSnapshot | null,
  fresh: RoomExtensionsSnapshot,
): RoomExtensionsSnapshot {
  if (!old || old.officeId !== fresh.officeId) return fresh;
  if (fresh.extensionsRevision < old.extensionsRevision)
    return {
      ...fresh,
      extensionsRevision: old.extensionsRevision,
      selections: old.selections.map((entry) => ({
        ...entry,
        available:
          entry.available &&
          fresh.catalog.some(
            (manifest) =>
              manifest.id === entry.extensionId &&
              manifest.configVersion === entry.configVersion,
          ),
      })),
      stopwatch: old.stopwatch,
      fields: old.fields,
      revisions: old.revisions,
      serverNowMs: old.serverNowMs,
    };
  const instance = (s: RoomExtensionsSnapshot) =>
    s.selections.find((x) => x.extensionId === "stopwatch")?.instanceRevision;
  const timer =
    instance(old) === instance(fresh) &&
    old.stopwatch &&
    fresh.stopwatch &&
    fresh.stopwatch.revision < old.stopwatch.revision
      ? old.stopwatch
      : fresh.stopwatch;
  const fields = { ...fresh.fields },
    revisions = { ...fresh.revisions };
  for (const field of ["name", "description", "placeWord", "occupancyVisibility"] as const)
    if (old.revisions?.[field] > fresh.revisions?.[field]) {
      Object.assign(fields, { [field]: old.fields[field] });
      revisions[field] = old.revisions[field];
    }
  return { ...fresh, fields, revisions, stopwatch: timer };
}
