import { z } from "zod";
import { manifestFor, MAX_SELECTIONS } from "./catalog";
import { failure, type ExtensionResult, type Selection } from "./types";
export const revisionSchema = z
  .number()
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER);
export const selectionSchema = z
  .object({
    extensionId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    configVersion: revisionSchema,
    config: z.record(z.string(), z.unknown()),
  })
  .strict();
export const extensionsPatchSchema = z
  .object({
    expectedExtensionsRevision: revisionSchema,
    selections: z.array(selectionSchema).max(MAX_SELECTIONS),
  })
  .strict();
// All shipped modules currently have no options. Add per-module schemas here, never in public metadata.
const emptyConfig = z.object({}).strict();
export function supportedSelection(selection: Selection): boolean {
  const manifest = manifestFor(selection.extensionId);
  return (
    !!manifest &&
    manifest.configVersion === selection.configVersion &&
    emptyConfig.safeParse(selection.config).success
  );
}
export function validateSelections(
  input: unknown,
  saved: Selection[],
): ExtensionResult<Selection[]> {
  let bytes: number;
  try {
    bytes = new TextEncoder().encode(JSON.stringify(input)).length;
  } catch {
    return failure(
      "validation",
      "Choose extensions from the installed catalog.",
    );
  }
  if (bytes > 16 * 1024)
    return failure("validation", "The room selection is too large.");
  const parsed = z.array(selectionSchema).max(MAX_SELECTIONS).safeParse(input);
  if (!parsed.success)
    return failure(
      "validation",
      `Choose up to ${MAX_SELECTIONS} installed extensions.`,
    );
  const ids = new Set<string>();
  for (const entry of parsed.data) {
    if (ids.has(entry.extensionId))
      return failure("validation", "Choose each extension only once.");
    ids.add(entry.extensionId);
    if (new TextEncoder().encode(JSON.stringify(entry.config)).length > 2048)
      return failure("validation", "An extension configuration is too large.");
    const old = saved.find((x) => x.extensionId === entry.extensionId);
    // Retired/newer entries are exactly retainable, never reconfigured or newly added.
    if (
      !supportedSelection(entry) &&
      !(
        old &&
        old.configVersion === entry.configVersion &&
        JSON.stringify(old.config) === JSON.stringify(entry.config)
      )
    )
      return failure(
        "validation",
        "This extension or configuration is unavailable. Refresh the catalog.",
      );
  }
  return { success: true, data: parsed.data };
}
