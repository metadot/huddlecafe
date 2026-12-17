// What the CLI prints. Progress and errors go to stderr; stdout carries only the
// --json result object. Readable at 80 columns, plain ASCII without a UTF-8
// terminal, and no line rewriting.
import { CliError, CODES } from "./codes.mjs";

export function createOutput({ env = process.env, stderr = process.stderr, stdout = process.stdout, isTTY = Boolean(process.stderr.isTTY) } = {}) {
  const utf8 = isTTY && /utf-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || "");
  const mark = { ok: utf8 ? "✓" : "OK", fail: utf8 ? "✗" : "FAIL", warn: utf8 ? "!" : "WARN" };
  const write = (line = "") => stderr.write(`${line}\n`);
  return {
    utf8,
    hyperlinks: isTTY && env.TERM !== "dumb",
    mark,
    line: write,
    step: (index, total, text) => write(`[${index}/${total}] ${text}`),
    // An error may carry its own fix (CliError's fix option); else the code's.
    error: (code, message, fix = CODES[code]?.fix) => {
      write(`error[${code}]: ${message}`);
      if (fix) write(`Fix: ${fix}`);
    },
    json: (object) => stdout.write(`${JSON.stringify(object)}\n`),
  };
}

/**
 * The one --json object a command prints (docs/CLI.md): the operation, where it
 * stopped, the result, the code and fix on failure, what recovery means, the
 * run log, and the command's own data.
 */
export function resultObject({ operation, stage = "done", error = null, log = null, data = null, recovery = null, partial = false }) {
  return {
    operation,
    stage,
    // partial: it was done, and one part of it failed (the error says which; exit 12).
    result: partial ? "partial" : error ? "failed" : "ok",
    code: error?.code ?? null,
    fix: error?.fix ?? null,
    recovery: recovery ?? (partial ? null : error ? { action: "none", side_effects: "none", reconcile: false } : null),
    log,
    data,
  };
}

/**
 * A question, only from a terminal. Without one it refuses with HC_NO_TTY,
 * naming the flag that answers it; in the execute phase any question is a bug.
 */
export async function ask(question, { flag, phase, isTTY = Boolean(process.stdin.isTTY), read }) {
  if (phase === "execute") throw new CliError("HC_PROMPT_IN_EXECUTE", `the execute phase reached a question (${question}).`);
  if (!isTTY) throw new CliError("HC_NO_TTY", `${question} needs a terminal; pass ${flag} instead.`);
  return read(question);
}
