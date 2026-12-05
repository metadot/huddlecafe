// Line-level edits to .env.production (spec: install directory and state).
// Unknown keys, comments and their order are kept; a timestamped backup is
// written first; domains go through domainToASCII. Only a line break in a value
// or anything but a variable name as a key is refused.
//
// A value is written in single quotes, which Compose reads literally (no
// interpolation), when it holds no single quote and no backslash (Compose reads
// \' inside single quotes as an escaped quote). Any other value is double-quoted
// with Compose's escapes (\\, \" and $$). Compose and the deploy check's
// parseEnvFile read both forms back as written.
import fs from "node:fs";
import { domainToASCII } from "node:url";
import { CliError } from "./codes.mjs";

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BACKUPS_KEPT = 5;

/** A value as Compose reads it back unchanged. */
export function quoteValue(value) {
  const text = String(value);
  if (/[\r\n]/.test(text)) throw new CliError("HC_ENV_VALUE", "a value in .env.production cannot hold a line break.");
  if (!text.includes("'") && !text.includes("\\")) return `'${text}'`;
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "$$$$")}"`;
}

/** A domain as it goes into the file: lower case, IDNA (Punycode) for non-ASCII. */
export function asciiDomain(domain) {
  const ascii = domainToASCII(String(domain).trim());
  if (!ascii) throw new CliError("HC_ENV_VALUE", "that is not a domain name.");
  return ascii;
}

/** The index of the last line of the assignment starting at lines[i] (a quoted value may span lines). */
function assignmentEnd(lines, i) {
  const value = lines[i].slice(lines[i].indexOf("=") + 1).trimStart();
  const quote = value[0];
  if (quote !== '"' && quote !== "'") return i;
  const closes = (text, from) => {
    for (let at = from; at < text.length; at++) {
      // Compose honours a backslash escape inside either kind of quotes.
      if (text[at] === "\\") { at++; continue; }
      if (text[at] === quote) return true;
    }
    return false;
  };
  if (closes(value, 1)) return i;
  for (let j = i + 1; j < lines.length; j++) if (closes(lines[j], 0)) return j;
  return i; // never closed: treat the line alone as the assignment
}

/**
 * The text with `updates` ({ KEY: value | null }) applied. The first assignment
 * of a key is rewritten in place (null deletes it) and any later assignment of
 * the same key is removed, since the last one would otherwise win. A new key is
 * appended. Every other line is kept byte for byte.
 */
export function applyEnvUpdates(text, updates) {
  for (const key of Object.keys(updates)) {
    if (!KEY.test(key)) throw new CliError("HC_ENV_VALUE", "a variable name holds only letters, digits and '_' (no '=' or spaces).");
  }
  const lines = text === "" ? [] : String(text).split("\n");
  if (lines.length > 0 && lines.at(-1) === "") lines.pop();
  const written = new Set();
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (!match) { out.push(lines[i]); continue; }
    // Every assignment is read whole, so a line inside another variable's
    // multi-line value is never taken for an assignment of its own.
    const end = assignmentEnd(lines, i);
    if (!Object.hasOwn(updates, match[1])) { out.push(...lines.slice(i, end + 1)); i = end; continue; }
    if (!written.has(match[1])) {
      written.add(match[1]);
      if (updates[match[1]] !== null) out.push(`${match[1]}=${quoteValue(updates[match[1]])}`);
    }
    i = end;
  }
  for (const [key, value] of Object.entries(updates)) if (!written.has(key) && value !== null) out.push(`${key}=${quoteValue(value)}`);
  return out.length ? `${out.join("\n")}\n` : "";
}

/** Apply `updates` to the file: a timestamped backup first (the newest five kept), then an atomic replace, mode 600. */
export function writeEnvUpdates(file, updates, now = new Date()) {
  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const after = applyEnvUpdates(before, updates);
  if (fs.existsSync(file)) {
    const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.(\d+)Z$/, "$1Z");
    // Never overwrite a backup: a second write in the same millisecond gets a suffix.
    for (let n = 0; ; n++) {
      const backup = `${file}.bak-${stamp}${n ? `-${n}` : ""}`;
      try {
        fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(backup, 0o600);
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    const dir = file.slice(0, file.lastIndexOf("/") + 1) || "./";
    const base = file.slice(file.lastIndexOf("/") + 1);
    const ours = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.bak-\\d{8}T\\d{9}Z(?:-\\d+)?$`);
    const backups = fs.readdirSync(dir).filter((name) => ours.test(name)).sort();
    for (const old of backups.slice(0, -BACKUPS_KEPT)) fs.rmSync(`${dir}${old}`, { force: true });
  }
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, after, { mode: 0o600 });
  fs.renameSync(temp, file);
  fs.chmodSync(file, 0o600);
  return after;
}

/** Where the settings the install last started with are kept (spec: manual mail repair rolls back to them). */
export const lastGoodPath = (envFile) => `${envFile}.last-good`;

/** Keep `envFile` as the last settings the install started healthy with (mode 600, replaced whole). */
export function keepLastGood(envFile, log = null) {
  const target = lastGoodPath(envFile);
  // Found in review: a copy that cannot be written (a full disk) never fails the operation that finished.
  try {
    fs.copyFileSync(envFile, `${target}.tmp-${process.pid}`);
    fs.chmodSync(`${target}.tmp-${process.pid}`, 0o600);
    fs.renameSync(`${target}.tmp-${process.pid}`, target);
    return true;
  } catch (error) {
    fs.rmSync(`${target}.tmp-${process.pid}`, { force: true });
    // Found in review: an older copy would bring back settings from before this operation; none is better.
    try { fs.rmSync(target, { force: true }); } catch { /* a directory or unwritable: nothing more to do */ }
    log?.write(`could not keep ${target}: ${error.code ?? error.message}`);
    return false;
  }
}

/** keepLastGood, saying so on the terminal when it could not (found in review: the operator must know). */
export function keepLastGoodOrWarn(context, envFile) {
  if (keepLastGood(envFile, context.log)) return true;
  context.out.line(`${context.out.mark.warn} ${lastGoodPath(envFile)} could not be written, so a failed status --env-check cannot go back to these settings until the next successful operation.`);
  return false;
}
