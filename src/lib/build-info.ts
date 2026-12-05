import packageJson from "../../package.json";

/** The commit the image was built from, or null when it names none (`make dev`). */
export function buildCommit(): string | null {
  const commit = process.env.APP_COMMIT?.trim() ?? "";
  return /^[0-9a-f]{7,40}$/i.test(commit) ? commit : null;
}

/**
 * Which build this server runs, for the line at the foot of Your settings and
 * on Instance settings: "0.2.0 · e023a13". The commit comes from the image
 * (APP_COMMIT, Dockerfile), as in /api/health; a build that names none, such
 * as `make dev`, shows the version and "development build" or "unknown build".
 * Read at run time, on the server.
 */
export function buildLabel(): string {
  const commit = buildCommit();
  if (commit) return `${packageJson.version} · ${commit.slice(0, 7)}`;
  return `${packageJson.version} · ${process.env.NODE_ENV === "development" ? "development build" : "unknown build"}`;
}
