import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { releaseState, tagState, TagStateError } from "../scripts/release/tag-state.mjs";

const root = process.cwd();
const TAGS = ["v0.1.0", "v0.1.4", "v0.2.0", "v0.2.1", "v0.10.0", "v0.10.0-rc1", "vnext"];
const BUILT = "a".repeat(40);
const state = (tag, overrides = {}) => tagState({ tag, tags: TAGS, kind: "tag", target: BUILT, commit: BUILT, release: "missing", ...overrides });

// Value: protects=only the newest vX.Y.Z becomes latest and only the newest of its line moves vX.Y, with
// numeric ordering; fails_when=versions compare as text (v0.10 < v0.2), a pre-release counts, or the two
// decisions swap; why_new=found in review (the decision had no behavioural test); seam=none;
// no_claim=git and gh themselves (the CLI test below)
test("latest and the minor alias follow numeric order and ignore pre-release tags", () => {
  assert.deepEqual(state("v0.10.0"), { exists: false, latest: true, move_minor: true });
  assert.deepEqual(state("v0.2.1"), { exists: false, latest: false, move_minor: true }, "newest of v0.2 but not overall");
  assert.deepEqual(state("v0.2.0"), { exists: false, latest: false, move_minor: false }, "an older v0.2 patch moves nothing");
  assert.deepEqual(state("v0.1.4"), { exists: false, latest: false, move_minor: true }, "a backport keeps its own line current");
  assert.equal(state("v0.10.0", { release: "draft" }).exists, true);
});

// Value: protects=a published release is never rebuilt, and only an annotated vX.Y.Z tag starts a release;
// fails_when=any refusal is dropped; why_new=found in review; seam=none; no_claim=none beyond protects
// The moved-tag row: protects=a run publishes only the commit it built; fails_when=a tag moved after the push
// still publishes the old run's images under it; why_new=found in review; seam=none
test("a published release, a pre-release tag, a lightweight tag and a moved tag are refused", () => {
  for (const [overrides, tag, message] of [
    [{ release: "published" }, "v0.2.1", /already published; a published release is never rebuilt/],
    [{}, "v0.10.0-rc1", /is not vX\.Y\.Z/],
    [{}, "v01.2.3", /is not vX\.Y\.Z/],
    [{ kind: "commit" }, "v0.2.1", /lightweight tag; release tags are annotated/],
    [{ target: "b".repeat(40) }, "v0.2.1", /now points at b{40}, not a{40}, the commit this run built/],
    [{ commit: "abc123" }, "v0.2.1", /built commit must be a full 40-character sha/],
    [{ kind: "missing" }, "v0.2.1", /does not exist \(deleted on origin\?\)/],
  ]) {
    assert.throws(() => state(tag, overrides), (error) => error instanceof TagStateError && message.test(error.message), tag);
  }
});

// Value: protects=an outage, rate limit or auth error while reading the release stops the job instead of
// reading as "no release yet" (which let a re-run re-point a published image); fails_when=any gh failure
// other than not-found maps to missing; why_new=found in review (three reviewers; reproduced with a 503);
// seam=the injected command runner, shaped like spawnSync; no_claim=gh's exact wording beyond "release not found"
test("only a not-found answer means the release is missing; any other failure stops the job", () => {
  const gh = (status, stdout, stderr) => () => ({ status, stdout, stderr });
  assert.equal(releaseState("v0.2.0", gh(1, "", "release not found\n")), "missing");
  assert.equal(releaseState("v0.2.0", gh(0, "true\n", "")), "draft");
  assert.equal(releaseState("v0.2.0", gh(0, "false\n", "")), "published");
  for (const failure of [gh(1, "", "HTTP 503: Service Unavailable\n"), gh(1, "", "HTTP 401: Bad credentials\n"), gh(4, "", ""), gh(0, "maybe\n", "")]) {
    assert.throws(() => releaseState("v0.2.0", failure), TagStateError);
  }
});

