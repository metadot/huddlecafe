import type { ExtensionModule } from "./host";
/** Only literal, deployment-reviewed module paths. Never construct an import from a saved ID. */
export const loaders: Record<string, () => Promise<ExtensionModule>> = {
  romeo: () => import("./modules/romeo"),
  marmalade: () => import("./modules/marmalade"),
  mouse: () => import("./modules/mouse"),
  ants: () => import("./modules/ants"),
  plant: () => import("./modules/plant"),
};
// Stopwatch is a typed host utility, not a generic action-dispatching module.
export const utilityIds = new Set(["stopwatch"]);
