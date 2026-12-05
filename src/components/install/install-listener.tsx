"use client";

import { useEffect } from "react";
import { subscribeToInstallBand } from "@/lib/install";

/**
 * Chrome offers its install prompt once per page load, and someone signing in
 * reaches the app by a client-side move from /auth/verify, so the band's own
 * module may not be loaded yet when the prompt arrives. Mounted in the root
 * layout, this loads it (and its listeners) on every page.
 */
export function InstallListener() {
  useEffect(() => subscribeToInstallBand(() => {}), []);
  return null;
}
