#!/usr/bin/env node
// Copy a commit of this repository to the public one (docs/RELEASING.md, "Cutting the release").
//
//   node scripts/export-public.mjs [--commit <ref>] [--remote <url>] [--branch <name>] [--tag vX.Y.Z] [--push]
//
// The public repository has one history, which never holds this repository's: each export is one new
// commit whose files are exactly those of --commit (default origin/master) and whose only parent is the
// public branch's head. Without --push it only says what it would publish. With --tag it also pushes an
// annotated tag on that commit, created right before the push (the hourly release check times a release
// from it), and only when package.json and the newest CHANGELOG.md entry name that version and the entry
// is dated. Nothing is forced: a public branch that moved meanwhile refuses the push.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const DEFAULTS = { commit: "origin/master", remote: "https://github.com/metadot/huddlecafe.git", branch: "main" };
/** Each run fetches into a ref of its own, so two runs (or worktrees) never read or delete each other's. */
const workRef = () => `refs/huddlecafe-export/${process.pid}-${randomUUID()}`;

export class ExportError extends Error {}

function parseArgs(argv) {
  const options = { ...DEFAULTS, tag: null, push: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--push") { options.push = true; continue; }
    const key = { "--commit": "commit", "--remote": "remote", "--branch": "branch", "--tag": "tag" }[flag];
    if (!key || argv[i + 1] === undefined || argv[i + 1].startsWith("--")) throw new ExportError(`unexpected argument ${JSON.stringify(flag)}`);
    options[key] = argv[++i];
  }
  return options;
}

/** Export `options.commit` to the public branch; `log` gets one line at a time. Returns what it did. */
export function exportPublic(options, { cwd = process.cwd(), log = console.log, env = process.env, beforeTag = () => {} } = {}) {
  const git = (args, extra = {}) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], ...extra }).trim();
  const tryGit = (args) => { try { return git(args); } catch { return null; } };

  if (options.tag !== null && !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(options.tag)) {
    throw new ExportError(`--tag must look like v1.2.3 (got ${JSON.stringify(options.tag)})`);
  }
  // Whoever the commit and tag name is published with them: a GitHub no-reply address only.
  const ident = git(["var", "GIT_COMMITTER_IDENT"]);
  for (const who of [git(["var", "GIT_AUTHOR_IDENT"]), ident]) {
    const email = who.match(/<([^>]*)>/)?.[1] ?? "";
    if (!/@users\.noreply\.github\.com$/i.test(email)) {
      throw new ExportError(`git would publish the address ${email || "(none)"}; set user.email to your GitHub no-reply address (…@users.noreply.github.com) for this command`);
    }
  }

  const source = tryGit(["rev-parse", "--verify", `${options.commit}^{commit}`]);
  if (!source) throw new ExportError(`${options.commit} is not a commit here (git fetch first?)`);
  const tree = git(["rev-parse", `${source}^{tree}`]);
  const version = JSON.parse(git(["show", `${source}:package.json`])).version;
  const WORK_REF = workRef();

  try {
    git(["fetch", "--quiet", "--no-tags", options.remote, `+refs/heads/${options.branch}:${WORK_REF}`]);
  } catch (error) {
    throw new ExportError(`could not read ${options.branch} from ${options.remote}: ${String(error.stderr ?? error.message).trim().split("\n").at(-1)}`);
  }
  try {
    const head = git(["rev-parse", WORK_REF]);
    const roots = git(["rev-list", "--max-parents=0", head]).split("\n").filter(Boolean);
    if (roots.length !== 1) throw new ExportError(`the public ${options.branch} has ${roots.length} root commits; it must have one`);
    const unchanged = git(["rev-parse", `${head}^{tree}`]) === tree;

    let tag = null;
    if (options.tag) {
      if (options.tag !== `v${version}`) throw new ExportError(`--tag ${options.tag} does not match package.json's version ${version}`);
      const changelog = git(["show", `${source}:CHANGELOG.md`]);
      const newest = changelog.match(/^## (\d+\.\d+\.\d+)([^\n]*)$/m);
      if (newest?.[1] !== version) throw new ExportError(`CHANGELOG.md's newest entry is ${newest?.[1] ?? "missing"}, not ${version}`);
      if (!/^ \(\d{4}-\d{2}-\d{2}\)$/.test(newest[2])) throw new ExportError(`CHANGELOG.md's ${version} entry is not dated; write "## ${version} (YYYY-MM-DD)" first`);
      if (git(["ls-remote", "--tags", options.remote, `refs/tags/${options.tag}`])) throw new ExportError(`${options.tag} already exists on ${options.remote}; a published tag never moves`);
      tag = options.tag;
    }
    if (unchanged && !tag) {
      log(`Nothing to export: the public ${options.branch} (${head.slice(0, 12)}) already holds these files.`);
      return { pushed: false, commit: head, tag: null };
    }

    const commit = unchanged ? head : git(["commit-tree", tree, "-p", head, "-m", `Huddle Cafe ${version}`]);
    const changed = unchanged ? "no file changes" : git(["diff", "--shortstat", head, commit]);
    log(`Public ${options.branch}: ${head.slice(0, 12)} → ${commit.slice(0, 12)} (Huddle Cafe ${version}; ${changed})`);
    if (tag) log(`Tag: ${tag} on ${commit.slice(0, 12)}`);
    if (!options.push) {
      log("Nothing was pushed. Run again with --push to publish.");
      return { pushed: false, commit, tag };
    }

    if (!unchanged) git(["push", "--quiet", options.remote, `${commit}:refs/heads/${options.branch}`]);
    if (tag) {
      // Made with mktag, so no vX.Y.Z ref is ever created in this repository, and right before its push: its
      // time is read now (found in review), since the release check times a release from it.
      beforeTag();
      const tagger = git(["var", "GIT_COMMITTER_IDENT"]);
      if (tagger.match(/<([^>]*)>/)?.[1] !== ident.match(/<([^>]*)>/)?.[1]) throw new ExportError("the committer address changed during the export");
      const object = git(["mktag"], {
        input: `object ${commit}\ntype commit\ntag ${tag}\ntagger ${tagger}\n\nHuddle Cafe ${version}\n`,
      });
      git(["push", "--quiet", options.remote, `${object}:refs/tags/${tag}`]);
    }
    log(`Pushed${tag ? ` ${tag} and` : ""} ${options.branch} to ${options.remote}.`);
    return { pushed: true, commit, tag };
  } finally {
    tryGit(["update-ref", "-d", WORK_REF]);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    exportPublic(parseArgs(process.argv.slice(2)));
  } catch (error) {
    if (!(error instanceof ExportError)) throw error;
    console.error(`error[EXPORT_REFUSED]: ${error.message}`);
    process.exit(1);
  }
}
