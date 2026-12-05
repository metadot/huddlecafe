// The CLI's commands. Read-only ones (status, logs) run directly and take no
// lock; mutating ones (login-link here, install in install.mjs; update, backup and restore in
// later releases) have a plan phase and an execute phase (scripts/huddlecafe).
import fs from "node:fs";
import path from "node:path";
import tls from "node:tls";
import { promises as dns } from "node:dns";
import { parseEnvFile } from "../check-production-env.mjs";
import { CliError } from "./codes.mjs";
import { readJournal } from "./journal.mjs";
import { removeLinkFile, writeLinkFile, writeSecret } from "./ops.mjs";
import { composeArgs, imageEnvironment } from "./state.mjs";
import { envCheck as envCheckCommand, ENV_CHECK_EXITS, wrapHelp } from "./env-check.mjs";
import { checkResolvedCaddy, testHarness } from "./test-harness.mjs";

/** The services of `docker compose ps --format json`, which prints an array or one object per line. */
export function parseComposePs(text) {
  const trimmed = String(text).trim();
  if (!trimmed) return [];
  const items = trimmed.startsWith("[") ? JSON.parse(trimmed) : trimmed.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return items.map((item) => ({ service: item.Service, state: item.State, health: item.Health || null }));
}

export function compose(context, subcommand, options = {}) {
  const { env } = imageEnvironment(context.install);
  if (subcommand[0] === "up") {
    try {
      clearInterruptedRecreates(context, "nothing was started");
      // Found in review: every start, whatever path reaches it (a rollback, finishing an update, a restore), runs
      // only with settings in which Compose resolves Caddy's CI-only setting as the harness allows, and a start
      // whose settings Compose cannot resolve does not go ahead unchecked.
      checkCaddyAsResolved(context, context.install, { env: options.env ?? env });
    } catch (error) {
      // Found in review: marks a refusal from before `up` ran, which a caller may treat as nothing started.
      if (error && typeof error === "object") error.beforeStart = true;
      throw error;
    }
  }
  return context.run("docker", [...composeArgs(context.install), ...subcommand], { env, ...options });
}

/**
 * Caddy's CI-only setting as Compose resolves `composeFile` (the install's own by default) with the install's
 * override and settings and `env`. A configuration Compose cannot resolve is refused too, with `code`.
 */
export function checkCaddyAsResolved(context, install, { composeFile = path.join(install.installDir, "docker-compose.production.yml"), env, what = "the settings", code = "HC_COMPOSE_FAILED", unchanged = "nothing was started" } = {}) {
  const override = path.join(install.installDir, "docker-compose.override.yml");
  const args = ["compose", "-p", install.project, "--project-directory", install.installDir, "--env-file", install.envFile,
    "-f", composeFile, ...(fs.existsSync(override) ? ["-f", override] : []), "config", "--format", "json"];
  const result = context.run("docker", args, { capture: true, env });
  if (result.status !== 0) {
    throw new CliError(code, `docker compose could not resolve ${what} (exit ${result.status}): ${String(result.stderr ?? "").trim().split("\n").at(-1) ?? ""}; ${unchanged}.`);
  }
  let config;
  try { config = JSON.parse(result.stdout); } catch { throw new CliError(code, `docker compose config did not print ${what} it resolved; ${unchanged}.`); }
  checkResolvedCaddy(config, install.envFile, context.env);
}

/**
 * Found by the real-Docker job: a `docker compose up` killed part-way through a recreate (a reboot, a killed
 * update unit) leaves the replacement container it had created under the temporary name
 * `<old id[:12]>_<project>-<service>-<n>`, never started. The next recreate wants that name again, hits
 * "Conflict", and can leave the service "Created" while Compose exits 0. Every start removes this project's
 * first. Found in review: only never-started ones ("created"), never with -f, and without -v, so volumes it
 * may hold (inherited from the container it was to replace) stay; one in any other state (HC_COMPOSE_LEFTOVER),
 * or a removal that does not happen, stops the start with the reason.
 */
function interruptedRecreates(context) {
  const { project } = context.install;
  const pattern = new RegExp(`^[0-9a-f]{12}_${project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-[a-z0-9_-]+-\\d+$`);
  const listed = context.run("docker", ["ps", "-a", "--filter", `label=com.docker.compose.project=${project}`, "--format", "{{.ID}} {{.Names}} {{.State}}"], { capture: true });
  if (listed.status !== 0) throw new CliError("HC_COMPOSE_FAILED", `docker ps failed (exit ${listed.status}): ${String(listed.stderr).trim().split("\n").at(-1) ?? ""}`);
  return String(listed.stdout ?? "").split("\n").map((line) => line.trim().split(/\s+/)).filter(([id, name]) => id && pattern.test(name ?? ""));
}

