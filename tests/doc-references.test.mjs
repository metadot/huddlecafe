import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { COMMANDS } from "../scripts/cli/registry.mjs";
import { GUIDES } from "./support/guides.mjs";

/**
 * The docs restructure (10d): PRODUCTION.md is a short entry point, each task has a guide under docs/, and the CLI's
 * messages name the exact place to read (`docs/OPERATIONS.md#mail`), never a section by its title in prose.
 */

const root = process.cwd();
const read = (file) => readFileSync(path.join(root, file), "utf8");
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
const docs = [...new Set([...tracked.filter((file) => file.endsWith(".md")), ...GUIDES])];
// What the CLI, the shim, the scripts and the app print or say in comments.
const code = tracked.filter((file) => /^(scripts|src)\//.test(file) && (/\.(mjs|js|ts|tsx|sh)$/.test(file) || file === "scripts/huddlecafe"))
  // Found in review: the example env files are copied onto servers, so their references count too.
  .concat(["Makefile", ...tracked.filter((file) => /(^|\/)(Makefile\.local|\.env[\w.]*)\.example$/.test(file))]);

/** Markdown without fenced code, so a `# comment` in an example is not a heading. */
function withoutFences(markdown) {
  let fence = null;
  return markdown.split("\n").map((line) => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      return "";
    }
    if (marker) fence = marker;
    return marker ? "" : line;
  }).join("\n");
}

/** GitHub's anchors for a Markdown file (as tests/docs-links.test.mjs slugs them), and explicit `<a id>`s. */
function anchors(file) {
  const found = new Set();
  const seen = new Map();
  for (const line of withoutFences(read(file)).split("\n")) {
    for (const [, id] of line.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) found.add(id);
    const heading = line.match(/^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/)?.[1];
    if (!heading) continue;
    const text = heading.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/<[^>]+>/g, "").replace(/[`*]+/g, "");
    const base = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /g, "-");
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    found.add(count === 0 ? base : `${base}-${count}`);
  }
  return found;
}

// Value: protects=every Markdown file and section the CLI, the shim, the scripts and the app name exists, so an
// error's "read X" leads somewhere; and none names a section by its title in prose ("PRODUCTION.md, Mail"), which a
// restructure moves without a test noticing; fails_when=a guide or heading is renamed or moved and a message still
// names the old place; why_new=10d (the messages named PRODUCTION.md sections, and one named a "Mail" section that
// did not exist); seam=the source files read as text; no_claim=that the section answers the message
test("every doc the code names exists, with the section it names", () => {
  const broken = [];
  const prose = [];
  for (const file of code) {
    const text = read(file);
    for (const [ref, doc, anchor] of text.matchAll(/(?<![\w/.-])((?:[\w-]+\/)*[\w.-]*\w\.md)(?:#([\w-]+))?/g)) {
      if (doc === "release-notes.md") continue; // written by the release script, not tracked
      // A path from the repository's root, or (in docs/CLI.md's generator) from docs/.
      const resolved = [doc, `docs/${doc}`].find((candidate) => tracked.includes(candidate) || GUIDES.includes(candidate));
      if (!resolved) broken.push(`${file}: ${ref} (no such file)`);
      // An anchor built at run time (`#${code}`) is not matched, only its file.
      else if (anchor && !anchors(resolved).has(anchor)) {
        broken.push(`${file}: ${ref} (no such section)`);
      }
    }
    for (const [ref] of text.matchAll(/[\w-]+\.md, [A-Z][a-z]+(?: [a-z]+)*|"[^"\n]+" in [\w-]+\.md|\\"[^"\n]+\\" in [\w-]+\.md/g)) prose.push(`${file}: ${ref}`);
  }
  assert.deepEqual(broken, []);
  assert.deepEqual(prose, [], "name the place as file#anchor, not a section by its title");
});

// Value: protects=the docs send people to a section by a link, never "PRODUCTION.md, Restore" or "section 5", which
// the restructure (10d) made wrong in four places; fails_when=such a reference comes back; why_new=10d; seam=every
// tracked Markdown file and the guides, outside code; no_claim=the CHANGELOG's history of earlier releases
test("the docs name sections by a link, not by a title or number in prose", () => {
  const prose = [];
  for (const file of docs) {
    // Found in review: `PRODUCTION.md` section 5, in a code span, is the same reference.
    const text = withoutFences(read(file));
    for (const [ref] of text.matchAll(/`?PRODUCTION\.md`?,? (?:section \d|[A-Z][a-z]+)|\[section \d+\]|sections \d+ to \d+/g)) prose.push(`${file}: ${ref}`);
  }
  assert.deepEqual(prose, []);
});

