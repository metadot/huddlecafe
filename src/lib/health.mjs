// Why /api/health answers "degraded", shared by the route
// (src/app/api/health/route.ts) and scripts/health-detail.mjs, which an
// operator or the CLI runs in the app container to see the reason the public
// answer leaves out.

/** The degraded reason for the instance settings row (undefined when there is none), or null when healthy. */
export function degradedReason(settings) {
  if (!settings) return "INSTANCE_SETTINGS_MISSING";
  return settings.recreated_at ? "INSTANCE_SETTINGS_RECREATED" : null;
}

export const DEGRADED_FIX = "save them on the Instance settings page (/admin) or with make prod-workspace-creation; docs/OPERATIONS.md#instance-settings";