function refuseStarted(leftovers, unchanged) {
  const started = leftovers.filter(([, , state]) => state !== "created");
  if (started.length) {
    throw new CliError("HC_COMPOSE_LEFTOVER", `${started.map(([, name, state]) => `${name} (${state})`).join(", ")} has a temporary Compose name but was started, so it is not removed automatically; ${unchanged}.`,
      { fix: `Check it with sudo docker ps -a; once it is stopped and not needed, remove it (sudo docker rm ${started.map(([id]) => id).join(" ")}) and run the command again.` });
  }
}

/**
 * Removes the never-started leftovers and refuses a started one (HC_COMPOSE_LEFTOVER). Every start runs it; found
 * in review: commands that change the install also run it under the lock before their first change, so a leftover
 * Docker will not remove, or one that was started, stops them while nothing has changed rather than at their first
 * start after the app is stopped.
 */
export function clearInterruptedRecreates(context, unchanged = "nothing was changed") {
  const leftovers = interruptedRecreates(context);
  if (!leftovers.length) return;
  refuseStarted(leftovers, unchanged);
  context.log?.write?.(`removing containers an interrupted recreate left: ${leftovers.map(([, name]) => name).join(" ")}`);
  const removed = context.run("docker", ["rm", ...leftovers.map(([id]) => id)], { capture: true });
  // Found in review: judged by ID, so a container that appeared since the first listing is never named as one to
  // remove; a started one among them is refused as such.
  const after = interruptedRecreates(context);
  refuseStarted(after, unchanged);
  const ids = new Set(leftovers.map(([id]) => id));
  const still = after.filter(([id]) => ids.has(id));
  if (still.length) {
    throw new CliError("HC_COMPOSE_FAILED", `a container an interrupted recreate left (${still.map(([, name]) => name).join(", ")}) could not be removed: ${String(removed.stderr).trim().split("\n").at(-1) ?? ""}; ${unchanged}.`,
      { fix: `Remove it (sudo docker rm ${still.map(([id]) => id).join(" ")}), then run the command again.` });
  }
}

export function services(context) {
  const result = compose(context, ["ps", "--all", "--format", "json"], { capture: true });
  if (result.status !== 0) throw new CliError("HC_COMPOSE_FAILED", `docker compose ps failed (exit ${result.status}).`);
  return parseComposePs(result.stdout);
}

/** Days until the certificate `host` serves on 443 expires, or null with the reason. */
export function certificateDays(host, { now = Date.now(), timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    const socket = tls.connect({ host, port: 443, servername: host, timeout: timeoutMs }, () => {
      const cert = socket.getPeerCertificate();
      socket.end();
      if (!cert?.valid_to) return resolve({ days: null, reason: "no certificate" });
      resolve({ days: Math.floor((Date.parse(cert.valid_to) - now) / 86_400_000), reason: socket.authorized ? null : String(socket.authorizationError) });
    });
    socket.on("timeout", () => { socket.destroy(); resolve({ days: null, reason: "no answer on port 443" }); });
    socket.on("error", (error) => resolve({ days: null, reason: error.code ?? "TLS error" }));
  });
}

async function resolveHost(host) {
  const found = [];
  for (const lookup of [dns.resolve4, dns.resolve6]) {
    try {
      found.push(...await lookup(host));
    } catch {
      // no record of that family
    }
  }
  return found;
}

/** The newest file in `dir`: { name, mtime }, null when there is none, or "unreadable". */
function newestFile(dir) {
  try {
    // Never a hidden file: a backup still being written, or one a killed run left.
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && !entry.name.startsWith("."))
      .map((entry) => ({ name: entry.name, mtime: fs.statSync(path.join(dir, entry.name)).mtime }))
      .sort((a, b) => b.mtime - a.mtime)[0] ?? null;
  } catch (error) {
    return error.code === "ENOENT" ? null : "unreadable";
  }
}

const EXPECTED_SERVICES = ["app", "livekit", "caddy", "redis"];

