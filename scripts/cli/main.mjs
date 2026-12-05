// The Huddle Cafe CLI, run by the host shim (scripts/huddlecafe) inside the CLI
// image with the Docker socket, the install directory and /etc/huddlecafe
// mounted at the same paths. docs/CLI.md is generated from its --help.
//
//   huddlecafe-cli <command> [flags]                          read-only commands
//   huddlecafe-cli <command> --phase plan|execute --op <id>   mutating commands
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { CliError, EXIT } from "./codes.mjs";
import { COMMANDS } from "./registry.mjs";
import { hostConfig } from "./host.mjs";
import { installHooks } from "./install.mjs";
import { assertNoUnfinished } from "./journal.mjs";
import { clearCurrent, markCurrent, OP_ID, readPlan, removePlan, writePlan, writeResult } from "./ops.mjs";
import { createOutput, resultObject } from "./output.mjs";
import { openRunLog, redact, secretValues } from "./runlog.mjs";
import { createPrompter } from "./prompt.mjs";
import { DEFAULTS, freshInstall, readInstall } from "./state.mjs";
import { parseEnvFile } from "../check-production-env.mjs";

const VALUE_FLAGS = new Set(["phase", "op", "email", "tail", "dest", "keep", "copy-to", "undo", "image", "to", "app-domain", "livekit-domain", "admin-email", "smtp-preset", "smtp-host", "smtp-port",
  "smtp-secure", "smtp-user", "smtp-from", "smtp-region", "smtp-password-file", "dns-wait", "public-ip", "dir"]);
// --allow-low-memory is the shim's (it checks memory); accepted here so the plan can be rerun with it.
const BOOLEAN_FLAGS = new Set(["json", "help", "version", "follow", "to-file", "yes", "skip-mail-test", "allow-low-memory", "trust-archive-config", "install", "replace-local-edits", "env-check", "schedule", "nightly"]);

export function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    const name = arg.slice(2);
    if (BOOLEAN_FLAGS.has(name)) flags[name] = true;
    else if (VALUE_FLAGS.has(name) && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) flags[name] = argv[++i];
    // The flag's name (before any '=') is safe to echo; a value never is.
    else throw new CliError("HC_USAGE", `unknown flag or missing value: --${name.split("=")[0].replace(/[^a-z-]/g, "").slice(0, 40)}.`);
  }
  return { command: positional.shift() ?? null, positional, flags };
}

