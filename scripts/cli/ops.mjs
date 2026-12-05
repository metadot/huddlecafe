// Files that carry one operation from its plan phase to its execute phase, in
// /etc/huddlecafe/ops/ (mode 700): <op-id>.json, the plan; <op-id>.result.json,
// the --json result the shim prints; <op-id>.secret, anything the shim must show
// on the terminal and then delete (a sign-in link). All mode 600.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

export const OP_ID = /^[a-z][a-z-]*-\d{8}T\d{6}Z-[0-9a-f]{6}$/;

export function newOpId(op, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${op}-${stamp}-${randomBytes(3).toString("hex")}`;
}

export function opsDir(configDir) {
  const dir = path.join(configDir, "ops");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function writePrivate(file, text) {
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
  fs.chmodSync(file, 0o600);
}

export function writePlan(configDir, opId, plan) {
  writePrivate(path.join(opsDir(configDir), `${opId}.json`), `${JSON.stringify({ opId, ...plan }, null, 2)}\n`);
}

export function readPlan(configDir, opId) {
  return JSON.parse(fs.readFileSync(path.join(opsDir(configDir), `${opId}.json`), "utf8"));
}

/** The execute phase removes the plan once it has read it: the shim may be gone by then. */
export function removePlan(configDir, opId) {
  fs.rmSync(path.join(opsDir(configDir), `${opId}.json`), { force: true });
}

export function writeResult(configDir, opId, result) {
  writePrivate(path.join(opsDir(configDir), `${opId}.result.json`), `${JSON.stringify(result)}\n`);
}

export function writeSecret(configDir, opId, text) {
  writePrivate(path.join(opsDir(configDir), `${opId}.secret`), text.endsWith("\n") ? text : `${text}\n`);
}

/** login-link --to-file: <config>/login-link, written (atomically, mode 600) by the execute phase itself. */
export function writeLinkFile(configDir, text) {
  writePrivate(path.join(configDir, "login-link"), text.endsWith("\n") ? text : `${text}\n`);
}

/** The old link, removed under the lock, so it never passes for this run's and no unlocked run removes another's. */
export function removeLinkFile(configDir) {
  fs.rmSync(path.join(configDir, "login-link"), { force: true });
}

/** The running operation, for "Another huddlecafe <op> is running (since HH:MM)". */
export function markCurrent(configDir, opId, op, now = new Date()) {
  writePrivate(path.join(opsDir(configDir), "current"), `${op} ${now.toISOString()} ${opId}\n`);
}

export function clearCurrent(configDir) {
  fs.rmSync(path.join(opsDir(configDir), "current"), { force: true });
}