/** Every service the stack should have, a missing one as "not created". */
function withExpected(found) {
  const missing = EXPECTED_SERVICES.filter((name) => !found.some((svc) => svc.service === name));
  return [...found, ...missing.map((service) => ({ service, state: "not created", health: null }))];
}

/**
 * The operation holding the lock right now (ops/current), or null. A marker
 * whose execute container is gone (killed, a reboot) is stale and ignored.
 */
function readRunning(context) {
  let marker;
  try {
    const [op, since, opId] = fs.readFileSync(path.join(context.install.configDir, "ops", "current"), "utf8").trim().split(" ");
    marker = op && since && opId ? { op, since, op_id: opId } : null;
  } catch {
    return null;
  }
  if (!marker) return null;
  const alive = context.run("docker", ["ps", "-q", "--filter", `name=^huddlecafe-op-${marker.op_id}$`], { capture: true });
  return alive.status === 0 && String(alive.stdout).trim() ? marker : null;
}

export const status = {
  name: "status",
  mutating: false,
  summary: "Version, containers, DNS, certificates and the last backup.",
  usage: "huddlecafe status [--json] | --env-check [--email <address>]",
  flags: [
    ["--json", "print one result object on stdout"],
    ["--env-check", "check .env.production, restart the app with it (the"],
    ["", "earlier settings come back if it fails), then test mail"],
    ["--email <address>", "with --env-check: where the test email goes"],
    ["--yes", "with --env-check: restart without asking"],
  ],
  // --env-check restarts the app: an operation (env-check.mjs).
  variant: (flags) => (flags["env-check"] ? envCheckCommand : null),
  // Found in 10d: the help said only "read-only", but --env-check changes the install.
  lockNote: wrapHelp(`Read-only: takes no lock. With --env-check it changes the install, under the lock. ${ENV_CHECK_EXITS}`),
  async run(context) {
    const { install } = context;
    const env = fs.existsSync(install.envFile) ? parseEnvFile(fs.readFileSync(install.envFile, "utf8")) : {};
    const publicIp = install.conf.PUBLIC_IP || null;
    const hosts = [];
    for (const [role, name] of [["app", "APP_DOMAIN"], ["livekit", "LIVEKIT_DOMAIN"]]) {
      const host = env[name];
      if (!host) continue;
      const addresses = await (context.resolve ?? resolveHost)(host);
      const cert = await (context.certificate ?? certificateDays)(host);
      hosts.push({ role, host, addresses, dns: addresses.length === 0 ? "missing" : publicIp ? (addresses.includes(publicIp) ? "ok" : "elsewhere") : "resolves", certificate_days: cert.days, certificate_problem: cert.reason });
    }
    const backup = newestFile(install.backupDir);
    const running = readRunning(context);
    const backupDirMissing = !fs.existsSync(install.backupDir);
    const data = {
      version: install.version.tag ?? null,
      commit: install.version.commit ?? null,
      image_overrides: imageEnvironment(install).overridden,
      services: withExpected(services(context)),
      running_operation: running,
      hosts,
      last_backup: backup && backup !== "unreadable" ? { file: backup.name, at: backup.mtime.toISOString() } : null,
      nightly_backup: null,
      backup_dir: { path: install.backupDir, visible: !backupDirMissing && backup !== "unreadable" },
      unfinished_operation: readJournal(install.configDir),
      // The CI job's switches (scripts/cli/test-harness.mjs); never on a real server.
      test_harness: testHarness(context.env)?.file ?? null,
    };
    data.nightly_backup = nightlyBackup(install, (context.now ?? Date.now)(), data.last_backup);
    data.healthy = data.services.every((svc) => svc.state === "running" && svc.health !== "unhealthy");
    if (!context.json) {
      const { out } = context;
      out.say(`Huddle Cafe ${data.version ?? "(unknown version)"}${data.commit ? ` (${data.commit.slice(0, 12)})` : ""}`);
      if (data.test_harness) out.say(`${out.mark.fail} ${data.test_harness} is present: it is only for the project's CI job, never a real install. Remove it.`);
      if (data.running_operation) out.say(`${out.mark.warn} huddlecafe ${data.running_operation.op} is running (since ${data.running_operation.since.slice(11, 16)} UTC, unit huddlecafe-op-${data.running_operation.op_id}).`);
      if (data.unfinished_operation) out.say(`${out.mark.fail} An earlier ${data.unfinished_operation.op} stopped at step ${data.unfinished_operation.step}: see docs/TROUBLESHOOTING.md#hc_journal_unfinished`);
      for (const name of data.image_overrides) out.say(`${out.mark.warn} ${name} is overridden in install.conf: that image is not pinned by the release.`);
      for (const svc of data.services) out.say(`${svc.state === "running" && svc.health !== "unhealthy" ? out.mark.ok : out.mark.fail} ${svc.service}: ${svc.state}${svc.health ? ` (${svc.health})` : ""}`);
      for (const host of data.hosts) {
        const where = host.addresses.length ? host.addresses.join(", ") : "no address";
        out.say(`${host.dns === "ok" || host.dns === "resolves" ? out.mark.ok : out.mark.fail} ${host.host} -> ${where}${host.dns === "elsewhere" ? ` (not ${publicIp})` : ""}`);
        out.say(`${host.certificate_days !== null && host.certificate_days >= 14 && !host.certificate_problem ? out.mark.ok : out.mark.warn} ${host.host} certificate: ${host.certificate_days === null ? host.certificate_problem : `${host.certificate_days} days left${host.certificate_problem ? ` (${host.certificate_problem})` : ""}`}`);
      }
      out.say(data.last_backup ? `Last backup: ${data.last_backup.file} (${data.last_backup.at})`
        : data.backup_dir.visible ? "Last backup: none yet" : `Last backup: unknown (${install.backupDir} is not there or not readable)`);
      const nightly = data.nightly_backup;
      const last = nightly.last_run;
      const apply = "run sudo huddlecafe backup --schedule";
      if (nightly.problem === "not_scheduled") out.say(`${out.mark.fail} Nightly backup: not set up on this server; ${apply}.`);
      else if (nightly.problem === "unapplied") out.say(`${out.mark.warn} Nightly backup: install.conf says BACKUP_AT=${nightly.wanted}, but the timer still runs ${nightly.at === "off" ? "nothing" : `at ${nightly.at}`}; ${apply}.`);
      else if (!nightly.on) out.say(`${out.mark.warn} Nightly backup: off (BACKUP_AT=off in ${install.configDir}/install.conf).`);
      else if (nightly.problem === "stale" && !last) out.say(`${out.mark.warn} Nightly backup: no run since the timer was set (${nightly.since}), more than 26 hours ago.`);
      else if (!last) out.say(`Nightly backup: every day at ${nightly.at}, server local time (no run yet).`);
      else if (nightly.problem === "failed") out.say(`${out.mark.fail} Nightly backup: the run at ${last.at} failed${last.code ? ` (${last.code}: docs/TROUBLESHOOTING.md#${last.code.toLowerCase()})` : ` (exit ${last.exit})`}; last success ${last.last_success ?? "never"}.`);
      else if (nightly.problem === "superseded") out.say(`${out.mark.warn} Nightly backup: the run at ${last.at} failed${last.code ? ` (${last.code})` : ` (exit ${last.exit})`}; a later backup succeeded (${data.last_backup.file}).`);
      else if (nightly.problem === "copy_failed") out.say(`${out.mark.warn} Nightly backup: the run at ${last.at} wrote its archive, but the copy to BACKUP_COPY_TO failed.`);
      else if (nightly.problem === "stale") out.say(`${out.mark.warn} Nightly backup: no successful run since ${last.last_success ?? "the timer was set"} (more than 26 hours).`);
      else out.say(`${out.mark.ok} Nightly backup: every day at ${nightly.at}; the run at ${last.at} succeeded.`);
    }
    return data;
  },
};

/**
 * The nightly backup as status reports it (spec: nightly backup). The huddlecafe command records the schedule it
 * applied (backup-schedule: its time and since when) and how each nightly run ended (backup-last.json, a refusal
 * before the CLI started included). Found in review: what runs is the applied schedule, so a server without one
 * (an install made before it) and a BACKUP_AT edited but not applied are said, and a timer that never ran turns
 * stale like one whose runs stopped.
 */
export function nightlyBackup(install, now = Date.now(), lastBackup = null) {
  const wanted = install.conf.BACKUP_AT || "03:30";
  const read = (name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(install.configDir, name), "utf8"));
    } catch {
      return null;
    }
  };
  const applied = read("backup-schedule");
  const last = read("backup-last.json");
  const at = applied?.at ?? wanted;
  const on = at !== "off";
  const hoursSince = (time) => (time ? (now - Date.parse(time)) / 3_600_000 : null);
  const lastSuccess = hoursSince(last?.last_success);
  const sinceApplied = hoursSince(applied?.since);
  // Found in review: a backup made by hand after a failed nightly run (the usual fix) is said, not the failure alone.
  const superseded = Boolean(last?.at && lastBackup?.at && Date.parse(lastBackup.at) > Date.parse(last.at));
  const problem = !applied ? (wanted === "off" ? null : "not_scheduled")
    : applied.at !== wanted ? "unapplied"
    : !on ? null
    : last && last.exit !== 0 && last.exit !== 12 ? (superseded ? "superseded" : "failed")
    // A success sets last_success; none for more than 26 hours since the timer was set means it stopped or never ran.
    // Found in review: checked before copy_failed, so a timer that stopped after such a run is not hidden by it.
    : (lastSuccess ?? sinceApplied ?? 0) > 26 ? "stale"
    : last?.exit === 12 ? "copy_failed"
    : null;
  return { on, at, wanted, since: applied?.since ?? null, last_run: last, problem };
}

