import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { exportPublic } from "../scripts/export-public.mjs";

const NOREPLY = { GIT_AUTHOR_NAME: "Maintainer", GIT_AUTHOR_EMAIL: "1+maintainer@users.noreply.github.com", GIT_COMMITTER_NAME: "Maintainer", GIT_COMMITTER_EMAIL: "1+maintainer@users.noreply.github.com" };

/**
 * A public bare repository whose main has one root commit, and a private repository with its own history
 * (two roots, as the private one has), whose head holds `files`.
 */
function repos(t, { files = {}, changelog = "## 0.2.0 (2026-12-05)\n", version = "0.2.0", env = NOREPLY } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "hc-export-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const fullEnv = { ...process.env, ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: { ...fullEnv, ...NOREPLY }, encoding: "utf8" }).trim();
  const publicDir = path.join(base, "public.git");
  git(base, "init", "--quiet", "--bare", "--initial-branch=main", publicDir);
  const seed = path.join(base, "seed");
  git(base, "init", "--quiet", "--initial-branch=main", seed);
  writeFileSync(path.join(seed, "README.md"), "Huddle Cafe\n");
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "Huddle Cafe");
  git(seed, "push", "--quiet", publicDir, "main");

  const privateDir = path.join(base, "private");
  git(base, "init", "--quiet", "--initial-branch=master", privateDir);
  writeFileSync(path.join(privateDir, "old.txt"), "private history\n");
  git(privateDir, "add", ".");
  git(privateDir, "commit", "--quiet", "-m", "private root one");
  git(privateDir, "checkout", "--quiet", "--orphan", "other");
  git(privateDir, "rm", "-rf", "--quiet", ".");
  writeFileSync(path.join(privateDir, "secret-plan.txt"), "never public\n");
  git(privateDir, "add", ".");
  git(privateDir, "commit", "--quiet", "-m", "private root two");
  git(privateDir, "checkout", "--quiet", "master");
  git(privateDir, "merge", "--quiet", "--allow-unrelated-histories", "-m", "merge", "other");
  git(privateDir, "rm", "--quiet", "secret-plan.txt", "old.txt");
  writeFileSync(path.join(privateDir, "README.md"), "Huddle Cafe\n");
  writeFileSync(path.join(privateDir, "package.json"), JSON.stringify({ version }) + "\n");
  writeFileSync(path.join(privateDir, "CHANGELOG.md"), `# Changelog\n\n${changelog}`);
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(privateDir, name), body);
  git(privateDir, "add", ".");
  git(privateDir, "commit", "--quiet", "-m", "head");
  const lines = [];
  const run = (options, beforeTag) => exportPublic({ commit: "master", remote: publicDir, branch: "main", tag: null, push: false, ...options }, { cwd: privateDir, env: fullEnv, log: (line) => lines.push(line), beforeTag });
  return { publicDir, privateDir, git, run, lines, privateRoots: git(privateDir, "rev-list", "--max-parents=0", "master").split("\n") };
}

// Value: protects=the public repository gets this commit's files as one new commit on its own history, never the
// private history, and nothing is pushed without --push; fails_when=the export pushes on a dry run, carries a private
// commit, adds a second root, or differs in files; why_new=the export step was done by hand; seam=two local repositories
test("an export is one new public commit with this commit's files, and a dry run pushes nothing", (t) => {
  const r = repos(t, { files: { "app.txt": "the app\n" } });
  const before = r.git(r.publicDir, "rev-parse", "main");
  const dry = r.run({});
  assert.equal(dry.pushed, false);
  assert.equal(r.git(r.publicDir, "rev-parse", "main"), before, "a dry run pushes nothing");
  assert.match(r.lines.join("\n"), /Nothing was pushed\. Run again with --push to publish\./);

  const pushed = r.run({ push: true });
  assert.equal(pushed.pushed, true);
  const head = r.git(r.publicDir, "rev-parse", "main");
  assert.equal(r.git(r.publicDir, "rev-parse", "main^"), before, "its only parent is the public head");
  assert.equal(r.git(r.publicDir, "rev-list", "--count", "main"), "2");
  assert.equal(r.git(r.publicDir, "rev-list", "--max-parents=0", "main").split("\n").length, 1, "one root");
  assert.equal(r.git(r.publicDir, "rev-parse", "main^{tree}"), r.git(r.privateDir, "rev-parse", "master^{tree}"), "exactly the commit's files");
  for (const root of r.privateRoots) assert.equal(spawnSync("git", ["cat-file", "-e", root], { cwd: r.publicDir }).status !== 0, true, "no private commit reaches the public repository");
  assert.equal(r.git(r.publicDir, "log", "-1", "--format=%s %ae", "main"), "Huddle Cafe 0.2.0 1+maintainer@users.noreply.github.com");
  assert.equal(r.git(r.privateDir, "for-each-ref", "refs/huddlecafe-export"), "", "the working ref is gone");

  // Found in review: a run leaves another run's working ref alone (each has its own).
  // The name the first version shared between runs is one of them.
  for (const ref of ["refs/huddlecafe-export/other-run", "refs/huddlecafe-export/public"]) r.git(r.privateDir, "update-ref", ref, "master");
  r.run({});
  assert.equal(r.git(r.privateDir, "for-each-ref", "--format=%(refname)", "refs/huddlecafe-export"), "refs/huddlecafe-export/other-run\nrefs/huddlecafe-export/public");
  for (const ref of ["refs/huddlecafe-export/other-run", "refs/huddlecafe-export/public"]) r.git(r.privateDir, "update-ref", "-d", ref);

  r.lines.length = 0;
  assert.equal(r.run({ push: true }).pushed, false);
  assert.match(r.lines.join("\n"), /^Nothing to export/m);
  assert.equal(r.git(r.publicDir, "rev-parse", "main"), head);
});

