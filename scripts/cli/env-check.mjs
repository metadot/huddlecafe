// `huddlecafe status --env-check` (spec: manual mail repair). After editing
// .env.production by hand: the deploy check reads it as Compose resolves it,
// the app is recreated with it and must answer healthy, then the mail test
// sends to the first instance admin and says what the relay answered.
//
// If the app does not come up with the new settings, the last settings it
// started healthy with (kept as .env.production.last-good by install, update,
// restore and this command) are put back and it is started again (exit 10);
// the edited file is kept beside them. With no last good copy there is nothing
// to go back to (exit 6).
import fs from "node:fs";
import { CliError, EXIT } from "./codes.mjs";
import { compose, clearInterruptedRecreates } from "./commands.mjs";
import { keepLastGoodOrWarn, lastGoodPath } from "./env-file.mjs";
import { describeOutcome, envCheck as deployCheck } from "./install.mjs";
import { finishJournal, readJournal, recordStep } from "./journal.mjs";
import { overridden, waitHealthy } from "./restore.mjs";
import { redact } from "./runlog.mjs";
import { livekitToken } from "./update.mjs";
import { imageEnvironment } from "./state.mjs";
import { parseEnvFile } from "../check-production-env.mjs";

const stampOf = (now) => now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

function refuseOtherJournal(configDir) {
  const journal = readJournal(configDir);
  if (journal && journal.op !== "env-check") {
    throw new CliError("HC_JOURNAL_UNFINISHED", `an earlier ${journal.op} stopped at step ${journal.step}; nothing was changed by this command.`);
  }
}

/** The address the mail test goes to: --email, else the first instance admin. */
function adminAddress(context) {
  const given = context.flags.email;
  if (given !== undefined) {
    if (!/^[^\s@]+@[^\s@]+$/.test(given)) throw new CliError("HC_USAGE", "--email takes the address to send the test email to.");
    return given;
  }
  const env = parseEnvFile(fs.readFileSync(context.install.envFile, "utf8"));
  const first = String(env.INSTANCE_ADMINS ?? "").split(",").map((value) => value.trim()).find(Boolean);
  if (!first) throw new CliError("HC_USAGE", "INSTANCE_ADMINS names no address for the test email; pass --email <address>.");
  return first;
}

/** The deploy check on the settings as Compose reads them now; a refusal changes nothing. */
function checkSettings(context) {
  try {
    deployCheck(context, { images: { app: imageEnvironment(context.install).env.HUDDLECAFE_APP_IMAGE } });
  } catch (error) {
    if (error instanceof CliError && error.code === "HC_ENV_CHECK") {
      throw new CliError("HC_ENV_CHECK", `${error.message.replace(/\.$/, "")}; nothing was changed.`,
        { fix: "Correct .env.production as the lines above say, then run sudo huddlecafe status --env-check again." });
    }
    throw error;
  }
}

async function restart(context) {
  const install = context.install;
  let up;
  try {
    up = compose(context, ["up", "-d", "--force-recreate", "app"], { capture: true });
  } catch (error) {
    // Found in review: refused before `up` ran (the clean-up, the Caddy check), so nothing started and neither the
    // settings nor the journal need a rollback; a failure of `up` itself is never marked so.
    if (error?.beforeStart) error.nothingStarted = true;
    throw error;
  }
  if (up.status !== 0) throw new CliError("HC_START_FAILED", `the app could not be started: ${String(up.stderr).trim().split("\n").at(-1) ?? ""}`);
  // Found in review: Caddy and LiveKit read some of these settings too (the domains, the LiveKit keys);
  // Compose recreates the ones whose resolved settings changed.
  const rest = compose(context, ["up", "-d"], { capture: true });
  if (rest.status !== 0) throw new CliError("HC_START_FAILED", `the other services could not be started: ${String(rest.stderr).trim().split("\n").at(-1) ?? ""}`);
  await waitHealthy(context, overridden(install) ? null : install.version.commit ?? null);
}

