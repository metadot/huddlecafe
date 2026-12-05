import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const root = process.cwd();
const script = path.join(root, "scripts/check-single-root.sh");

// A repository with a public history on main and a tag, plus an unrelated
// private history whose root plays the private root. Isolated from the
// developer's git config, and run under /bin/bash where it exists.
function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-roots-test-"));
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  if (existsSync("/bin/bash")) symlinkSync("/bin/bash", path.join(bin, "bash"));
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: dir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Dev",
    GIT_AUTHOR_EMAIL: "1+dev@users.noreply.github.com",
    GIT_COMMITTER_NAME: "Dev",
    GIT_COMMITTER_EMAIL: "1+dev@users.noreply.github.com",
  };
  const git = (cwd, args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8", env });
    assert.equal(result.status, 0, `git ${args.join(" ")}\n${result.stderr}`);
    return result.stdout.trim();
  };
  const repo = path.join(dir, "repo");
  git(dir, ["init", "-q", "-b", "main", repo]);
  const commit = (message) => {
    writeFileSync(path.join(repo, "file.txt"), `${message}\n`, { flag: "a" });
    git(repo, ["add", "file.txt"]);
    git(repo, ["commit", "-q", "-m", message]);
    return git(repo, ["rev-parse", "HEAD"]);
  };
  // An orphan history on a throwaway branch; returns its root and drops the branch.
  const orphan = (message) => {
    const current = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
    git(repo, ["checkout", "-q", "--orphan", "tmp-orphan"]);
    git(repo, ["rm", "-rqf", "."]);
    const sha = commit(message);
    git(repo, ["checkout", "-q", "-f", current]);
    git(repo, ["branch", "-q", "-D", "tmp-orphan"]);
    return sha;
  };
  const publicRoot = commit("public start");
  commit("public work");
  git(repo, ["tag", "v0.1.0"]);
  const privateRoot = orphan("private start");
  const check = (cwd = repo, args = [privateRoot], extraEnv = {}) => {
    const result = spawnSync("bash", [script, ...args], { cwd, encoding: "utf8", env: { ...env, ...extraEnv } });
    return { ...result, output: `${result.stdout}\n${result.stderr}` };
  };
  return { dir, repo, git, commit, orphan, check, publicRoot, privateRoot };
}

function assertError(result, status, code) {
  assert.equal(result.status, status, result.output);
  assert.match(result.stderr, new RegExp(`error\\[${code}\\]: `), result.output);
  assert.match(result.stderr, /^Fix: /m, result.output);
}

test("one root across branches and tags passes", () => {
  const { check, git, repo, publicRoot } = setup();
  git(repo, ["branch", "feature"]);
  const result = check();
  assert.equal(result.status, 0, result.output);
  assert.match(result.stdout, new RegExp(publicRoot.slice(0, 7)));
});

test("the private root can come from PRIVATE_ROOT instead of an argument", () => {
  const { check, privateRoot, git, repo } = setup();
  assert.equal(check(repo, [], { PRIVATE_ROOT: privateRoot }).status, 0);
  git(repo, ["branch", "leak", privateRoot]);
  assertError(check(repo, [], { PRIVATE_ROOT: privateRoot }), 1, "PRIVATE_ROOT_REACHABLE");
});

test("two roots fail with MULTIPLE_ROOTS and name the refs that hold them", () => {
  const { check, git, repo, orphan } = setup();
  const second = orphan("a second history");
  git(repo, ["tag", "stray", second]);
  const result = check();
  assertError(result, 1, "MULTIPLE_ROOTS");
  assert.match(result.stderr, new RegExp(second.slice(0, 7)));
  assert.match(result.stderr, /refs\/tags\/stray/);
});

test("a second root on a remote-tracking branch fails, as in a CI clone", () => {
  const { check, dir, git, repo, orphan, privateRoot } = setup();
  git(repo, ["branch", "stray", orphan("a second history")]);
  const clone = path.join(dir, "clone");
  git(dir, ["clone", "-q", repo, clone]);
  assertError(check(clone, [privateRoot]), 1, "MULTIPLE_ROOTS");
});

