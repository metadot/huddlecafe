// Decide what the release job may do for one tag, and refuse what it must not:
//
//   node scripts/release/tag-state.mjs v0.2.0 "$GITHUB_SHA" >> "$GITHUB_OUTPUT"
//
// Prints exists=, latest= and move_minor= lines. Exits 1 with an ::error::
// line, having changed nothing, when:
// - the tag is not vX.Y.Z, no longer exists (deleted on origin; the workflow
//   fetches with --prune-tags), or is a lightweight tag (release tags are annotated,
//   so their age is when they were made, which the hourly health check reads);
// - the tag no longer points at the commit this run built (it was moved after
//   the push; the release would name one commit and ship another's images);
// - its release is already published (a published release is never rebuilt);
// - the release cannot be read for any reason other than "not found" (a rate
//   limit or an outage must not look like "no release yet").
// latest: this is the newest annotated vX.Y.Z tag. move_minor: the newest of its
// vX.Y line. A lightweight tag is never released, so it never counts as newer.
// The job runs it before tagging anything and again right before publishing,
// inside one concurrency group, so a slower older run cannot move them back.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

// No leading zeros: v01.2.3 would compare equal to v1.2.3 and move its own v01.2.
export const STABLE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const COMMIT = /^[0-9a-f]{40}$/;

const parts = (tag) => tag.match(STABLE).slice(1).map(Number);
const newer = (a, b) => {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

export class TagStateError extends Error {}

/** "missing", "draft" or "published"; throws on anything else, a failed lookup included. */
export function releaseState(tag, run = spawnSync) {
  const result = run("gh", ["release", "view", tag, "--json", "isDraft", "--jq", ".isDraft"], { encoding: "utf8" });
  if (result.status === 0) {
    const value = String(result.stdout).trim();
    if (value === "true") return "draft";
    if (value === "false") return "published";
    throw new TagStateError(`gh returned ${JSON.stringify(value)} for ${tag}'s release`);
  }
  if (/release not found/i.test(String(result.stderr ?? ""))) return "missing";
  const reason = String(result.stderr ?? "").trim().split("\n")[0] || `exit ${result.status}`;
  throw new TagStateError(`could not read ${tag}'s release (${reason}); nothing was tagged or published, re-run the job`);
}

/**
 * The decision for `tag`, given every tag name, the tag's object kind, the commit
 * it points at (`target`), the commit this run built (`commit`) and its release state.
 */
export function tagState({ tag, tags, kind, target, commit, release }) {
  if (!STABLE.test(tag)) throw new TagStateError(`${tag} is not vX.Y.Z; nothing was tagged or published`);
  if (!COMMIT.test(commit ?? "")) throw new TagStateError(`the built commit must be a full 40-character sha (got ${JSON.stringify(commit ?? "")}); nothing was tagged or published`);
  if (kind === "missing") throw new TagStateError(`${tag} does not exist (deleted on origin?); nothing was tagged or published`);
  if (kind !== "tag") throw new TagStateError(`${tag} is a lightweight tag; release tags are annotated (git tag -a), nothing was tagged or published`);
  if (target !== commit) throw new TagStateError(`${tag} now points at ${target}, not ${commit}, the commit this run built; nothing was tagged or published (the tag was moved: only the run its latest push started may publish it)`);
  if (release === "published") throw new TagStateError(`${tag} is already published; a published release is never rebuilt or replaced (docs/RELEASING.md)`);
  const stable = tags.filter((name) => STABLE.test(name));
  const minor = (name) => parts(name).slice(0, 2).join(".");
  return {
    exists: release === "draft",
    latest: !stable.some((other) => newer(other, tag)),
    move_minor: !stable.some((other) => minor(other) === minor(tag) && newer(other, tag)),
  };
}

function git(args) {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.status !== 0) throw new TagStateError(`git ${args.join(" ")} failed: ${String(result.stderr).trim()}`);
  return String(result.stdout).trim();
}

function main() {
  const [tag = "", commit = ""] = process.argv.slice(2);
  // Ask git and GitHub nothing until the arguments are right.
  const asks = STABLE.test(tag) && COMMIT.test(commit);
  const exists = asks && spawnSync("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`]).status === 0;
  try {
    const state = tagState({
      tag,
      commit,
      // Annotated tags only (objecttype "tag"): the only kind that is released.
      tags: git(["for-each-ref", "--format=%(objecttype) %(refname:strip=2)", "refs/tags/v*"])
        .split("\n").filter((line) => line.startsWith("tag ")).map((line) => line.slice(4)),
      kind: !asks ? null : exists ? git(["cat-file", "-t", `refs/tags/${tag}`]) : "missing",
      target: asks && exists ? git(["rev-parse", `refs/tags/${tag}^{commit}`]) : null,
      release: asks && exists ? releaseState(tag) : null,
    });
    for (const [key, value] of Object.entries(state)) console.log(`${key}=${value}`);
  } catch (error) {
    if (!(error instanceof TagStateError)) throw error;
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main();
