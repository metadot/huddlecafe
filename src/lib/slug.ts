/**
 * Workspace URLs are slugs ("/workspace/acme-design"), not opaque keys. The
 * slug is derived from the name once, at creation, and then only changes when
 * an owner edits it: renaming a workspace must not break links people saved.
 */

export const MAX_SLUG_LENGTH = 48;

/**
 * A lowercase, hyphenated, ASCII-safe form of `value`. Accents are folded, so
 * "Équipe Café" becomes "equipe-cafe" rather than a percent-encoded URL.
 * Returns an empty string when nothing usable survives (e.g. an emoji-only
 * name); callers decide the fallback.
 */
export function slugify(value: string): string {
  return value
    .normalize("NFKD")
    // Drop the combining marks that NFKD split off, so "é" folds to "e".
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, "");
}

/** Whether `value` is already a canonical slug, for validating owner edits. */
export function isSlug(value: string): boolean {
  return value.length > 0 && value.length <= MAX_SLUG_LENGTH && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

/**
 * The first of `base`, `base-2`, `base-3`, … that `isTaken` rejects. `base`
 * falls back to `fallback` when the name has no slug-able characters.
 */
export function uniqueSlug(
  base: string,
  isTaken: (candidate: string) => boolean,
  fallback = "workspace"
): string {
  const root = slugify(base) || fallback;
  if (!isTaken(root)) return root;
  for (let suffix = 2; suffix < 1000; suffix++) {
    // Keep room for the suffix rather than overflowing the column.
    const candidate = `${root.slice(0, MAX_SLUG_LENGTH - String(suffix).length - 1)}-${suffix}`;
    if (!isTaken(candidate)) return candidate;
  }
  throw new Error(`Could not derive a unique slug from "${base}"`);
}

/** The canonical path of a workspace, used for links and revalidation. */
export function workspacePath(slug: string, ...segments: string[]): string {
  return ["/workspace", encodeURIComponent(slug), ...segments].join("/");
}
