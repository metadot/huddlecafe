// `huddlecafe install` (spec: install). The shim has already checked the host
// (OS, memory, disk, ports), installed Docker, set daemon.json and the LiveKit
// sysctl, detected the public address and pulled this CLI image from the
// release the bootstrap staged in /etc/huddlecafe/release/.
//
// Plan phase (foreground, may ask): the domains and the records to create, the
// DNS wait, the admin, the images, the mail settings and a test email, a last
// confirmation. It changes nothing but a saved copy of the answers.
//
// Execute phase (systemd unit, under the lock): writes the install, checks the
// settings with the deploy check, starts it and waits until it answers over
// HTTPS. A failure before that undoes everything it wrote (abort-only); an
// install still waiting for DNS or its certificate is kept (exit 7).
import { createHash } from "node:crypto";
import { promises as dns } from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import tls from "node:tls";
import { CliError, EXIT } from "./codes.mjs";
import { compose, linkText, mintLoginLink } from "./commands.mjs";
import { applyEnvUpdates, keepLastGoodOrWarn } from "./env-file.mjs";
import { checkResolvedCaddy, RELEASE_ORIGIN as RELEASE_ORIGIN_DEFAULT, releaseOrigin, testHarness } from "./test-harness.mjs";
import {
  checkAdminEmail, checkDomains, checkPublicIp, checkRelease, classifyRecord, installConfUpdates, livekitCredentials,
  normalizeDomain, presetSettings, renderEnvFile, renderVersionFile, SMTP_PRESETS, SMTP_SECURE_CHOICES, suggestLivekit,
} from "./install-checks.mjs";
import { finishJournal, readJournal, recordStep } from "./journal.mjs";
import { writeSecret } from "./ops.mjs";
import { redact } from "./runlog.mjs";
import { parseKeyValue, wholeVersion, writeVersion } from "./state.mjs";
import { isAddress } from "../../src/lib/instance.mjs";

/** The release files the install runs, copied from the staged release. */
export const RELEASE_FILES = ["docker-compose.production.yml", "Caddyfile", "livekit.production.yaml", "release.json"];
/** Everything install writes into <install>, removed again when it is undone. */
const WRITTEN = [...RELEASE_FILES, ".env.production", "VERSION"];
const PUBLIC_RESOLVERS = ["1.1.1.1", "8.8.8.8"];
const READY_TIMEOUT_MS = 10 * 60 * 1000;
// The app's port, published on the loopback interface only (docker-compose.production.yml).
const LOCAL_APP = "127.0.0.1:3000";

const minutes = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, "0")}`;

/** The staged release (the bootstrap's /etc/huddlecafe/release/), each file checked against its SHA256SUMS. */
export function readStagedRelease(configDir) {
  const dir = path.join(configDir, "release");
  let sums;
  try {
    sums = fs.readFileSync(path.join(dir, "SHA256SUMS"), "utf8");
  } catch {
    throw new CliError("HC_NO_RELEASE", `there is no release in ${dir}.`);
  }
  for (const name of RELEASE_FILES) {
    const expected = sums.split("\n").map((line) => line.trim().split(/\s+\*?/)).find(([, file]) => file === name)?.[0];
    let actual = null;
    try { actual = createHash("sha256").update(fs.readFileSync(path.join(dir, name))).digest("hex"); } catch { /* missing */ }
    if (!expected || actual !== expected) throw new CliError("HC_NO_RELEASE", `${name} in ${dir} is missing or does not match the release's SHA256SUMS.`);
  }
  return checkRelease(JSON.parse(fs.readFileSync(path.join(dir, "release.json"), "utf8")));
}

const answersFile = (configDir) => path.join(configDir, "install-answers.json");


/** The answers an earlier run saved (never a password), offered as defaults. */
function readAnswers(configDir) {
  try { return JSON.parse(fs.readFileSync(answersFile(configDir), "utf8")); } catch { return {}; }
}

