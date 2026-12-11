import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readBase, renderBootstrap, renderCompose, renderRelease, ReleaseInputError } from "../scripts/release/render-release.mjs";

const root = process.cwd();
const APP = `ghcr.io/metadot/huddlecafe@sha256:${"a".repeat(64)}`;
const CLI = `ghcr.io/metadot/huddlecafe-cli@sha256:${"c".repeat(64)}`;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const ASSETS = ["Caddyfile", "SHA256SUMS", "docker-compose.production.yml", "huddlecafe", "install.sh", "livekit.production.yaml", "release.json"];
const hasCompose = spawnSync("docker", ["compose", "version"]).status === 0;

function rendered(t, overrides = {}) {
  const outDir = mkdtempSync(path.join(tmpdir(), "huddlecafe-release-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const result = renderRelease({ root, tag: "v0.2.0", commit: COMMIT, appImage: APP, cliImage: CLI, outDir, ...overrides });
  return { outDir, ...result, read: (name) => readFileSync(path.join(outDir, name), "utf8") };
}

// Value: protects=a release names exactly the images it was built and tested with, and a download can be
// checked; fails_when=release.json drops an image, SHA256SUMS misses or mis-hashes an asset, or the shipped
// Compose file keeps a build section or an unpinned image; why_new=new release assets; seam=none;
// no_claim=the registry holding those digests (the workflow's verify step)
test("a release names every image by digest, ships a Compose file that cannot build, and checksums every asset", (t) => {
  const { outDir, release, files, read } = rendered(t);
  const base = JSON.parse(readFileSync(path.join(root, "release.base.json"), "utf8"));
  assert.deepEqual(release, {
    schema: 1, version: "0.2.0", tag: "v0.2.0", commit: COMMIT,
    images: { app: APP, cli: CLI, ...base.images },
    min_shim: base.min_shim, upgrade_from: base.upgrade_from, origin: "https://github.com/metadot/huddlecafe",
  });
  assert.deepEqual(JSON.parse(read("release.json")), release);

  const sums = read("SHA256SUMS").trim().split("\n").map((line) => line.split("  "));
  assert.deepEqual(sums.map(([, name]) => name), ASSETS.filter((name) => name !== "SHA256SUMS"));
  for (const [hash, name] of sums) {
    assert.equal(hash, createHash("sha256").update(readFileSync(path.join(outDir, name))).digest("hex"), name);
    assert.equal(files[name], hash);
  }
  assert.equal(read("Caddyfile"), readFileSync(path.join(root, "Caddyfile"), "utf8"));
  // Value: protects=the installer bootstrap downloads exactly this release's files and the host command ships
  // unchanged, both runnable in place; fails_when=the tag is not written in, the placeholder survives, the shim
  // differs from scripts/huddlecafe, or either loses its execute bit; why_new=new release assets; seam=none;
  // no_claim=the bootstrap's behaviour (tests/bootstrap.test.mjs)
  assert.match(read("install.sh"), /^\tlocal tag="v0\.2\.0"$/m);
  assert.doesNotMatch(read("install.sh"), /__HUDDLECAFE_RELEASE_TAG__/);
  assert.match(read("install.sh"), /^\tlocal origin="https:\/\/github\.com\/metadot\/huddlecafe"$/m, "the public repository by default");
  assert.equal(read("huddlecafe"), readFileSync(path.join(root, "scripts/huddlecafe"), "utf8"));
  for (const name of ["install.sh", "huddlecafe"]) assert.equal(statSync(path.join(outDir, name)).mode & 0o111, 0o111, `${name} is executable`);

  const compose = read("docker-compose.production.yml");
  assert.doesNotMatch(compose, /build:|\$\{COMMIT/);
  for (const ref of [APP, ...Object.values(base.images)]) assert.ok(compose.includes(`:-${ref}}`), `defaults to ${ref}`);
  // Added by a coverage audit.
  // Value: protects=the override names docs/RELEASING.md gives (HUDDLECAFE_APP_IMAGE, HUDDLECAFE_LIVEKIT_IMAGE),
  // and LiveKit not keyed on LIVEKIT_IMAGE, even where docker compose is missing; fails_when=either rendered
  // variable is renamed or LiveKit goes back to LIVEKIT_IMAGE; why_new=the row above checks only the default
  // digests, and the Compose test below skips without docker; seam=none; no_claim=Compose's interpolation (the test below)
  assert.ok(compose.includes(`image: \${HUDDLECAFE_APP_IMAGE:-${APP}}`), "HUDDLECAFE_APP_IMAGE overrides the app");
  assert.ok(compose.includes(`image: \${HUDDLECAFE_LIVEKIT_IMAGE:-${base.images.livekit}}`), "HUDDLECAFE_LIVEKIT_IMAGE overrides LiveKit");
  assert.ok(compose.includes(`image: \${HUDDLECAFE_REDIS_IMAGE:-${base.images.redis}}`), "HUDDLECAFE_REDIS_IMAGE overrides Redis");
  assert.ok(compose.includes(`image: \${HUDDLECAFE_CADDY_IMAGE:-${base.images.caddy}}`), "HUDDLECAFE_CADDY_IMAGE overrides Caddy");
  assert.doesNotMatch(compose, /\$\{(LIVEKIT|REDIS|CADDY)_IMAGE\b/, "a source install's LIVEKIT_IMAGE, REDIS_IMAGE and CADDY_IMAGE are not read");
  assert.match(read("release-notes.md"), new RegExp(`app: \`${APP.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\``));
});

// Value: protects=an install from the release assets runs the published images, not a local build or a
// floating tag; fails_when=Compose resolves any service to a non-digest image; why_new=new asset;
// seam=the docker CLI (skipped where it is missing); no_claim=a running daemon
test("Compose resolves every service of the shipped file to a digest", { skip: !hasCompose && "docker compose is not available" }, (t) => {
  const { outDir } = rendered(t);
  // The example every install copies, LIVEKIT_IMAGE (a floating tag) included:
  // found in review, it must not replace the digest the release names.
  const env = path.join(root, ".env.production.example");
  assert.match(readFileSync(env, "utf8"), /^LIVEKIT_IMAGE=/m);
  const result = spawnSync("docker", ["compose", "--project-directory", outDir, "--env-file", env, "-f", path.join(outDir, "docker-compose.production.yml"), "config", "--format", "json"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const services = JSON.parse(result.stdout).services;
  assert.deepEqual(Object.keys(services).sort(), ["app", "caddy", "livekit", "redis"]);
  for (const [name, service] of Object.entries(services)) {
    assert.match(service.image, /@sha256:[0-9a-f]{64}$/, `${name} runs a digest`);
    assert.equal(service.build, undefined, `${name} cannot build`);
  }
  assert.equal(services.app.image, APP);
  assert.equal(services.livekit.image, readBase(root).images.livekit, "LIVEKIT_IMAGE does not override a release's LiveKit");
});

// Value: protects=a release is never cut from a bad tag, a short commit or an unpinned image, and a reworded
// Compose file fails the release instead of shipping an unpinned image; fails_when=validation or the
// one-match rule is loosened; why_new=new script; seam=none; no_claim=none beyond protects
test("bad inputs and an unrecognised Compose file stop the release before anything is written", (t) => {
  for (const [overrides, message] of [
    [{ tag: "0.2.0" }, /--tag must look like v1\.2\.3/],
    [{ tag: "v0.2" }, /--tag/],
    [{ tag: "v01.2.3" }, /--tag/],
    [{ commit: "abc123" }, /--commit must be the full 40-character/],
    [{ appImage: "ghcr.io/metadot/huddlecafe:v0.2.0" }, /--app-image must name the pushed image by digest/],
    [{ appImage: `ghcr.io/metadot/huddlecafe@sha256:${"a".repeat(63)}` }, /--app-image/],
    [{ cliImage: undefined }, /--cli-image must name the pushed CLI image by digest/],
    [{ cliImage: "ghcr.io/metadot/huddlecafe-cli:v0.2.0" }, /--cli-image/],
  ]) {
    assert.throws(() => rendered(t, overrides), (error) => error instanceof ReleaseInputError && message.test(error.message), JSON.stringify(overrides));
  }
  const compose = readFileSync(path.join(root, "docker-compose.production.yml"), "utf8");
  const images = { app: APP, ...readBase(root).images };
  assert.throws(() => renderCompose(compose.replace(/^ {4}image: \$\{CADDY_IMAGE[^\n]*\n/m, "    image: caddy:2-alpine\n"), images), /expected one Caddy image line, found 0/);
  assert.throws(() => renderCompose(`${compose}\n  extra:\n    image: \${REDIS_IMAGE:-redis}\n`, images), /expected one Redis image line, found 2/);
  // Added by a coverage audit.
  // Value: protects=a build section on any other service also stops the release; fails_when=the
  // "build reference survived" check is removed; why_new=rows above reach only the per-line match rule;
  // seam=none; no_claim=none beyond protects
  assert.throws(() => renderCompose(compose.replace(/^ {2}redis:\n/m, "  redis:\n    build: ./redis\n"), images), /a build reference survived rendering/);
  assert.throws(() => renderBootstrap("no placeholder", "v0.2.0"), /expected one __HUDDLECAFE_RELEASE_TAG__/);

  const cli = spawnSync(process.execPath, ["scripts/release/render-release.mjs", "--tag", "nope", "--commit", COMMIT, "--app-image", APP, "--cli-image", CLI, "--out", path.join(tmpdir(), "never-written")], { encoding: "utf8" });
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /^error\[RELEASE_INPUT\]: --tag must look like v1\.2\.3.*Nothing was written/m);
});

// Value: protects=the command line the release job runs (--app-image, --cli-image, --out) writes a release naming
// both images and prints every asset's checksum; fails_when=main() drops or misnames an option, so a tag push fails
// only in CI; why_new=the CLI was run only with a bad tag; seam=none; no_claim=CI's digests or GitHub's upload
test("the release job's command line writes a release naming both images", (t) => {
  const outDir = mkdtempSync(path.join(tmpdir(), "huddlecafe-release-cli-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ["scripts/release/render-release.mjs", "--tag", "v0.2.0", "--commit", COMMIT, "--app-image", APP, "--cli-image", CLI, "--out", outDir], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const release = JSON.parse(readFileSync(path.join(outDir, "release.json"), "utf8"));
  assert.equal(release.images.app, APP);
  assert.equal(release.images.cli, CLI);
  const printed = result.stdout.trim().split("\n").map((line) => line.split("  ")[1]).sort();
  assert.deepEqual(printed, ASSETS.filter((name) => name !== "SHA256SUMS"), "a checksum line per hashed asset");
  const sorted = (text) => text.trim().split("\n").sort();
  assert.deepEqual(sorted(result.stdout), sorted(readFileSync(path.join(outDir, "SHA256SUMS"), "utf8")), "the checksums SHA256SUMS lists");
  const origin = "https://github.com/example-owner/huddlecafe-rehearsal";
  const named = spawnSync(process.execPath, ["scripts/release/render-release.mjs", "--tag", "v0.2.0", "--commit", COMMIT, "--app-image", APP, "--cli-image", CLI, "--origin", origin, "--out", outDir], { encoding: "utf8" });
  assert.equal(named.status, 0, named.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(outDir, "release.json"), "utf8")).origin, origin, "--origin reaches release.json");
});

// Value: protects=a source install and a release run the same pinned Caddy, Redis and recommended LiveKit;
// fails_when=one pin is bumped without the others; why_new=pins moved from floating tags to digests;
// seam=the files as text; no_claim=the digests still exist upstream
test("the repository's pins agree with release.base.json", () => {
  const base = readBase(root);
  const compose = readFileSync(path.join(root, "docker-compose.production.yml"), "utf8");
  assert.ok(compose.includes(`\${REDIS_IMAGE:-${base.images.redis}}`));
  assert.ok(compose.includes(`\${CADDY_IMAGE:-${base.images.caddy}}`));
  const livekitTag = base.images.livekit.match(/livekit-server:(v[\d.]+)@/)[1];
  assert.match(readFileSync(path.join(root, ".env.production.example"), "utf8"), new RegExp(`^LIVEKIT_IMAGE=livekit/livekit-server:${livekitTag}$`, "m"));
  assert.match(readFileSync(path.join(root, "docker-compose.yml"), "utf8"), new RegExp(`image: livekit/livekit-server:${livekitTag}$`, "m"));
  // Added by a coverage audit.
  // Value: protects=the env check's LIVEKIT_IMAGE fix hint recommends the pinned LiveKit; fails_when=a LiveKit
  // bump leaves the hint on the old tag; why_new=rows above check the example and dev Compose only;
  // seam=the file as text; no_claim=none beyond protects
  assert.ok(readFileSync(path.join(root, "scripts/check-production-env.mjs"), "utf8").includes(`"a pinned tag, e.g. livekit/livekit-server:${livekitTag}"`));
});

// Value: protects=a release updates installs of the two minor releases before it (docs/RELEASING.md),
// and the release PR that bumps the version passes without editing this test; fails_when=upgrade_from
// lags behind package.json's version or lists another minor; why_new=a fixed ["0.1"] here failed CI on
// the 0.3.0 release PR; seam=the files as text; no_claim=those versions were published
test("upgrade_from lists the two minor versions before package.json's", () => {
  const [major, minor] = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version.split(".").map(Number);
  // 0.1 is the oldest minor anyone runs: there are no 0.0 installs to update.
  const expected = [minor - 2, minor - 1].filter((value) => major > 0 ? value >= 0 : value >= 1).map((value) => `${major}.${value}`);
  assert.deepEqual(readBase(root).upgrade_from, expected);
});

// Added by a coverage audit.
// Value: protects=a release.base.json with an unpinned image, another schema or a malformed upgrade_from
// stops the release; fails_when=readBase's digest, schema or upgrade_from check is dropped or skips an image;
// why_new=other tests read only the valid tracked file; seam=none; no_claim=none beyond protects
test("release.base.json is refused unless every image is pinned by digest", (t) => {
  const good = JSON.parse(readFileSync(path.join(root, "release.base.json"), "utf8"));
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-base-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const read = (base) => {
    writeFileSync(path.join(dir, "release.base.json"), JSON.stringify(base));
    return readBase(dir);
  };
  assert.deepEqual(read(good), good);
  for (const [base, message] of [
    [{ ...good, schema: 2 }, /schema must be 1/],
    [{ ...good, images: { ...good.images, livekit: "docker.io/livekit/livekit-server:v1.13.11" } }, /images\.livekit must be pinned by digest/],
    [{ ...good, images: { ...good.images, caddy: "caddy:2-alpine" } }, /images\.caddy must be pinned by digest/],
    [{ ...good, images: { livekit: good.images.livekit, caddy: good.images.caddy } }, /images\.redis must be pinned by digest/],
    [{ ...good, upgrade_from: "0.1" }, /upgrade_from must list minor versions/],
    [{ ...good, upgrade_from: ["0.1.0"] }, /upgrade_from must list minor versions/],
  ]) {
    assert.throws(() => read(base), (error) => error instanceof ReleaseInputError && message.test(error.message), JSON.stringify(base));
  }
});

const workflow = (name) => readFileSync(path.join(root, ".github/workflows", name), "utf8");
/** The text of one job: from its key under jobs: to the next job key. */
function job(text, name) {
  const start = text.indexOf(`\n  ${name}:\n`);
  assert.ok(start !== -1, `job ${name}`);
  const rest = text.slice(start + 1);
  const end = rest.slice(1).search(/\n  [a-z][\w-]*:\n/);
  return end === -1 ? rest : rest.slice(0, end + 1);
}
const GUARD = "(github.repository == 'metadot/huddlecafe' || vars.HUDDLECAFE_RELEASE_REHEARSAL == github.repository)";

// Value: protects=only metadot/huddlecafe can publish images or releases, and a moved action tag cannot
// change what runs; fails_when=a publishing job or step loses the repository guard, or an action is
// referenced by tag; why_new=new release workflows; seam=the workflow text; no_claim=GitHub's own
// evaluation of the expressions (actionlint checks syntax)
test("only metadot/huddlecafe publishes, every action is pinned, and both platforms build natively", () => {
  for (const name of ["release-image.yml", "release-health.yml"]) {
    const text = workflow(name);
    const uses = [...text.matchAll(/^\s*(?:- )?uses: (\S+)/gm)].map(([, ref]) => ref);
    assert.ok(uses.length > 0);
    for (const ref of uses) assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${name}: ${ref} is pinned to a commit`);
    assert.match(text, /^permissions:\n {2}contents: read$/m, `${name}: read-only by default`);
  }

  const release = workflow("release-image.yml");
  const build = job(release, "build");
  assert.ok(build.includes(`PUBLISH: \${{ github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v') && ${GUARD} }}`));
  // Every step in the build job that logs in, records or uploads runs only when publishing.
  for (const step of build.split(/\n {6}- /).filter((s) => /docker\/login-action|Record the platform digest|upload-artifact/.test(s))) {
    assert.ok(step.includes(`if: env.PUBLISH == 'true' && ${GUARD}`), `guarded: ${step.split("\n")[0]}`);
  }
  assert.match(build, /outputs: \$\{\{ env\.PUBLISH == 'true' && format\('type=image,name=\{0\},push-by-digest=true,name-canonical=true,push=true', env\.IMAGE\) \|\| 'type=cacheonly' \}\}/,
    "without PUBLISH the build pushes nothing");
  assert.match(job(release, "release"), new RegExp(`^ {4}if: github\\.event_name == 'push' && startsWith\\(github\\.ref, 'refs/tags/v'\\) && ${GUARD.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  assert.match(job(workflow("release-health.yml"), "check"), new RegExp(`^ {4}if: ${GUARD.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));

  assert.match(build, /"platform":"linux\/amd64","runner":"ubuntu-24\.04"/);
  assert.match(build, /"platform":"linux\/arm64","runner":"ubuntu-24\.04-arm"/);
  assert.match(build, /github\.event_name == 'pull_request' && '\[\{"platform":"linux\/amd64","runner":"ubuntu-24\.04"\}\]'/, "pull requests build amd64 only");
  assert.match(build, /build-args: COMMIT=\$\{\{ github\.sha \}\}/, "/api/health reports the tagged commit");

  // Value: protects=a bad release.base.json pin fails a pull request or a dry run, before any tag, and blocks
  // the release job; fails_when=the pins job gets a trigger guard, stops checking an image or platform, or the
  // release stops needing it; why_new=found in review (a re-run of a tagged release cannot fix its pins);
  // seam=the workflow text; no_claim=the registries' answers
  const pins = job(release, "pins");
  assert.doesNotMatch(pins, /^ {4}if:/m, "every run checks the pins");
  assert.match(pins, /for name in livekit caddy redis; do\n\s+ref=\$\(jq -r "\.images\.\$name" release\.base\.json\)/);
  assert.match(pins, /for platform in linux\/amd64 linux\/arm64; do/);
  assert.match(job(release, "release"), /^ {4}needs: \[build, cli, pins\]$/m);

  // Value: protects=the CLI image is built and run as a check everywhere but pushed only from a metadot/huddlecafe
  // release tag, for both platforms, and the image pushed is the one checked; fails_when=a login, push, record or
  // upload step loses the guard, the push runs before the check, or tags stop building arm64; why_new=the CLI
  // image is published now; seam=the workflow text; no_claim=the builder's cache serving the second build
  const cli = job(release, "cli");
  assert.ok(cli.includes(`PUBLISH: \${{ github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v') && ${GUARD} }}`));
  assert.doesNotMatch(cli, /^ {4}if:/m, "every run builds and checks it");
  for (const step of cli.split(/\n {6}- /).filter((s) => /docker\/login-action|name: Push by digest|Record the platform digest|upload-artifact/.test(s))) {
    assert.ok(step.includes(`if: env.PUBLISH == 'true' && ${GUARD}`), `guarded: ${step.split("\n")[0]}`);
  }
  assert.equal(cli.match(/push=true/g)?.length, 1, "only the guarded step pushes");
  assert.ok(cli.indexOf("name: The CLI starts and its tools are present") < cli.indexOf("name: Push by digest"), "checked before it is pushed");
  assert.match(cli, /"platform":"linux\/arm64","runner":"ubuntu-24\.04-arm"/);
  assert.match(cli, /name: cli-digest-\$\{\{ strategy\.job-index \}\}/, "not matched by the app's digest-* download");
});

// Value: protects=a published release is never rebuilt or replaced, nothing is tagged before the checks,
// and :vX.Y and latest move only after verification and only for the newest tag; fails_when=the state check
// moves after the merge, the merge tags vX.Y.Z or vX.Y directly, the publish step skips the re-check, or the
// release jobs stop sharing one concurrency group; why_new=found in review (fail-open lookup, cross-tag race,
// aliases moved before verification); seam=the workflow text; no_claim=GitHub running it (tag-state.mjs
// behaviour is tested below)
test("the release job checks first, tags only a candidate, publishes after verifying, and moves vX.Y.Z and vX.Y last", () => {
  const release = workflow("release-image.yml");
  assert.match(release, /^ {4}tags: \["v\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+"\]$/m, "only vX.Y.Z tags start a release");
  const body = job(release, "release");
  assert.match(body, /^ {4}concurrency:\n {6}group: release-publish\n {6}cancel-in-progress: false$/m, "one release job at a time across tags");
  const at = (text) => { const index = body.indexOf(text); assert.ok(index !== -1, text); return index; };
  assert.ok(at("name: Check the tag and the release") < at("name: Merge the platform images"), "the checks run before anything is tagged");
  assert.ok(body.includes('state=$(node scripts/release/tag-state.mjs "$TAG" "$GITHUB_SHA") || { echo "$state"; exit 1; }'), "a refusal stops the job and shows why");
  assert.match(body, /docker buildx imagetools create -t "\$IMAGE:candidate-\$TAG" "\$\{sources\[@\]\}"/, "the merge tags only a candidate");
  const publish = body.slice(at("name: Publish the release, then tag the verified image"));
  assert.ok(at("name: Verify the assets") < at("name: Publish the release"), "nothing is published or tagged before verification");
  assert.equal(publish.match(/node scripts\/release\/tag-state\.mjs "\$TAG" "\$GITHUB_SHA"/g)?.length, 1, "the publish step decides again, against the built commit");
  assert.match(publish, /\[ "\$move_minor" = "true" \] && tags\+=\(-t "\$image:\$\{TAG%\.\*\}"\)/);
  // Both images: the app and the CLI are guarded, then tagged, the same way.
  assert.equal(publish.match(/for pair in "\$IMAGE \$DIGEST" "\$CLI_IMAGE \$CLI_DIGEST"; do/g)?.length, 2, "both images are checked and tagged");
  assert.match(publish, /gh release edit "\$TAG" --draft=false --latest="\$latest"/);
  // Value: protects=a failed publish leaves no vX.Y.Z or vX.Y image tag pointing at a draft, a deleted tag is
  // refused, a recreated tag can only land on the built commit, and vX.Y.Z never moves to another image;
  // fails_when=the aliases move before publishing, the fetch stops pruning, --target is dropped, or the
  // existing-tag guard is dropped or reads any inspect failure as "free"; why_new=found in review (two outside
  // reviewers); seam=the workflow text; no_claim=GitHub and the registry running it
  assert.ok(publish.indexOf("gh release edit \"$TAG\" --draft=false") < publish.indexOf("docker buildx imagetools create"), "the release is published before the image tags move");
  assert.ok(publish.indexOf("if current=$(docker buildx imagetools inspect \"$image:$TAG\"") < publish.indexOf("gh release edit \"$TAG\" --draft=false"), "an existing vX.Y.Z is checked before publishing");
  assert.match(publish, /\[ "\$\(jq -r \.digest <<<"\$current"\)" = "\$digest" \] \|\| \{/, "vX.Y.Z never moves to another image");
  assert.match(publish, /elif ! grep -q ': not found\$' inspect\.err; then/, "only not-found means the tag is free");
  // Value: protects=the not-found wording the step reads cannot change under it, the tag on origin is re-read
  // right before publishing, and digests outlive a week's repair; fails_when=buildx is unpinned in the release
  // job, the ls-remote check moves after publishing or goes, or retention drops; why_new=found in review;
  // seam=the workflow text; no_claim=GitHub and the registry running it
  assert.match(body, /docker\/setup-buildx-action@[0-9a-f]{40} # v[\d.]+\n\s+with:\n[^\n]*\n\s+version: v\d+\.\d+\.\d+/, "buildx pinned in the release job");
  const recheck = publish.indexOf('[ "$(git ls-remote origin "refs/tags/$TAG^{}" | cut -f1)" = "$GITHUB_SHA" ] || {');
  assert.ok(recheck !== -1 && recheck < publish.indexOf('gh release edit "$TAG" --draft=false'), "the tag on origin is re-read right before publishing");
  assert.match(release, /retention-days: 30$/m);
  assert.equal(body.match(/git fetch --force --prune --prune-tags --tags origin/g)?.length, 2, "both checks see a tag deleted on origin");
  assert.doesNotMatch(body, /git fetch --force --tags origin/);
  assert.match(body, /gh release create "\$TAG" --draft --verify-tag --target "\$GITHUB_SHA" /, "a recreated tag lands on the built commit");
  const upload = body.slice(at("name: Upload them to a draft release"), at("name: Verify the assets"));
  // Found in review: decided again in the upload step, so a draft published since the first check is refused
  // before --clobber could replace its assets.
  assert.ok(upload.indexOf('state=$(node scripts/release/tag-state.mjs "$TAG" "$GITHUB_SHA") || {') < upload.indexOf("gh release upload"), "the upload step decides again");
  assert.doesNotMatch(upload, /steps\.state\.outputs\.exists/, "not the first check's stale answer");
  assert.match(upload, /if \[ "\$\(sed -n 's\/\^exists=\/\/p' <<<"\$state"\)" = "true" \]; then\n[^\n]*\n\s+gh release edit "\$TAG" --target "\$GITHUB_SHA" --notes-file dist\/release\/release-notes\.md/, "an existing draft's notes and target are refreshed");
  assert.match(job(release, "build"), /actions\/checkout@[0-9a-f]{40} # v[\d.]+\n\s+with:\n[^\n]*\n\s+persist-credentials: false/, "no token left in the build context");
  assert.doesNotMatch(body.split("\n").filter((line) => !/^\s+[A-Za-z_-]+: \$\{\{/.test(line)).join("\n"), /\$\{\{ steps\./, "step outputs reach scripts through env or action inputs, never pasted into a run block");
  assert.doesNotMatch(body, /--draft=true/, "the job never turns a release back into a draft");
  // Added by a coverage audit.
  // Value: protects=the draft is published only after both platform digests merged into an amd64+arm64 index, the
  // downloaded assets match SHA256SUMS, and a logged-out pull works; fails_when=a count, platform, checksum or
  // logout check is dropped; why_new=the rows above check only step order; seam=the workflow text; no_claim=GitHub running it
  assert.ok(body.includes('[ "${#files[@]}" -eq 2 ] || { echo "::error::expected two platform digests'), "two platform digests or nothing");
  assert.ok(body.includes('[ "$platforms" = "linux/amd64,linux/arm64" ] || {'), "the candidate index lists both platforms");
  assert.ok(body.includes('[ "${#files[@]}" -eq 2 ] || { echo "::error::expected two CLI platform digests'), "two CLI platform digests or nothing");
  assert.match(body, /docker buildx imagetools create -t "\$CLI_IMAGE:candidate-\$TAG" "\$\{sources\[@\]\}"/, "the CLI merge tags only a candidate");
  assert.match(body, /--app-image "\$IMAGE@\$DIGEST" --cli-image "\$CLI_IMAGE@\$CLI_DIGEST"/, "the release names both merged images");
  const verify = body.slice(at("name: Verify the assets"), at("name: Publish the release"));
  assert.match(verify, /gh release download "\$TAG" --dir "\$check"\n\s+\(cd "\$check" && sha256sum -c SHA256SUMS\)/, "downloaded assets match their checksums");
  // Value: protects=the published assets are exactly the ones this run rendered, naming this run's app image,
  // with nothing left over on a reused draft; fails_when=any of the three checks is dropped; why_new=found in
  // review; seam=the workflow text; no_claim=GitHub running it
  assert.ok(verify.includes('cmp "$check/SHA256SUMS" dist/release/SHA256SUMS || {'), "the rendered checksums");
  assert.ok(verify.includes('[ "$(jq -r .images.app "$check/release.json")" = "$IMAGE@$DIGEST" ] || {'), "this run's app image");
  assert.ok(verify.includes('[ "$(jq -r .images.cli "$check/release.json")" = "$CLI_IMAGE@$CLI_DIGEST" ] || {'), "this run's CLI image");
  assert.ok(verify.includes(`grep -qx "\tlocal tag=\\"$TAG\\"" "$check/install.sh" || {`), "the bootstrap names this tag");
  // Value: protects=a release never publishes a bootstrap whose CLI lacks the install command it hands over to;
  // fails_when=the check is dropped or moves after publishing; why_new=found in review (a tag cut before the
  // install command would publish a dead end); seam=the workflow text; no_claim=the CLI's --help output (6b's tests)
  assert.ok(verify.includes(`help=$(docker run --rm --platform linux/amd64 "$CLI_IMAGE@$CLI_DIGEST" install --help) || {`), "found in review: the runner's platform, output captured");
  assert.ok(verify.includes(`grep -q '^Usage: huddlecafe install' <<<"$help" || {`), "the CLI has the command install.sh runs");
  // Value: protects=a release whose own huddlecafe command cannot hand over (install --help, restore --install
  // --help, with the release staged as install.sh stages it) is never published, and Docker's message is shown;
  // fails_when=the hand-over check is dropped or runs another command than the release's; why_new=found in review
  // (carried to PR 12); seam=the workflow text; no_claim=GitHub running it
  assert.match(verify, /cp "\$check"\/\* "\$stage\/release\/"\n\s+for command in "install" "restore --install"; do/, "the release staged as install.sh stages it");
  assert.ok(verify.includes('out=$(sudo HC_CONFIG_DIR="$stage" bash "$check/huddlecafe" $command --help 2>&1) || {'), "the release's own command, its output kept");
  assert.ok(verify.includes(`grep -q "^Usage: huddlecafe \${command%% *}" <<<"$out" || {`), "each prints its usage");
  assert.ok(verify.includes(`[ "$assets" = "${[...ASSETS].sort().join(" ")}" ] || {`), "no other asset");
  // Value: protects=a release.base.json digest that is missing or serves one platform stops the release before it
  // is published; fails_when=the base-image loop is dropped or checks fewer images or platforms; why_new=found
  // in review (only the app image was checked); seam=the workflow text; no_claim=the registries' answers
  assert.match(verify, /for name in livekit caddy redis; do\n\s+ref=\$\(jq -r "\.images\.\$name" "\$check\/release\.json"\)\n\s+platforms=\$\(inspect "\$ref" \|/, "every pinned base image is checked, with retries");
  assert.match(verify, /inspect\(\) \{ for attempt in 1 2 3; do docker buildx imagetools inspect "\$1" --format '\{\{json \.Manifest\}\}' && return 0;/);
  assert.match(verify, /for platform in linux\/amd64 linux\/arm64; do\n\s+\[\[ ",\$platforms," == \*",\$platform,"\* \]\] \|\| \{/, "on both platforms");
  assert.ok(verify.indexOf("docker logout ghcr.io") !== -1 && verify.indexOf("docker logout ghcr.io") < verify.indexOf("docker pull"), "the pull is anonymous");
  assert.match(verify, /for platform in linux\/amd64 linux\/arm64; do\n\s+for ref in "\$IMAGE@\$DIGEST" "\$CLI_IMAGE@\$CLI_DIGEST"; do\n\s+docker pull --platform "\$platform" "\$ref"/, "both images, both platforms, anonymously");
  assert.match(workflow("release-health.yml"), /git tag --list 'v\*' \| grep -E '\^v\(0\|\[1-9\]\[0-9\]\*\)\\\.\(0\|\[1-9\]\[0-9\]\*\)\\\.\(0\|\[1-9\]\[0-9\]\*\)\$'/, "health checks only the tags that publish");
  // Value: protects=an image tag that is not the app image release.json names turns the health check red;
  // fails_when=the comparison is dropped; why_new=found in review; seam=the workflow text; no_claim=GitHub running it
  assert.ok(workflow("release-health.yml").includes('[ -n "$digest" ] && [ "$named" = "$image@$digest" ] || {'), "each image tag is the image the release names");
  assert.ok(workflow("release-health.yml").includes('if [ -n "$cli" ]; then assets+=(install.sh huddlecafe); pairs+=("$CLI_IMAGE cli $cli"); fi'), "the CLI image too, once releases name one");
});

// Value: protects=the workflow uploads, and the health check expects, exactly the assets the renderer writes;
// fails_when=an asset is added to one list and not the others; why_new=three lists of one set;
// seam=the workflow text; no_claim=GitHub accepting the upload
test("the uploaded and health-checked assets are exactly the rendered ones", () => {
  const upload = workflow("release-image.yml").match(/gh release upload "\$TAG" --clobber ([^\n]+)/)[1].split(" ").sort();
  assert.deepEqual(upload, ASSETS);
  // Found in review: the bootstrap and the host command are required only of releases that name a CLI image, so a
  // release from before them does not turn the hourly check red.
  const health = workflow("release-health.yml");
  const always = health.match(/assets=\(([^)]+)\)/)[1].split(" ");
  const withCli = health.match(/if \[ -n "\$cli" \]; then assets\+=\(([^)]+)\);/)[1].split(" ");
  assert.deepEqual([...always, ...withCli].sort(), ASSETS);
  assert.deepEqual(withCli.sort(), ["huddlecafe", "install.sh"]);
});

// Value: protects=a release published from another repository (a private rehearsal) names it as its origin in
// release.json and the bootstrap, so install, update and restore download from it; an origin that is not a GitHub
// repository's address stops the release before anything is written; the workflow passes the repository it runs in
// and names its images after it; fails_when=the origin is dropped from either asset, a bad one is written, or the
// workflow hard-codes the public repository; why_new=release rehearsal (10e); seam=a temporary directory and the
// workflow text; no_claim=GitHub's release hosting
test("a release names the repository it is published from, in release.json and the bootstrap", (t) => {
  const outDir = mkdtempSync(path.join(tmpdir(), "release-origin-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const origin = "https://github.com/example-owner/huddlecafe-rehearsal";
  const { release } = renderRelease({ root, tag: "v0.2.0", commit: COMMIT, appImage: APP, cliImage: CLI, outDir, origin });
  assert.equal(release.origin, origin);
  assert.equal(JSON.parse(readFileSync(path.join(outDir, "release.json"), "utf8")).origin, origin);
  const bootstrap = readFileSync(path.join(outDir, "install.sh"), "utf8");
  assert.match(bootstrap, /^\tlocal origin="https:\/\/github\.com\/example-owner\/huddlecafe-rehearsal"$/m);
  assert.doesNotMatch(bootstrap, /metadot\/huddlecafe"/, "every download comes from the rehearsal repository");
  for (const bad of ["http://github.com/a/b", "https://github.com.example/a/b", "https://github.com/a/b/c", "https://github.com/a", "https://example.com/a/b"]) {
    const empty = mkdtempSync(path.join(tmpdir(), "release-origin-bad-"));
    t.after(() => rmSync(empty, { recursive: true, force: true }));
    assert.throws(() => renderRelease({ root, tag: "v0.2.0", commit: COMMIT, appImage: APP, cliImage: CLI, outDir: empty, origin: bad }), ReleaseInputError, bad);
    assert.deepEqual(readdirSync(empty), [], `${bad}: nothing written`);
  }
  const text = workflow("release-image.yml");
  assert.match(text, /--origin "https:\/\/github\.com\/\$GITHUB_REPOSITORY"/, "the repository the workflow runs in");
  assert.ok(text.includes('grep -qx "\tlocal origin=\\"https://github.com/$GITHUB_REPOSITORY\\"" "$check/install.sh"'), "the published bootstrap is checked for it");
  assert.ok(text.includes('[ "$(jq -r .origin "$check/release.json")" = "https://github.com/$GITHUB_REPOSITORY" ]'), "and the published release.json");
  assert.match(text, /^ {2}IMAGE: ghcr\.io\/\$\{\{ github\.repository \}\}$/m);
  assert.match(text, /^ {2}CLI_IMAGE: ghcr\.io\/\$\{\{ github\.repository \}\}-cli$/m);
});

// Value: protects=every image the release builds on is pinned by digest: each Dockerfile's Node base is one reference,
// a version tag and a digest, and the pins job checks it serves both platforms; fails_when=a FROM line goes back to a
// moving tag (node:24-alpine), the Dockerfiles disagree, or the pins job stops checking Node; why_new=release
// checklist (carried item); seam=the files as text; no_claim=the registry's answer (the pins job)
test("the Node base image is pinned by digest, the same in both Dockerfiles, and checked for both platforms", () => {
  const froms = ["Dockerfile", "Dockerfile.cli"].flatMap((file) => [...readFileSync(path.join(root, file), "utf8").matchAll(/^FROM (node:\S+)/gm)].map(([, ref]) => ref));
  assert.ok(froms.length >= 4, `the Node FROM lines are found (${froms.length})`);
  assert.equal(new Set(froms).size, 1, `one Node reference: ${[...new Set(froms)].join(", ")}`);
  assert.match(froms[0], /^node:\d+\.\d+\.\d+-alpine@sha256:[0-9a-f]{64}$/);
  const workflow = readFileSync(path.join(root, ".github/workflows/release-image.yml"), "utf8");
  assert.ok(workflow.includes("refs=$(sed -n 's/^FROM \\(node:[^ ]*\\).*/\\1/p' Dockerfile Dockerfile.cli | sort -u)"), "the pins job checks each Node reference of both Dockerfiles");
  assert.ok(workflow.includes('[ -n "$refs" ] ||'), "the pins job fails when it finds no Node reference");
  assert.ok(workflow.includes('[[ ",$versions" == *",$platform=$want,"* ]]'), "the pins job checks the image runs the Node version its tag names");
  // Found in review of 0.2.0: no other tracked file keeps an older Node reference (the planning notes and this file
  // name the old moving tag on purpose).
  const others = spawnSync("git", ["grep", "-nE", String.raw`node:[0-9]+[^ "]*-alpine`, "--", ".", ":!.context", ":!tests/release.test.mjs"], { cwd: root, encoding: "utf8" });
  const stale = others.stdout.split("\n").filter((line) => line && !line.includes(froms[0]));
  assert.deepEqual(stale, [], "every Node reference in the repository is the pinned one");
});

// Value: protects=the open question on the connection test's first run stays measured: the browser job runs LiveKit
// with debug logging (the ICE detail of a first run that gets no UDP through), and the release rehearsal runs the test
// from fresh browsers right after a real install; fails_when=either is dropped before the question is answered;
// why_new=release checklist (D9); seam=the files as text; no_claim=the answer itself
test("the first connection test's open question stays measured in CI and in the rehearsal", () => {
  const ci = readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
  assert.ok(ci.includes('s/^([[:space:]]*level:) info$/\\1 debug/'), "the browser job's LiveKit logs at debug level");
  const releasing = readFileSync(path.join(root, "docs/RELEASING.md"), "utf8").replace(/\s+/g, " ");
  assert.match(releasing, /Right after the install, open `\/admin#calls` in a browser that has not run a call yet .* Run it twice more, each time from a new private window after restarting LiveKit/);
  assert.ok(releasing.includes("-f docker-compose.production.yml restart livekit"), "the rehearsal restarts LiveKit before each later test");
});

// Value: protects=the pins job runs as written: its inspect helper hands Docker the exact template (a ${2:-...}
// default holding the template ends at its first }), and an image whose digest belongs to another Node version than
// its tag names is refused; fails_when=the helper mangles the template, or the version check passes a stale digest;
// why_new=review of 0.2.0 (the template bug was caught there); seam=the step's own script under bash, with docker
// stubbed to answer from fixtures and the real jq; no_claim=Docker Hub's answers
function runPinsStep(versions) {
  const workflow = readFileSync(path.join(root, ".github/workflows/release-image.yml"), "utf8").split("\n");
  const start = workflow.findIndex((line) => line.trim() === "- name: Check every digest in release.base.json");
  assert.ok(start > 0, "the pins step is in the workflow");
  const run = workflow.findIndex((line, i) => i > start && line.trim() === "run: |");
  const body = [];
  for (const line of workflow.slice(run + 1)) {
    if (line.trim() !== "" && !line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  const dir = mkdtempSync(path.join(tmpdir(), "hc-pins-"));
  try {
    const manifest = JSON.stringify({ manifests: [{ platform: { os: "linux", architecture: "amd64" } }, { platform: { os: "linux", architecture: "arm64" } }] });
    const config = (version) => ({ config: { Env: ["PATH=/usr/bin", `NODE_VERSION=${version}`] } });
    const image = JSON.stringify(Object.fromEntries(Object.entries(versions).map(([platform, version]) => [platform, config(version)])));
    writeFileSync(path.join(dir, "docker"), `#!/bin/bash
printf '%s\\n' "$*" >> "${dir}/calls"
case "$*" in
  *"--format {{json .Manifest}}") printf '%s\\n' '${manifest}' ;;
  *"--format {{json .Image}}") printf '%s\\n' '${image}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    const result = spawnSync("bash", ["-c", body.join("\n")], { cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    assert.notEqual(result.status, 127, `the step needs a command this machine lacks: ${result.stderr}`);
    return { ...result, calls: readFileSync(path.join(dir, "calls"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const hasJq = spawnSync("jq", ["--version"], { stdio: "ignore" }).status === 0;
test("the pins job's Node check runs: the right version passes, a digest of another version is refused", { skip: !hasJq && !process.env.CI && "jq is not installed (CI always runs this)" }, () => {
  const from = readFileSync(path.join(root, "Dockerfile"), "utf8").match(/^FROM node:(\d+\.\d+\.\d+)-/m);
  const ok = runPinsStep({ "linux/amd64": from[1], "linux/arm64": from[1] });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.calls, /--format \{\{json \.Image\}\}$/m, "Docker gets the template exactly");
  assert.match(ok.calls, /--format \{\{json \.Manifest\}\}$/m, "the default template too");
  // Each platform on its own (found in review): a check that skipped either one would pass the other's case.
  for (const platform of ["linux/amd64", "linux/arm64"]) {
    const stale = runPinsStep({ "linux/amd64": from[1], "linux/arm64": from[1], [platform]: "24.0.0" });
    assert.equal(stale.status, 1, platform);
    assert.match(stale.stdout, new RegExp(`::error::the Node image node:${from[1].replace(/\./g, "\\.")}-alpine@sha256:[0-9a-f]{64} does not run Node ${from[1].replace(/\./g, "\\.")} on ${platform}`));
  }
});