export const logs = {
  name: "logs",
  mutating: false,
  summary: "The containers' logs (last 100 lines each, or --follow).",
  usage: "huddlecafe logs [--tail <lines>] [--follow] [app|livekit|caddy|redis…]",
  async run(context) {
    const { flags, positional } = context;
    if (flags.json) throw new CliError("HC_USAGE", "logs prints the logs themselves; it has no --json result.");
    const tail = flags.tail ?? "100";
    if (!/^\d+$/.test(tail)) throw new CliError("HC_USAGE", "--tail takes a number of lines.");
    const known = ["app", "livekit", "caddy", "redis"];
    for (const name of positional) if (!known.includes(name)) throw new CliError("HC_USAGE", `there is no service ${JSON.stringify(name)} (${known.join(", ")}).`);
    const result = compose(context, ["logs", "--tail", tail, ...(flags.follow ? ["--follow"] : []), ...positional], { inherit: true });
    if (result.status !== 0) throw new CliError("HC_COMPOSE_FAILED", `docker compose logs failed (exit ${result.status}).`);
    return null;
  },
};

/** A sign-in link from the app container's scripts/login-link.mjs: { url, email, expires_at }. */
export function mintLoginLink(context, email = null) {
  const result = compose(context, ["exec", "-T", "app", "node", "scripts/login-link.mjs", "--json", ...(email ? ["--email", email] : [])], { capture: true });
  if (result.status !== 0) {
    // A refusal is the script's own error[LOGIN_LINK_*] line; anything else
    // (the app stopped since the plan, a Compose or Node failure) is not one.
    const refusal = String(result.stderr).split("\n").find((line) => line.startsWith("error[LOGIN_LINK_"));
    if (refusal) throw new CliError("HC_LOGIN_LINK_REFUSED", refusal);
    throw new CliError("HC_APP_NOT_RUNNING", `the app container could not run the link script (exit ${result.status}).`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    // Never the parser's message: it quotes the input, which holds the link.
    throw new CliError("HC_UNEXPECTED", "the link script's answer was not the JSON expected.");
  }
}

export const linkText = (link) => `${link.url}\nSign-in link for ${link.email}, valid until ${link.expires_at.slice(11, 16)} UTC, once.`;

export const loginLink = {
  name: "login-link",
  mutating: true,
  summary: "A single-use admin sign-in link, valid 15 minutes.",
  usage: "huddlecafe login-link [--email <admin>] [--to-file] [--json]",
  plan(context) {
    const email = context.flags.email ?? null;
    if (email !== null && !/^[^\s@]+@[^\s@]+$/.test(email)) throw new CliError("HC_USAGE", "--email takes an address listed in INSTANCE_ADMINS.");
    const app = services(context).find((svc) => svc.service === "app");
    if (!app || app.state !== "running") throw new CliError("HC_APP_NOT_RUNNING", "the app container is not running, so it cannot write a sign-in link.");
    return { email, toFile: Boolean(context.flags["to-file"]) };
  },
  execute(context, plan) {
    if (plan.toFile) removeLinkFile(context.install.configDir);
    const link = mintLoginLink(context, plan.email);
    // To the shim, which shows it on the terminal and deletes it, or (--to-file)
    // straight to <config>/login-link, so a dropped session cannot lose it. Never
    // to stdout or a log.
    const text = linkText(link);
    if (plan.toFile) writeLinkFile(context.install.configDir, text);
    else writeSecret(context.install.configDir, context.opId, text);
    return { expires_at: link.expires_at };
  },
};