// Value: protects=the script reads tags and the release the way the workflow runs it, and prints the lines
// the workflow parses; fails_when=it misreads git's tag kind, prints other keys, or exits 0 on a refusal;
// why_new=new script; seam=a gh stub on PATH and a temporary git repository; no_claim=GitHub's API
test("the CLI prints the decision for an annotated tag and refuses a lightweight one", (t) => {
  const repo = mkdtempSync(path.join(tmpdir(), "huddlecafe-tags-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => assert.equal(spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" }).status, 0, args.join(" "));
  git("init", "-q"); git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "c");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "tag", "-a", "v0.2.0", "-m", "v0.2.0");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "tag", "-a", "v0.3.0", "-m", "v0.3.0");
  git("tag", "v0.3.1");
  const head = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const bin = mkdtempSync(path.join(tmpdir(), "huddlecafe-gh-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(path.join(bin, "gh"), "#!/bin/sh\necho 'release not found' >&2\nexit 1\n");
  chmodSync(path.join(bin, "gh"), 0o755);
  const run = (tag, commit = head) => spawnSync(process.execPath, [path.join(root, "scripts/release/tag-state.mjs"), tag, commit],
    { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });

  const older = run("v0.2.0");
  assert.equal(older.status, 0, older.stdout + older.stderr);
  assert.equal(older.stdout, "exists=false\nlatest=false\nmove_minor=true\n");
  // Found in review: a lightweight tag is never released, so v0.3.1 must not keep v0.3.0 from latest.
  const newest = run("v0.3.0");
  assert.equal(newest.stdout, "exists=false\nlatest=true\nmove_minor=true\n", "a newer lightweight tag does not count");
  const lightweight = run("v0.3.1");
  assert.equal(lightweight.status, 1);
  assert.match(lightweight.stdout, /^::error::v0\.3\.1 is a lightweight tag/m);
  const moved = run("v0.2.0", "c".repeat(40));
  assert.equal(moved.status, 1);
  assert.match(moved.stdout, new RegExp(`^::error::v0\\.2\\.0 now points at ${head}, not c{40}`, "m"), "git's answer for the tag's commit is compared");
});

// Added by a coverage audit.
// Value: protects=the CLI asks gh for this tag's release and acts on the answer: a draft is reused, a
// published release or a failed lookup exits 1 printing only an ::error:: line; fails_when=main stops passing
// releaseState's answer to tagState, or gh is asked about another tag or field; why_new=the CLI test above
// stubs gh as always not-found, which reads the same as never asking; seam=a gh stub on PATH and a
// temporary git repository; no_claim=GitHub's API and gh's real wording (stubbed)
test("the CLI reads the tag's release through gh: a draft is reused, a published release or a failed lookup stops the job", (t) => {
  const repo = mkdtempSync(path.join(tmpdir(), "huddlecafe-tags-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => assert.equal(spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).status, 0, args.join(" "));
  git("init", "-q"); git("commit", "-q", "--allow-empty", "-m", "c");
  git("tag", "-a", "v0.2.0", "-m", "v0.2.0");
  const head = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const bin = mkdtempSync(path.join(tmpdir(), "huddlecafe-gh-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  // Answers only the exact question the script must ask; anything else fails like an unknown command.
  writeFileSync(path.join(bin, "gh"), [
    "#!/bin/sh",
    'echo "$*" >> "$GH_LOG"',
    '[ "$*" = "release view v0.2.0 --json isDraft --jq .isDraft" ] || { echo "unexpected: $*" >&2; exit 64; }',
    'case "$GH_MODE" in',
    "  draft) echo true ;;",
    "  published) echo false ;;",
    "  outage) echo 'HTTP 503: Service Unavailable' >&2; exit 1 ;;",
    "esac",
    "",
  ].join("\n"));
  chmodSync(path.join(bin, "gh"), 0o755);
  const log = path.join(bin, "calls");
  const run = (tag, mode) => spawnSync(process.execPath, [path.join(root, "scripts/release/tag-state.mjs"), ...(tag === undefined ? [] : [tag, head])],
    { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_MODE: mode, GH_LOG: log } });

  const draft = run("v0.2.0", "draft");
  assert.equal(draft.status, 0, draft.stdout + draft.stderr);
  assert.equal(draft.stdout, "exists=true\nlatest=true\nmove_minor=true\n");

  for (const [mode, message] of [["published", /already published/], ["outage", /could not read v0\.2\.0's release \(HTTP 503/]]) {
    const refused = run("v0.2.0", mode);
    assert.equal(refused.status, 1, mode);
    assert.match(refused.stdout, new RegExp(`^::error::.*${message.source}`), mode);
    assert.doesNotMatch(refused.stdout, /^(exists|latest|move_minor)=/m, `${mode}: nothing for the workflow to read as a decision`);
  }

  // No argument, or a tag that is not vX.Y.Z, is refused without asking GitHub anything.
  rmSync(log, { force: true });
  for (const tag of [undefined, "v0.2"]) {
    const bad = run(tag, "draft");
    assert.equal(bad.status, 1, String(tag));
    assert.match(bad.stdout, /^::error::.* is not vX\.Y\.Z/, String(tag));
  }
  assert.throws(() => readFileSync(log), /ENOENT/, "gh was not called for an invalid tag");
  // A vX.Y.Z name with no such tag in the repository (deleted on origin, then pruned) is refused,
  // without asking GitHub about its release.
  rmSync(log, { force: true });
  const unknown = run("v9.9.9", "draft");
  assert.equal(unknown.status, 1);
  assert.match(unknown.stdout, /^::error::v9\.9\.9 does not exist \(deleted on origin\?\)/);
  assert.throws(() => readFileSync(log), /ENOENT/, "gh was not called for a missing tag");
});