test("the private root reachable from a branch fails", () => {
  const { check, git, repo, privateRoot } = setup();
  git(repo, ["checkout", "-q", "-b", "joined"]);
  git(repo, ["merge", "-q", "--allow-unrelated-histories", "-s", "ours", "-m", "join", privateRoot]);
  const result = check();
  assertError(result, 1, "PRIVATE_ROOT_REACHABLE");
  assert.match(result.stderr, /refs\/heads\/joined/);
});

test("refs outside branches, tags and pull requests are ignored", () => {
  const { check, git, repo, orphan, privateRoot } = setup();
  git(repo, ["update-ref", "refs/notes/commits", orphan("notes")]);
  git(repo, ["update-ref", "refs/original/refs/heads/main", privateRoot]);
  const result = check();
  assert.equal(result.status, 0, result.output);
});

test("a pull ref with a foreign root is reported, not failed", () => {
  const { check, git, repo, orphan } = setup();
  git(repo, ["update-ref", "refs/remotes/pull/7/head", orphan("a stranger's history")]);
  git(repo, ["update-ref", "refs/pull/8/head", orphan("another stranger")]);
  const result = check();
  assert.equal(result.status, 0, result.output);
  assert.match(result.stdout, /refs\/remotes\/pull\/7\/head/);
  assert.match(result.stdout, /refs\/pull\/8\/head/);
});

test("a pull ref reaching the private root fails", () => {
  const { check, git, repo, privateRoot } = setup();
  git(repo, ["update-ref", "refs/remotes/pull/9/head", privateRoot]);
  const result = check();
  assertError(result, 1, "PRIVATE_ROOT_REACHABLE");
  assert.match(result.stderr, /refs\/remotes\/pull\/9\/head/);
});

test("a shallow clone exits with the unverifiable code", () => {
  const { check, dir, git, repo, privateRoot } = setup();
  const shallow = path.join(dir, "shallow");
  git(dir, ["clone", "-q", "--depth", "1", `file://${repo}`, shallow]);
  assertError(check(shallow, [privateRoot]), 2, "ROOTS_UNVERIFIABLE");
});

test("a missing private root exits with the unverifiable code", () => {
  const { check, repo } = setup();
  assertError(check(repo, [], { PRIVATE_ROOT: "" }), 2, "ROOTS_UNVERIFIABLE");
});

test("the watch runs on every push, daily and by hand, over a full clone with pull refs", () => {
  const workflow = readFileSync(path.join(root, ".github/workflows/root-commit-watch.yml"), "utf8");
  assert.match(workflow, /^on:\n {2}push:\n {4}branches: \["\*\*"\]\n {4}tags: \["\*\*"\]\n {2}schedule:\n {4}- cron: /m);
  assert.match(workflow, /^ {2}workflow_dispatch:/m);
  assert.match(workflow, /uses: actions\/checkout@[0-9a-f]{40}\b/, "checkout is pinned to a commit");
  assert.doesNotMatch(workflow, /uses: [^@\s]+@v\d/, "no action is pinned to a moving tag");
  assert.match(workflow, /fetch-depth: 0/);
  assert.match(workflow, /git fetch [^\n]*'\+refs\/pull\/\*:refs\/remotes\/pull\/\*'/);
  assert.match(workflow, /PRIVATE_ROOT: \$\{\{ vars\.PRIVATE_ROOT \}\}/);
  assert.match(workflow, /run: bash scripts\/check-single-root\.sh/);
});

// Found in review: the private repository's history has many roots by design,
// so the watch failed on every push there. Its one job runs only in the public
// repository, on any event, so a run by hand there still checks.
test("the watch runs only in the public repository", () => {
  const workflow = readFileSync(path.join(root, ".github/workflows/root-commit-watch.yml"), "utf8");
  assert.match(workflow, /^jobs:\n {2}roots:\n(?: {4}\S.*\n)*? {4}if: github\.repository == 'metadot\/huddlecafe'\n/m,
    "the job is skipped outside metadot/huddlecafe");
  assert.equal(workflow.match(/^\s*if:/gm)?.length, 1, "nothing else narrows when it runs");
  assert.match(workflow, /^ {2}workflow_dispatch:/m);
});
