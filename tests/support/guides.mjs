import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The self-hosting guides: PRODUCTION.md is their entry point, and the runbook's sections are task guides under
 * docs/ (10d). Tests that check what the runbook says read them as one text.
 */
export const GUIDES = ["PRODUCTION.md", "docs/INSTALL.md", "docs/UNATTENDED-INSTALL.md", "docs/OPERATIONS.md", "docs/RECOVERY.md",
  "docs/MANUAL-INSTALL.md", "docs/CONFIGURATION.md"];

/** Every guide's text, joined; a section ends at the next guide's title. */
export const readGuides = (root = process.cwd()) => GUIDES.map((file) => readFileSync(path.join(root, file), "utf8")).join("\n");
