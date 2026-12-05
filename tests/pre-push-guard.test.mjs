import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pushGuardStatus } from "../scripts/doctor.mjs";

const root = process.cwd();
const guardScript = path.join(root, "scripts/pre-push-guard.sh");
const NOREPLY = "1+dev@users.noreply.github.com";

// Every git and hook run gets its own HOME and no global or system config, so
// the developer's signing, hooks and identity cannot change a result. A `bash`
// that is /bin/bash comes first on PATH, so on macOS the hook runs under 3.2.
function sandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-guard-test-"));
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
    GIT_AUTHOR_EMAIL: NOREPLY,
    GIT_COMMITTER_NAME: "Dev",
    GIT_COMMITTER_EMAIL: NOREPLY,
    HUDDLECAFE_PUBLIC_REMOTE_RE: "/huddlecafe-public\\.git$",
  };
  const run = (cwd, command, args, extraEnv = {}) => {
    const result = spawnSync(command, args, { cwd, encoding: "utf8", env: { ...env, ...extraEnv } });
    return { ...result, output: `${result.stdout}\n${result.stderr}` };
  };
  const git = (cwd, args, extraEnv) => {
    const result = run(cwd, "git", args, extraEnv);
    assert.equal(result.status, 0, `git ${args.join(" ")}\n${result.output}`);
    return result.stdout.trim();
  };
  return { dir, run, git };
}

// The dangerous checkout: the private history on `master` (its first commit is
// the private root) and the exported public history on `main`, an orphan, in
// one repository with the guard installed and a remote called `public`.
function setup() {
  const box = sandbox();
  const { dir, git } = box;
  const publicRemote = path.join(dir, "huddlecafe-public.git");
  git(dir, ["init", "-q", "--bare", "-b", "main", publicRemote]);
  const repo = path.join(dir, "work");
  git(dir, ["init", "-q", "-b", "master", repo]);
  const commit = (message, file = "notes.txt", line = message, extraEnv) => {
    writeFileSync(path.join(repo, file), `${line}\n`, { flag: "a" });
    git(repo, ["add", file]);
    git(repo, ["commit", "-q", "-m", message], extraEnv);
    return git(repo, ["rev-parse", "HEAD"]);
  };
  const privateRoot = commit("private start");
  commit("private work");
  git(repo, ["checkout", "-q", "--orphan", "main"]);
  git(repo, ["rm", "-rqf", "."]);
  const publicRoot = commit("public start", "app.txt");
  const hook = git(repo, ["rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push"]);
  mkdirSync(path.dirname(hook), { recursive: true });
  copyFileSync(guardScript, hook);
  chmodSync(hook, 0o755);
  git(repo, ["config", "huddlecafe.privateRoot", privateRoot]);
  git(repo, ["remote", "add", "public", publicRemote]);
  const push = (args, cwd = repo, extraEnv) => box.run(cwd, "git", ["push", "-q", ...args], extraEnv);
  const remoteRefs = () => git(dir, ["--git-dir", publicRemote, "for-each-ref", "--format=%(refname)"]);
  return { ...box, repo, publicRemote, privateRoot, publicRoot, commit, push, remoteRefs };
}

function assertRefused(result, code) {
  assert.notEqual(result.status, 0, `push should be refused:\n${result.output}`);
  assert.match(result.stderr, new RegExp(`error\\[${code}\\]: `), result.output);
  assert.match(result.stderr, /^Fix: /m, "a refusal says what to do next");
  assert.doesNotMatch(result.output, /no-verify/, "a refusal never suggests bypassing the hook");
}