// Value: protects=a release tag goes out only for the version package.json and a dated changelog entry name, never
// twice, and never from a ref in this repository; fails_when=a tag is pushed for another version, an undated entry,
// or over an existing one; why_new=as above; seam=two local repositories
test("a release tag needs the package version and a dated changelog entry, and never moves", (t) => {
  const undated = repos(t, { changelog: "## 0.2.0 (Unreleased)\n" });
  assert.throws(() => undated.run({ tag: "v0.2.0" }), /not dated; write "## 0\.2\.0 \(YYYY-MM-DD\)" first/);
  assert.throws(() => undated.run({ tag: "v0.3.0" }), /does not match package\.json's version 0\.2\.0/);
  assert.throws(() => undated.run({ tag: "0.2.0" }), /--tag must look like v1\.2\.3/);

  // The tag's time is when it is made, not when the export began (found in review: the release check times from it).
  const r = repos(t);
  let pausedAt = 0;
  // A slow push stands in here: two seconds pass between the start of the export and the tag.
  const done = r.run({ tag: "v0.2.0", push: true }, () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2100); pausedAt = Math.floor(Date.now() / 1000); });
  assert.equal(done.tag, "v0.2.0");
  assert.equal(r.git(r.publicDir, "cat-file", "-t", "v0.2.0"), "tag", "annotated");
  const taggedAt = Number(r.git(r.publicDir, "cat-file", "-p", "v0.2.0").match(/^tagger .* (\d+) [+-]\d{4}$/m)[1]);
  assert.ok(taggedAt >= pausedAt, `the tag's time (${taggedAt}) is when it was made, after the pause (${pausedAt})`);
  assert.equal(r.git(r.publicDir, "rev-parse", "v0.2.0^{commit}"), r.git(r.publicDir, "rev-parse", "main"));
  assert.equal(r.git(r.privateDir, "tag", "--list"), "", "no tag ref is made in this repository");
  assert.throws(() => r.run({ tag: "v0.2.0", push: true }), /already exists .* a published tag never moves/);
});

// Value: protects=nothing goes public under a work address, and a public repository whose history was broken is not
// added to; fails_when=a non-noreply author or committer is published, or a second root is built on; why_new=as above
test("an export refuses a work address and a public history with two roots", (t) => {
  const work = repos(t, { env: { ...NOREPLY, GIT_AUTHOR_EMAIL: "me@company.example" } });
  assert.throws(() => work.run({ push: true }), /would publish the address me@company\.example/);
  const committer = repos(t, { env: { ...NOREPLY, GIT_COMMITTER_EMAIL: "me@company.example" } });
  assert.throws(() => committer.run({}), /would publish the address me@company\.example/);

  const r = repos(t);
  const stray = path.join(path.dirname(r.publicDir), "stray");
  r.git(path.dirname(r.publicDir), "init", "--quiet", "--initial-branch=main", stray);
  writeFileSync(path.join(stray, "x.txt"), "x\n");
  r.git(stray, "add", ".");
  r.git(stray, "commit", "--quiet", "-m", "another root");
  r.git(stray, "fetch", "--quiet", r.publicDir, "main");
  r.git(stray, "merge", "--quiet", "--allow-unrelated-histories", "-m", "join", "FETCH_HEAD");
  r.git(stray, "push", "--quiet", "--force", r.publicDir, "main");
  assert.throws(() => r.run({}), /has 2 root commits; it must have one/);
  assert.throws(() => r.run({ commit: "nope" }), /nope is not a commit here/);
});
