// Write a release's assets from this checkout and the digests CI just pushed:
//
//   node scripts/release/render-release.mjs --tag v0.2.0 --commit <40-hex sha> \
//     --app-image ghcr.io/metadot/huddlecafe@sha256:<64 hex> \
//     --cli-image ghcr.io/metadot/huddlecafe-cli@sha256:<64 hex> --out dist/release \
//     [--origin https://github.com/<owner>/<repository>]
//
// Assets (all listed in SHA256SUMS):
// - release.json: release.base.json plus the tag, the commit, the app and CLI
//   images, and the origin: the GitHub repository that publishes the release
//   (default the public one), which install, update and restore download from.
// - install.sh: the installer bootstrap (scripts/release/install.sh) with this
//   release's tag and origin written in, so it downloads exactly this release's files.
// - huddlecafe: the host command (scripts/huddlecafe), unchanged.
// - docker-compose.production.yml: the repository's file with the build section
//   removed and every image defaulting to its digest, so the release runs exactly
//   the images it was tested with. Each default stays overridable.
// - Caddyfile and livekit.production.yaml, unchanged.
// Plus release-notes.md (not hashed): the digests, for the GitHub release body.
//
// No network and no Docker: CI resolves the digests; this only writes files.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// An optional registry port (host:port/), then name[:tag]@sha256:<64 hex>.
const DIGEST = /^(?:[a-z0-9.-]+:\d+\/)?[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const COMMIT = /^[0-9a-f]{40}$/;
const COPIED = ["Caddyfile", "livekit.production.yaml"];
const TAG_PLACEHOLDER = "__HUDDLECAFE_RELEASE_TAG__";
export const PUBLIC_ORIGIN = "https://github.com/metadot/huddlecafe";
// The same rule as GITHUB_ORIGIN in scripts/cli/test-harness.mjs.
const ORIGIN = /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const ORIGIN_LINE = `\tlocal origin="${PUBLIC_ORIGIN}"\n`;

export class ReleaseInputError extends Error {}

function need(condition, message) {
  if (!condition) throw new ReleaseInputError(message);
}

/** The tracked release.base.json, checked: every image pinned by digest. */
export function readBase(root) {
  const base = JSON.parse(fs.readFileSync(path.join(root, "release.base.json"), "utf8"));
  need(base.schema === 1, "release.base.json: schema must be 1");
  for (const name of ["livekit", "caddy", "redis"]) {
    need(DIGEST.test(base.images?.[name] ?? ""), `release.base.json: images.${name} must be pinned by digest (name[:tag]@sha256:<64 hex>)`);
  }
  need(Array.isArray(base.upgrade_from) && base.upgrade_from.every((v) => /^\d+\.\d+$/.test(v)),
    "release.base.json: upgrade_from must list minor versions such as \"0.1\"");
  return base;
}

/**
 * The repository's production Compose file as a release ships it: no build
 * section, and each image defaulting to the digest the release names. Every
 * replacement must match exactly once, so a reworded Compose file fails here
 * rather than shipping an unpinned image.
 */
export function renderCompose(text, images) {
  const replace = (pattern, value, what) => {
    const matches = text.match(new RegExp(pattern.source, "gm")) ?? [];
    need(matches.length === 1, `docker-compose.production.yml: expected one ${what}, found ${matches.length}`);
    text = text.replace(new RegExp(pattern.source, "m"), value);
  };
  replace(/^    image: huddlecafe-app:\$\{COMMIT:-latest\}$/, `    image: \${HUDDLECAFE_APP_IMAGE:-${images.app}}`, "app image line");
  // Not LIVEKIT_IMAGE: every existing .env.production sets it (a source install
  // needs it), and it would silently replace the digest the release names.
  replace(/^    image: \$\{LIVEKIT_IMAGE:[?-][^\n]*\}$/, `    image: \${HUDDLECAFE_LIVEKIT_IMAGE:-${images.livekit}}`, "LiveKit image line");
  // Nor REDIS_IMAGE and CADDY_IMAGE, which a source install may set, for the same reason.
  replace(/^    image: \$\{REDIS_IMAGE:-[^\n]*\}$/, `    image: \${HUDDLECAFE_REDIS_IMAGE:-${images.redis}}`, "Redis image line");
  replace(/^    image: \$\{CADDY_IMAGE:-[^\n]*\}$/, `    image: \${HUDDLECAFE_CADDY_IMAGE:-${images.caddy}}`, "Caddy image line");
  // The app's build section: from "    build:" to the next key at the same indent.
  replace(/^    build:\n(?: {6,}[^\n]*\n)+/, "", "app build section");
  // Comments that describe building from a checkout no longer apply.
  text = text.replace(/^ {4}# Built from this checkout[^\n]*\n(?: {4}#[^\n]*\n)*/m,
    "    # The image this release was built and tested as, by digest\n    # (HUDDLECAFE_APP_IMAGE overrides it; HUDDLECAFE_LIVEKIT_IMAGE, HUDDLECAFE_REDIS_IMAGE\n    # and HUDDLECAFE_CADDY_IMAGE override the others).\n");
  need(!/\bbuild:/.test(text) && !/\$\{COMMIT/.test(text), "docker-compose.production.yml: a build reference survived rendering");
  return text;
}

/** The bootstrap with the release's tag and origin written in (the placeholder and the origin line appear exactly once). */
export function renderBootstrap(text, tag, origin = PUBLIC_ORIGIN) {
  need(text.split(TAG_PLACEHOLDER).length === 2, `scripts/release/install.sh: expected one ${TAG_PLACEHOLDER}`);
  need(text.split(ORIGIN_LINE).length === 2, `scripts/release/install.sh: expected one line ${JSON.stringify(ORIGIN_LINE.trim())}`);
  return text.replace(TAG_PLACEHOLDER, tag).replace(ORIGIN_LINE, `\tlocal origin="${origin}"\n`);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Render every asset into outDir; returns { release, files: { name: sha256 } }. */
export function renderRelease({ root, tag, commit, appImage, cliImage, outDir, origin = PUBLIC_ORIGIN }) {
  need(TAG.test(tag ?? ""), `--tag must look like v1.2.3 (got ${JSON.stringify(tag)})`);
  need(ORIGIN.test(origin ?? ""), `--origin must be a GitHub repository's address, https://github.com/<owner>/<repository> (got ${JSON.stringify(origin)})`);
  need(COMMIT.test(commit ?? ""), "--commit must be the full 40-character commit sha");
  need(DIGEST.test(appImage ?? ""), "--app-image must name the pushed image by digest (repository@sha256:<64 hex>)");
  need(DIGEST.test(cliImage ?? ""), "--cli-image must name the pushed CLI image by digest (repository@sha256:<64 hex>)");
  const base = readBase(root);
  const images = { app: appImage, ...base.images };
  const release = {
    schema: 1,
    version: tag.slice(1),
    tag,
    commit,
    images: { app: appImage, cli: cliImage, livekit: base.images.livekit, caddy: base.images.caddy, redis: base.images.redis },
    min_shim: base.min_shim ?? null,
    upgrade_from: base.upgrade_from,
    origin,
  };

  fs.mkdirSync(outDir, { recursive: true });
  const assets = {
    "release.json": `${JSON.stringify(release, null, 2)}\n`,
    "docker-compose.production.yml": renderCompose(fs.readFileSync(path.join(root, "docker-compose.production.yml"), "utf8"), images),
    ...Object.fromEntries(COPIED.map((name) => [name, fs.readFileSync(path.join(root, name))])),
    "install.sh": renderBootstrap(fs.readFileSync(path.join(root, "scripts/release/install.sh"), "utf8"), tag, origin),
    huddlecafe: fs.readFileSync(path.join(root, "scripts/huddlecafe")),
  };
  const files = {};
  for (const [name, content] of Object.entries(assets)) {
    // The two scripts keep their execute bit, for a download run in place.
    fs.writeFileSync(path.join(outDir, name), content, { mode: name === "install.sh" || name === "huddlecafe" ? 0o755 : 0o644 });
    files[name] = sha256(typeof content === "string" ? Buffer.from(content) : content);
  }
  // sha256sum's format, so `sha256sum -c SHA256SUMS` checks a download.
  fs.writeFileSync(path.join(outDir, "SHA256SUMS"),
    Object.keys(files).sort().map((name) => `${files[name]}  ${name}\n`).join(""));
  fs.writeFileSync(path.join(outDir, "release-notes.md"), [
    `Huddle Cafe ${tag} (commit ${commit}).`,
    "",
    "Images, by digest (multi-platform: linux/amd64 and linux/arm64):",
    "",
    ...Object.entries(release.images).filter(([, ref]) => ref).map(([name, ref]) => `- ${name}: \`${ref}\``),
    "",
    "See CHANGELOG.md for what changed and how to upgrade. Verify downloaded assets with `sha256sum -c SHA256SUMS`.",
    "",
  ].join("\n"));
  return { release, files };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    need(key?.startsWith("--") && argv[i + 1] !== undefined, `unexpected argument ${JSON.stringify(key)}`);
    args[key.slice(2)] = argv[i + 1];
  }
  return args;
}

function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    const { files } = renderRelease({ root: process.cwd(), tag: args.tag, commit: args.commit, appImage: args["app-image"], cliImage: args["cli-image"], outDir: args.out ?? "dist/release",
      ...(args.origin !== undefined ? { origin: args.origin } : {}) });
    for (const [name, hash] of Object.entries(files)) console.log(`${hash}  ${name}`);
  } catch (error) {
    if (!(error instanceof ReleaseInputError)) throw error;
    console.error(`error[RELEASE_INPUT]: ${error.message}. Nothing was written to the release.`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main();