function saveAnswers(configDir, answers) {
  const temp = `${answersFile(configDir)}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(answers, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, answersFile(configDir));
}

/** A DNS lookup through one resolver (`server`, or null for the system's): addresses, [] for none. */
async function defaultLookup(server, host, type) {
  const resolver = new dns.Resolver({ timeout: 3000, tries: 1 });
  if (server) resolver.setServers([server]);
  try {
    return await (type === "A" ? resolver.resolve4(host) : resolver.resolve6(host));
  } catch (error) {
    if (["ENODATA", "ENOTFOUND", "ENONAME"].includes(error.code)) return [];
    throw error;
  }
}

/** Each host's records as the public resolvers see them (both merged), or the system resolver's when neither answers. */
export async function lookupHosts(hosts, lookup = defaultLookup) {
  const results = {};
  let checked = true;
  for (const host of hosts) {
    const merged = { a: new Set(), aaaa: new Set() };
    let answered = 0;
    let aaaaAnswered = 0;
    let aaaaUnchecked = false;
    for (const server of PUBLIC_RESOLVERS) {
      try {
        for (const ip of await lookup(server, host, "A")) merged.a.add(ip);
        answered++;
      } catch {
        continue; // this resolver is unreachable from here
      }
      // A failed AAAA lookup does not throw away the A answer.
      try {
        for (const ip of await lookup(server, host, "AAAA")) merged.aaaa.add(ip);
        aaaaAnswered++;
      } catch {
        // timed out or refused: asked again below if no resolver answered
      }
    }
    if (answered === 0) {
      checked = false;
      for (const ip of await lookup(null, host, "A").catch(() => [])) merged.a.add(ip);
      // Found in review: here too, a failed AAAA lookup is unchecked, never "no AAAA record".
      try {
        for (const ip of await lookup(null, host, "AAAA")) merged.aaaa.add(ip);
      } catch {
        aaaaUnchecked = true;
      }
    } else if (aaaaAnswered === 0) {
      // Found in review: both answered A but neither AAAA, and "no answer" would read as "no AAAA record", hiding a
      // stale one a browser preferring IPv6 would follow. The system's resolver is asked instead; if it does not
      // answer either, the AAAA records are said to be unchecked rather than taken for none.
      try {
        for (const ip of await lookup(null, host, "AAAA")) merged.aaaa.add(ip);
      } catch {
        aaaaUnchecked = true;
      }
    }
    results[host] = { a: [...merged.a], aaaa: [...merged.aaaa], ...(aaaaUnchecked ? { aaaaUnchecked } : {}) };
  }
  return { results, checked };
}

/** Wait until both names point here, printing a line per name when it changes. */
export async function waitForDns(context, { hosts, publicIp, waitMinutes }) {
  const { out, hooks } = context;
  const start = hooks.now();
  const deadline = start + waitMinutes * 60000;
  const shown = {};
  out.line(waitMinutes > 0 ? `Checking DNS every 10 s for up to ${waitMinutes} min (Ctrl-C to stop; your answers are saved).` : "Checking DNS.");
  for (;;) {
    const { results, checked } = await lookupHosts(hosts, hooks.lookup);
    const states = Object.fromEntries(hosts.map((host) => [host, classifyRecord(results[host], publicIp)]));
    for (const host of hosts) {
      const unchecked = results[host].aaaaUnchecked ? " (its AAAA records could not be checked: no resolver answered for them; remove any that do not point here)" : "";
      const line = `${states[host].state === "ok" && !results[host].aaaaUnchecked ? out.mark.ok : out.mark.warn} ${host}: ${states[host].detail}${checked ? "" : " (Not checked against public resolvers: 1.1.1.1 and 8.8.8.8 did not answer)"}${unchecked}`;
      if (shown[host] !== line) { out.line(line); shown[host] = line; }
    }
    if (hosts.every((host) => states[host].state === "ok")) return states;
    const now = hooks.now();
    if (now >= deadline) {
      throw new CliError("HC_DNS_NOT_READY", `after ${minutes(now - start)}, ${hosts.filter((host) => states[host].state !== "ok").map((host) => `${host} ${states[host].detail}`).join("; ")}.`);
    }
    await hooks.sleep(10_000);
    out.line(`  … ${minutes(hooks.now() - start)} / ${minutes(waitMinutes * 60000)}`);
  }
}

function pullImages(context, release) {
  context.out.line("Downloading the release's images (about 1 GB the first time)…");
  for (const name of ["app", "livekit", "caddy", "redis"]) {
    const ref = release.images[name];
    const result = context.run("docker", ["pull", "--quiet", ref], { capture: true });
    if (result.status !== 0) throw new CliError("HC_IMAGE_PULL", `the ${name} image ${ref} could not be downloaded (exit ${result.status}).`);
  }
}

/**
 * Spec: volume guard. Another Compose project's app volume that holds a Huddle
 * Cafe database (a 0.1.0 install, or one under another name) stops a fresh
 * install, which would otherwise start an empty one beside it.
 */
export function volumeGuard(context, release, ignore = []) {
  const list = context.run("docker", ["volume", "ls", "--format", "{{.Name}}"], { capture: true });
  if (list.status !== 0) throw new CliError("HC_COMPOSE_FAILED", `docker volume ls failed (exit ${list.status}).`);
  // `ignore`: volumes an earlier attempt of this command created (restore --install).
  const names = String(list.stdout).split("\n").map((line) => line.trim()).filter((name) => name && !ignore.includes(name));
  const holdsDatabase = (volume) => {
    const probe = context.run("docker", ["run", "--rm", "-v", `${volume}:/d:ro`, "--entrypoint", "sh", release.images.app,
      "-c", "test -e /d/huddlecafe.db || test -e /d/dropin.db"], { capture: true });
    // 1 is "no database"; anything else (125-127: the probe did not run) is not an answer.
    if (probe.status !== 0 && probe.status !== 1) throw new CliError("HC_COMPOSE_FAILED", `could not look inside the Docker volume ${volume} (exit ${probe.status}).`);
    return probe.status === 0;
  };
  if (names.includes("huddlecafe_app_data") && holdsDatabase("huddlecafe_app_data")) return;
  const other = names.filter((name) => name.endsWith("_app_data") && name !== "huddlecafe_app_data").find(holdsDatabase);
  if (other) throw new CliError("HC_VOLUME_GUARD", `the Docker volume ${other} already holds a Huddle Cafe database (another install on this server).`);
}

/**
 * Found in review: an install made by hand (docs/MANUAL-INSTALL.md) has no VERSION, and
 * the project name is fixed, so a stack already running here, or another
 * container publishing our ports, stops a new install before it changes anything.
 * Only the containers of an install this command journaled may be there.
 */
export function existingStack(context, journal) {
  if (!journal) {
    const ours = context.run("docker", ["ps", "-a", "-q", "--filter", "label=com.docker.compose.project=huddlecafe"], { capture: true });
    if (ours.status !== 0) throw new CliError("HC_COMPOSE_FAILED", `docker ps failed (exit ${ours.status}).`);
    if (String(ours.stdout).trim()) throw new CliError("HC_ALREADY_INSTALLED", "Huddle Cafe containers already exist on this server (Compose project huddlecafe).",
      { fix: "This server already runs Huddle Cafe: keep that install and follow its own upgrade steps (docs/MANUAL-INSTALL.md#upgrade)." });
  }
  const published = context.run("docker", ["ps", "--format", "{{.Names}} {{.Ports}}"], { capture: true });
  if (published.status !== 0) throw new CliError("HC_COMPOSE_FAILED", `docker ps failed (exit ${published.status}).`);
  for (const line of String(published.stdout).split("\n").filter(Boolean)) {
    const [name, ...ports] = line.split(" ");
    const taken = ports.join(" ").match(/:(80|443|3000|7881|7882)->/);
    if (taken && !(journal && name.startsWith("huddlecafe-"))) {
      throw new CliError("HC_SHIM_PORT_TAKEN", `the Docker container ${name} publishes port ${taken[1]}.`, { fix: `Stop it (docker stop ${name}), or install by hand behind it (docs/MANUAL-INSTALL.md).` });
    }
  }
}

function interactiveMail({ prompt, flags }) {
  return prompt.isTTY && !flags.json && !flags.yes;
}

// Only fixed provider URLs go into OSC 8. Keep the full address visible for
// terminals that detect URLs themselves and for anyone copying it over SSH.
function mailLink(context, url) {
  if (!context.out.hyperlinks || !interactiveMail(context)) return url;
  return `\x1b]8;;${url}\x1b\\${url}\x1b]8;;\x1b\\`;
}

/** The mail settings: a preset fills what it can, flags answer the rest, then questions. */
async function mailSettings(context, { previous = {}, appDomain, useFlags = true }) {
  const { prompt, env } = context;
  const flags = useFlags ? context.flags : {};
  const name = flags["smtp-preset"] ?? (flags["smtp-host"] ? "other"
    : await prompt.choose("Mail provider", Object.keys(SMTP_PRESETS), { flag: "--smtp-preset", fallback: previous.preset ?? "resend" }));
  let region = flags["smtp-region"] ?? null;
  let { preset, host, needsRegion } = presetSettings(name, { region });
  if (interactiveMail(context) && preset.dashboard) {
    const { out } = context;
    out.line("Open a link with Ctrl+click or Cmd+click, or copy the URL.");
    if (preset.apiKeys) {
      out.line("  Create an API key");
      out.line(`    ${mailLink(context, preset.apiKeys)}`);
    }
    out.line(`  ${preset.dashboardLabel}`);
    out.line(`    ${mailLink(context, preset.dashboard)}`);
  }
  if (needsRegion) {
    region = await prompt.text("Amazon SES region (for example us-east-1)", { flag: "--smtp-region", fallback: previous.region,
      check: (value) => (presetSettings(name, { region: value }), value) });
    host = presetSettings(name, { region }).host;
  } else if (preset.regions && region === null) {
    // Found in review: Mailgun's EU domains use another host; asked on a terminal, US otherwise.
    region = prompt.isTTY ? await prompt.choose("Mailgun region", preset.regions, { flag: "--smtp-region", fallback: previous.region ?? preset.defaultRegion })
      : preset.defaultRegion;
    host = presetSettings(name, { region }).host;
  }
  if (flags["smtp-host"]) host = flags["smtp-host"];
  if (!host) host = await prompt.text("SMTP host", { flag: "--smtp-host", fallback: previous.host, check: (value) => normalizeDomain(value, "--smtp-host") });
  const checkPort = (value) => {
    if (!/^\d+$/.test(String(value)) || Number(value) < 1 || Number(value) > 65535) throw new CliError("HC_USAGE", "--smtp-port takes a port number such as 587.");
    return String(Number(value));
  };
  const port = checkPort(flags["smtp-port"] ?? (preset.askHost ? await prompt.text("SMTP port", { flag: "--smtp-port", fallback: previous.port ?? preset.port, check: checkPort }) : preset.port));
  const secure = flags["smtp-secure"] ?? (preset.askHost
    ? await prompt.choose("Connection security", SMTP_SECURE_CHOICES, { flag: "--smtp-secure", fallback: previous.secure ?? (port === "465" ? "tls" : "starttls") })
    : preset.secure);
  if (!SMTP_SECURE_CHOICES.includes(secure)) throw new CliError("HC_USAGE", `--smtp-secure takes ${SMTP_SECURE_CHOICES.join(", ")}.`);
  if (secure === "none") context.out.line(`${context.out.mark.warn} Mail, sign-in links and the relay password will cross the network unencrypted.`);

  let user = flags["smtp-user"] ?? preset.user ?? null;
  if (user === null && !preset.userIsPassword) {
    user = await prompt.text(preset.askUser ?? "SMTP user name (- for none)", { flag: "--smtp-user", fallback: previous.user });
  }
  // "-" is no user, as the flag or as the answer (found in 10d: the flag stored "-" as the user name).
  if (user === "-") user = "";
  // The SMTP password: the variable, the file (mounted by the shim), or a hidden question.
  let given = useFlags ? env.HUDDLECAFE_SMTP_PASSWORD || null : null;
  if (!given && flags["smtp-password-file"]) given = readPasswordFile(flags["smtp-password-file"]);
  if (!given && (user || preset.userIsPassword)) given = await prompt.secret(preset.password, { flag: "--smtp-password-file" });
  if (given) context.secrets.push(given);
  // Found in a release rehearsal: no user name takes no password (the settings check refuses one without the other),
  // refused here in the plan, before the images are downloaded (the shim catches the flags before the host changes).
  if (given && !user && !preset.userIsPassword) {
    throw new CliError("HC_USAGE", "--smtp-user - is a mail server with no user name, which takes no password, but a password was given. Leave out --smtp-password-file (and HUDDLECAFE_SMTP_PASSWORD), or pass the user name with --smtp-user.");
  }
  if (preset.userIsPassword) user = given;
  const from = flags["smtp-from"] ?? await prompt.text("Send mail from", { flag: "--smtp-from", fallback: previous.from ?? `noreply@${appDomain}`,
    check: (value) => { if (!isAddress(value)) throw new CliError("HC_USAGE", "--smtp-from takes an email address."); return value; } });
  if (!isAddress(from)) throw new CliError("HC_USAGE", "--smtp-from takes an email address.");
  return { preset: name, region, host, port, secure, user: user ?? "", password: given ?? "", from };
}

/** The one line of an --smtp-password-file. */
function readPasswordFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8").replace(/\r?\n$/, "");
  } catch {
    throw new CliError("HC_USAGE", "--smtp-password-file could not be read.");
  }
  if (!text || /[\r\n]/.test(text)) throw new CliError("HC_USAGE", "--smtp-password-file must hold the password on one line.");
  return text;
}

/** One test email through the app image, the way the app sends mail: the outcome from scripts/mail-test.mjs --json. */
export function runMailTest(context, release, smtp, to) {
  const env = { SMTP_HOST: smtp.host, SMTP_PORT: smtp.port, SMTP_SECURE: smtp.secure, SMTP_USER: smtp.user, SMTP_PASSWORD: smtp.password, SMTP_FROM: smtp.from };
  // -e NAME (no value): docker takes each value from its own environment, so
  // the password is never on a command line.
  const result = context.run("docker", ["run", "--rm", ...Object.keys(env).flatMap((name) => ["-e", name]), "--entrypoint", "node", release.images.app,
    "scripts/mail-test.mjs", "--to", to, "--json", "--timeout", "30"], { capture: true, env });
  const last = String(result.stdout).trim().split("\n").at(-1);
  try {
    return JSON.parse(last);
  } catch {
    return { result: "failed", code: `exit ${result.status}`, reply: null, status: null };
  }
}

const codesOf = (outcome) => [outcome.reply, outcome.status].filter(Boolean).join(" ");

export function describeOutcome(outcome) {
  switch (outcome.result) {
    case "accepted": return `The SMTP server accepted the message${codesOf(outcome) ? ` (${codesOf(outcome)})` : ""}.`;
    case "timeout": return "No answer from the SMTP server within 30 seconds: check the host and port, and that this server may connect out on that port.";
    case "setting": return `A mail setting is not valid (${outcome.code}).`;
    default: return outcome.reply
      ? `The SMTP server refused the message (${[codesOf(outcome), outcome.command && `at ${outcome.command}`].filter(Boolean).join(", ")}).`
      : `The send did not complete (${[outcome.code, outcome.command && `at ${outcome.command}`].filter(Boolean).join(", ") || "no error code"}).`;
  }
}

/**
 * The mail test and what to do about it: { smtp, mail: { status, code } } where
 * status is confirmed (it arrived), accepted (unattended: taken, not seen) or
 * unconfirmed (skipped). An unattended transport error exits 5 unless
 * --skip-mail-test.
 */
async function mailStep(context, release, { smtp, adminEmail, appDomain }) {
  const { out, prompt, flags } = context;
  if (flags["skip-mail-test"]) return { smtp, mail: { status: "unconfirmed", code: "skipped" } };
  for (;;) {
    out.line(`Sending a test email to ${adminEmail}…`);
    const outcome = runMailTest(context, release, smtp, adminEmail);
    const preset = SMTP_PRESETS[smtp.preset] ?? SMTP_PRESETS.other;
    out.line(`${outcome.result === "accepted" ? out.mark.ok : out.mark.fail} ${describeOutcome(outcome)}`);
    let next;
    if (outcome.result === "accepted") {
      // --yes is unattended even on a terminal: no question about the inbox.
      if (!prompt.isTTY || flags.yes) return { smtp, mail: { status: "accepted", code: codesOf(outcome) || null } };
      out.line("Accepted is not arrived: look in the inbox, and in the spam folder.");
      const arrived = await prompt.choose(`Did it arrive at ${adminEmail}?`, ["yes", "not-yet", "change", "skip"], { flag: "--skip-mail-test" });
      if (arrived === "yes") return { smtp, mail: { status: "confirmed", code: codesOf(outcome) || null } };
      if (arrived === "not-yet") {
        out.line(`  Wait a minute and look in spam. ${preset.hint}`);
        if (preset.dashboard) out.line(`  ${mailLink(context, preset.dashboard)}`);
        next = await prompt.choose("Then", ["retry", "change", "skip"], { flag: "--skip-mail-test" });
      } else next = arrived;
    } else {
      out.line(`  ${preset.hint}`);
      if (preset.dashboard) out.line(`  ${mailLink(context, preset.dashboard)}`);
      if (!prompt.isTTY || flags.yes) throw new CliError("HC_MAIL_TEST_FAILED", `${describeOutcome(outcome)} Nothing was installed.`);
      next = await prompt.choose("Try again, change the settings, or skip (mail stays unconfirmed)", ["retry", "change", "skip"], { flag: "--skip-mail-test" });
    }
    if (next === "skip") return { smtp, mail: { status: "unconfirmed", code: outcome.result === "accepted" ? "not-seen" : outcome.code ?? outcome.result } };
    if (next === "change") smtp = await mailSettings(context, { previous: smtp, appDomain, useFlags: false });
  }
}

export const install = {
  name: "install",
  mutating: true,
  fresh: true,
  ownsJournal: true,
  summary: "Install Huddle Cafe on this server (the installer runs it).",
  usage: "huddlecafe install [flags]",
  flags: [
    ["--yes", "answer yes to every confirmation (unattended)"],
    ["--app-domain <name>", "the address your team opens (office.example.com)"],
    ["--livekit-domain <name>", "the address for calls (default livekit.<app>)"],
    ["--admin-email <address>", "the first admin, who gets the sign-in link"],
    ["--smtp-preset <name>", "resend, postmark, sendgrid, mailgun, ses or other"],
    ["--smtp-host <host>", "the SMTP server (preset other)"],
    ["--smtp-port <port>", "its port (preset other; default 587)"],
    ["--smtp-secure <mode>", "tls, starttls or none (preset other)"],
    ["--smtp-user <user>", "the SMTP user, when the preset does not fix it"],
    ["--smtp-from <address>", "the address mail is sent from"],
    ["--smtp-region <region>", "Amazon SES region, or eu for Mailgun's EU region"],
    ["--smtp-password-file <file>", "a file holding the SMTP password or API key"],
    ["", "(or HUDDLECAFE_SMTP_PASSWORD; never an argument)"],
    ["--skip-mail-test", "install without sending a test email"],
    ["--dns-wait <minutes>", "minutes to wait for DNS (15; 0 with no terminal)"],
    ["--public-ip <address>", "this server's public IPv4 address (detected)"],
    ["--dir <path>", "where to install (default /opt/huddlecafe)"],
    ["--allow-low-memory", "install on a server under 2 GB of memory"],
    ["--json", "print one result object on stdout"],
  ],
  async plan(context) {
    const { install: target, flags, prompt, out } = context;
    const release = readStagedRelease(target.configDir);
    const journal = readJournal(target.configDir);
    if (journal && journal.op !== "install") {
      throw new CliError("HC_JOURNAL_UNFINISHED", `an earlier ${journal.op} stopped at step ${journal.step}; nothing was changed by this command.`);
    }
    if (journal && journal.install_dir && journal.install_dir !== target.installDir) {
      throw new CliError("HC_JOURNAL_UNFINISHED", `an earlier install into ${journal.install_dir} stopped at step ${journal.step}; nothing was changed by this command.`,
        { fix: `Run sudo huddlecafe install --dir ${journal.install_dir} again: it undoes that attempt first.` });
    }
    // Found in 10d: VERSION is written last, just before the record is closed; with it there, the earlier install
    // had finished. Closing its record is all there is to do (undoing it would delete a finished, maybe live, install).
    if (journal && wholeVersion(target.installDir)) {
      out.line("The earlier install on this server had finished; only its record was left open. This closes it and changes nothing else.");
      return { finishOnly: true, installDir: target.installDir, journalSeen: JSON.stringify(journal) };
    }
    // Found in review: a VERSION there but cut short (an older release wrote it in place) most likely belongs to a
    // finished install; undoing it could take down a working one, so it is refused, never undone.
    if (journal && fs.existsSync(path.join(target.installDir, "VERSION"))) {
      throw new CliError("HC_JOURNAL_UNFINISHED", `${target.installDir}/VERSION is there but incomplete, beside an open install record; nothing was changed.`,
        { fix: "Check sudo huddlecafe status. If the app answers, the install had finished: keep it and ask for help with the run log. If it does not, remove VERSION and run the installer again: it undoes that attempt." });
    }
    if (journal) out.line(`${out.mark.warn} An earlier install stopped at step ${journal.step}; this one undoes it first.`);
    existingStack(context, journal);
    const previous = readAnswers(target.configDir);
    out.line(`Huddle Cafe ${release.tag}: installing in ${target.installDir}.`);

    const publicIp = checkPublicIp(flags["public-ip"]
      ?? await prompt.text("This server's public IPv4 address", { flag: "--public-ip", fallback: previous.publicIp, check: checkPublicIp }));
    const appDomain = normalizeDomain(flags["app-domain"]
      ?? await prompt.text("The address your team will open (the app)", { flag: "--app-domain", fallback: previous.appDomain, check: (value) => normalizeDomain(value, "--app-domain") }), "--app-domain");
    // Unattended (no terminal, or --yes) the suggested name is taken (--livekit-domain overrides it).
    const livekitDomain = normalizeDomain(flags["livekit-domain"] ?? (!prompt.isTTY || flags.yes ? suggestLivekit(appDomain) : null)
      ?? await prompt.text("The address for calls (LiveKit)", { flag: "--livekit-domain", fallback: previous.livekitDomain ?? suggestLivekit(appDomain), check: (value) => normalizeDomain(value, "--livekit-domain") }), "--livekit-domain");
    checkDomains(appDomain, livekitDomain);
    const adminEmail = checkAdminEmail(flags["admin-email"]
      ?? await prompt.text("Your email address (the first admin)", { flag: "--admin-email", fallback: previous.adminEmail, check: checkAdminEmail }));
    saveAnswers(target.configDir, { ...previous, publicIp, appDomain, livekitDomain, adminEmail });

    out.line("");
    out.line("In your provider's control panel:");
    out.line(`  DNS       A  ${appDomain}  ->  ${publicIp}`);
    out.line(`            A  ${livekitDomain}  ->  ${publicIp}`);
    out.line("  Firewall  allow 80/tcp, 443/tcp, 443/udp, 7881/tcp and 7882/udp to this server");
    out.line("            (Docker's published ports bypass ufw; the provider's firewall is the one that counts)");
    out.line("");
    const wait = flags["dns-wait"] ?? (prompt.isTTY ? "15" : "0");
    if (!/^\d+$/.test(String(wait)) || Number(wait) > 120) throw new CliError("HC_USAGE", "--dns-wait takes a number of minutes from 0 to 120.");
    await waitForDns(context, { hosts: [appDomain, livekitDomain], publicIp, waitMinutes: Number(wait) });

    // The mail answers before the download (found in review): they need no image, and a refused pair costs no pull.
    const settings = await mailSettings(context, { previous: previous.smtp ?? {}, appDomain });
    pullImages(context, release);
    volumeGuard(context, release);
    const { smtp, mail } = await mailStep(context, release, { smtp: settings, adminEmail, appDomain });
    // Never the password (nor Postmark's token, which is also its user name).
    const saved = { preset: smtp.preset, region: smtp.region, host: smtp.host, port: smtp.port, secure: smtp.secure, from: smtp.from,
      user: SMTP_PRESETS[smtp.preset]?.userIsPassword ? undefined : smtp.user };
    saveAnswers(target.configDir, { ...previous, publicIp, appDomain, livekitDomain, adminEmail, smtp: saved });

    out.line("");
    out.line(`Ready to install Huddle Cafe ${release.tag} in ${target.installDir}:`);
    out.line(`  app    https://${appDomain}`);
    out.line(`  calls  ${livekitDomain}`);
    out.line(`  admin  ${adminEmail}`);
    out.line(`  mail   ${smtp.host}:${smtp.port} (${smtp.secure}), from ${smtp.from}: ${mail.status}`);
    if (!await prompt.confirm("Install now?", { yes: Boolean(flags.yes) })) throw new CliError("HC_USAGE", "stopped before installing; nothing was changed.");
    const livekit = livekitCredentials();
    context.secrets.push(livekit.secret);
    const confFile = path.join(target.configDir, "install.conf");
    return { release, installDir: target.installDir, publicIp, appDomain, livekitDomain, adminEmail, smtp, mail, livekit,
      interactive: prompt.isTTY, reconcile: journal ? journal.install_dir ?? target.installDir : null,
      // The record as the plan saw it, checked again under the lock (found in review).
      journalSeen: journal ? JSON.stringify(journal) : null,
      // install.conf as it was before any attempt (an interrupted one journaled the operator's copy), so
      // undoing the install puts that back, not a failed attempt's.
      confBefore: journal && "conf_before" in journal ? journal.conf_before : fs.existsSync(confFile) ? fs.readFileSync(confFile, "utf8") : null };
  },
  planSecrets: (plan) => [plan.smtp?.password, plan.livekit?.secret].filter(Boolean),
  async execute(context, plan) {
    const { out } = context;
    const { configDir } = context.install;
    const dir = plan.installDir;
    if (plan.finishOnly) {
      // Found in review: under the lock, still the record and the whole VERSION the plan saw, or nothing is reported done.
      const open = readJournal(configDir);
      if ((open ? JSON.stringify(open) : null) !== plan.journalSeen || !wholeVersion(dir)) {
        throw new CliError("HC_PLAN_STALE", `the earlier install's record changed since the plan (${open ? `now ${open.op} at step ${open.step}` : "it is closed"}); nothing was changed.`);
      }
      finishJournal(configDir);
      out.line(`${out.mark.ok} The install on this server is complete: sudo huddlecafe status shows it.`);
      // The step after VERSION records the settings to come back to; it may not have run.
      if (!fs.existsSync(`${context.install.envFile}.last-good`)) out.line("  Once it answers, run sudo huddlecafe status --env-check to record its settings as the ones to come back to.");
      return { state: "finished" };
    }
    const release = plan.release;
    // The files are copied from the staged release now: they must still be the plan's, unchanged.
    const staged = readStagedRelease(configDir);
    // Found in review: the whole release.json, so a release of the same tag and commit from another repository
    // (another origin, other images) staged meanwhile is refused too.
    if (JSON.stringify(staged) !== JSON.stringify(release)) throw new CliError("HC_NO_RELEASE", `the staged release changed since the plan (${staged.tag}${staged.origin ? ` from ${staged.origin}` : ""}, planned ${release.tag}); nothing was changed.`);
    // Found in review: under the lock, the earlier attempt must still be the one the plan saw, and unfinished. Another
    // rerun may have finished it since (a whole VERSION) or replaced it; undoing that would remove a working install.
    // Found in review: under the lock, the record must still be the one the plan saw (none, or the attempt it would
    // undo, unfinished). Another rerun may have finished or replaced it, or a restore may have started meanwhile.
    const open = readJournal(configDir);
    if ((open ? JSON.stringify(open) : null) !== plan.journalSeen || (plan.reconcile && fs.existsSync(path.join(plan.reconcile, "VERSION")))) {
      throw new CliError("HC_PLAN_STALE", `the install's record changed since the plan (${open ? `now ${open.op} at step ${open.step}` : "it is closed"}); nothing was changed.`);
    }
    if (plan.reconcile) undo(context, plan.reconcile, "an earlier install stopped part-way", plan.confBefore);
    // Found in review: under the lock, again. Another install may have started a stack since this plan.
    existingStack(context, null);
    const installed = installedState(context, plan);
    try {
      recordStep(configDir, { op: "install", step: "write", install_dir: dir, tag: release.tag, conf_before: plan.confBefore });
      writeInstall(context, plan);
      context.install = installed();
      out.line("Checking the settings…");
      envCheck(context, release);
      recordStep(configDir, { op: "install", step: "start", install_dir: dir, tag: release.tag, conf_before: plan.confBefore });
      out.line("Starting Huddle Cafe…");
      const up = compose(context, ["up", "-d"], { capture: true });
      if (up.status !== 0) throw new CliError("HC_COMPOSE_FAILED", `docker compose up failed (exit ${up.status}): ${String(up.stderr).trim().split("\n").at(-1) ?? ""}`);
    } catch (error) {
      undo(context, dir, error.message, plan.confBefore);
      throw error;
    }
    const ready = await readiness(context, { appDomain: plan.appDomain, commit: release.commit });
    if (ready.state === "failed") {
      const logs = compose(context, ["logs", "--no-color", "--tail", "40", "app"], { capture: true });
      for (const line of String(logs.stdout).split("\n").filter(Boolean)) context.log.write(`app: ${line}`);
      undo(context, dir, ready.reason, plan.confBefore);
      throw new CliError("HC_START_FAILED", `${ready.reason} The install was undone; the app's last log lines are in the run log${context.log.path ? ` (${context.log.path})` : ""}.`);
    }
    // Found in review: whole or not at all, since a whole VERSION there means finished.
    writeVersion(dir, renderVersionFile(release));
    // Found in review: settings become the ones to come back to once people reach the app (not while waiting for DNS).
    if (ready.state !== "awaiting") keepLastGoodOrWarn(context, context.install.envFile);
    finishJournal(configDir);
    // Spec: degraded exits 6 with the reason code. It is installed and running, so it is kept.
    if (ready.state === "degraded") {
      const detail = compose(context, ["exec", "-T", "app", "node", "scripts/health-detail.mjs"], { capture: true });
      const reason = String(detail.stdout).match(/\b[A-Z][A-Z_]{5,}\b/)?.[0] ?? "unknown";
      throw new CliError("HC_START_FAILED", `Huddle Cafe ${release.tag} is installed and running at https://${plan.appDomain}, but reports degraded (${reason}).`,
        { fix: "Sign in with sudo huddlecafe login-link, save the settings on the Instance settings page (/admin), then check sudo huddlecafe status." });
    }

    const app = `https://${plan.appDomain}`;
    out.line("");
    if (ready.state === "ready") {
      out.line(`${out.mark.ok} Huddle Cafe ${release.tag} is running at ${app}`);
      if (plan.interactive) {
        const link = mintLoginLink(context, plan.adminEmail);
        writeSecret(configDir, context.opId, linkText(link));
        out.line(`  Sign in with the link below (valid until ${link.expires_at.slice(11, 16)} UTC, once). Lost it? sudo huddlecafe login-link`);
      } else {
        out.line("  Sign in: sudo huddlecafe login-link");
      }
      out.line("  The link is only for your first sign-in; your team signs in by email.");
    } else {
      context.exitCode = EXIT.awaiting;
      out.line(`${out.mark.warn} Installed, waiting for DNS or the certificate for ${app} (${ready.reason})`);
      out.line("  Once sudo huddlecafe status shows DNS ok and a certificate, run: sudo huddlecafe login-link");
    }
    out.line("  Firewall: allow 80/tcp, 443/tcp, 443/udp, 7881/tcp and 7882/udp in your provider's control panel.");
    out.line(`  Calls are not tested yet: open ${app}/admin#calls`);
    out.line(plan.mail.status === "confirmed" ? `  Mail: confirmed (the test email arrived at ${plan.adminEmail}).`
      : `  Mail: ${plan.mail.status} (${plan.mail.code ?? "no code"}): docs/OPERATIONS.md#mail has the manual repair.`);
    out.line("  Commands: sudo huddlecafe status, sudo huddlecafe logs, sudo huddlecafe login-link");
    return { state: ready.state, tag: release.tag, app, mail: plan.mail.status };
  },
};