// Value: protects=every `huddlecafe <command>` the docs and the CLI tell people to run is a command the CLI has;
// fails_when=a command is renamed or dropped and a guide or a message still says to run it; why_new=10d;
// seam=the command position (after sudo, "run", a backtick, or at the start of a code line) in every tracked
// Markdown file and source file; no_claim=the flags after it
test("every huddlecafe command the docs and the CLI name exists", () => {
  const names = new Set(COMMANDS.map((command) => command.name));
  const unknown = [];
  let seen = 0;
  for (const file of [...docs, ...code]) {
    for (const [, name] of read(file).matchAll(/(?:sudo |[Rr]un |`|^\s*)huddlecafe ([a-z][a-z-]*)/gm)) {
      seen += 1;
      if (!names.has(name)) unknown.push(`${file}: huddlecafe ${name}`);
    }
  }
  assert.ok(seen > 100, `the commands are found (${seen})`);
  assert.deepEqual(unknown, []);
});

// The tasks a newcomer comes to do (spec: docs, "a person new to the project finds each procedure within two
// minutes"), each linked from PRODUCTION.md straight to the section that does it, and what that section must say.
const TASKS = [
  // Found in review: downloaded to a file first, never piped into bash, so a failed download cannot pass for an install.
  // Found in review: into a directory only root can write, and the status caught on the command (set -e).
  ["install unattended", "docs/UNATTENDED-INSTALL.md", "", /dir=\$\(mktemp -d\)[\s\S]*curl -fsSL -o "\$dir\/install\.sh" \S+ \|\| exit 1\nstatus=0\nbash "\$dir\/install\.sh" install --yes[\s\S]*\|\| status=\$\?[\s\S]*0\|7\)/],
  ["update", "docs/OPERATIONS.md", "update-with-the-huddlecafe-command", /sudo huddlecafe update/],
  ["back up, or fix a failed backup", "docs/OPERATIONS.md", "back-up-with-the-huddlecafe-command", /When a backup fails[\s\S]*TROUBLESHOOTING\.md/],
  ["restore", "docs/OPERATIONS.md", "restore-with-the-huddlecafe-command", /sudo huddlecafe restore \//],
  ["undo a restore", "docs/RECOVERY.md", "undo-a-restore", /restore --undo pre-restore-/],
  // Found in review: a planned move stops the old server's writes before its last archive, or they are lost.
  ["move servers", "docs/RECOVERY.md", "onto-a-new-server", /restore --install[\s\S]*### A planned move[\s\S]*touch maintenance\/active\nsudo docker compose -p huddlecafe [^\n]* stop app\nsudo docker compose -p huddlecafe [^\n]* ps app\nsudo huddlecafe backup[\s\S]*before the new server starts/],
  // Found in 10d: an install that had finished has its record closed by the rerun; no record is deleted by hand.
  ["recover after exit 11", "docs/RECOVERY.md", "a-command-stopped-part-way-exit-11", /the rerun only closes its record[\s\S]*Never delete a record by hand[\s\S]*HC_JOURNAL_UNFINISHED/],
  // Found in review: an installer install rolls back by restoring the pre-update archive, not by the by-hand steps.
  ["roll back an update", "docs/RECOVERY.md", "roll-back-an-upgrade", /^On an install made with the installer[\s\S]*^Exit 6 is different[\s\S]*sudo huddlecafe restore \/opt\/huddlecafe\/backups\/huddlecafe-\S+-pre-v[\s\S]*### On an install made by hand/m],
  ["read the status and the logs", "docs/OPERATIONS.md", "logs-and-status", /sudo huddlecafe status[\s\S]*sudo huddlecafe logs app[\s\S]*-p huddlecafe/],
  ["repair mail", "docs/OPERATIONS.md", "mail", /sudo huddlecafe status --env-check/],
  ["diagnose a failure", "docs/OPERATIONS.md", "diagnostics", /certificate/],
  ["look up an error code", "docs/TROUBLESHOOTING.md", "", /HC_BACKUP_NO_SPACE/],
  // Found in review: an installer install applies an edit with --env-check, not the by-hand start command.
  ["rotate a secret", "docs/OPERATIONS.md", "rotate-secrets", /sudo huddlecafe status --env-check[\s\S]*made by\s+hand/],
];

/** The text of `file` from the heading `anchor` names to the next heading of its level or higher (all of it for ""). */
function sectionText(file, anchor) {
  const text = read(file);
  if (!anchor) return text;
  const lines = text.split("\n");
  const start = lines.findIndex((line) => {
    const heading = line.match(/^(#{1,6})\s+(.*)$/)?.[2];
    return heading && heading.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /g, "-") === anchor;
  });
  assert.ok(start !== -1, `${file} has the section ${anchor}`);
  const level = lines[start].match(/^#+/)[0].length;
  const end = lines.findIndex((line, index) => index > start && (line.match(/^(#+)\s/)?.[1].length ?? 99) <= level);
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
}

// Value: protects=from PRODUCTION.md, each task a newcomer comes to do is one link away, and that link lands on the
// section that does it: mail repair, a failed backup and recovery after exit 11 included; fails_when=a task's link is
// dropped from the entry point, or its section moves or stops saying what to run; why_new=10d (spec: a newcomer
// finds each procedure within two minutes); seam=PRODUCTION.md's links and the sections' text; no_claim=that a
// person reads it in two minutes
test("PRODUCTION.md links each task a newcomer comes to do straight to its section", () => {
  const entry = withoutFences(read("PRODUCTION.md"));
  const links = new Set([...entry.matchAll(/\]\(([^)\s]+)\)/g)].map(([, target]) => target));
  for (const [task, file, anchor, says] of TASKS) {
    const target = anchor ? `${file}#${anchor}` : file;
    assert.ok(links.has(target), `PRODUCTION.md links ${task}: ${target}`);
    assert.match(sectionText(file, anchor), says, `${target} says how to ${task}`);
  }
  assert.ok(entry.split("\n").length < 150, "the entry point stays short");
  assert.match(read("PRODUCTION.md"), /curl -fsSL https:\/\/github\.com\/metadot\/huddlecafe\/releases\/latest\/download\/install\.sh \| sudo bash/,
    "the install command is in the entry point itself");
});

// The anchors PRODUCTION.md had before the restructure (10d), which bookmarks and other sites may link to.
const BASELINE = [
  "install-with-one-command", "1-before-you-start", "open-ports", "dns", "prepare-the-server", "pick-one-install-method",
  "2-configure", "configuration-reference", "3-start", "4-first-run", "5-verify-before-inviting-users", "6-operate",
  "what-is-stored-where", "back-up-with-the-huddlecafe-command", "back-up", "operator-site-backups",
  "restore-with-the-huddlecafe-command", "onto-a-new-server", "restore", "upgrade-checklist",
  "update-with-the-huddlecafe-command", "upgrade", "roll-back-an-upgrade", "migrations-and-rollback", "rotate-secrets",
  "room-extras-turn-off-and-recover", "instance-settings", "logs-and-status", "maintenance-page", "7-troubleshooting",
  "people-join-a-room-but-nobody-hears-or-sees-anyone", "the-browser-shows-a-certificate-error", "no-magic-link-arrives",
  "a-502-and-the-app-container-keeps-restarting", "the-build-fails", "failed-to-find-server-action-in-the-app-log",
  "calls-on-restrictive-networks-turn", "8-deploy-from-a-workstation", "private-operator-api-operations",
  "operator-api-errors", "public-legal-and-contact-metadata", "full-workspace-owner-summaries",
];

// Value: protects=a link to one of PRODUCTION.md's old sections still lands on a row naming where it went, and that
// row's link resolves (tests/docs-links.test.mjs checks every link); fails_when=a row is dropped, or an anchor is
// reused for something else; why_new=10d moved every section; seam=PRODUCTION.md's <a id> anchors and the link
// beside each; no_claim=GitHub's own redirect of the anchor, which needs a browser
test("every old PRODUCTION.md section still has its anchor, beside a link to where it went", () => {
  const text = read("PRODUCTION.md");
  for (const anchor of BASELINE) {
    const row = text.split("\n").find((line) => line.includes(`<a id="${anchor}"></a>`));
    assert.ok(row, `PRODUCTION.md keeps #${anchor}`);
    const target = row.match(/\]\((docs\/[\w-]+\.md)(?:#[\w-]+)?\)/)?.[1];
    assert.ok(target && existsSync(path.join(root, target)), `#${anchor} links to a guide: ${row}`);
  }
});

// Value: protects=`huddlecafe status --help` (and so docs/CLI.md) names every exit `--env-check` can end with, 11
// (neither the new nor the earlier settings come up) included; fails_when=env-check gains or changes a code and the
// help still lists the old exits, which a script branching on them would trust; why_new=found in review (10d: the
// help named 5, 7 and 10 only); seam=the codes env-check.mjs raises and their exit in codes.mjs, against the help
// text; no_claim=what each exit means, only that it is named
test("status --help names every exit --env-check can end with", async () => {
  const { CODES, EXIT } = await import("../scripts/cli/codes.mjs");
  const { status } = await import("../scripts/cli/commands.mjs");
  const source = read("scripts/cli/env-check.mjs");
  const exits = new Set([
    ...[...source.matchAll(/CliError\("(HC_[A-Z_]+)"/g)].map(([, code]) => CODES[code].exit),
    ...[...source.matchAll(/EXIT\.([a-zA-Z]+)/g)].map(([, name]) => EXIT[name]),
  ].filter((exit) => exit > 2));
  assert.ok(exits.has(11) && exits.has(7), `the exits are found (${[...exits].join(", ")})`);
  // Found in review: `status --env-check --help` shows the variant's own help, so both must name every exit.
  const { helpText } = await import("../scripts/cli/main.mjs");
  for (const [label, text] of [["status --help", helpText(status)], ["status --env-check --help", helpText(status.variant({ "env-check": true }))]]) {
    const flat = text.replace(/\s+/g, " ");
    // "<exit> when": the bare number also appears in a link (exit-11), which says nothing about the exit.
    for (const exit of exits) assert.match(flat, new RegExp(`\\b${exit} when\\b`), `${label} names exit ${exit}`);
    // Exit 11's other cause: an earlier operation's record, which nothing here resolves (found in review).
    assert.match(flat, /11 when [^.]*earlier operation stopped part-way/, `${label}: both causes of exit 11`);
    assert.ok(text.split("\n").every((line) => line.length <= 80), `${label} fits 80 columns`);
  }
});

// Value: protects=each operator API error code's old PRODUCTION.md anchor (incident runbooks link to one code) lands on
// a link to that same code in docs/ADMIN_API.md, for every code there; fails_when=a code is added to ADMIN_API.md
// without its old-anchor alias, or an alias points elsewhere; why_new=found in review (10d moved the error catalog);
// seam=the <a id>s in both files; no_claim=GitHub's own anchor handling
test("every operator API error code keeps its old PRODUCTION.md anchor, linked to its entry", () => {
  const api = read("docs/ADMIN_API.md");
  const codes = [...api.slice(api.indexOf("## Operator API errors")).matchAll(/<a id="([^"]+)"/g)].map(([, id]) => id);
  assert.ok(codes.length >= 30, `the error codes are found (${codes.length})`);
  const entry = read("PRODUCTION.md");
  for (const code of codes) assert.ok(entry.includes(`<a id="${code}"></a>[${code}](docs/ADMIN_API.md#${code})`), `PRODUCTION.md#${code}`);
  assert.match(entry, /<a id="where-the-previous-runbooks-sections-went"><\/a>/, "the old redirect table's own anchor lands on Moved sections");
});

// Value: protects=each error code's TROUBLESHOOTING entry sends people to the same guide its CLI message names, and none
// to PRODUCTION.md, which holds no procedure now; fails_when=a message's place changes and its entry keeps the old
// one (found in review: three entries still said PRODUCTION.md, one CHANGELOG.md while its message named another);
// why_new=10d; seam=CODES[code].fix against the code's section of docs/TROUBLESHOOTING.md; no_claim=the rest of the
// entry
test("each error code's troubleshooting entry names the guide its message names", async () => {
  const { CODES } = await import("../scripts/cli/codes.mjs");
  const text = read("docs/TROUBLESHOOTING.md");
  const entries = new Map(text.split(/^### /m).slice(1).map((part) => [part.split("\n")[0].trim(), part]));
  const wrong = [];
  for (const [code, { fix }] of Object.entries(CODES)) {
    const entry = entries.get(code);
    assert.ok(entry, `docs/TROUBLESHOOTING.md has ${code}`);
    for (const [, doc] of fix.matchAll(/([\w-]+\.md)/g)) if (doc !== "TROUBLESHOOTING.md" && !entry.includes(doc)) wrong.push(`${code}: the message names ${doc}, the entry does not`);
    if (/PRODUCTION\.md/.test(entry)) wrong.push(`${code}: the entry names PRODUCTION.md`);
  }
  assert.deepEqual(wrong, []);
});

// Value: protects=the unattended guide names, for each mail preset, every flag the installer would otherwise ask for
// (and so refuse without a terminal), and the exit an install gets when DNS is not ready; fails_when=a preset gains a
// question, or the guide says an install goes on when DNS does not resolve (found in review: it said exit 7, and
// listed no user or region for Mailgun and SES); why_new=10d; seam=SMTP_PRESETS and CODES against the guide's text;
// no_claim=an unattended install run end to end (the real-Docker job)
test("the unattended guide names what each mail preset needs, and the exit for DNS not ready", async () => {
  const { SMTP_PRESETS } = await import("../scripts/cli/install-checks.mjs");
  const { CODES } = await import("../scripts/cli/codes.mjs");
  const guide = read("docs/UNATTENDED-INSTALL.md");
  for (const [name, preset] of Object.entries(SMTP_PRESETS)) {
    const row = guide.split("\n").map((line) => line.trim()).find((line) => line.startsWith("|") && line.includes(`\`${name}\``));
    assert.ok(row, `the guide has a row for ${name}`);
    const needs = [
      ...(preset.askHost ? ["--smtp-host", "--smtp-port", "--smtp-secure"] : []),
      ...(!preset.user && !preset.userIsPassword ? ["--smtp-user"] : []),
      ...(preset.needsRegion || preset.regions ? ["--smtp-region"] : []),
      // Found in review: a preset with a region list asks for it on a terminal unless given, so name every value.
      ...(preset.regions ?? []).map((region) => `--smtp-region ${region}`),
    ];
    for (const flag of needs) assert.ok(row.includes(flag), `${name} needs ${flag}: ${row}`);
  }
  assert.equal(CODES.HC_DNS_NOT_READY.exit, 4);
  assert.match(guide.replace(/\s+/g, " "), /it installs nothing and exits 4 \(`HC_DNS_NOT_READY`\)/);
});

// Value: protects=the configuration reference says which settings an installer install does not read (a release pins
// every image by digest), so nobody edits LIVEKIT_IMAGE and believes LiveKit changed; fails_when=a row loses that
// note, or the release's Compose file starts reading the setting and the note becomes wrong; why_new=found in review
// (10d sends installer users to this reference); seam=the reference's rows and the release renderer's image lines;
// no_claim=a rendered release itself (tests/release.test.mjs)
test("the configuration reference marks the settings a release does not read", () => {
  const reference = read("docs/CONFIGURATION.md");
  const renderer = read("scripts/release/render-release.mjs");
  for (const name of ["LIVEKIT_IMAGE", "CADDY_IMAGE", "REDIS_IMAGE"]) {
    assert.match(renderer, new RegExp(`image: \\\\\\$\\{HUDDLECAFE_${name}`), `a release reads HUDDLECAFE_${name}, not ${name}`);
    const row = reference.split("\n").find((line) => line.startsWith(`| \`${name}\` |`));
    assert.match(row ?? "", /On an install made with the installer this is not read/, name);
  }
});

// Value: protects=SECURITY.md promises an off-server copy only of what is copied: every huddlecafe backup, and not the
// archive an update writes first; fails_when=the promise widens again, or the update starts copying and the caveat
// goes stale; why_new=found in review (10d: it said every backup); seam=SECURITY.md's text against whether update.mjs
// copies (scp is only in backup.mjs); no_claim=the copy itself (tests/backup.test.mjs)
test("SECURITY.md promises an off-server copy only of the backups that are copied", () => {
  const security = read("SECURITY.md").replace(/\s+/g, " ");
  const updateCopies = /\bscp\b|copyOffServer|BACKUP_COPY_TO/.test(read("scripts/cli/update.mjs"));
  if (!updateCopies) assert.match(security, /the archive an update writes first stays on this one/);
  assert.doesNotMatch(security, /every backup, the nightly one included, is copied/);
});
