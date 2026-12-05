// The run log every command writes, <install>/logs/<op>-<timestamp>.log (mode
// 600), and the redaction it applies: every token format the app issues
// (sign-in links, invite codes, session cookies, admin API tokens), the
// install's secrets and email addresses are masked before a line is written.
import fs from "node:fs";
import path from "node:path";

const SECRET_NAME = /(SECRET|PASSWORD|TOKEN|_KEY)$/;
export const RUN_LOGS_KEPT = 30;

/** The values in .env.production that must never reach a log (8 characters or more). */
export function secretValues(envValues) {
  return Object.entries(envValues ?? {})
    .filter(([name, value]) => SECRET_NAME.test(name) && typeof value === "string" && value.length >= 8)
    .map(([, value]) => value);
}

/** `text` with tokens, secrets and addresses masked. */
export function redact(text, secrets = []) {
  let out = String(text);
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(secret).join("<secret>");
  return out
    .replace(/([?&]token=)[^\s&"'<>]+/gi, "$1<redacted>")
    .replace(/(\/join\/)[^\s/?#"'<>]+/g, "$1<redacted>")
    .replace(/\b(session|hc_probe)=[^\s;"'<>]+/gi, "$1=<redacted>")
    .replace(/\b(Bearer)\s+[^\s"'<>]+/gi, "$1 <redacted>")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>");
}

/** A run log for `op`: write(line) appends a redacted line; path is the file. */
export function openRunLog(installDir, op, { secrets = [], now = new Date() } = {}) {
  const dir = path.join(installDir, "logs");
  let file = null;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    file = path.join(dir, `${op}-${now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}.log`);
    fs.writeFileSync(file, "", { mode: 0o600, flag: "a" });
    // The newest RUN_LOGS_KEPT per command are kept, so a status check every
    // minute does not fill the disk.
    const ours = fs.readdirSync(dir).filter((name) => name.startsWith(`${op}-`) && /^[a-z-]+-\d{8}T\d{6}Z\.log$/.test(name)).sort();
    for (const old of ours.slice(0, -RUN_LOGS_KEPT)) fs.rmSync(path.join(dir, old), { force: true });
  } catch {
    file = null; // A log that cannot be written never stops the command.
  }
  return {
    path: file,
    write(line) {
      if (!file) return;
      try {
        fs.appendFileSync(file, `${new Date().toISOString()} ${redact(line, secrets)}\n`);
      } catch {
        // as above
      }
    },
  };
}
