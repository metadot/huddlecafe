import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { readGuides } from "./support/guides.mjs";

const root = process.cwd();
const read = (file) => readFileSync(path.join(root, file), "utf8");
const packageJson = JSON.parse(read("package.json"));

/** The body of one `## heading` section, up to the next `## ` heading. */
function section(markdown, heading) {
  const start = markdown.indexOf(`\n## ${heading}\n`);
  assert.notEqual(start, -1, `README has a "## ${heading}" section`);
  const rest = markdown.slice(start + heading.length + 5);
  const end = rest.search(/^## /m);
  return end === -1 ? rest : rest.slice(0, end);
}

// Value: protects=the one product sentence is word for word the same in the README and package.json;
// fails_when=either is reworded alone; why_new=the release plan uses the sentence in five places and the
// README is the one people read first; seam=README's first paragraph after the title; no_claim=the
// repository description and the social card, which live outside the tree
test("the README opens with the product sentence package.json carries", () => {
  const readme = read("README.md");
  const [, firstParagraph] = readme.match(/^# Huddle Cafe\n\n([^\n]+)/) ?? [];
  assert.ok(firstParagraph?.startsWith(packageJson.description),
    `README's first line after the title starts with "${packageJson.description}"`);
});

// Value: protects=a reader finds every long-form doc from the README; fails_when=a doc is added to or
// moved within docs/ and the Documentation list is not updated; why_new=the release adds and moves docs;
// seam=tracked docs/**/*.md against the links in the Documentation section; no_claim=that the links
// resolve, which docs-links.test.mjs checks
test("the README's Documentation section lists every document under docs/", () => {
  const listed = section(read("README.md"), "Documentation");
  const docs = execFileSync("git", ["ls-files", "-z", "docs"], { cwd: root, encoding: "utf8" })
    .split("\0").filter((file) => file.endsWith(".md"));
  assert.ok(docs.length > 0, "the tracked docs were listed");
  for (const doc of docs) assert.ok(listed.includes(`](${doc})`), `README's Documentation links ${doc}`);
});

// Value: protects=the README's shortcut table matches the keys the room really answers; fails_when=a
// shortcut is added to or removed from keyboard-shortcuts.tsx and the table is not updated;
// why_new=H (raise hand) worked for months while the README listed only M, V and Esc;
// seam=the `case` labels in the handler against the table's first column; no_claim=what each key does
test("the keyboard table in PRODUCT.md lists every room shortcut", () => {
  const source = read("src/components/office/keyboard-shortcuts.tsx");
  const keys = [...source.matchAll(/case "([^"]+)":/g)].map(([, key]) => key === "escape" ? "Esc" : key.toUpperCase());
  assert.ok(keys.length > 0, "the shortcut handler's keys were read");
  const table = section(read("PRODUCT.md"), "Keyboard shortcuts");
  const documented = [...table.matchAll(/^\| `([^`]+)` \|/gm)].map(([, key]) => key);
  assert.deepEqual(documented.sort(), keys.sort());
});

// Value: protects=the README tells a self-hoster how to stop the Gravatar lookup and that the app's
// own telemetry is off; fails_when=the switch is renamed or the connections section loses it;
// why_new=the release adds GRAVATAR_ENABLED for exactly this reader; seam=the "What connects where"
// section against .env.example; no_claim=that the table lists every connection
test("docs/CONNECTIONS.md names the switches the code reads", () => {
  const connections = read("docs/CONNECTIONS.md");
  assert.match(connections, /no analytics and no telemetry/);
  assert.match(read(".env.example"), /^GRAVATAR_ENABLED=/m);
  assert.match(connections, /`GRAVATAR_ENABLED=false`/);
  assert.match(connections, /`NEXT_TELEMETRY_DISABLED=1`/);
  assert.match(connections, /`rtc\.stun_servers`/);
});

// Value: protects=the first public entry says what the app does before what changed, and the changelog cites no
// private pull requests; fails_when=the overview is dropped, the newest entry is not package.json's version, or a
// `#123` or "PR 12" reference lands in it; why_new=the public history starts at one commit, so private PR numbers
// would point nowhere, and 0.1.0 was never published; seam=CHANGELOG.md; no_claim=that the entry is complete
test("CHANGELOG.md opens with what the first public release does and cites no pull request numbers", () => {
  const changelog = read("CHANGELOG.md");
  // The 0.2.0 section wherever it sits, so later releases above it pass (found in review).
  const start = changelog.search(/^## 0\.2\.0\b/m);
  assert.ok(start >= 0, "a 0.2.0 entry");
  const rest = changelog.slice(start + 1);
  const next = rest.search(/^## \d+\.\d+\.\d+/m);
  const first = changelog.slice(start, next < 0 ? undefined : start + 1 + next);
  assert.match(first, /^## 0\.2\.0\b[^\n]*\n\nThe first public release\./);
  for (const heading of ["### What works", "### What is missing", "### How to run it", "### Changes since 0.1.0"]) {
    assert.ok(first.includes(`\n${heading}\n`), heading);
  }
  assert.doesNotMatch(changelog, /\(in progress\)|^In progress\./m, "nothing is left marked in progress");
  // The newest entry is the version package.json names (release checklist: bumped before the tag).
  const newest = changelog.match(/^## (\d+\.\d+\.\d+)\b/m)?.[1];
  assert.equal(packageJson.version, newest, "package.json and the changelog's newest entry name the same version");
  assert.doesNotMatch(changelog, /#\d+|\bPR ?\d+/i);
});

// Value: protects=the transcription plan reads as a proposal, not a promise, and speaks to the person
// running the server; fails_when=the label at the top is lost or "our servers" comes back;
// why_new=the plan was written for one deployment and is published as-is; seam=the file's first
// lines; no_claim=anything about the plan's technical content
test("the transcription proposal says at the top that it is not committed work", () => {
  const proposal = read("docs/proposals/transcription.md");
  const top = proposal.split("\n").slice(0, 6).join("\n");
  assert.match(top, /proposal/i);
  assert.match(top, /not committed work/i);
  assert.doesNotMatch(proposal, /\bour servers?\b/i);
});

// Value: protects=a newcomer on a stock Linux machine, and an operator checking notifications, can
// follow the docs as written; fails_when=the docs say Linux includes make (stock Ubuntu 24.04 does
// not), pin Compose to "v2" when Docker now ships later versions, send people to the account menu
// for a switch that lives under Your settings, or let a notification test run while a tab still
// counts as present; why_new=found by the fresh-clone tests and the runbook dry run; seam=the docs,
// the Makefile and scripts/dev.mjs read as text; no_claim=that the commands themselves succeed
test("the quick start and the runbook say what a fresh machine and a real test need", () => {
  const readme = read("README.md");
  const contributing = read("CONTRIBUTING.md");
  for (const [name, text] of [["README.md", readme], ["CONTRIBUTING.md", contributing]]) {
    assert.match(text, /sudo apt install make/, `${name} says how to get make on Ubuntu`);
    assert.match(text, /xcode-select --install/, `${name} says how to get make on a Mac without the developer tools`);
    assert.doesNotMatch(text, /Linux include|included on macOS|macOS includes it/, `${name} does not claim make comes with the system`);
    assert.match(text, /Compose 2\.17 or later/, `${name} names the Compose the production file needs (depends_on restart)`);
  }
  assert.doesNotMatch(readGuides().replace(/\s+/g, " "), /Compose v2/, "the runbook does not say any Compose v2 will do");
  assert.match(contributing, /pnpm may offer to update itself/, "CONTRIBUTING.md warns that pnpm's update prompt breaks make dev");
  assert.match(contributing, /press \*\*Knock to enter\*\* on\s+Admin’s office/, "the knock is on Admin's card, not inside the office");

  const devScript = read("scripts/dev.mjs");
  assert.match(devScript, /Install Docker with Compose 2\.17 or later: Docker Desktop on macOS; on Linux, Docker Engine and the docker-compose-plugin package\./, "the Compose hint covers Linux");
  assert.match(devScript, /sudo systemctl start docker on Linux\) and check that your user may use the Docker socket/, "the Docker hint covers Linux");
  const makefile = read("Makefile");
  assert.match(makefile, /'Ready\. With the app running \(make dev starts it\): 1\) open http:\/\/localhost:\$\(PORT\)/, "the line make dev prints does not tell you to run make dev");

  const runbook = readGuides().replace(/\s+/g, " ");
  assert.match(runbook, /Turn on \*\*Message notifications\*\* under \*\*Your settings → Notifications\*\*/);
  assert.match(runbook, /wait two minutes/, "the notification check waits until no tab counts as present");
  assert.match(runbook, /\*\*Send test notification\*\* on the same page reuses one notification, so on macOS clear the first from Notification Center/);
  assert.match(runbook, /ssh-keygen -lf \/etc\/ssh\/ssh_host_ed25519_key\.pub/, "how to read the host key when the provider does not show it");
  assert.match(runbook, /detached HEAD/, "the clone's detached-HEAD note is expected");
  assert.match(runbook, /Failed to find Server Action/, "troubleshooting explains the stale-action log line");
});

// Value: protects=the README leads with what Huddle Cafe is and the one command that installs it, with the server it
// needs and the way to PRODUCTION.md, and the front-page docs carry none of the old hedging; fails_when=the section,
// the command, a requirement or the link goes, or "pre-1.0", "one maintainer", "best effort", "expect breaking
// changes" or "does not scale" come back; why_new=the owner asked for this once and for all; seam=the files as text
test("the README leads with the install command and the server it needs, and no doc hedges", () => {
  const readme = read("README.md");
  const run = section(readme, "Run it for your team");
  assert.ok(readme.indexOf("## Run it for your team") < readme.indexOf("## Features"), "the install comes first");
  assert.ok(run.includes("curl -fsSL https://github.com/metadot/huddlecafe/releases/latest/download/install.sh | sudo bash"));
  for (const need of ["Ubuntu 22.04, 24.04 or 26.04, or Debian 12", "2 GB of memory", "20 GB of free disk", "public IPv4", "Two DNS names", "TCP 80, 443 and 7881, UDP 443 and 7882"]) {
    assert.ok(run.includes(need), need);
  }
  assert.match(run, /\[PRODUCTION\.md\]\(PRODUCTION\.md\)/);
  assert.match(readme, /^# Huddle Cafe\n\nA voice and video office for remote teams that works like being together in a real office/);
  for (const file of ["README.md", "CONTRIBUTING.md", "SECURITY.md", "CHANGELOG.md", "PRODUCTION.md"]) {
    assert.doesNotMatch(read(file), /pre-1\.0|one maintainer|best[ -]effort|expect breaking changes|does not scale/i, file);
  }
});

// Value: protects=the copy-paste prompt for an AI agent points at docs that exist and keeps its safety rules;
// fails_when=a doc it names is moved or renamed, the agent is asked for a secret or the sign-in link, or the
// buying or install-command rules go; why_new=the owner
// asked for an agent install prompt; seam=the README's prompt block
test("the README's AI agent prompt names real docs and keeps its safety rules", () => {
  const prompt = section(read("README.md"), "Install it with your AI agent").match(/```text\n([\s\S]*?)```/)?.[1];
  assert.ok(prompt, "a prompt block to copy");
  const docs = [...prompt.matchAll(/https:\/\/github\.com\/metadot\/huddlecafe\/blob\/main\/(\S+)/g)].map(([, file]) => file);
  for (const file of [...docs, "docs/TROUBLESHOOTING.md"]) assert.ok(existsSync(path.join(root, file)), file);
  assert.ok(docs.includes("docs/UNATTENDED-INSTALL.md"));
  assert.match(prompt, /wait for my OK before buying anything/);
  // The agent never holds a secret: it asks where the mail credential file is, not what is in it,
  // and the first admin's sign-in link goes straight from the server terminal to the operator.
  assert.match(prompt, /the path to a file on the server that only root can read/);
  assert.match(prompt, /--smtp-password-file/);
  assert.doesNotMatch(prompt, /its API key or SMTP password\n/, "the prompt does not ask for the key itself");
  assert.match(prompt, /Never ask for, read or show the mail password or any other secret/);
  assert.match(prompt, /run `sudo huddlecafe login-link` in my own terminal on the server/);
  assert.doesNotMatch(prompt, /login-link --to-file/, "the agent never handles the sign-in link");
});
