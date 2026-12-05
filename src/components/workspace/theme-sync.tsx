"use client";

import { useEffect } from "react";
import { resolveTheme } from "@/lib/themes";

/**
 * Keep `<html data-theme>` on the workspace you are actually looking at.
 *
 * The root layout resolves the theme per request, which is right for a fresh load and
 * avoids a flash of the default palette. But Next reuses the root layout across a
 * client-side navigation, so following a link from one workspace to another leaves the
 * previous workspace's palette on the document until something forces a reload:
 * verified by loading a Tokyo Night workspace, clicking through to a Gruvbox one, and
 * watching it stay Tokyo Night until refresh.
 *
 * This runs under the workspace segment, so it corrects the attribute whenever the
 * effective theme for the person looking (their own choice, else the workspace's)
 * differs from what the document is wearing. Callers pass that effective theme —
 * see `effectiveTheme` in src/lib/effective-theme.ts. It renders nothing and
 * never owns the first paint.
 *
 * The id is resolved here rather than trusted, for the same reason the server resolves
 * it: a workspace row can hold the id of a theme that has since been removed. On the
 * server that falls back to the default; writing the stored id straight through would
 * undo that and leave the document wearing a name no stylesheet answers to. Because
 * `:root:not([data-theme])` is what carries the fallback palette, an unrecognised value
 * is worse than a wrong one — every token goes unset and the page loses its colours
 * entirely. Resolving inside the component means no call site can get this wrong.
 */
export function ThemeSync({ theme }: { theme: string }) {
  const resolved = resolveTheme(theme);

  useEffect(() => {
    const root = document.documentElement;
    if (root.dataset.theme !== resolved) root.dataset.theme = resolved;
  }, [resolved]);

  return null;
}