/** A function returning the install as state.mjs would read it once written (VERSION from the release). */
function installedState(context, plan) {
  return () => {
    const { configDir } = context.install;
    const conf = parseKeyValue(fs.readFileSync(path.join(configDir, "install.conf"), "utf8"));
    return { configDir, installDir: plan.installDir, conf, version: parseKeyValue(renderVersionFile(plan.release)), project: "huddlecafe",
      backupDir: conf.BACKUP_DIR || path.join(plan.installDir, "backups"), envFile: path.join(plan.installDir, ".env.production") };
  };
}

function writeInstall(context, plan) {
  const { configDir } = context.install;
  const dir = plan.installDir;
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  for (const sub of ["maintenance", "logs", "backups"]) fs.mkdirSync(path.join(dir, sub), { recursive: true, mode: sub === "maintenance" ? 0o755 : 0o700 });
  for (const name of RELEASE_FILES) {
    fs.copyFileSync(path.join(configDir, "release", name), path.join(dir, name));
    fs.chmodSync(path.join(dir, name), 0o644);
  }
  const envFile = path.join(dir, ".env.production");
  // Test harness only: Caddy issues its own certificates (a runner cannot get a public one).
  const caddy = testHarness(context.env)?.caddy;
  fs.writeFileSync(envFile, caddy ? applyEnvUpdates(renderEnvFile(plan), { HUDDLECAFE_CADDY_GLOBAL: caddy }) : renderEnvFile(plan), { mode: 0o600 });
  fs.chmodSync(envFile, 0o600);
  const confFile = path.join(configDir, "install.conf");
  const before = fs.existsSync(confFile) ? fs.readFileSync(confFile, "utf8") : "";
  fs.writeFileSync(confFile, applyEnvUpdates(before, installConfUpdates(plan, before)), { mode: 0o600 });
}

