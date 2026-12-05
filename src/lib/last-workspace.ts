/**
 * The workspace this browser last looked at, remembered in a cookie.
 *
 * The theme is chosen by a workspace, but some pages (a DM view, the app
 * shell around one) live outside any workspace route, where the path
 * carries no slug. Without a memory those pages resolve to the app
 * default, so they visibly flip whenever the root layout re-renders —
 * after posting a message, or on reload. The proxy records the workspace
 * when a page of it is requested (never on a server action: see the note
 * in proxy.ts); the root layout reads it back as a fallback.
 *
 * The cookie is a hint, never an authority: the layout's lookup stays
 * membership-gated, so a remembered workspace the person has left (or a
 * cookie edited by hand) paints nothing but the default.
 */
export const LAST_WORKSPACE_COOKIE = "last_workspace";

/** A canonical slug is [a-z0-9-] (see src/lib/slug.ts). */
const SLUG_SHAPE = /^[a-z0-9-]+$/;

/**
 * The slug whose theme a page wears: the one in the path on a workspace
 * route, otherwise the remembered workspace, otherwise none.
 */
export function workspaceSlugForTheme(
  headerSlug: string | null | undefined,
  cookieSlug: string | null | undefined
): string | null {
  if (headerSlug && SLUG_SHAPE.test(headerSlug)) return headerSlug;
  if (cookieSlug && SLUG_SHAPE.test(cookieSlug)) return cookieSlug;
  return null;
}