/** Whether people reach the app host and LiveKit with these settings: what failed, or null. Each gets a minute. */
async function served(context) {
  const { hooks } = context;
  const env = parseEnvFile(fs.readFileSync(context.install.envFile, "utf8"));
  const settle = async (probe) => {
    let answer;
    for (let tries = 0; tries < 12; tries++) {
      answer = await probe();
      if (answer.ok) return null;
      await hooks.sleep(5000);
    }
    return answer.error ?? `HTTP ${answer.status}`;
  };
  if (env.APP_DOMAIN) {
    const failed = await settle(() => hooks.probe(`https://${env.APP_DOMAIN}/api/health`, { host: env.APP_DOMAIN, env: context.env }));
    if (failed) return `https://${env.APP_DOMAIN} (${failed})`;
  }
  if (env.LIVEKIT_DOMAIN) {
    const failed = await settle(() => hooks.probe(`https://${env.LIVEKIT_DOMAIN}/twirp/livekit.RoomService/ListRooms`,
      { host: env.LIVEKIT_DOMAIN, env: context.env, post: {}, token: livekitToken(env.LIVEKIT_API_KEY ?? "", env.LIVEKIT_API_SECRET ?? "", hooks.now()) }));
    if (failed) return `the call server at https://${env.LIVEKIT_DOMAIN} (${failed})`;
  }
  return null;
}

/** Words wrapped to the 80 columns help keeps to. */
export const wrapHelp = (text, width = 78) => text.split(" ").reduce((lines, word) => {
  const last = lines.at(-1);
  if (last && `${last} ${word}`.length <= width) lines[lines.length - 1] = `${last} ${word}`;
  else lines.push(word);
  return lines;
}, []).join("\n");

/**
 * What --env-check does and every exit it can end with, for both `status --help` and `status --env-check --help`
 * (found in review: the second showed none of it). A test checks each exit env-check raises is named here.
 */
export const ENV_CHECK_EXITS = "It asks before it restarts the app (--yes for scripts), and exits 2 when that is not "
  + "confirmed. It exits 3 when the check refuses the file (nothing changed), 5 when the test email is refused (the "
  + "new settings stay), 6 when the app does not start with the new settings (refused before it ran, or with no "
  + "earlier settings to put back; the edited settings stay), 7 when the new settings are in place but the app or "
  + "LiveKit does not answer through Caddy yet (a new domain's DNS or certificate; a refused test email is then "
  + "reported beside it), 10 when the earlier settings were put back, and 11 when they did not come up either, or "
  + "when an earlier operation stopped part-way and nothing was changed "
  + "(docs/RECOVERY.md#a-command-stopped-part-way-exit-11). Every exit: docs/CLI.md#exit-codes.";