/** The deploy check (scripts/check-production-env.mjs) in the app image, on what Compose resolved. */
export function envCheck(context, release) {
  const config = compose(context, ["config", "--format", "json"], { capture: true });
  if (config.status !== 0) throw new CliError("HC_ENV_CHECK", `docker compose config failed: ${String(config.stderr).trim().split("\n").at(-1) ?? ""}`);
  // Found in review: Caddy configuration from the CI harness setting starts nowhere else (scripts/cli/test-harness.mjs).
  let resolved;
  try { resolved = JSON.parse(config.stdout); } catch { throw new CliError("HC_ENV_CHECK", "docker compose config did not print the settings it resolved."); }
  checkResolvedCaddy(resolved, context.install.envFile, context.env);
  // The install directory at its own path (read-only): the check confirms the files Compose mounts exist.
  const dir = context.install.installDir;
  // As root (found in review): the env file is root's own, mode 600.
  const check = context.run("docker", ["run", "--rm", "-i", "--user", "0:0", "-v", `${dir}:${dir}:ro`, "-v", `${context.install.envFile}:/run/huddlecafe/env:ro`, "--entrypoint", "node", release.images.app,
    "scripts/check-production-env.mjs", "--raw-env", "/run/huddlecafe/env"], { capture: true, input: config.stdout });
  if (check.status !== 0) {
    // Found in review: the check may repeat a value; the install's secrets are masked.
    for (const line of String(check.stderr).split("\n").filter(Boolean)) context.out.line(`  ${redact(line, context.secrets ?? [])}`);
    throw new CliError("HC_ENV_CHECK", "the deploy check refused the settings (above).");
  }
}

