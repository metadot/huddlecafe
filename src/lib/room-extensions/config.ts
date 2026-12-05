let warnedInvalid = false;
/** Runtime, server-only configuration: never substitute this into a client bundle. */
export function roomExtensionsEnabled(
  value = process.env.ROOM_EXTENSIONS_ENABLED,
): boolean {
  if (value === undefined || value === "true") return true;
  if (value !== "false" && !warnedInvalid) {
    warnedInvalid = true;
    console.warn("[room-extensions]", {
      operation: "configuration",
      code: "invalid_flag",
      variable: "ROOM_EXTENSIONS_ENABLED",
    });
  }
  return false;
}
