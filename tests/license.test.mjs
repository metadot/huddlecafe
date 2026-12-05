import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = process.cwd();
const read = (file) => readFileSync(path.join(root, file), "utf8");
const flat = (file) => read(file).replace(/\s+/g, " ");

// The text GNU publishes at https://www.gnu.org/licenses/agpl-3.0.txt, byte for byte, so GitHub and
// license scanners recognise it.
const AGPL_3_0_SHA256 = "0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0";

// Value: protects=the project is published under AGPL-3.0, with Metadot named as the copyright holder
// everywhere a reader looks, and contributions come in under a CLA that lets Metadot also offer the
// code on other terms; fails_when=LICENSE is edited or swapped, package.json, the README, CONTRIBUTING.md
// or PRODUCT.md still say MIT for the project, the CLA is missing or stops granting relicensing, or
// third-party MIT artwork points readers at the project's LICENSE; why_new=Metadot chose AGPL-3.0 with
// a CLA so it can run a hosted service without others running a closed fork of it; seam=the files read
// as text; no_claim=legal sufficiency, which counsel judges
test("the project is AGPL-3.0-only, copyright Metadot, and contributions come in under the CLA", () => {
  assert.equal(createHash("sha256").update(read("LICENSE")).digest("hex"), AGPL_3_0_SHA256, "LICENSE is the GNU AGPL-3.0 text, unedited");
  assert.equal(JSON.parse(read("package.json")).license, "AGPL-3.0-only");

  const readme = flat("README.md");
  assert.match(readme, /\[!\[License: AGPL-3\.0\]\([^)]*\)\]\(LICENSE\)/, "the badge says AGPL-3.0");
  assert.match(readme, /GNU Affero General Public License, version 3 only \(AGPL-3\.0-only\), copyright Metadot and the contributors/);
  assert.match(readme, /point `SOURCE_CODE_URL` at the exact version you run/, "operators of a modified copy pin the link to their running version");
  assert.match(readme, /SOURCE_CODE_URL/, "the README tells anyone running a modified copy how to offer its source");
  assert.match(readme, /\[CLA\]\(CLA\.md\)/);

  const contributing = flat("CONTRIBUTING.md");
  assert.match(contributing, /\[Contributor License Agreement\]\(CLA\.md\)/);
  assert.match(contributing, /cla-assistant\.io/i, "says how the CLA is signed");
  assert.doesNotMatch(contributing, /MIT license|no contributor license agreement/i);

  assert.match(flat(".github/pull_request_template.md"), /signed the \[Contributor License Agreement\]\(https:\/\/github\.com\/metadot\/huddlecafe\/blob\/main\/CLA\.md\)/);
  const cla = flat("CLA.md");
  assert.match(cla, /\*\*"Metadot"\*\* means Metadot Software, a Texas corporation, of 14400 Piper Glen Dr, Austin, TX 78738, USA/, "the grantee is named by its legal identity");
  assert.match(cla, /sublicense/i, "the grant lets Metadot sublicense");
  assert.match(cla, /including (?:proprietary|commercial)/i, "and on terms other than the AGPL");
  assert.match(cla, /patent license/i);
  assert.match(cla, /You retain/i, "contributors keep their own copyright");
  assert.match(cla, /including the pull request that prompts Your signature and any work You submitted before signing/,
    "the signature covers the work that prompted it");
  assert.match(cla, /You are legally entitled to grant the licenses above/, "the contributor confirms they may grant it");
  assert.match(cla, /Each Contribution is Your original creation, or You have the right to submit it/, "and that the work is theirs to submit");
  assert.match(cla, /## \d\. Contributing for an organization/, "an organization signs for work it owns");
  assert.match(cla, /authorized to sign for it/, "through someone who may bind it");
  assert.match(cla, /an individual signature covers only work You own yourself/i, "an employee's own signature does not stand in for the employer's");
  assert.match(cla, /only to the extent of the rights You hold/i, "the grant reaches only rights the contributor has");
  assert.match(cla, /stays under its own license/i, "someone else's material keeps its license");
  assert.match(cla, /approved by a maintainer before it is merged/i, "copyleft or incompatible material needs approval first");
  assert.match(cla, /You grant Metadot and its successors and assigns a perpetual/, "the relicensing grant is Metadot's alone");
  const [, copyrightGrant] = cla.match(/## 2\. Copyright license(.*?)## 3\./);
  const [, patentGrant] = cla.match(/## 3\. Patent license(.*?)## 4\./);
  for (const [name, grant] of [["copyright", copyrightGrant], ["patent", patentGrant]]) {
    for (const term of ["perpetual", "worldwide", "non-exclusive", "no-charge", "royalty-free", "irrevocable"]) {
      assert.match(grant, new RegExp(term), `the ${name} grant stays ${term}`);
    }
  }
  assert.match(patentGrant, /any patent licenses that entity received under this agreement for that Contribution end on the date that litigation is filed/,
    "the patent license ends for whoever sues over it");
  assert.match(cla, /Your Contributions are provided "as is", without warranties or conditions of any kind/);
  assert.match(cla, /may sublicense through one or more tiers/, "a sublicensee can pass rights on");
  assert.match(cla, /hold their rights under that sublicense/);
  assert.match(cla, /write to daniel@metadot\.com with the subject "Huddle Cafe organization CLA"/, "organizations have their own route to sign");
  assert.doesNotMatch(cla, /address in \[SECURITY\.md\]/, "not the security-report channel");
  assert.match(cla, /Everyone else receives Your Contributions only under the license Metadot distributes them under/,
    "other recipients get the license Metadot ships, not a direct license to relicense");
  assert.match(cla, /however it is submitted/i, "work offered outside a pull request is merged only once its author has signed");
  assert.match(cla, /in the pull request, or in the issue, discussion, email or patch that offers the work/,
    "third-party material is disclosed wherever the work is offered");
  assert.match(cla, /has disclosed any material in it that someone else owns, and that material's notice is in the tree/,
    "work offered outside a pull request is merged only with its disclosure and notice");
  assert.match(cla, /covers only the accounts on its current list/i, "an organization's grant is scoped to its list");
  assert.match(cla, /keeps that list up to date/i);
  assert.match(cla, /patent license[^.]*to Metadot and its successors and assigns, and to every recipient of software distributed by Metadot or by its sublicensees, successors or assigns/i,
    "the patent license follows the copyright license to successors and downstream distributors");
  assert.match(cla, /its notice ships with it: in a header in the file or an entry in THIRD_PARTY_NOTICES\.md/,
    "third-party material carries its notice in the shipped tree before it is merged");
  assert.match(flat(".github/pull_request_template.md"), /THIRD_PARTY_NOTICES\.md/, "the PR checklist asks for the notice in the tree");
  for (const file of ["README.md", "docs/CONFIGURATION.md", ".env.production.example"]) {
    assert.match(flat(file), /http\(s\) address without credentials/, `${file} states the SOURCE_CODE_URL rule the checks enforce`);
  }

  assert.match(flat("THIRD_PARTY_NOTICES.md"), /Huddle Cafe is released under the \[GNU AGPL-3\.0\]\(LICENSE\)/);
  assert.doesNotMatch(flat("THIRD_PARTY_NOTICES.md"), /Huddle Cafe's MIT license/);
  // Every project document: a sentence that names MIT must be about third-party material.
  const THIRD_PARTY = /Romeo|Saffron|DeepFilter|WorkAdventure|WorkAdvetu|shadcn|noise-suppression|LICENSE-MIT|model and runtime|third-party|npm package|dependenc|attribution/i;
  const docs = execFileSync("git", ["ls-files", "-z", "--", "*.md"], { cwd: root, encoding: "utf8" })
    .split("\0").filter(Boolean)
    ;
  for (const file of docs) {
    // A table row is one unit (its cells belong together); prose is split into sentences.
    const lines = read(file).split("\n");
    const rows = lines.filter((line) => line.trim().startsWith("|"));
    const prose = lines.filter((line) => !line.trim().startsWith("|")).join(" ").replace(/\s+/g, " ");
    for (const sentence of [...rows, ...prose.split(/(?<=[.!?])\s/)]) {
      if (!/\bMIT\b/.test(sentence)) continue;
      // Prose that names the project and MIT together is a claim about the project, whatever else it says.
      if (!sentence.trim().startsWith("|")) {
        assert.doesNotMatch(sentence, /Huddle Cafe|Metadot|\b(?:this (?:project|repository|repo|codebase)|the project)\b/i, `${file} pairs MIT with the project: ${sentence.slice(0, 160)}`);
      }
      // A notices row names its holder; one naming Metadot or Huddle Cafe would be a claim about the project.
      const namesOutsideSource = /Copyright \(c\)|\]\(https?:\/\/(?!github\.com\/metadot\/)/.test(sentence);
      const thirdPartyHolder = namesOutsideSource && !/Metadot|Huddle Cafe/.test(sentence);
      assert.ok(THIRD_PARTY.test(sentence) || thirdPartyHolder, `${file} calls something MIT that is not named as third-party: ${sentence.slice(0, 160)}`);
    }
    // In a paragraph that names the project, an MIT sentence must name a specific outside work or
    // holder; a generic word (dependencies, third-party) does not excuse "Huddle Cafe is ... It is MIT".
    const NAMED_OUTSIDE = /Romeo|Saffron|DeepFilter|WorkAdventure|WorkAdvetu|shadcn|Copyright \(c\)|LICENSE-MIT|\]\(https?:\/\/(?!github\.com\/metadot\/)/;
    const paragraphs = lines.filter((line) => !line.trim().startsWith("|")).join("\n").split(/\n\s*\n/).map((text) => text.replace(/\s+/g, " "));
    for (const paragraph of paragraphs) {
      if (!/\bMIT\b/.test(paragraph) || !/Huddle Cafe|Metadot|\b(?:this (?:project|repository|repo|codebase)|the project)\b/i.test(paragraph)) continue;
      for (const sentence of paragraph.split(/(?<=[.!?])\s/).filter((text) => /\bMIT\b/.test(text))) {
        assert.match(sentence, NAMED_OUTSIDE, `${file} says MIT in a paragraph about the project without naming whose: ${sentence.slice(0, 160)}`);
      }
    }
  }
  for (const file of ["romeo-belly.svg", "romeo-sit.svg", "romeo-sleep.svg"]) {
    const text = read(`public/room-extensions/${file}`);
    assert.match(text, /Copyright \(c\) 2026 Sam Saffron/, `${file} keeps its attribution`);
    assert.match(text, /See ROMEO-LICENSE\.txt/, `${file} points at the artwork's own license`);
  }
});

// Value: protects=everyone using a running copy can find its source, which AGPL section 13 asks of
// anyone who runs a modified copy over a network, and an operator can point the link at their own
// source; fails_when=the settings sidebar stops linking to the source, the link ignores
// SOURCE_CODE_URL, or the variable is missing from the example env file and the compose file;
// why_new=the switch to AGPL-3.0; seam=the nav, layout, env example and compose file read as text;
// no_claim=what an operator's own source page contains
test("the app links to its source, from SOURCE_CODE_URL or the public repository", () => {
  const nav = read("src/components/workspace/user-settings-nav.tsx");
  assert.match(nav, /sourceCodeUrl/);
  assert.match(nav, /Source code/);
  const source = read("src/lib/source-code.ts");
  assert.match(source, /process\.env\.SOURCE_CODE_URL/);
  assert.match(source, /https:\/\/github\.com\/metadot\/huddlecafe/);
  const layouts = readdirSync(path.join(root, "src/app"), { recursive: true }).filter((file) => /user-settings[\\/]layout\.tsx$/.test(file));
  assert.equal(layouts.length, 1);
  assert.match(read(path.join("src/app", layouts[0])), /sourceCodeUrl=\{sourceCodeUrl\(\)\}/);
  assert.match(read(".env.production.example"), /^# ?SOURCE_CODE_URL=/m);
  // Reachable before signing in and with no workspace, not only from Your settings.
  const link = read("src/components/source-code-link.tsx");
  assert.match(link, /sourceCodeUrl\(\)/);
  assert.doesNotMatch(link, /"use client"/, "it reads the server's environment");
  for (const file of ["src/app/login/layout.tsx", "src/app/(main)/page.tsx",
    "src/app/join/layout.tsx", "src/app/auth/verify/layout.tsx"]) {
    assert.match(read(file), /<SourceCode(?:Link|Footer)\b[^>]*\/>/, `${file} shows the source link`);
  }
  assert.match(read("docker-compose.production.yml"), /SOURCE_CODE_URL: \$\{SOURCE_CODE_URL:-\}/);
});

// Value: protects=no comment, config file or text asset anywhere in the tree calls the project MIT;
// fails_when=a tracked non-Markdown text file pairs MIT with Huddle Cafe, Metadot or "this
// project/repository"; why_new=found in review, the scan read Markdown only; seam=every tracked text
// file, the third-party Romeo files and the lockfile excepted; no_claim=binary files
test("no tracked non-Markdown text file outside the third-party material calls the project MIT", () => {
  const THIRD_PARTY_FILES = /^(?:public\/room-extensions\/(?:ROMEO-LICENSE\.txt|romeo-[a-z]+\.svg)|src\/components\/office\/extensions\/modules\/romeo-art\.ts|pnpm-lock\.yaml|THIRD_PARTY_NOTICES\.md|tests\/license\.test\.mjs)$/;
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean)
    // Markdown has the sentence-level scan above, which tells third-party sentences apart.
    .filter((file) => !THIRD_PARTY_FILES.test(file) && !file.endsWith(".md") && !/\.(?:png|jpe?g|gif|ico|webp|woff2?|ttf|wasm|gz|onnx|db|mp3|wav)$/i.test(file));
  for (const file of files) {
    // Comment markers dropped, then each block between blank lines is one unit, so a claim wrapped over
    // several comment lines, or split across sentences of one comment, is still paired.
    const blocks = readFileSync(path.join(root, file), "utf8")
      .replace(/^\s*(?:\/\/+|#+|\*+\/?|\/\*+|<!--|-->)\s?/gm, "")
      .split(/\n\s*\n/);
    for (const block of blocks.map((text) => text.replace(/\s+/g, " "))) {
      if (/\bMIT\b/.test(block) && /Huddle Cafe|Metadot|\b(?:this (?:project|repository|repo|codebase)|the project)\b/i.test(block)) {
        assert.fail(`${file} pairs MIT with the project: ${block.trim().slice(0, 160)}`);
      }
    }
  }
});