/**
 * Abort-only reconciliation: stop what was started and remove what install
 * wrote (install.conf goes back to `confBefore`); volumes and images stay. When
 * the stack cannot be stopped, the files and the journal are kept, so a rerun
 * can try again.
 */
function undo(context, dir, why, confBefore = undefined) {
  const { configDir } = context.install;
  context.log?.write(`undo install: ${why}`);
  if (fs.existsSync(path.join(dir, "docker-compose.production.yml")) && fs.existsSync(path.join(dir, ".env.production"))) {
    const down = context.run("docker", ["compose", "-p", "huddlecafe", "--project-directory", dir, "--env-file", path.join(dir, ".env.production"),
      "-f", path.join(dir, "docker-compose.production.yml"), "down"], { capture: true });
    if (down.status !== 0) {
      // Exit 11: recovery failed, the state is not the one before the install.
      throw new CliError("HC_COMPOSE_FAILED", `the install could not be undone: docker compose down failed (exit ${down.status}) after ${why}`,
        { exit: EXIT.recoveryFailed, fix: "Start Docker if it stopped, then run sudo huddlecafe install again: it finishes undoing this attempt first." });
    }
  }
  for (const name of WRITTEN) fs.rmSync(path.join(dir, name), { force: true });
  // A VERSION write the server stopped in (writeVersion's file of its own).
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (/^\.VERSION\.\d+\.\d+$/.test(name)) fs.rmSync(path.join(dir, name), { force: true });
  const confFile = path.join(configDir, "install.conf");
  if (confBefore === null) fs.rmSync(confFile, { force: true });
  else if (typeof confBefore === "string") fs.writeFileSync(confFile, confBefore, { mode: 0o600 });
  finishJournal(configDir);
}