export function helpText(command = null) {
  if (command) {
    const width = Math.max(0, ...(command.flags ?? []).map(([flag]) => flag.length));
    return [`Usage: ${command.usage}`, "", command.summary, "",
      ...(command.flags ? ["Flags:", ...command.flags.map(([flag, text]) => `  ${flag.padEnd(width)}  ${text}`), ""] : []),
      command.lockNote ?? (command.mutating ? "Changes the install: runs as an operation under the lock, one at a time." : "Read-only: takes no lock."),
      "--json prints one result object on stdout. Exit codes: docs/CLI.md."].join("\n");
  }
  const width = Math.max(...COMMANDS.map((c) => c.name.length));
  return ["Usage: huddlecafe <command> [flags]", "", "Commands:",
    ...COMMANDS.map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`), "",
    "huddlecafe <command> --help shows its flags; --version, the CLI's version."].join("\n");
}

/**
 * Run a program; capture its output, or pass the terminal through (inherit).
 * `input` is its stdin; `stdoutFile` receives its stdout byte for byte (an
 * archive), mode 600, while stderr is still captured.
 */
function runProgram(program, args, { env = {}, capture = false, inherit = false, input, stdoutFile, stdinFile } = {}) {
  const fd = stdoutFile ? fs.openSync(stdoutFile, "w", 0o600) : null;
  // stdinFile: the program reads a file as its stdin (an archive part), byte for byte.
  const inFd = stdinFile ? fs.openSync(stdinFile, "r") : null;
  let result;
  try {
    const stdio = inherit ? "inherit" : [inFd ?? (input === undefined ? "ignore" : "pipe"), fd ?? "pipe", "pipe"];
    result = spawnSync(program, args, { env: { ...process.env, ...env }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
      stdio, ...(input === undefined ? {} : { input }) });
  } finally {
    if (fd !== null) fs.closeSync(fd);
    if (inFd !== null) fs.closeSync(inFd);
  }
  if (result.error) throw new CliError("HC_COMPOSE_FAILED", `${program} could not run (${result.error.code ?? result.error.message}).`);
  return capture || fd !== null || inFd !== null ? result : { status: result.status };
}

export async function main(argv, { env = process.env, run = runProgram, out = createOutput({ env }), stdout = process.stdout, resolve, certificate, freeBytes, now,
  prompter = null, hooks = installHooks } = {}) {
  // The shim's own helper (host settings it applies itself); not a command.
  if (argv[0] === "host-config") return hostConfig(argv.slice(1), { env, stdout, out });
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    out.error(error.code, error.message);
    return EXIT.usage;
  }
  const { command: name, positional, flags } = parsed;
  if (flags.version) { stdout.write(`huddlecafe-cli ${env.HC_CLI_VERSION || "dev"}\n`); return EXIT.done; }
  const found = COMMANDS.find((c) => c.name === name);
  // A flag may turn a command into another (status --env-check is an operation).
  const command = found?.variant?.(flags) ?? found;
  if (!name || (flags.help && !command)) { stdout.write(`${helpText()}\n`); return name || flags.help ? EXIT.done : EXIT.usage; }
  if (!command) { out.error("HC_USAGE", `there is no command ${JSON.stringify(name.replace(/[^a-z-]/g, ""))}.`); return EXIT.usage; }
  if (flags.help) { stdout.write(`${helpText(command)}\n`); return EXIT.done; }

  const phase = flags.phase ?? null;
  const say = (line) => (flags.json ? out.line(line) : stdout.write(`${line}\n`));
  let log = null;
  let opId = null;
  // Once the install's secrets are known, error text is masked like the run log
  // (the execute phase's stderr goes to journald).
  let secrets = [];
  try {
    if (command.mutating) {
      if (phase !== "plan" && phase !== "execute") {
        // Found in review: run by a huddlecafe command that does not know this is an operation (an older one).
        if (env.HC_SHIM_VERSION) {
          throw new CliError("HC_SHIM_OLD", `this huddlecafe command (version ${env.HC_SHIM_VERSION}) runs ${command.name}${flags["env-check"] ? " --env-check" : ""} as a read-only command, so it is older than this install's CLI.`);
        }
        throw new CliError("HC_USAGE", `${command.name} changes the install; run it through the huddlecafe command, not the CLI image directly.`);
      }
      if (!OP_ID.test(flags.op ?? "")) throw new CliError("HC_USAGE", "--op takes the operation id the huddlecafe command gives it.");
      opId = flags.op;
    } else if (phase) throw new CliError("HC_USAGE", `${command.name} is read-only and has no phases.`);

    // install runs where there is no install yet (and refuses where there is one).
    const fresh = typeof command.fresh === "function" ? command.fresh(flags) : command.fresh;
    const install = fresh ? freshInstall({ env }) : readInstall({ env });
    const envValues = fs.existsSync(install.envFile) ? parseEnvFile(fs.readFileSync(install.envFile, "utf8")) : {};
    secrets = secretValues(envValues);
    log = openRunLog(install.installDir, command.name, { secrets });
    log.write(`start ${command.name}${phase ? ` ${phase} ${opId}` : ""}`);
    const prompt = prompter ? prompter(phase) : createPrompter({ phase });
    // secrets: a command adds what it learns (a password typed in), so errors and the run log mask it too.
    const context = { install, flags, positional, run, out: { ...out, say }, json: Boolean(flags.json), phase, opId, resolve, certificate, freeBytes, now, log,
      prompt, env, hooks, secrets, exitCode: EXIT.done };

    let data = null;
    if (!command.mutating) {
      data = await command.run(context);
    } else if (phase === "plan") {
      if (!command.ownsJournal) assertNoUnfinished(install.configDir);
      writePlan(install.configDir, opId, { op: command.name, ...await command.plan(context) });
      log.write("planned");
      return EXIT.done;
    } else {
      if (!command.ownsJournal) assertNoUnfinished(install.configDir);
      markCurrent(install.configDir, opId, command.name);
      try {
        const plan = readPlan(install.configDir, opId);
        removePlan(install.configDir, opId);
        secrets.push(...(command.planSecrets?.(plan) ?? []));
        data = await command.execute(context, plan);
      } finally {
        clearCurrent(install.configDir);
      }
      writeResult(install.configDir, opId, resultObject({ operation: command.name, log: log.path, data, error: context.partial ?? null, partial: Boolean(context.partial) }));
    }
    log.write("done");
    if (flags.json && !command.mutating) stdout.write(`${JSON.stringify(resultObject({ operation: command.name, log: log.path, data }))}\n`);
    return context.exitCode;
  } catch (thrown) {
    const error = thrown instanceof CliError ? thrown
      : new CliError("HC_UNEXPECTED", `${thrown?.message ?? thrown}${log?.path ? ` (run log: ${log.path})` : ""}`);
    log?.write(`failed ${error.code}: ${error.message}`);
    out.error(error.code, redact(error.message, secrets), error.fix);
    const result = resultObject({ operation: command.name, stage: phase ?? "run", error, log: log?.path ?? null });
    if (phase === "execute" && opId) {
      // Found in review: not readInstall, which refuses a directory a failed install left without VERSION.
      try { writeResult(env.HC_CONFIG_DIR || DEFAULTS.configDir, opId, result); } catch { /* the exit code still says it */ }
    } else if (flags.json) stdout.write(`${JSON.stringify(result)}\n`);
    return error.exit;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
