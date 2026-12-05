import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();
const read = (file) => readFileSync(path.join(root, file), "utf8");
const packageJson = JSON.parse(read("package.json"));

/** `repository.url` as a browsable address: npm's `git+https://…/x.git` form, without the `git+` and `.git`. */
function repositoryWebUrl() {
  return packageJson.repository.url.replace(/^git\+/, "").replace(/\.git$/, "");
}

/** Markdown with fenced code blocks blanked out, so a `# comment` in an example is not a heading. */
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

/**
 * The anchors GitHub gives a Markdown file: one per heading, slugged the way GitHub does it (the
 * heading's text, lowercased, punctuation other than `-` and `_` dropped, spaces as hyphens, and
 * `-1`, `-2`… on repeats), plus any explicit `<a id>` or `<a name>`.
 */
function markdownAnchors(markdown) {
  const anchors = new Set();
  const seen = new Map();
  const lines = withoutFences(markdown).split("\n");
  const headings = [];
  for (const [index, line] of lines.entries()) {
    const atx = line.match(/^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/);
    if (atx) headings.push(atx[1]);
    else if (/^ {0,3}(?:=+|-+)\s*$/.test(line) && lines[index - 1]?.trim() && !/^\s*[|>-]/.test(lines[index - 1])) {
      headings.push(lines[index - 1].trim());
    }
    for (const [, id] of line.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) anchors.add(id);
  }
  for (const heading of headings) {
    const text = heading
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/<[^>]+>/g, "")
      .replace(/[`*]+/g, "");
    const base = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /g, "-");
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

/** Every inline link, image and reference definition target in a Markdown file. */
function markdownLinks(markdown) {
  // Code spans are examples, not links.
  const text = withoutFences(markdown).replace(/(`+)[^\n]*?\1/g, "");
  const targets = [];
  for (const [, target] of text.matchAll(/!?\[(?:[^\]\\]|\\.)*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) targets.push(target);
  for (const [, target] of text.matchAll(/^ {0,3}\[[^\]]+\]:\s+<?(\S+?)>?(?:\s+.*)?$/gm)) targets.push(target);
  return targets;
}

test("package.json describes the public project", () => {
  assert.equal(packageJson.private, true, "the app is not published to npm");
  assert.equal(packageJson.license, "AGPL-3.0-only");
  assert.deepEqual(packageJson.repository, { type: "git", url: "git+https://github.com/metadot/huddlecafe.git" });
  assert.deepEqual(packageJson.bugs, { url: `${repositoryWebUrl()}/issues` });
  assert.equal(packageJson.description,
    "A voice and video office for remote teams that works like being together in a real office: everyone has a room with a door, you see who is in, and you knock or walk in.");
  assert.equal(packageJson.homepage, undefined, "no homepage until the site answers there");
});

// Value: protects=the committed-migration rule: schema changes go through drizzle/ migrations, which
// all three migration paths apply; fails_when=a `db:push` script (or a script calling one) comes back
// and someone pushes a schema no migration describes; why_new=the script contradicted the rule
// AGENTS.md states; seam=package.json scripts; no_claim=that nobody runs drizzle-kit push by hand
test("no script pushes the schema around the committed migrations", () => {
  for (const [name, command] of Object.entries(packageJson.scripts)) {
    assert.notEqual(name, "db:push");
    assert.doesNotMatch(command, /db:push|drizzle-kit push/, `${name}: ${command}`);
  }
  assert.doesNotMatch(read("Makefile"), /db:push|drizzle-kit push/);
});

function loadRoomExtensionTypes() {
  const source = read("src/lib/room-extensions/types.ts");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loaded = { exports: {} };
  new Function("require", "module", "exports", output)(() => ({}), loaded, loaded.exports);
  const union = source.match(/export type ExtensionCode =([^;]+);/)?.[1] ?? "";
  const codes = [...union.matchAll(/"([^"]+)"/g)].map(([, code]) => code);
  assert.ok(codes.length > 0, "ExtensionCode lists its codes");
  return { failure: loaded.exports.failure, codes };
}

// Value: protects=the `docs` link every room-extension error hands the client opens the right
// section of the public docs; fails_when=the URL still names a private repo or the old default
// branch, or drifts from package.json when the repository moves; why_new=it pointed at
// the private repository's master branch; seam=types.ts keeps a literal (it ships in client bundles, so it does
// not import package.json) and this compares it with repository.url; no_claim=that GitHub serves it
test("room-extension errors link to their section of the docs on the public repository", () => {
  const { failure, codes } = loadRoomExtensionTypes();
  for (const code of codes) {
    assert.equal(failure(code, "message").docs,
      `${repositoryWebUrl()}/blob/main/docs/ROOM_EXTENSIONS.md#${code}`);
  }
});

test("every room-extension error code has a heading in docs/ROOM_EXTENSIONS.md", () => {
  const { codes } = loadRoomExtensionTypes();
  const anchors = markdownAnchors(read("docs/ROOM_EXTENSIONS.md"));
  for (const code of codes) assert.ok(anchors.has(code), `docs/ROOM_EXTENSIONS.md needs a "### ${code}" heading`);
});

test("GitHub heading anchors are slugged the way GitHub does it", () => {
  const anchors = markdownAnchors([
    "# Room extras", "## 5. Verify before inviting users", "### not_found", "## `make dev` and **you**",
    "## Notes", "## Notes", "Setext title", "===", "```", "# not a heading", "```", '<a id="custom"></a>',
  ].join("\n"));
  assert.deepEqual([...anchors].sort(), [
    "5-verify-before-inviting-users", "custom", "make-dev-and-you", "not_found", "notes", "notes-1",
    "room-extras", "setext-title",
  ]);
});

// Value: protects=no tracked document points at a file (or a heading in one) that is gone; fails_when=a
// doc is moved, renamed or deleted, or a heading is reworded, and a relative link still names the old
// one; why_new=the release moves and deletes docs; seam=every tracked *.md, links outside code;
// no_claim=external URLs, which need the network
test("every relative Markdown link resolves to a tracked file and heading", () => {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  const files = tracked.filter((file) => file.endsWith(".md") && !file.split("/").includes("node_modules"));
  assert.ok(files.includes("README.md"), "the tracked Markdown files were listed");
  // A link must reach something a fresh clone has, not a gitignored file on this machine.
  const exists = (file) => tracked.includes(file) || tracked.some((other) => other.startsWith(`${file}/`));
  const broken = [];
  for (const file of files) {
    for (const target of markdownLinks(read(file))) {
      if (/^[a-z][a-z\d+.-]*:/i.test(target) || target.startsWith("//")) continue;
      const [rawPath, anchor] = target.split("#", 2);
      const linkPath = decodeURIComponent(rawPath);
      const resolved = linkPath === "" ? file
        : path.normalize(linkPath.startsWith("/") ? linkPath.slice(1) : path.join(path.dirname(file), linkPath));
      if (!exists(resolved.replace(/\/$/, ""))) {
        broken.push(`${file}: ${target} (no such file)`);
        continue;
      }
      if (anchor && resolved.endsWith(".md") && !markdownAnchors(read(resolved)).has(decodeURIComponent(anchor))) {
        broken.push(`${file}: ${target} (no such heading in ${resolved})`);
      }
    }
  }
  assert.deepEqual(broken, []);
});
