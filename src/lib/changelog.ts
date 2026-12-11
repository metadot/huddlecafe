import { readFileSync } from "node:fs";
import path from "node:path";

/** A paragraph or a bulleted list inside a release section. */
export type ChangelogBlock = { kind: "paragraph"; text: string } | { kind: "list"; items: string[] };
export type ChangelogSection = { title: string | null; blocks: ChangelogBlock[] };
export type ChangelogRelease = { version: string; date: string | null; sections: ChangelogSection[] };

/** "## 0.2.1 (2026-12-10)": a release heading. Other "##" headings are not releases. */
const RELEASE = /^##\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*(?:\((\d{4}-\d{2}-\d{2})\))?\s*$/;

/**
 * The releases in CHANGELOG.md, newest first as the file lists them. The file
 * is what `make ship-delta` writes from the pull requests merged since the
 * last release, so this is the list of what each deployed build changed.
 * Only the narrow Markdown the changelog uses is read: "##" releases, "###"
 * sections, paragraphs and "- " bullets (wrapped lines indented under them).
 * Headings that name no version, such as "How upgrades work", and HTML
 * comments are left out.
 */
export function parseChangelog(text: string): ChangelogRelease[] {
  const releases: ChangelogRelease[] = [];
  let release: ChangelogRelease | null = null;
  let section: ChangelogSection | null = null;
  let block: ChangelogBlock | null = null;

  const body = text.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "");
  for (const raw of body.split("\n")) {
    const line = raw.trimEnd();
    if (/^#{1,2}\s/.test(line)) {
      const match = line.match(RELEASE);
      release = match ? { version: match[1], date: match[2] ?? null, sections: [] } : null;
      if (release) releases.push(release);
      section = null;
      block = null;
      continue;
    }
    if (!release) continue;
    const heading = line.match(/^#{3,}\s+(.+)$/);
    if (heading) {
      section = { title: heading[1].trim(), blocks: [] };
      release.sections.push(section);
      block = null;
      continue;
    }
    if (!line.trim()) {
      block = null;
      continue;
    }
    if (!section) {
      section = { title: null, blocks: [] };
      release.sections.push(section);
    }
    const bullet = line.match(/^[-*]\s+(.*)$/);
    if (bullet) {
      if (block?.kind !== "list") {
        block = { kind: "list", items: [] };
        section.blocks.push(block);
      }
      block.items.push(bullet[1].trim());
    } else if (block?.kind === "list" && /^\s+\S/.test(line)) {
      block.items[block.items.length - 1] += ` ${line.trim()}`;
    } else if (block?.kind === "paragraph") {
      block.text += ` ${line.trim()}`;
    } else {
      block = { kind: "paragraph", text: line.trim() };
      section.blocks.push(block);
    }
  }
  return releases;
}

/**
 * The changelog this server was built with: CHANGELOG.md beside the app (the
 * image copies it to /app; `make dev` runs from the checkout). Empty when the
 * file is missing, so the page says so instead of failing. Without
 * `upgradeNotes`, each release's "Upgrading" section (for operators) is left out.
 */
export function readChangelog({ file = path.join(process.cwd(), "CHANGELOG.md"), upgradeNotes = false } = {}): ChangelogRelease[] {
  try {
    const releases = parseChangelog(readFileSync(file, "utf8"));
    return upgradeNotes ? releases : releases.map((release) => ({ ...release, sections: release.sections.filter((section) => !isUpgradeNotes(section)) }));
  } catch {
    return [];
  }
}

/** The operator's part of a release: what to run and what changes on the server. */
export function isUpgradeNotes(section: ChangelogSection): boolean {
  return /^upgrad/i.test(section.title ?? "");
}

/** Where CHANGELOG.md's repository-relative links, such as docs/INSTALL.md, lead. */
const REPOSITORY_FILES = "https://github.com/metadot/huddlecafe/blob/main/";

/**
 * A link target the page may open: an http(s) URL, or a path relative to the
 * repository, resolved to the file on the public repository. Anything else
 * (another scheme, "//host", a path that climbs out of the repository) is null.
 */
function linkTarget(target: string): string | null {
  if (/^https?:\/\//i.test(target)) return target;
  if (/^[a-z][a-z0-9+.-]*:|^[/\\]/i.test(target)) return null;
  const url = new URL(target, REPOSITORY_FILES);
  return url.href.startsWith(REPOSITORY_FILES) ? url.href : null;
}

/** Inline text: plain runs, **strong**, `code`, and [links](url) that linkTarget allows. */
export type ChangelogInline =
  | { kind: "text"; text: string }
  | { kind: "strong"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; text: string; href: string };

export function parseInline(text: string): ChangelogInline[] {
  const parts: ChangelogInline[] = [];
  const pattern = /\*\*(.+?)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^\s)]+)\)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const href = match[4] === undefined ? null : linkTarget(match[4]);
    if (match[4] !== undefined && !href) continue;
    if (match.index > last) parts.push({ kind: "text", text: text.slice(last, match.index) });
    if (match[1] !== undefined) parts.push({ kind: "strong", text: match[1] });
    else if (match[2] !== undefined) parts.push({ kind: "code", text: match[2] });
    else parts.push({ kind: "link", text: match[3], href: href! });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ kind: "text", text: text.slice(last) });
  return parts;
}
