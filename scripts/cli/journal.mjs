// The operation journal, /etc/huddlecafe/journal: the only in-flight state
// (spec: CLI architecture). Before each destructive step an operation records
// what it is about to do; a finished operation removes the journal. Every
// command first checks for one left behind, after a crash or a reboot.
//
// 0.2.0 reconciliation is abort-only: an operation that writes the journal also
// registers how to roll back to the recorded pre-op state. Until one does, an
// unfinished journal stops every mutating command (exit 11).
import fs from "node:fs";
import path from "node:path";
import { CliError } from "./codes.mjs";

const file = (configDir) => path.join(configDir, "journal");

/** The unfinished operation's record, or null. */
export function readJournal(configDir) {
  try {
    return JSON.parse(fs.readFileSync(file(configDir), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    // A journal that cannot be read is still an unfinished operation.
    return { op: "unknown", step: "unknown", unreadable: true };
  }
}

/** Record the step about to run (atomic replace, mode 600). */
export function recordStep(configDir, entry) {
  const record = { ...entry, at: new Date().toISOString() };
  const temp = `${file(configDir)}.tmp-${process.pid}`;
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file(configDir));
  return record;
}

export function finishJournal(configDir) {
  fs.rmSync(file(configDir), { force: true });
}

/** Refuse to start a mutating operation while another one is unfinished. */
export function assertNoUnfinished(configDir) {
  const journal = readJournal(configDir);
  if (!journal) return;
  throw new CliError("HC_JOURNAL_UNFINISHED",
    `an earlier ${journal.op} stopped at step ${journal.step}${journal.at ? ` (${journal.at})` : ""}; nothing was changed by this command.`);
}