export const envCheck = {
  name: "status",
  mutating: true,
  ownsJournal: true,
  summary: "Check .env.production, restart the app with it, and test mail.",
  usage: "huddlecafe status --env-check [--email <address>] [--yes]",
  flags: [
    ["--email <address>", "where the test email goes (default: the first admin)"],
    ["--yes", "restart without asking"],
  ],
  lockNote: wrapHelp(`Changes the install: runs as an operation under the lock, one at a time. ${ENV_CHECK_EXITS}`),
  async plan(context) {
    const { install, out } = context;
    refuseOtherJournal(install.configDir);
    const to = adminAddress(context);
    out.line("Checking .env.production as Compose reads it…");
    checkSettings(context);
    out.line("The settings pass. The app restarts with them (a few seconds without it), then a test email goes out.");
    // Found in review: a restart people notice is asked about, like an update.
    if (!context.flags.yes) {
      const answer = await context.prompt.choose("Restart now?", ["yes", "no"], { flag: "--yes", fallback: "no" });
      if (answer !== "yes") throw new CliError("HC_USAGE", "stopped before anything was changed.");
    }
    return { to };
  },
  async execute(context, plan, { now = new Date() } = {}) {
    const { install, out } = context;
    refuseOtherJournal(install.configDir);
    // Found in review: the plan checked the settings before the lock; they are checked again as they are now.
    checkSettings(context);
    clearInterruptedRecreates(context);
    const stamp = stampOf(now);
    const earlier = readJournal(install.configDir);
    recordStep(install.configDir, { op: "env-check", step: "restart", install_dir: install.installDir });
    out.line("Restarting the app with the new settings…");
    try {
      await restart(context);
    } catch (error) {
      // Found in review: a first start refused before it ran (a leftover container, the Caddy check), not for the
      // settings, keeps the settings as they are; refused after the app restarted, it goes through the rollback
      // below and the journal stays open.
      if (error?.nothingStarted) {
        // Found in review: an earlier interrupted --env-check stays recorded; only this run's own record goes.
        if (!earlier) finishJournal(install.configDir);
        throw error;
      }
      const lastGood = lastGoodPath(install.envFile);
      const current = fs.readFileSync(install.envFile, "utf8");
      if (!fs.existsSync(lastGood) || fs.readFileSync(lastGood, "utf8") === current) {
        finishJournal(install.configDir);
        throw new CliError("HC_START_FAILED", `the app did not come up with these settings (${error.message}), and there are no earlier settings to go back to.`,
          { fix: "Read sudo huddlecafe logs app, correct .env.production, then run sudo huddlecafe status --env-check again." });
      }
      const kept = `${install.envFile}.failed-${stamp}`;
      fs.writeFileSync(kept, current, { mode: 0o600 });
      out.line(`${out.mark.fail} ${redact(error.message, context.secrets ?? [])} Putting back the settings the app last started with…`);
      try {
        fs.copyFileSync(lastGood, `${install.envFile}.tmp-${process.pid}`);
        fs.chmodSync(`${install.envFile}.tmp-${process.pid}`, 0o600);
        fs.renameSync(`${install.envFile}.tmp-${process.pid}`, install.envFile);
        await restart(context);
      } catch (rollback) {
        throw new CliError("HC_ENV_ROLLBACK_FAILED", `the app did not come up with the new settings (${error.message}), nor with the earlier ones (${rollback.message}).`,
          { fix: `Read sudo huddlecafe logs app. The edited settings are kept as ${kept}; correct .env.production, then run sudo huddlecafe status --env-check again.` });
      }
      finishJournal(install.configDir);
      throw new CliError("HC_ENV_ROLLED_BACK", `the app did not come up with the new settings (${error.message}); it runs again with the earlier ones. Your edited file is kept as ${kept}.`);
    }
    finishJournal(install.configDir);
    out.line(`${out.mark.ok} The app runs with the new settings.`);
    // Only settings people are served with become the ones to come back to (found in review).
    const unserved = await served(context);
    if (unserved) {
      context.exitCode = EXIT.awaiting;
      context.partial = new CliError("HC_ENV_NOT_SERVED", `the app runs with the new settings, but ${unserved} does not answer yet; they are not kept as the settings to come back to.`);
      out.error(context.partial.code, context.partial.message, context.partial.fix);
    } else {
      keepLastGoodOrWarn(context, install.envFile);
    }
    out.line(`Sending a test email to ${plan.to}…`);
    const sent = compose(context, ["exec", "-T", "app", "node", "scripts/mail-test.mjs", "--to", plan.to, "--json", "--timeout", "30"], { capture: true });
    let outcome;
    try { outcome = JSON.parse(String(sent.stdout).trim().split("\n").at(-1)); } catch { outcome = { result: "failed", code: `exit ${sent.status}` }; }
    if (outcome.result === "accepted") {
      out.line(`${out.mark.ok} ${describeOutcome(outcome)} Look for it at ${plan.to} (and in spam).`);
      return { restarted: true, served: !unserved, mail: "accepted" };
    }
    // Found in review: settings not served yet stay the outcome (exit 7); the mail result is reported beside it.
    const mailError = new CliError("HC_ENV_MAIL", `the app runs with the new settings, but the test email was not sent: ${describeOutcome(outcome)}`);
    out.error(mailError.code, mailError.message, mailError.fix);
    if (!unserved) {
      context.exitCode = EXIT.mail;
      context.partial = mailError;
    }
    return { restarted: true, served: !unserved, mail: outcome.result, code: outcome.code ?? null };
  },
};