function assertPushed(result) {
  assert.equal(result.status, 0, `push should be allowed:\n${result.output}`);
  assert.doesNotMatch(result.stderr, /error\[/);
}

test("the guard allows a clean first push and a clean descendant to the public repository", () => {
  const { commit, push, remoteRefs } = setup();
  assertPushed(push(["public", "main"]));
  commit("add a feature", "app.txt");
  assertPushed(push(["public", "main"]));
  assert.equal(remoteRefs(), "refs/heads/main");
});

test("the guard refuses a tip from which the private root is reachable", () => {
  const { push, remoteRefs, privateRoot } = setup();
  assertPushed(push(["public", "main"]));
  const result = push(["public", "master"]);
  assertRefused(result, "PUSH_PRIVATE_ROOT");
  assert.match(result.stderr, /refs\/heads\/master/, "the refusal names the ref");
  assert.match(result.stderr, new RegExp(privateRoot.slice(0, 7)), "the refusal names the private root");
  assert.equal(remoteRefs(), "refs/heads/main", "nothing was pushed");
});

test("the guard refuses the private history as the first push to an empty public repository", () => {
  const { push, remoteRefs } = setup();
  assertRefused(push(["public", "master:main"]), "PUSH_PRIVATE_ROOT");
  assert.equal(remoteRefs(), "", "the empty remote stays empty");
});

test("the guard refuses a merge that joins the private and public histories", () => {
  const { git, repo, push } = setup();
  assertPushed(push(["public", "main"]));
  git(repo, ["checkout", "-q", "-b", "joined", "main"]);
  git(repo, ["merge", "-q", "--allow-unrelated-histories", "-m", "join", "master"]);
  assertRefused(push(["public", "joined"]), "PUSH_PRIVATE_ROOT");
});

test("the guard refuses a foreign root once the public repository has main", () => {
  const { git, repo, push, commit, publicRoot } = setup();
  assertPushed(push(["public", "main"]));
  git(repo, ["checkout", "-q", "--orphan", "stranger"]);
  git(repo, ["rm", "-rqf", "."]);
  commit("an unrelated history", "other.txt");
  const result = push(["public", "stranger"]);
  assertRefused(result, "PUSH_FOREIGN_ROOT");
  assert.match(result.stderr, new RegExp(publicRoot.slice(0, 7)), "the refusal names the public root");
});

test("the guard refuses commits whose author or committer email is not a noreply address", () => {
  const { git, repo, push, commit } = setup();
  assertPushed(push(["public", "main"]));
  git(repo, ["checkout", "-q", "-b", "by-author"]);
  commit("authored privately", "app.txt", "a", { GIT_AUTHOR_EMAIL: "dev@example.com" });
  const byAuthor = push(["public", "by-author"]);
  assertRefused(byAuthor, "PUSH_EMAIL");
  assert.match(byAuthor.stderr, /author/);
  assert.doesNotMatch(byAuthor.output, /dev@example\.com/, "the personal address is not echoed");

  git(repo, ["checkout", "-q", "-b", "by-committer", "main"]);
  commit("committed privately", "app.txt", "b", { GIT_COMMITTER_EMAIL: "dev@example.com" });
  const byCommitter = push(["public", "by-committer"]);
  assertRefused(byCommitter, "PUSH_EMAIL");
  assert.match(byCommitter.stderr, /committer/);
});

test("the guard checks every commit a new branch adds, not only its tip", () => {
  const { git, repo, push, commit } = setup();
  assertPushed(push(["public", "main"]));
  git(repo, ["checkout", "-q", "-b", "two-commits"]);
  const bad = commit("first", "app.txt", "one", { GIT_AUTHOR_EMAIL: "dev@example.com" });
  commit("second", "app.txt", "two");
  const result = push(["public", "two-commits"]);
  assertRefused(result, "PUSH_EMAIL");
  assert.match(result.stderr, new RegExp(bad.slice(0, 7)), "the refusal names the offending commit");
});

test("the guard does not re-check commits the public repository already has", () => {
  const { git, repo, push, commit } = setup();
  // A contributor's merged pull request reaches main with their own address.
  commit("a contribution", "app.txt", "theirs", { GIT_AUTHOR_EMAIL: "contributor@example.com" });
  assertPushed(push(["public", "main"], repo, { HUDDLECAFE_PUBLIC_REMOTE_RE: "^unmatched$" }));
  git(repo, ["checkout", "-q", "-b", "on-top"]);
  commit("mine", "app.txt", "mine");
  assertPushed(push(["public", "on-top"]));
});

test("the guard refuses an added line that matches the guard list, without printing it", () => {
  const { dir, git, repo, push, commit } = setup();
  const list = path.join(dir, "guard-list.tsv");
  writeFileSync(list, "# private terms\n\nnever-matches-anything-xyz\nacme\\s+corp\tdocs/*,*.md\n");
  git(repo, ["config", "huddlecafe.guardList", list]);
  assertPushed(push(["public", "main"]));
  git(repo, ["checkout", "-q", "-b", "leaky"]);
  commit("a harmless message", "app.txt", "we ship to ACME   Corp next week");
  const result = push(["public", "leaky"]);
  assertRefused(result, "PUSH_PRIVATE_TERM");
  assert.match(result.stderr, /app\.txt/, "the refusal names the file");
  assert.match(result.stderr, new RegExp(`line 4 of ${list.replace(/[.\\]/g, "\\$&")}`), "the refusal names the list line");
  assert.doesNotMatch(result.output, /ACME|acme/i, "the matched text is never printed");
});

test("the guard refuses a commit message that matches the literal denylist, without printing it", () => {
  const { dir, git, repo, push, commit } = setup();
  const denylist = path.join(dir, "export-denylist");
  writeFileSync(denylist, "# literal secrets\nsk_test_fake_0123456789\n");
  git(repo, ["config", "huddlecafe.denylist", denylist]);
  assertPushed(push(["public", "main"]));
  git(repo, ["checkout", "-q", "-b", "leaky"]);
  commit("rotate key sk_test_fake_0123456789", "app.txt", "clean line");
  const result = push(["public", "leaky"]);
  assertRefused(result, "PUSH_PRIVATE_TERM");
  assert.match(result.stderr, /message/);
  assert.match(result.stderr, /line 2 of /);
  assert.doesNotMatch(result.output, /sk_test_fake/, "the secret is never printed");
});

test("the guard fails closed when a configured list is missing", () => {
  const { dir, git, repo, push, remoteRefs } = setup();
  git(repo, ["config", "huddlecafe.guardList", path.join(dir, "gone.tsv")]);
  assertRefused(push(["public", "main"]), "PUSH_LIST_MISSING");
  git(repo, ["config", "--unset", "huddlecafe.guardList"]);
  git(repo, ["config", "huddlecafe.denylist", path.join(dir, "gone-too")]);
  assertRefused(push(["public", "main"]), "PUSH_LIST_MISSING");
  assert.equal(remoteRefs(), "");
});

test("the guard allows a branch deletion and a clean new branch", () => {
  const { git, repo, push, commit, remoteRefs } = setup();
  assertPushed(push(["public", "main"]));
  git(repo, ["checkout", "-q", "-b", "feature"]);
  commit("feature work", "app.txt");
  assertPushed(push(["public", "feature"]));
  assertPushed(push(["public", "--delete", "feature"]));
  assert.equal(remoteRefs(), "refs/heads/main");
});

test("the guard allows a clean tag and refuses a tag into the private history", () => {
  const { git, repo, push, remoteRefs } = setup();
  assertPushed(push(["public", "main"]));
  git(repo, ["tag", "v0.1.0", "main"]);
  git(repo, ["tag", "-a", "-m", "first release", "v0.1.1", "main"]);
  assertPushed(push(["public", "v0.1.0", "v0.1.1"]));
  git(repo, ["tag", "old", "master"]);
  assertRefused(push(["public", "old"]), "PUSH_PRIVATE_ROOT");
  assert.equal(remoteRefs(), "refs/heads/main\nrefs/tags/v0.1.0\nrefs/tags/v0.1.1");
});

// Found in review: a tag of a tag publishes both tag objects, but only the outer
// one was checked, so the inner tag's tagger and message went out unchecked.
test("the guard checks every tag in a chain of annotated tags, not only the outer one", () => {
  const { dir, git, repo, push, remoteRefs } = setup();
  const list = path.join(dir, "guard-list.tsv");
  writeFileSync(list, "acme\\s+corp\n");
  git(repo, ["config", "huddlecafe.guardList", list]);
  assertPushed(push(["public", "main"]));
  const nested = (name, inner, innerEnv = {}, innerMessage = "inner release") => {
    git(repo, ["tag", "-a", "-m", innerMessage, inner, "main"], innerEnv);
    git(repo, ["tag", "-a", "-m", "outer release", name, inner]);
    git(repo, ["tag", "-d", inner]);
  };

  nested("leaky-tagger", "inner-tagger", { GIT_COMMITTER_EMAIL: "dev@example.com" });
  const tagger = push(["public", "leaky-tagger"]);
  assertRefused(tagger, "PUSH_EMAIL");
  assert.match(tagger.stderr, /tagger/);

  nested("leaky-message", "inner-message", {}, "shipped for ACME Corp");
  const message = push(["public", "leaky-message"]);
  assertRefused(message, "PUSH_PRIVATE_TERM");
  assert.doesNotMatch(message.output, /ACME/i, "the matched text is never printed");

  nested("clean", "inner-clean");
  assertPushed(push(["public", "clean"]));
  assert.equal(remoteRefs(), "refs/heads/main\nrefs/tags/clean");
});

test("the guard checks a push to a remote not named origin, and to a bare URL", () => {
  const { push, publicRemote } = setup();
  assertRefused(push(["public", "master:main"]), "PUSH_PRIVATE_ROOT");
  assertRefused(push([publicRemote, "master:main"]), "PUSH_PRIVATE_ROOT");
  assertPushed(push([publicRemote, "main"]));
});

test("the guard does nothing for a remote that is not the public repository", () => {
  const { dir, git, repo, push } = setup();
  const privateRemote = path.join(dir, "dropin-private.git");
  git(dir, ["init", "-q", "--bare", privateRemote]);
  git(repo, ["remote", "add", "origin", privateRemote]);
  git(repo, ["config", "huddlecafe.guardList", path.join(dir, "gone.tsv")]);
  assertPushed(push(["origin", "master", "main"]));
});

// Value: protects=a guard installed without the private root cannot wave the private
// history through to the public repository; fails_when=an unset or malformed
// huddlecafe.privateRoot only warns; why_new=found in review; seam=none;
// no_claim=whether the configured SHA is really the private root
test("the guard refuses every push to the public repository until the private root is configured", () => {
  const { dir, git, repo, push, remoteRefs } = setup();
  git(repo, ["config", "--unset", "huddlecafe.privateRoot"]);
  const unset = push(["public", "master:main"]);
  assertRefused(unset, "PUSH_GUARD_UNCONFIGURED");
  assert.match(unset.stderr, /^Fix: git config huddlecafe\.privateRoot <sha of the private repository's first commit>$/m);
  assertRefused(push(["public", "main"]), "PUSH_GUARD_UNCONFIGURED");

  git(repo, ["config", "huddlecafe.privateRoot", "not-a-sha"]);
  assertRefused(push(["public", "main"]), "PUSH_GUARD_UNCONFIGURED");
  assert.equal(remoteRefs(), "", "nothing was pushed");

  const privateRemote = path.join(dir, "dropin-private.git");
  git(dir, ["init", "-q", "--bare", privateRemote]);
  git(repo, ["remote", "add", "origin", privateRemote]);
  assertPushed(push(["origin", "master", "main"]));
});

// Value: protects=every way a maintainer can spell the public repository's URL is
// guarded, and look-alike repositories are not; fails_when=the URL is matched as raw text
// (a port, a trailing slash, user info or letter case slips past), or GitHub's SSH host on
// port 443 (ssh.github.com) is not recognised, or a fully qualified host with its trailing
// dot (github.com.) slips past; why_new=found in review; seam=GIT_ALLOW_PROTOCOL=file, so a guarded URL fails at ls-remote with a
// refusal that names it, never touching the network; no_claim=git's own URL rewriting
test("the guard recognises every spelling of the public repository's URL, and only that repository", () => {
  const { repo, run } = setup();
  const guard = (url) => run(repo, "bash", [guardScript, "public", url],
    { HUDDLECAFE_PUBLIC_REMOTE_RE: "", GIT_ALLOW_PROTOCOL: "file" });
  for (const url of [
    "git@github.com:metadot/huddlecafe.git",
    "git@github.com:metadot/huddlecafe",
    "github.com:metadot/huddlecafe.git",
    "https://github.com/metadot/huddlecafe.git",
    "https://github.com/metadot/huddlecafe",
    "ssh://git@github.com:22/metadot/huddlecafe.git",
    "ssh://git@github.com/metadot/huddlecafe",
    "https://user@github.com/metadot/huddlecafe.git",
    "https://user:token@github.com:443/metadot/huddlecafe.git",
    "https://github.com/metadot/huddlecafe/",
    "https://github.com/metadot/huddlecafe.git/",
    "git://github.com/metadot/huddlecafe.git",
    "https://GitHub.com/Metadot/HuddleCafe.git",
    "git@GITHUB.COM:METADOT/HUDDLECAFE.GIT",
    // GitHub's SSH over port 443, for networks that block port 22.
    "ssh://git@ssh.github.com:443/metadot/huddlecafe.git",
    "ssh://git@ssh.github.com/metadot/huddlecafe.git",
    "git@ssh.github.com:metadot/huddlecafe.git",
    "ssh://git@SSH.GitHub.com:443/metadot/huddlecafe/",
    // A fully qualified host name ends in a dot, and DNS resolves it to the same host.
    "git@ssh.github.com.:metadot/huddlecafe.git",
    "https://github.com./metadot/huddlecafe.git",
    "ssh://git@github.com.:22/metadot/huddlecafe",
  ]) {
    const result = guard(url);
    assert.notEqual(result.status, 0, `${url} is the public repository:\n${result.output}`);
    assert.match(result.stderr, /error\[PUSH_FOREIGN_ROOT\]: cannot list the refs of /, `${url}:\n${result.output}`);
  }
  for (const url of [
    "git@github.com:metadot/huddlecafe-internal.git",
    "https://github.com/metadot/huddlecafe-site",
    "https://github.com/metadot/huddlecafe/wiki",
    "https://github.com/someone/huddlecafe.git",
    "https://gitlab.com/metadot/huddlecafe.git",
    "https://notgithub.com/metadot/huddlecafe.git",
    "https://github.com.example.net/metadot/huddlecafe.git",
    "ssh://git@ssh.github.com.example.net:443/metadot/huddlecafe.git",
    "ssh://git@notssh.github.com:443/metadot/huddlecafe.git",
    "ssh://git@ssh.github.com:443/metadot/huddlecafe-internal.git",
    "git@ssh.notgithub.com:metadot/huddlecafe.git",
    "https://github.com.evil.net/metadot/huddlecafe.git",
    "git@github.com.evil.net.:metadot/huddlecafe.git",
    "https://github.com../metadot/huddlecafe.git",
    "/srv/git/github.com/metadot/huddlecafe.git",
    "./metadot/huddlecafe.git",
  ]) {
    const result = guard(url);
    assert.equal(result.status, 0, `${url} is not the public repository:\n${result.output}`);
    assert.equal(result.stderr, "", url);
  }
});

test("the guard runs from a git worktree of the checkout", () => {
  const { dir, git, repo, push } = setup();
  assertPushed(push(["public", "main"]));
  const worktree = path.join(dir, "worktree");
  git(repo, ["worktree", "add", "-q", worktree, "master"]);
  assertRefused(push(["public", "master"], worktree), "PUSH_PRIVATE_ROOT");
  git(worktree, ["checkout", "-q", "-b", "from-worktree", "main"]);
  writeFileSync(path.join(worktree, "app.txt"), "from the worktree\n");
  git(worktree, ["commit", "-qam", "worktree change"]);
  assertPushed(push(["public", "from-worktree"], worktree));
});

// The private repository's first commit is not in a public clone, so any SHA will do.
const PRIVATE_ROOT = "0123456789abcdef0123456789abcdef01234567";

// make maintainer-guard runs in a scratch checkout holding a copy of the
// Makefile and the guard, so a test can never touch this repository's hooks.
function scratchCheckout() {
  const box = sandbox();
  const repo = path.join(box.dir, "checkout");
  box.git(box.dir, ["init", "-q", "-b", "main", repo]);
  mkdirSync(path.join(repo, "scripts"));
  copyFileSync(path.join(root, "Makefile"), path.join(repo, "Makefile"));
  copyFileSync(guardScript, path.join(repo, "scripts/pre-push-guard.sh"));
  writeFileSync(path.join(repo, "README"), "scratch\n");
  box.git(repo, ["add", "."]);
  box.git(repo, ["commit", "-qm", "scratch"]);
  const hook = path.join(repo, ".git/hooks/pre-push");
  const run = (cwd, args) => box.run(cwd, "make", ["--no-print-directory", "maintainer-guard", ...args]);
  const install = (cwd = repo, args = []) => run(cwd, [`PRIVATE_ROOT=${PRIVATE_ROOT}`, ...args]);
  return { ...box, repo, hook, install, run };
}

test("make maintainer-guard installs a copy of the guard as the pre-push hook", () => {
  const { repo, hook, install } = scratchCheckout();
  const result = install();
  assert.equal(result.status, 0, result.output);
  assert.equal(readFileSync(hook, "utf8"), readFileSync(guardScript, "utf8"));
  assert.ok(statSync(hook).mode & 0o100, "the hook is executable");
  assert.match(result.stdout, new RegExp(hook.replace(/[.\\]/g, "\\$&")), "it says where it installed the hook");
  assert.match(result.stdout, /rm /, "it says how to remove it");
  assert.equal(spawnSync("git", ["config", "--get", "core.hooksPath"], { cwd: repo }).status, 1, "core.hooksPath stays unset");
  assert.equal(install().status, 0, "installing again over its own copy is fine");
});

// Value: protects=a maintainer cannot install a guard that refuses every public push
// for want of its private root, or record a value that is not a commit id; fails_when=the
// target installs without PRIVATE_ROOT or accepts anything; why_new=found in
// review; seam=a scratch checkout; no_claim=that the SHA is the private repository's
test("make maintainer-guard requires PRIVATE_ROOT, checks its shape and records it", () => {
  const { repo, hook, run, install } = scratchCheckout();
  const config = () => spawnSync("git", ["config", "--get", "huddlecafe.privateRoot"], { cwd: repo, encoding: "utf8" });

  const missing = run(repo, []);
  assert.notEqual(missing.status, 0, missing.output);
  assert.match(missing.stderr, /error\[GUARD_PRIVATE_ROOT\]: /);
  assert.match(missing.stderr, /^Fix: make maintainer-guard PRIVATE_ROOT=/m);
  assert.ok(!existsSync(hook), "nothing was installed");

  for (const bad of ["abc123", `${PRIVATE_ROOT}0`, `${PRIVATE_ROOT.slice(1)}g`, "HEAD"]) {
    const refused = run(repo, [`PRIVATE_ROOT=${bad}`]);
    assert.notEqual(refused.status, 0, `${bad}: ${refused.output}`);
    assert.match(refused.stderr, /error\[GUARD_PRIVATE_ROOT\]: /, bad);
    assert.ok(!existsSync(hook), "nothing was installed");
    assert.equal(config().status, 1, "nothing was recorded");
  }

  const installed = install(repo, [`PRIVATE_ROOT=${PRIVATE_ROOT.toUpperCase()}`]);
  assert.equal(installed.status, 0, installed.output);
  assert.equal(config().stdout.trim(), PRIVATE_ROOT, "the SHA is recorded, lower-cased");
  assert.match(installed.stdout, new RegExp(PRIVATE_ROOT), "it says what it recorded");

  const updated = run(repo, []);
  assert.equal(updated.status, 0, `updating the hook keeps the recorded root:\n${updated.output}`);
  assert.equal(config().stdout.trim(), PRIVATE_ROOT);
});

test("make maintainer-guard refuses to replace a different pre-push hook unless told to", () => {
  const { hook, install } = scratchCheckout();
  writeFileSync(hook, "#!/bin/sh\necho mine\n");
  const refused = install();
  assert.notEqual(refused.status, 0, refused.output);
  assert.match(refused.stderr, /error\[GUARD_HOOK_EXISTS\]: /);
  assert.match(refused.stderr, /^Fix: .*FORCE=1/m);
  assert.equal(readFileSync(hook, "utf8"), "#!/bin/sh\necho mine\n", "the existing hook is left alone");
  const forced = install(undefined, ["FORCE=1"]);
  assert.equal(forced.status, 0, forced.output);
  assert.equal(readFileSync(hook, "utf8"), readFileSync(guardScript, "utf8"));
});

test("make maintainer-guard updates an older copy of the guard without FORCE", () => {
  const { hook, install } = scratchCheckout();
  writeFileSync(hook, `${readFileSync(guardScript, "utf8")}\n# an older version\n`);
  const result = install();
  assert.equal(result.status, 0, result.output);
  assert.equal(readFileSync(hook, "utf8"), readFileSync(guardScript, "utf8"));
});

test("make maintainer-guard refuses when core.hooksPath would bypass .git/hooks", () => {
  const { repo, hook, install, git } = scratchCheckout();
  git(repo, ["config", "core.hooksPath", ".githooks"]);
  const result = install();
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.stderr, /error\[GUARD_HOOKS_PATH\]: /);
  assert.ok(!existsSync(hook) && !existsSync(path.join(repo, ".githooks/pre-push")), "nothing was installed");
});

test("make maintainer-guard from a worktree installs into the shared hooks directory", () => {
  const { dir, repo, hook, install, git } = scratchCheckout();
  const worktree = path.join(dir, "worktree");
  git(repo, ["worktree", "add", "-q", "-b", "side", worktree]);
  const result = install(worktree);
  assert.equal(result.status, 0, result.output);
  assert.equal(readFileSync(hook, "utf8"), readFileSync(guardScript, "utf8"));
});

test("make setup never installs the guard and nothing sets core.hooksPath", () => {
  const makefile = readFileSync(path.join(root, "Makefile"), "utf8");
  const setupRecipe = makefile.slice(makefile.indexOf("\nsetup:"), makefile.indexOf("\ndoctor:"));
  assert.doesNotMatch(setupRecipe, /maintainer-guard|pre-push/);
  assert.doesNotMatch(makefile, /git config (?!--get|--unset)[^\n]*core\.hooksPath/, "the Makefile never sets core.hooksPath");
  assert.match(makefile, /\ndoctor:[^\n]*\n(\t[^\n]*\n)*\t@?node scripts\/doctor\.mjs push-guard\n/, "make doctor reports the guard");
});

test("doctor reports whether the push guard is installed", () => {
  const { repo, hook, install } = scratchCheckout();
  assert.match(pushGuardStatus(repo), /^Push guard: not installed.*make maintainer-guard/);
  assert.equal(install().status, 0);
  assert.match(pushGuardStatus(repo), /^Push guard: installed/);
  spawnSync("git", ["config", "--unset", "huddlecafe.privateRoot"], { cwd: repo });
  assert.match(pushGuardStatus(repo), /^Push guard: installed .*huddlecafe\.privateRoot is not set.*make maintainer-guard PRIVATE_ROOT=/,
    "an installed guard without its private root refuses every public push, so doctor says so");
  assert.equal(install().status, 0);
  writeFileSync(hook, `${readFileSync(guardScript, "utf8")}\n# an older version\n`);
  assert.match(pushGuardStatus(repo), /^Push guard: out of date.*make maintainer-guard/);
  writeFileSync(hook, "#!/bin/sh\nexit 0\n");
  assert.match(pushGuardStatus(repo), /^Push guard: not installed; .*another pre-push hook/);
  assert.match(pushGuardStatus(tmpdir()), /^Push guard: /, "outside a checkout it still answers");
});
