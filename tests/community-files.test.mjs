import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";

const root = process.cwd();
const read = (file) => readFileSync(path.join(root, file), "utf8");
const repositoryWebUrl = JSON.parse(read("package.json")).repository.url.replace(/^git\+/, "").replace(/\.git$/, "");

/**
 * js-yaml without a dependency of our own: ESLint's config loader (`@eslint/eslintrc`) already
 * depends on it, and pnpm only lets a package resolve its own dependencies, so walk that chain.
 */
function loadYaml() {
  try {
    const fromEslint = createRequire(createRequire(path.join(root, "package.json")).resolve("eslint/package.json"));
    return createRequire(fromEslint.resolve("@eslint/eslintrc/package.json"))("js-yaml");
  } catch (error) {
    throw new Error(`Could not load js-yaml through eslint → @eslint/eslintrc (${error.message}). ` +
      "If ESLint stopped depending on it, add `yaml` or `js-yaml` as a devDependency and import it here.");
  }
}
const yaml = loadYaml();
const readYaml = (file) => yaml.load(read(file));

/**
 * The maintainer's own tools. DS13: named in one paragraph of AGENTS.md and nowhere else. The list
 * comes from that paragraph, so this file names no tool the paragraph leaves out: each name in its
 * first sentence's "with A (…), B (…) and C (…)" list, and a `code` alias that is a whole
 * parenthesis, as in "OpenCodeReview (`ocr`)". A name is matched by its first word ("Muse" for
 * "Muse Code"), case-insensitively.
 */