/**
 * GET a health URL: { ok, status, body } or { error }. HTTPS goes to 127.0.0.1 with the name's certificate
 * checked. `cookie` is sent as the Cookie header (an update's gate bypass); `post` sends that JSON body
 * with `token` as a bearer token (LiveKit's API).
 */
function defaultProbe(url, { host = null, cookie = null, post = null, token = null, env = process.env } = {}) {
  // Test harness only (scripts/cli/test-harness.mjs): any issuer, but still the right name. Found in review:
  // the name is checked on the connection that then carries the request, before the cookie or token is sent.
  const hostnameOnly = url.startsWith("https:") && testHarness(env)?.tls === "hostname-only";
  const name = host ?? new URL(url).hostname;
  const verified = hostnameOnly ? namedSocket(name, Number(new URL(url).port) || 443) : Promise.resolve({ socket: null });
  return verified.then(({ socket, error }) => (error ? { error } : new Promise((resolve) => {
    const lookup = (_hostname, options, callback) => (options?.all ? callback(null, [{ address: "127.0.0.1", family: 4 }]) : callback(null, "127.0.0.1", 4));
    const client = url.startsWith("https:") ? https : http;
    const headers = { ...(cookie ? { Cookie: cookie } : {}), ...(post ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    const request = client.request(url, { method: post ? "POST" : "GET", headers, timeout: 5000, ...(host ? { lookup, servername: host } : {}),
      ...(socket ? { createConnection: () => socket } : {}) }, (response) => {
      let text = "";
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => {
        try { resolve({ ok: response.statusCode === 200, status: response.statusCode, body: JSON.parse(text) }); } catch { resolve({ error: `HTTP ${response.statusCode}`, status: response.statusCode }); }
      });
    });
    request.on("timeout", () => { request.destroy(); resolve({ error: "no answer" }); });
    request.on("error", (error) => resolve({ error: error.code ?? error.message }));
    request.end(post ? JSON.stringify(post) : undefined);
  })));
}

/** A TLS connection to 127.0.0.1:<port> whose certificate is for `host` (any issuer): { socket } or { error }. */
function namedSocket(host, port) {
  return new Promise((resolve) => {
    const socket = tls.connect({ host: "127.0.0.1", port, servername: host, rejectUnauthorized: false, timeout: 5000 }, () => {
      const mismatch = tls.checkServerIdentity(host, socket.getPeerCertificate());
      socket.setTimeout(0);
      if (mismatch) { socket.destroy(); resolve({ error: mismatch.code ?? "ERR_TLS_CERT_ALTNAME_INVALID" }); } else resolve({ socket });
    });
    socket.on("timeout", () => { socket.destroy(); resolve({ error: "no answer" }); });
    socket.on("error", (error) => resolve({ error: error.code ?? error.message }));
  });
}

// No commit to match (an app image given by hand): any answer counts.
const sameCommit = (got, commit) => !commit || (Boolean(got) && (String(got).startsWith(commit) || commit.startsWith(String(got))));

/**
 * Spec readiness: ready when HTTPS on the app name answers ok:true, not
 * degraded, from the release's commit; awaiting when the app answers on
 * 127.0.0.1 but HTTPS does not after 10 minutes (DNS or the certificate);
 * failed when the app never answers.
 */
export async function readiness(context, { appDomain, commit }) {
  const { hooks, out } = context;
  const start = hooks.now();
  let appUp = false;
  let lastError = null;
  let lastNote = start;
  for (;;) {
    const local = await hooks.probe(`http://${LOCAL_APP}/api/health`);
    // Found in review: the latest answer, not any earlier one, and from this release.
    appUp = Boolean(local.ok && local.body?.ok && sameCommit(local.body.commit, commit));
    const remote = await hooks.probe(`https://${appDomain}/api/health`, { host: appDomain, env: context.env });
    if (remote.ok && remote.body?.ok) {
      const got = String(remote.body.commit ?? "");
      if (!sameCommit(got, commit)) {
        return { state: "failed", reason: `the app answered from commit ${remote.body.commit}, not the release's ${String(commit).slice(0, 12)}.` };
      }
      if (remote.body.status === "degraded") return { state: "degraded", reason: "the app reports degraded (scripts/health-detail.mjs in the app container names why)." };
      return { state: "ready" };
    }
    lastError = remote.error ?? `HTTP ${remote.status}`;
    const now = hooks.now();
    if (now - start >= READY_TIMEOUT_MS) {
      return appUp ? { state: "awaiting", reason: `HTTPS answered ${lastError}` }
        : { state: "failed", reason: `the app did not answer within ${minutes(READY_TIMEOUT_MS)} min.` };
    }
    if (now - lastNote >= 30_000) {
      out.line(`  … ${minutes(now - start)}: ${appUp ? `the app is up; waiting for https://${appDomain} (${lastError})` : "waiting for the app to start"}`);
      lastNote = now;
    }
    await hooks.sleep(5000);
  }
}

/** A small text over HTTPS (a release's SHA256SUMS), or null when it cannot be had in 15 s. */
async function defaultFetchText(url) {
  try {
    // Found in review: a release from the CI harness's local server must not be redirected anywhere else.
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: url.startsWith(`${releaseOrigin()}/`) && releaseOrigin() !== RELEASE_ORIGIN_DEFAULT ? "error" : "follow" });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  }
}

export const installHooks = { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), lookup: defaultLookup, probe: defaultProbe, fetchText: defaultFetchText };
