import type { ExtensionManifest } from "./catalog";
export type OccupancyVisibility = "people" | "count" | "presence";
export type RoomField = "name" | "description" | "placeWord" | "occupancyVisibility";
export type FieldBaseline = { value: string | null; revision: number };
export type Selection = {
  extensionId: string;
  configVersion: number;
  config: Record<string, unknown>;
};
export type SavedSelection = Selection & {
  displayName: string;
  revision: number;
  instanceRevision: number;
  available: boolean;
};
export type StopwatchState = {
  accumulatedMs: number;
  startedAtMs: number | null;
  revision: number;
};
export type RoomExtensionsSnapshot = {
  officeId: string;
  workspaceId: string;
  actorId: string;
  build: string;
  availability: "ready" | "empty" | "disabled";
  canControl: boolean;
  controllerName: string | null;
  fields: {
    occupancyVisibility: OccupancyVisibility;
    name: string;
    description: string | null;
    placeWord: string | null;
  };
  revisions: Record<RoomField, number>;
  extensionsRevision: number;
  catalog: readonly ExtensionManifest[];
  selections: SavedSelection[];
  stopwatch: StopwatchState | null;
  serverNowMs: number;
};
export type ExtensionCode =
  | "validation"
  | "unauthenticated"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "disabled"
  | "failed";
export type ExtensionFailure = {
  success: false;
  error: string;
  code: ExtensionCode;
  docs: string;
  recovery: "correct" | "read" | "sign_in" | "operator";
  diagnosticId?: string;
  current?: RoomExtensionsSnapshot;
  conflictingFields?: string[];
};
export type ExtensionResult<T = RoomExtensionsSnapshot> =
  { success: true; data: T } | ExtensionFailure;
export type RoomPatch = {
  occupancyVisibility?: OccupancyVisibility;
  name?: string;
  description?: string;
  placeWord?: string;
  baselines?: Partial<Record<RoomField, FieldBaseline>>;
  extensions?: { expectedExtensionsRevision: number; selections: Selection[] };
};
export type StopwatchCommand = {
  command: "start" | "pause" | "reset";
  expectedExtensionsRevision: number;
  expectedStopwatchRevision: number;
};
// package.json's repository.url, written out because this module reaches client
// bundles; tests/docs-links.test.mjs keeps the two in step.
const ROOM_EXTENSIONS_DOCS = "https://github.com/metadot/huddlecafe/blob/main/docs/ROOM_EXTENSIONS.md";
export function failure(code: ExtensionCode, error: string): ExtensionFailure {
  return {
    success: false,
    code,
    error,
    docs: `${ROOM_EXTENSIONS_DOCS}#${code}`,
    recovery:
      code === "unauthenticated"
        ? "sign_in"
        : code === "validation"
          ? "correct"
          : code === "disabled" || code === "failed"
            ? "operator"
            : "read",
  };
}
