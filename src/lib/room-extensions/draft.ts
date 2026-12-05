import { sanitizeOfficeName } from "@/lib/office-name";
import { parsePlaceWord } from "@/lib/place-words";
import type { RoomPatch, RoomExtensionsSnapshot } from "./types";

/** A read can establish that the requested values are present, not who wrote them. */
export function draftIsPresent(
  patch: RoomPatch,
  current: RoomExtensionsSnapshot,
) {
  if (
    patch.name !== undefined &&
    sanitizeOfficeName(patch.name) !== current.fields.name
  )
    return false;
  if (
    patch.description !== undefined &&
    (patch.description.trim() || null) !== current.fields.description
  )
    return false;
  if (
    patch.placeWord !== undefined &&
    parsePlaceWord(patch.placeWord) !== current.fields.placeWord
  )
    return false;
  if (patch.occupancyVisibility !== undefined && patch.occupancyVisibility !== current.fields.occupancyVisibility) return false;
  if (patch.extensions) {
    const saved = current.selections.map(
      ({ extensionId, configVersion, config }) => ({
        extensionId,
        configVersion,
        config,
      }),
    );
    if (JSON.stringify(saved) !== JSON.stringify(patch.extensions.selections))
      return false;
  }
  return true;
}