function maintainerTools() {
  const agents = read("AGENTS.md");
  const paragraph = agents.match(/^## The maintainer's tools\n+([\s\S]*?)(?:\n[ \t]*\n|(?![\s\S]))/m)?.[1];
  assert.ok(paragraph, "AGENTS.md has a paragraph under \"## The maintainer's tools\"");
  const aliases = [...paragraph.matchAll(/\(`([^`]+)`\)/g)].map(([, alias]) => alias);
  let depth = 0;
  const unbracketed = [...paragraph].filter((char) => {
    if (char === "(") depth += 1;
    const keep = depth === 0;
    if (char === ")") depth -= 1;
    return keep;
  }).join("");
  const list = unbracketed.match(/\bwith ([^.]+)\./)?.[1] ?? "";
  const names = list.split(/,\s*(?:and\s+)?|\s+and\s+/).map((name) => name.trim()).filter(Boolean);
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...names, ...aliases].map((name) => [name, new RegExp(`\\b${escape(name.split(/\s+/)[0])}\\b`, "i")]);
}
const MAINTAINER_TOOLS = maintainerTools();
const toolsIn = (text) => MAINTAINER_TOOLS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);

// Value: protects=AGENTS.md hands contributing rules to CONTRIBUTING.md instead of carrying a
// maintainer-only ship recipe; fails_when=a `shipping` section (any heading level or case) comes
// back, or the pointer to CONTRIBUTING.md goes; why_new=the old section named private tools, a
// private repository and a paid model, and told every agent to run them; seam=AGENTS.md headings;
// no_claim=what CONTRIBUTING.md says
test("AGENTS.md points at CONTRIBUTING.md instead of a shipping section", () => {
  const agents = read("AGENTS.md");
  assert.doesNotMatch(agents, /^#{1,6}\s+shipping\b/im);
  const contributing = agents.match(/^## Contributing\n([\s\S]*?)(?=^## )/m)?.[1] ?? "";
  assert.match(contributing, /\]\(CONTRIBUTING\.md\)/, "the Contributing section links CONTRIBUTING.md");
  assert.match(contributing, /make check/);
});

// Value: protects=DS13, the maintainer's tools are named once, in one paragraph, and never read
// as requirements; fails_when=a tool name appears in a second paragraph of AGENTS.md, or in a
// public community file; why_new=the names were spread through AGENTS.md's shipping section;
// seam=raw Markdown split on blank lines (fenced code is not exempt); no_claim=the rest of the repo,
// which the export sweep covers
test("the maintainer's tools are named in one paragraph of AGENTS.md and nowhere else here", () => {
  const paragraphs = read("AGENTS.md").split(/\n[ \t]*\n/);
  const naming = paragraphs.filter((paragraph) => toolsIn(paragraph).length > 0);
  assert.equal(naming.length, 1, `tool names appear in ${naming.length} paragraphs:\n\n${naming.join("\n\n---\n\n")}`);
  for (const tool of ["gstack", "gbrain", "Greptile", "OpenCodeReview", "Muse Code"]) {
    assert.ok(toolsIn(naming[0]).includes(tool), `the tools paragraph names ${tool}`);
  }
  assert.match(naming[0], /not a requirement/, "the paragraph says the tools are the maintainer's own, not required");

  const publicFiles = [
    "CONTRIBUTING.md", "SECURITY.md", "CODE_OF_CONDUCT.md", "THIRD_PARTY_NOTICES.md",
    ".github/pull_request_template.md", ".github/dependabot.yml",
    ".github/ISSUE_TEMPLATE/bug.yml", ".github/ISSUE_TEMPLATE/feature.yml",
    ".github/ISSUE_TEMPLATE/question.yml", ".github/ISSUE_TEMPLATE/config.yml",
  ];
  for (const file of publicFiles) assert.deepEqual(toolsIn(read(file)), [], file);
});

// Value: protects=E6 and C5 are written where agents read them; fails_when=the inbound rules or the
// working-in-public rules are dropped from AGENTS.md or CONTRIBUTING.md; why_new=new in the
// open-source release; seam=section headings and key phrases; no_claim=that automation obeys them
test("AGENTS.md and CONTRIBUTING.md carry the working-in-public and inbound rules", () => {
  const agents = read("AGENTS.md");
  const contributing = read("CONTRIBUTING.md");
  for (const [file, text] of [["AGENTS.md", agents], ["CONTRIBUTING.md", contributing]]) {
    assert.match(text, /^## Working in public$/m, file);
    assert.match(text, /helpdesk-<number>/, `${file} says how a ticket is cited`);
  }
  const inbound = agents.match(/^## Inbound rules for automation\n([\s\S]*?)(?=^## )/m)?.[1] ?? "";
  assert.match(inbound, /only two sources count as review input/i);
  assert.match(inbound, /fork/i);
  assert.match(inbound, /fine-grained token for this one repository, without admin rights/);
  assert.match(inbound, /Deploys stay owner-approved/);
  assert.match(contributing, /^## Review$/m);
  assert.match(contributing, /automated reviewer comments on every push/);
  assert.match(contributing, /`make check`/);
});

const FORM_ELEMENTS = new Set(["markdown", "textarea", "input", "dropdown", "checkboxes"]);

/** The structure GitHub requires of an issue form, checked before GitHub silently falls back to a blank issue. */
function checkIssueForm(file) {
  const form = readYaml(file);
  for (const key of ["name", "description"]) {
    assert.equal(typeof form[key], "string", `${file}: ${key}`);
    assert.ok(form[key].trim(), `${file}: ${key} is empty`);
  }
  assert.ok(Array.isArray(form.body) && form.body.length > 0, `${file}: body`);
  const ids = new Set();
  for (const element of form.body) {
    assert.ok(FORM_ELEMENTS.has(element.type), `${file}: unknown element type ${element.type}`);
    if (element.type === "markdown") {
      assert.equal(typeof element.attributes?.value, "string", `${file}: markdown value`);
      continue;
    }
    assert.match(element.id ?? "", /^[a-z0-9_-]+$/, `${file}: element id`);
    assert.ok(!ids.has(element.id), `${file}: duplicate id ${element.id}`);
    ids.add(element.id);
    assert.equal(typeof element.attributes?.label, "string", `${file}: ${element.id} label`);
    if (element.type === "dropdown") assert.ok(element.attributes.options?.length > 0, `${file}: ${element.id} options`);
  }
  return Object.fromEntries(form.body.filter((element) => element.id).map((element) => [element.id, element]));
}
const required = (element) => element?.validations?.required === true;

// Value: protects=DS11 and DX12, a bug report arrives with what is needed to reproduce it;
// fails_when=a form stops parsing, loses a required field, or names a start line the app no
// longer logs; why_new=new issue forms; seam=the YAML GitHub reads, and the start line in
// scripts/migrate-production.mjs; no_claim=how GitHub renders them
test("the issue forms parse and ask for what a report needs", () => {
  const bug = checkIssueForm(".github/ISSUE_TEMPLATE/bug.yml");
  for (const id of ["what-happened", "expected", "version", "how-you-run-it"]) assert.ok(required(bug[id]), `bug: ${id} is required`);
  assert.match(bug.version.attributes.description, /\/api\/health/);
  assert.match(bug.version.attributes.description, /Huddle Cafe <version> \(commit <sha>\)/);
  assert.match(read("scripts/migrate-production.mjs"), /`Huddle Cafe \$\{version\} \(commit \$\{/,
    "the start line the bug form quotes is the one the container logs");
  assert.match(read("src/app/api/health/route.ts"), /version: packageJson\.version, commit:/);
  const ways = bug["how-you-run-it"].attributes.options;
  assert.equal(bug["how-you-run-it"].type, "dropdown");
  assert.ok(ways.includes("make dev"), "make dev is an option");
  assert.ok(ways.some((way) => /Docker Compose/.test(way) && /PRODUCTION\.md/.test(way)), "the supported Compose stack is an option");
  assert.ok(ways.some((way) => /^Other/.test(way)), "there is a way to say something else");
  assert.equal(bug.logs.type, "textarea");
  assert.match(bug.logs.attributes.description, /Remove passwords, keys, tokens, email addresses and\s+hostnames/);

  const feature = checkIssueForm(".github/ISSUE_TEMPLATE/feature.yml");
  assert.ok(required(feature.problem), "feature: the problem is required");
  const question = checkIssueForm(".github/ISSUE_TEMPLATE/question.yml");
  assert.ok(required(question.question), "question: the question is required");

  const config = readYaml(".github/ISSUE_TEMPLATE/config.yml");
  assert.equal(config.blank_issues_enabled, false);
  assert.ok(config.contact_links.some((link) => link.url === `${repositoryWebUrl}/security/advisories/new` && link.name && link.about),
    "the chooser routes vulnerabilities to private reporting");
});

// Value: protects=the pull request template cites make check and the public-writing rules;
// fails_when=either goes, or the CONTRIBUTING.md headings it links are renamed; why_new=new
// template; seam=template text and CONTRIBUTING.md headings; no_claim=that GitHub serves the link
test("the pull request template cites make check and the working-in-public rules", () => {
  const template = read(".github/pull_request_template.md");
  assert.match(template, /`make check`/);
  assert.ok(template.includes(`${repositoryWebUrl}/blob/main/CONTRIBUTING.md#working-in-public`));
  assert.ok(template.includes(`${repositoryWebUrl}/blob/main/CONTRIBUTING.md#review`));
});

test("Dependabot updates npm, Actions and the Node image weekly, a few pull requests at a time", () => {
  const config = readYaml(".github/dependabot.yml");
  assert.equal(config.version, 2);
  assert.deepEqual(config.updates.map((update) => update["package-ecosystem"]).sort(), ["docker", "github-actions", "npm"]);
  for (const update of config.updates) {
    assert.equal(update.schedule.interval, "weekly");
    assert.ok(update["open-pull-requests-limit"] <= 5, `${update["package-ecosystem"]}: a small open-PR limit`);
    assert.ok(update.groups && Object.keys(update.groups).length > 0, `${update["package-ecosystem"]}: grouped`);
  }
  // The Node pin (found in review of 0.2.0): within its major only, the next major is a release decision.
  const docker = config.updates.find((update) => update["package-ecosystem"] === "docker");
  assert.deepEqual(docker.ignore, [{ "dependency-name": "node", "update-types": ["version-update:semver-major"] }]);
});
