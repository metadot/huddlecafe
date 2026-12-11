import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import React from "react";
import { loader } from "./support/source-loader.mjs";

const { parseChangelog, parseInline, readChangelog } = loader({})("src/lib/changelog.ts");

// The shape `make ship-delta` writes: an intro, a heading that is not a release,
// then dated releases with Features/Fixes from the merged pull requests and the
// operator's Upgrading notes, and an HTML comment it leaves for the maintainer.
const sample = `# Changelog

Every release gets an entry here.

## How upgrades work

- \`sudo huddlecafe update\` moves an install to the newest release.

## 0.3.0 (2026-12-20)

### Features

- **chat:** reply to a message
  in a thread
- show what changed behind the version number (#12)

<!-- 4 documentation, refactoring, test, build or other commit(s) left out; add any users should know about. -->

### Upgrading

From 0.2.x: run \`sudo huddlecafe update\`.

## 0.2.1 (2026-12-10)

### Fixes

- **install:** send mail over port 587
`;

// Value: protects=the version link shows each release's changes as ship-delta wrote them;
// fails_when=the intro or "How upgrades work" is shown as a release, a wrapped bullet splits,
// the maintainer's comment leaks, or the order changes; why_new=the changelog page; seam=none;
// no_claim=how the page looks
test("the changelog lists each release with its sections, newest first", () => {
  const releases = parseChangelog(sample);
  assert.deepEqual(releases.map((release) => [release.version, release.date]), [["0.3.0", "2026-12-20"], ["0.2.1", "2026-12-10"]]);
  const [features, upgrading] = releases[0].sections;
  assert.equal(features.title, "Features");
  assert.deepEqual(features.blocks, [{ kind: "list", items: ["**chat:** reply to a message in a thread", "show what changed behind the version number (#12)"] }]);
  assert.deepEqual(upgrading, { title: "Upgrading", blocks: [{ kind: "paragraph", text: "From 0.2.x: run `sudo huddlecafe update`." }] });
  assert.doesNotMatch(JSON.stringify(releases), /left out|How upgrades work|Every release/);
});

// Value: protects=the real file parses: a release the page shows for every version the repository
// has released, the running one included; fails_when=CHANGELOG.md gains a format the parser drops;
// why_new=the changelog page; seam=the committed file; no_claim=older entries' wording
test("CHANGELOG.md has an entry for the version in package.json", () => {
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  const releases = parseChangelog(readFileSync("CHANGELOG.md", "utf8"));
  assert.equal(releases[0]?.version, version, "the newest entry is the version this build names");
  for (const release of releases) assert.ok(release.sections.length > 0, `${release.version} has content`);
});

// Value: protects=members see what changed, not commands meant for whoever runs the server, and a
// missing file shows an empty list rather than an error page; fails_when=the Upgrading notes reach
// members, or a missing file throws; why_new=the changelog page; seam=the file system; no_claim=none
test("Upgrading notes are for instance admins, and a missing file reads as no releases", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-changelog-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "CHANGELOG.md");
  writeFileSync(file, sample);
  const titles = (releases) => releases.map((release) => release.sections.map((section) => section.title));
  assert.deepEqual(titles(readChangelog({ file })), [["Features"], ["Fixes"]]);
  assert.deepEqual(titles(readChangelog({ file, upgradeNotes: true })), [["Features", "Upgrading"], ["Fixes"]]);
  assert.deepEqual(readChangelog({ file: path.join(directory, "missing.md") }), []);
});

// Value: protects=changelog text keeps its emphasis and code and never becomes markup or a script
// link; fails_when=a javascript: link is accepted or text between marks is lost; why_new=the
// changelog page; seam=none; no_claim=styling
test("inline text keeps strong, code and http links, and nothing else", () => {
  assert.deepEqual(parseInline("**install:** run `huddlecafe update`, see [docs](https://example.com/a)."), [
    { kind: "strong", text: "install:" }, { kind: "text", text: " run " }, { kind: "code", text: "huddlecafe update" },
    { kind: "text", text: ", see " }, { kind: "link", text: "docs", href: "https://example.com/a" }, { kind: "text", text: "." },
  ]);
  assert.deepEqual(parseInline("[x](javascript:alert(1)) <b>"), [{ kind: "text", text: "[x](javascript:alert(1)) <b>" }]);
});

// Value: protects=the 0.2.0 notes' link to the install guide opens it instead of showing raw
// Markdown; fails_when=a repository-relative link stays text, or a scheme-relative, data: or
// mailto: target becomes a link; why_new=review of the changelog page; seam=none; no_claim=styling
test("repository-relative links open the file on the public repository", () => {
  assert.deepEqual(parseInline("([docs/INSTALL.md](docs/INSTALL.md#install-with-one-command))"), [
    { kind: "text", text: "(" },
    { kind: "link", text: "docs/INSTALL.md", href: "https://github.com/metadot/huddlecafe/blob/main/docs/INSTALL.md#install-with-one-command" },
    { kind: "text", text: ")" },
  ]);
  assert.equal(parseInline("[guide](./PRODUCTION.md)")[0].href, "https://github.com/metadot/huddlecafe/blob/main/PRODUCTION.md");
  for (const target of ["//evil.example/x", "data:text/html,x", "mailto:a@b.c", "../../../other/repo", "/metadot/other"]) {
    assert.deepEqual(parseInline(`[x](${target})`), [{ kind: "text", text: `[x](${target})` }], target);
  }
});

const nodes = (tree) => (Array.isArray(tree) ? tree.flatMap(nodes) : React.isValidElement(tree) ? [tree, ...nodes(tree.props.children)] : []);
const expand = (tree) => {
  if (Array.isArray(tree)) return tree.map(expand);
  if (!React.isValidElement(tree)) return tree;
  if (typeof tree.type === "function") return expand(tree.type(tree.props));
  return { ...tree, props: { ...tree.props, children: expand(tree.props.children) } };
};

// Value: protects=people can tell which release they are on among the list; fails_when=no entry, or
// the wrong one, is marked as running; why_new=the changelog page; seam=none; no_claim=styling
test("the release this server runs is marked", () => {
  const { ChangelogView } = loader({})("src/components/changelog/changelog-view.tsx");
  const tree = expand(ChangelogView({ releases: parseChangelog(sample), current: "0.2.1" }));
  const marked = nodes(tree).filter((node) => node.props?.["data-current"] !== undefined);
  assert.equal(marked.length, 1);
  const release = nodes(tree).find((node) => node.props?.["data-release"] === "0.2.1");
  assert.ok(nodes(release).includes(marked[0]), "the mark is on 0.2.1");
  const empty = expand(ChangelogView({ releases: [], current: "0.2.1" }));
  assert.match(JSON.stringify(empty.props.children), /No release notes/);
});
