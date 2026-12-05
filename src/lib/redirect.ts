/**
 * Where to land after signing in. An invite is the common case: someone
 * clicks /join/<code>, gets sent to the login page, and must come back to the
 * invite rather than to an empty home screen.
 */

// A stand-in origin to resolve against. Only whether the origin survives
// matters, so any origin the path cannot name would do.
const LOCAL_ORIGIN = "http://local.invalid";

/**
 * `value` if it is a path inside this app, else null. Protocol-relative
 * ("//evil.example") and backslash forms are rejected, so a redirect can never
 * leave the site.
 *
 * So is any ASCII control character: a browser's URL parser drops TAB, CR and
 * LF wherever they appear, so "/" TAB "/evil.example" reaches it as
 * "//evil.example". As a last word the value is resolved the way a browser
 * would and must keep the origin it was resolved against; what comes back is
 * that resolved path, not the input.
 */
export function safeRedirectPath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const path = value.trim();
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return null;
  if (path.length > 512) return null;
  if (/[\u0000-\u001f\u007f]/.test(path)) return null;
  let resolved: URL;
  try {
    resolved = new URL(path, LOCAL_ORIGIN);
  } catch {
    return null;
  }
  if (resolved.origin !== LOCAL_ORIGIN) return null;
  // Dot segments can collapse into a protocol-relative path: "/..//evil.example"
  // resolves to "//evil.example", which a browser reads as another site.
  const local = resolved.pathname + resolved.search + resolved.hash;
  if (local.startsWith("//") || local.startsWith("/\\")) return null;
  return local;
}
