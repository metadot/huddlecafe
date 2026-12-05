import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readJournal, recordStep } from "../scripts/cli/journal.mjs";
import { freshInstall } from "../scripts/cli/state.mjs";
import { main } from "../scripts/cli/main.mjs";
import { newOpId } from "../scripts/cli/ops.mjs";
import { createPrompter } from "../scripts/cli/prompt.mjs";
import { archive, database, image, NEW, OLD, sha, version } from "./support/restore-archive.mjs";

// `huddlecafe restore --install` on a server with no install: the release the
// bootstrap staged, and a stand-in docker whose volumes are temporary
// directories created and removed as Compose would. The real fill and sign-out
// scripts run on them; Compose, containers, DNS and HTTPS are stand-ins.

const root = process.cwd();
const IP = "203.0.113.7";
const CONFIG = [".env.production", "VERSION", "release.json", "docker-compose.production.yml", "docker-compose.override.yml", "Caddyfile", "livekit.production.yaml"];

/** A server with the v0.2.1 installer staged and nothing installed. */
/** A terminal whose every answer is `answer`. */
const answering = (answer) => (phase) => createPrompter({ phase, isTTY: true, output: { write: () => {} }, read: async () => answer });

function freshServer(t, { degraded = false, upFails = false, healthy = true, https = true, dns = true, envCheckFails = false, envCheckStderr = "PROD_ENV_SOMETHING\n", volumes = [], staged = true,
  config = () => '{"services":{}}', downFails = false, origin = undefined, lookup = null } = {}) {
  const base = mkdtempSync(path.join(tmpdir(), "huddlecafe-restore-install-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const configDir = path.join(base, "etc");
  const installDir = path.join(base, "opt");
  // Any *_app_data or *_caddy_data volume lands in the same two directories.
  const dirs = new Proxy({}, { get: (_, name) => (String(name).endsWith("_app_data") ? path.join(base, "vol-app") : String(name).endsWith("_caddy_data") ? path.join(base, "vol-caddy") : undefined) });
  /** The volumes the stand-in Compose creates and removes: those the install's resolved settings name. */
  const declared = (env) => {
    const parsed = JSON.parse(config({ archived: false, env }));
    return ["app_data", "caddy_data"].map((key) => parsed.volumes?.[key]?.name ?? `huddlecafe_${key}`);
  };
  mkdirSync(configDir, { recursive: true });
  if (staged) {
    const release = path.join(configDir, "release");
    mkdirSync(release);
    const files = { "docker-compose.production.yml": "compose of the installer\n", Caddyfile: "caddy of the installer\n", "livekit.production.yaml": "livekit of the installer\n",
      "release.json": `${JSON.stringify({ tag: "v0.2.1", commit: NEW, images: Object.fromEntries(["app", "cli", "livekit", "caddy", "redis"].map((name) => [name, image(name, 2)])), ...(origin ? { origin } : {}) })}\n` };
    for (const [name, body] of Object.entries(files)) writeFileSync(path.join(release, name), body);
    writeFileSync(path.join(release, "SHA256SUMS"), Object.entries(files).map(([name, body]) => `${sha(body)}  ${name}`).join("\n"));
  }
  const existing = new Set(volumes);
  // A test sets it: Docker's volume listing fails (a daemon that stopped answering).
  const faults = { volumeLs: false };
  let created = false;
  for (const name of volumes) mkdirSync(dirs[name], { recursive: true });
  const calls = [];
  const fetched = [];
  const run = (program, args, options = {}) => {
    calls.push({ program, args, stdinFile: options.stdinFile ?? null, env: options.env ?? {} });
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    if (program === "diff") return spawnSync("diff", args, { encoding: "utf8" });
    if (args[0] === "image" || args[0] === "pull") return ok();
    // A failed down falls back to the containers' Compose labels; with downFails they cannot be removed either.
    if (args[0] === "ps") return ok(downFails && created ? "c0ffee\n" : "");
    if (args[0] === "rm") return downFails ? { status: 1, stdout: "", stderr: "daemon not responding\n" } : ok();
    if (args[0] === "volume" && args[1] === "ls") return faults.volumeLs ? { status: 1, stdout: "", stderr: "Cannot connect to the Docker daemon\n" } : ok([...existing].join("\n"));
    if (args[0] === "volume" && args[1] === "rm") {
      for (const name of args.slice(2)) { existing.delete(name); rmSync(dirs[name], { recursive: true, force: true }); }
      return ok();
    }
    if (args[0] === "compose") {
      if (args.includes("config")) {
        const projectDir = args[args.indexOf("--project-directory") + 1];
        const composeFile = args[args.indexOf("-f") + 1];
        const archived = composeFile.includes(".restore-");
        // As Compose does: an install not written yet has no settings to load.
        if (!existsSync(composeFile)) return { status: 1, stdout: "", stderr: "no configuration file provided\n" };
        return ok(config({ archived, env: options.env ?? {}, projectDir }));
      }
      if (args.includes("--no-start")) {
        created = true;
        for (const name of declared(options.env ?? {})) { existing.add(name); mkdirSync(dirs[name], { recursive: true }); }
        return ok();
      }
      if (args.includes("down")) {
        if (downFails) return { status: 1, stdout: "", stderr: "Cannot connect to the Docker daemon\n" };
        if (args.includes("--volumes")) for (const name of [...existing]) { existing.delete(name); rmSync(dirs[name], { recursive: true, force: true }); }
        return ok();
      }
      if (args.includes("up") && upFails) return { status: 1, stdout: "", stderr: "container failed to start\n" };
      return ok();
    }
    if (args.includes("scripts/check-production-env.mjs")) return envCheckFails ? { status: 1, stdout: "", stderr: envCheckStderr } : ok();
    assert.equal(args[0], "run", args.join(" "));
    const mounts = [];
    const env = {};
    let at = 1;
    while (args[at] !== "--entrypoint") {
      if (args[at] === "-v") {
        const [source, target] = args[at + 1].split(":");
        mounts.push([target, dirs[source] ?? source]);
        at += 2;
      } else if (args[at] === "-e") {
        const [name, ...value] = args[at + 1].split("=");
        env[name] = value.join("=");
        at += 2;
      } else if (args[at] === "-w" || args[at] === "--user") at += 2;
      else at += 1;
    }
    const shell = args[at + 1];
    let script = args[at + 4];
    for (const [target, source] of mounts.sort((a, b) => b[0].length - a[0].length)) script = script.replaceAll(target, source);
    const fd = options.stdinFile ? openSync(options.stdinFile, "r") : null;
    try {
      if (shell === "node") return spawnSync(process.execPath, ["-e", script], { encoding: "utf8", cwd: root });
      return spawnSync("sh", ["-c", script], { encoding: "utf8", env: { ...process.env, ...env }, stdio: [fd ?? "ignore", "pipe", "pipe"] });
    } finally {
      if (fd !== null) closeSync(fd);
    }
  };
  let now = 0;
  const hooks = {
    now: () => now, sleep: async (ms) => { now += ms; },
    lookup: lookup ?? (async (_server, host, type) => ((typeof dns === "function" ? dns(host) : dns) && type === "A" ? [IP] : [])),
    probe: async (url) => {
      if (!healthy || (url.startsWith("https:") && !https)) return { error: "ECONNREFUSED" };
      return { ok: true, status: 200, body: { ok: true, commit: OLD, ...(degraded && url.startsWith("https:") ? { status: "degraded" } : {}) } };
    },
    fetchText: async (url) => {
      fetched.push(url);
      const tag = url.match(/download\/(v[\d.]+)\//)[1];
      const release = JSON.stringify({ tag, images: Object.fromEntries(["app", "cli", "livekit", "caddy", "redis"].map((name) => [name, image(name, 1)])) });
      if (url.endsWith("/release.json")) return release;
      return [...["docker-compose.production.yml", "Caddyfile", "livekit.production.yaml"].map((name) => `${sha(`${name === "docker-compose.production.yml" ? "compose" : name === "Caddyfile" ? "caddy" : "livekit"} of the archive\n`)}  ${name}`),
        `${sha(release)}  release.json`].join("\n");
    },
  };
  const lines = { err: "" };
  const out = { line: (l) => { lines.err += `${l}\n`; }, error: (code, message, fix) => { lines.err += `error[${code}]: ${message}\n${fix ? `Fix: ${fix}\n` : ""}`; }, mark: { ok: "OK", fail: "FAIL", warn: "WARN" } };
  const restore = async (args, { prompter = (phase) => createPrompter({ phase, isTTY: false }), between = () => {} } = {}) => {
    const op = newOpId("restore");
    const envs = { HC_CONFIG_DIR: configDir, HC_INSTALL_DIR: installDir };
    const stdout = { write: () => {} };
    const planned = await main(["restore", "--install", ...args, "--phase", "plan", "--op", op], { env: envs, run, out, stdout, hooks, prompter });
    if (planned !== 0) return { exit: planned, op };
    between();
    return { exit: await main(["restore", "--install", "--phase", "execute", "--op", op], { env: envs, run, out, stdout, hooks, prompter }), op };
  };
  const users = () => {
    const db = new Database(path.join(dirs.huddlecafe_app_data, "huddlecafe.db"), { readonly: true });
    try {
      return { email: db.prepare("SELECT email FROM users").get().email, sessions: db.prepare("SELECT count(*) AS n FROM sessions").get().n,
        links: db.prepare("SELECT id FROM magic_links ORDER BY id").all().map((row) => row.id) };
    } finally {
      db.close();
    }
  };
  return { base, configDir, installDir, dirs, existing, faults, calls, lines, restore, users, fetched };
}

/** Nothing of a restore is left: no settings, no VERSION, no volumes, no journal, no staging, install.conf as before. */
const nothingLeft = (s, confBefore = null) => {
  if (existsSync(s.installDir)) {
    assert.deepEqual(readdirSync(s.installDir).filter((name) => CONFIG.includes(name) || name.startsWith(".restore-")), [], "no settings or staging left");
  }
  assert.deepEqual([...s.existing], [], "no volumes left");
  assert.equal(readJournal(s.configDir), null);
  const conf = path.join(s.configDir, "install.conf");
  assert.equal(existsSync(conf) ? readFileSync(conf, "utf8") : null, confBefore);
};

// Value: protects=restore --install writes the archive's settings with this server's CLI image and install.conf,
// creates the volumes and fills them from the checked tars, signs everyone out before the app starts, waits for it,
// writes VERSION last and leaves no journal or staging; fails_when=the archive's CLI image runs, data lands before the
// volumes exist or after the start, a session survives, or VERSION comes before the install answers;
// why_new=restore --install; seam=stand-in docker over temporary volumes running the real scripts; no_claim=Compose
test("restore --install sets up a new server from an archive", async (t) => {
  const s = freshServer(t);
  const { file } = archive(s.base, { db: database(s.base, "ops@example.com"), sites: { "blog.caddy": "blog.example.com { respond old }\n" } });
  const result = await s.restore([file, "--yes", "--trust-archive-config", "--public-ip", IP]);
  assert.equal(result.exit, 0, s.lines.err);
  assert.equal(readFileSync(path.join(s.installDir, ".env.production.last-good"), "utf8"), readFileSync(path.join(s.installDir, ".env.production"), "utf8"));
  assert.deepEqual(s.users(), { email: "ops@example.com", sessions: 0, links: ["l2"] }, "everyone signed out, unused links gone");
  assert.equal(readFileSync(path.join(s.dirs.huddlecafe_app_data, "uploads", "old.png"), "utf8"), "old picture");
  assert.equal(readFileSync(path.join(s.dirs.huddlecafe_caddy_data, "sites-enabled", "blog.caddy"), "utf8"), "blog.example.com { respond old }\n");
  const versionText = readFileSync(path.join(s.installDir, "VERSION"), "utf8");
  assert.match(versionText, new RegExp(`^app_image=${image("app", 1).replace(/[.]/g, "\\.")}$`, "m"), "the archive's release");
  assert.match(versionText, new RegExp(`^cli_image=${image("cli", 2).replace(/[.]/g, "\\.")}$`, "m"), "this server's own CLI image, never the archive's");
  assert.equal(readFileSync(path.join(s.installDir, "Caddyfile"), "utf8"), "caddy of the archive\n");
  assert.equal(readFileSync(path.join(s.installDir, ".env.production"), "utf8"), "APP_DOMAIN=office.example.com\nLIVEKIT_DOMAIN=livekit.office.example.com\n");
  const conf = readFileSync(path.join(s.configDir, "install.conf"), "utf8");
  assert.ok(conf.includes(`INSTALL_DIR='${s.installDir}'\n`), conf);
  assert.match(conf, /^PUBLIC_IP='203\.0\.113\.7'$/m);
  assert.equal(readJournal(s.configDir), null);
  assert.deepEqual(readdirSync(s.installDir).filter((name) => name.startsWith(".restore-")), [], "staging removed");
  const fed = s.calls.filter((call) => call.stdinFile).map((call) => path.basename(call.stdinFile));
  assert.deepEqual(fed, ["data.tar", "caddy-sites.tar"]);
  assert.ok(s.calls.filter((call) => call.stdinFile).every((call) => call.stdinFile.includes(`${path.sep}.restore-`)), "the tars written from the checked entries");
  const order = s.calls.map((call) => (call.args[0] === "compose" ? (call.args.includes("--no-start") ? "create" : call.args.includes("up") ? "up" : null)
    : call.stdinFile ? "fill" : call.args.some((arg) => typeof arg === "string" && arg.includes("DELETE FROM sessions")) ? "sign-out" : null)).filter(Boolean);
  assert.deepEqual(order, ["create", "fill", "fill", "sign-out", "up"]);
  for (const line of [/Restored: Huddle Cafe v0\.2\.0 as of 20 Nov 2026, 03:30 UTC is running at https:\/\/office\.example\.com/, /Sign in: sudo huddlecafe login-link/,
    /Stop the old server once DNS points here/]) assert.match(s.lines.err, line);
});

// Value: protects=a restore --install that fails once it started (Compose cannot start it, the deploy check refuses,
// or the app never answers) removes everything it set up, its new volumes included, puts install.conf back and exits
// 10; fails_when=a failed attempt leaves settings, volumes, VERSION or a journal that would block the next try;
// why_new=restore --install; seam=stand-in compose and probes; no_claim=a real Compose down
test("a restore --install that fails removes everything it set up (exit 10)", async (t) => {
  const own = "# the operator's own\nBACKUP_COPY_TO=backup@example.com:/srv\n";
  for (const [options, reason, confBefore] of [[{ upFails: true }, /starting the restored install failed/, own], [{ upFails: true }, /starting the restored install failed/, null],
    [{ envCheckFails: true }, /the deploy check refused the settings/, own], [{ healthy: false }, /did not start \(the app did not answer within 10:00 min\.\)/, own]]) {
    const s = freshServer(t, options);
    if (confBefore !== null) writeFileSync(path.join(s.configDir, "install.conf"), confBefore);
    const result = await s.restore([archive(s.base, { db: database(s.base, "ops@example.com") }).file, "--yes", "--public-ip", IP]);
    assert.equal(result.exit, 10, s.lines.err);
    assert.match(s.lines.err, /error\[HC_RESTORE_ROLLED_BACK\]: /);
    assert.match(s.lines.err, reason);
    assert.match(s.lines.err, /everything it set up was removed/);
    nothingLeft(s, confBefore);
  }
});

// Value: protects=DNS that does not point here yet is a warning, not a refusal (a move points it after the restore),
// and the install is kept waiting for it (exit 7) with VERSION written; fails_when=the restore refuses or undoes an
// install that only waits for DNS; why_new=restore --install; seam=stand-in lookups and probes; no_claim=ACME
test("restore --install before DNS points here keeps the install waiting for it (exit 7)", async (t) => {
  const s = freshServer(t, { dns: false, https: false });
  const result = await s.restore([archive(s.base, { db: database(s.base, "ops@example.com") }).file, "--yes", "--public-ip", IP]);
  assert.equal(result.exit, 7, s.lines.err);
  assert.match(s.lines.err, /office\.example\.com and livekit\.office\.example\.com do not point here yet: the install waits for them \(exit 7\)/);
  assert.match(s.lines.err, /Restored, waiting for DNS or the certificate for https:\/\/office\.example\.com/);
  assert.ok(existsSync(path.join(s.installDir, "VERSION")));
  assert.equal(readJournal(s.configDir), null);
});

// Value: protects=every plan-time refusal changes nothing (no settings, volumes, journal or install.conf): volumes
// that already exist, another operation's journal, an archive newer than the installer (naming that installer), no
// staged release, settings no release vouches for under --yes, --undo with --install; fails_when=a refusal comes after
// a change, or an existing volume is overwritten; why_new=restore --install; seam=stand-ins; no_claim=none
test("restore --install refuses before any change", async (t) => {
  const cases = [
    [{ volumes: ["huddlecafe_app_data"] }, () => {}, (s) => archive(s.base, { db: database(s.base, "ops@example.com") }).file, [], 3, "HC_RESTORE_VOLUMES", /the Docker volume huddlecafe_app_data already exists/],
    [{}, (s) => recordStep(s.configDir, { op: "backup", step: "pack" }), (s) => archive(s.base, { db: database(s.base, "ops@example.com") }).file, [], 11, "HC_JOURNAL_UNFINISHED", /an earlier backup stopped at step pack/],
    [{}, () => {}, (s) => archive(s.base, { db: database(s.base, "ops@example.com"), tag: "v0.3.0" }).file, [], 3, "HC_RESTORE_NEWER",
      /newer than this installer \(v0\.2\.1\)\.\nFix: Use the installer of v0\.3\.0: curl -fsSL https:\/\/github\.com\/metadot\/huddlecafe\/releases\/download\/v0\.3\.0\/install\.sh \| sudo bash -s -- restore \/\S+\.tar\.gz$/m],
    [{ staged: false }, () => {}, (s) => archive(s.base, { db: database(s.base, "ops@example.com") }).file, [], 3, "HC_NO_RELEASE", /there is no release/],
    [{}, () => {}, (s) => archive(s.base, { db: database(s.base, "ops@example.com"), sites: { "shop.caddy": "shop { file_server }\n" } }).file, [], 3, "HC_RESTORE_UNTRUSTED_CONFIG", /Caddy sites \(sites-enabled\/shop\.caddy\)/],
    [{}, () => {}, (s) => archive(s.base, { db: database(s.base, "ops@example.com") }).file, ["--undo", "pre-restore-20261125T100000Z"], 2, "HC_USAGE", /--install restores onto a new server; --undo/],
    // Found in review: an earlier attempt's journal excuses only the volumes it lists.
    [{ volumes: ["huddlecafe_app_data"] }, (s) => recordStep(s.configDir, { op: "restore-install", step: "write", install_dir: s.installDir, conf_before: null, volumes: ["huddlecafe_caddy_data"] }),
      (s) => archive(s.base, { db: database(s.base, "ops@example.com") }).file, [], 3, "HC_RESTORE_VOLUMES", /the Docker volume huddlecafe_app_data already exists/],
    // Found in review: an override left in the directory would be used unchecked.
    [{}, (s) => { mkdirSync(s.installDir, { recursive: true }); writeFileSync(path.join(s.installDir, "docker-compose.override.yml"), "services: {}\n"); },
      (s) => archive(s.base, { db: database(s.base, "ops@example.com") }).file, [], 3, "HC_ALREADY_INSTALLED", /already holds an install \(docker-compose\.override\.yml\)/],
  ];
  for (const [options, setup, file, extra, exit, code, message] of cases) {
    const s = freshServer(t, options);
    setup(s);
    const journal = readJournal(s.configDir);
    const before = existsSync(s.installDir) ? readdirSync(s.installDir).sort() : [];
    const result = await s.restore([file(s), "--yes", "--public-ip", IP, ...extra]);
    assert.equal(result.exit, exit, `${code}: ${s.lines.err}`);
    assert.match(s.lines.err, new RegExp(`error\\[${code}\\]: `), code);
    assert.match(s.lines.err, message, code);
    assert.ok(!s.calls.some((call) => call.args[0] === "compose" && !call.args.includes("config")), `${code}: nothing created or started`);
    assert.deepEqual([...s.existing], options.volumes ?? [], `${code}: volumes as they were`);
    assert.deepEqual(readJournal(s.configDir), journal, `${code}: the journal as it was`);
    assert.ok(!existsSync(path.join(s.configDir, "install.conf")), `${code}: install.conf untouched`);
    if (existsSync(s.installDir)) assert.deepEqual(readdirSync(s.installDir).filter((name) => CONFIG.includes(name) || name.startsWith(".restore-")), before.filter((name) => CONFIG.includes(name)), code);
  }
});

// Value: protects=an attempt that was killed part-way (its journal, settings and volumes left) is removed by the next
// restore --install, which then restores; fails_when=a rerun is refused by the attempt's own files or volumes, or
// restores on top of them; why_new=restore --install; seam=a state built as a crash leaves it; no_claim=a real crash
test("restore --install removes an interrupted attempt first, then restores", async (t) => {
  const s = freshServer(t, { volumes: ["huddlecafe_app_data", "huddlecafe_caddy_data"] });
  mkdirSync(s.installDir, { recursive: true });
  writeFileSync(path.join(s.installDir, ".env.production"), "APP_DOMAIN=half.example.com\n");
  writeFileSync(path.join(s.installDir, "docker-compose.production.yml"), "half\n");
  writeFileSync(path.join(s.dirs.huddlecafe_app_data, "half.db"), "half");
  recordStep(s.configDir, { op: "restore-install", step: "start", install_dir: s.installDir, conf_before: null, livekit: null,
    volumes: ["huddlecafe_app_data", "huddlecafe_caddy_data"], staging: path.join(s.installDir, ".restore-old") });
  const { file } = archive(s.base, { db: database(s.base, "ops@example.com") });
  // Found in review: it may have served people since; removing it is never unattended.
  assert.equal((await s.restore([file, "--yes", "--public-ip", IP])).exit, 11);
  assert.match(s.lines.err, /had started the install \(step start\); it may hold data written since/);
  assert.ok(existsSync(path.join(s.dirs.huddlecafe_app_data, "half.db")), "nothing removed under --yes");
  const result = await s.restore([file, "--public-ip", IP], { prompter: answering("yes") });
  assert.equal(result.exit, 0, s.lines.err);
  assert.match(s.lines.err, /An earlier restore onto this server stopped at step start; this one removes it first/);
  assert.match(s.lines.err, /The earlier attempt had started the install: removing it deletes anything written to it since/);
  // Found in review: the volumes go by the journal's names, never by what the settings on disk declare.
  assert.ok(!s.calls.some((call) => call.args.includes("--volumes")));
  assert.ok(s.calls.some((call) => call.args[0] === "volume" && call.args[1] === "rm" && call.args.includes("huddlecafe_app_data")));
  assert.ok(!existsSync(path.join(s.dirs.huddlecafe_app_data, "half.db")), "the attempt's volume was removed, then created again");
  assert.equal(s.users().email, "ops@example.com");
  assert.equal(readJournal(s.configDir), null);
});

// Value: protects=an interrupted attempt whose settings are gone still has its volumes removed (by name, from its
// journal) before the restore, so no other volume is ever touched and none of its is reused; fails_when=the attempt's
// volumes stay and the new restore is refused or fills old ones; why_new=restore --install; seam=a crash state;
// no_claim=none
test("restore --install removes an interrupted attempt's volumes even without its settings", async (t) => {
  const s = freshServer(t, { volumes: ["huddlecafe_app_data", "huddlecafe_caddy_data"] });
  writeFileSync(path.join(s.dirs.huddlecafe_app_data, "half.db"), "half");
  recordStep(s.configDir, { op: "restore-install", step: "volumes", install_dir: s.installDir, conf_before: null, livekit: null,
    volumes: ["huddlecafe_app_data", "huddlecafe_caddy_data"], staging: null });
  const result = await s.restore([archive(s.base, { db: database(s.base, "ops@example.com") }).file, "--yes", "--public-ip", IP]);
  assert.equal(result.exit, 0, s.lines.err);
  assert.ok(s.calls.some((call) => call.args[0] === "volume" && call.args[1] === "rm" && call.args.includes("huddlecafe_app_data")));
  assert.ok(!existsSync(path.join(s.dirs.huddlecafe_app_data, "half.db")));
  assert.equal(s.users().email, "ops@example.com");
});

// Value: protects=the archive's settings are resolved with the image variables execution uses (so an override that
// interpolates them cannot check one volume and use another), the settings on disk are checked again before any
// volume is created, and a fresh server accepts the archive's own volume names; fails_when=the plan resolves Compose
// without the image variables, execution uses volumes the plan did not check, or renamed volumes are refused;
// why_new=found in review; seam=a stand-in Compose that resolves names from the variables; no_claim=Compose itself
test("restore --install checks the volumes as they will run, and accepts the archive's own names", async (t) => {
  const renamed = '{"services":{},"volumes":{"app_data":{"name":"office_app_data"},"caddy_data":{"name":"office_caddy_data"}}}';
  const s = freshServer(t, { config: () => renamed });
  assert.equal((await s.restore([archive(s.base, { db: database(s.base, "ops@example.com") }).file, "--yes", "--public-ip", IP])).exit, 0, s.lines.err);
  assert.deepEqual([...s.existing].sort(), ["office_app_data", "office_caddy_data"]);
  const checked = s.calls.find((call) => call.args[0] === "compose" && call.args.includes("config") && call.args.some((arg) => String(arg).includes(".restore-")));
  assert.equal(checked.env.HUDDLECAFE_APP_IMAGE, image("app", 1), "the archive's release, as it will run");
  assert.equal(checked.args[checked.args.indexOf("--project-directory") + 1], s.installDir, "relative paths resolve from the install, as they will run");

  // Settings that resolve differently on disk than in the plan are refused before any volume exists.
  const shifty = freshServer(t, { config: ({ archived }) => (archived ? '{"services":{}}' : renamed) });
  const result = await shifty.restore([archive(shifty.base, { db: database(shifty.base, "ops@example.com") }).file, "--yes", "--public-ip", IP]);
  assert.equal(result.exit, 10, shifty.lines.err);
  assert.match(shifty.lines.err, /the restored settings resolve to other volumes \(office_app_data, office_caddy_data\) than were checked/);
  assert.ok(!shifty.calls.some((call) => call.args.includes("--no-start")), "nothing created");
  nothingLeft(shifty);
});

// Value: protects=a volume that appears between the plan and the execute phase is refused before anything is
// written, and a removal Docker cannot do keeps the journal and exits 11 so a rerun can finish it; fails_when=the
// execute phase trusts the plan's volume check, or a failed removal clears the journal; why_new=found in review;
// seam=stand-in docker; no_claim=a real daemon failure
test("restore --install rechecks volumes under the lock, and keeps the journal when it cannot remove its attempt", async (t) => {
  const s = freshServer(t);
  const result = await s.restore([archive(s.base, { db: database(s.base, "ops@example.com") }).file, "--yes", "--public-ip", IP], { between: () => s.existing.add("huddlecafe_app_data") });
  assert.equal(result.exit, 3, s.lines.err);
  assert.match(s.lines.err, /error\[HC_RESTORE_VOLUMES\]: the Docker volume huddlecafe_app_data already exists/);
  assert.ok(!existsSync(path.join(s.installDir, ".env.production")) && readJournal(s.configDir) === null, "nothing written");

  const stuck = freshServer(t, { upFails: true, downFails: true });
  const failed = await stuck.restore([archive(stuck.base, { db: database(stuck.base, "ops@example.com") }).file, "--yes", "--public-ip", IP]);
  assert.equal(failed.exit, 11, stuck.lines.err);
  assert.match(stuck.lines.err, /the containers the restore set up could not be removed/);
  assert.equal(readJournal(stuck.configDir).op, "restore-install", "the journal stays for the rerun");
  assert.ok(existsSync(path.join(stuck.installDir, ".env.production")));
});

// Value: protects=under the lock, an earlier attempt is removed only if it is still the one the operator was asked
// about (same step, not finished), and a listing that fails while removing it is exit 11 with the record kept;
// fails_when=an attempt that moved on or finished since the plan is deleted on an old answer, or a half-removed
// attempt reads as a plain failure (exit 1); why_new=found in review (carried to PR 12); seam=the plan-to-execute
// gap and a failing docker volume ls; no_claim=a real Docker daemon stopping
test("restore --install rechecks an earlier attempt under the lock, and a failed listing while removing it is exit 11", async (t) => {
  const attempt = (s, step) => {
    mkdirSync(s.installDir, { recursive: true });
    writeFileSync(path.join(s.installDir, ".env.production"), "APP_DOMAIN=half.example.com\n");
    writeFileSync(path.join(s.dirs.huddlecafe_app_data, "half.db"), "half");
    recordStep(s.configDir, { op: "restore-install", step, install_dir: s.installDir, conf_before: null, livekit: null,
      volumes: ["huddlecafe_app_data", "huddlecafe_caddy_data"], staging: path.join(s.installDir, ".restore-old") });
  };
  const moved = freshServer(t, { volumes: ["huddlecafe_app_data", "huddlecafe_caddy_data"] });
  attempt(moved, "write");
  const result = await moved.restore([archive(moved.base, { db: database(moved.base, "ops@example.com") }).file, "--yes", "--public-ip", IP],
    { between: () => recordStep(moved.configDir, { ...readJournal(moved.configDir), step: "start" }) });
  assert.equal(result.exit, 3, moved.lines.err);
  assert.match(moved.lines.err, /error\[HC_PLAN_STALE\]: the earlier restore onto this server changed since the plan \(now at step start, planned write\); nothing was changed/);
  assert.ok(existsSync(path.join(moved.dirs.huddlecafe_app_data, "half.db")), "the attempt is not removed on the plan's answer");

  // Found in review: another attempt stopped at the same step is not the one planned: its staging (its operation) differs.
  const replaced = freshServer(t, { volumes: ["huddlecafe_app_data", "huddlecafe_caddy_data"] });
  attempt(replaced, "write");
  const other = await replaced.restore([archive(replaced.base, { db: database(replaced.base, "ops@example.com") }).file, "--yes", "--public-ip", IP],
    { between: () => recordStep(replaced.configDir, { ...readJournal(replaced.configDir), staging: path.join(replaced.installDir, ".restore-another") }) });
  assert.equal(other.exit, 3, replaced.lines.err);
  assert.match(replaced.lines.err, /error\[HC_PLAN_STALE\]: the earlier restore onto this server changed since the plan \(now at step write, planned write, another attempt\)/);
  assert.ok(existsSync(path.join(replaced.dirs.huddlecafe_app_data, "half.db")), "the other attempt is not removed");

  // Found in review: the attempt finished meanwhile (VERSION written): not removed on the plan's answer.
  const done = freshServer(t, { volumes: ["huddlecafe_app_data", "huddlecafe_caddy_data"] });
  attempt(done, "write");
  const late = await done.restore([archive(done.base, { db: database(done.base, "ops@example.com") }).file, "--yes", "--public-ip", IP],
    { between: () => writeFileSync(path.join(done.installDir, "VERSION"), "tag=v0.2.0\n") });
  assert.equal(late.exit, 3, done.lines.err);
  assert.match(done.lines.err, /HC_PLAN_STALE/);
  assert.ok(existsSync(path.join(done.dirs.huddlecafe_app_data, "half.db")), "the finished attempt is kept");

  const listing = freshServer(t, { volumes: ["huddlecafe_app_data", "huddlecafe_caddy_data"] });
  attempt(listing, "write");
  const failed = await listing.restore([archive(listing.base, { db: database(listing.base, "ops@example.com") }).file, "--yes", "--public-ip", IP],
    { between: () => { listing.faults.volumeLs = true; } });
  assert.equal(failed.exit, 11, listing.lines.err);
  assert.match(listing.lines.err, /error\[HC_RESTORE_ROLLBACK_FAILED\]: the volumes the restore set up could not be listed/);
  assert.equal(readJournal(listing.configDir).op, "restore-install", "the record stays for the rerun");
});

// Value: protects=an external LIVEKIT_CONFIG whose file the archive holds moves into the install (and
// .env.production points there, with no question about the old host path), one the archive lacks is dropped with a
// warning, and --image runs a given app image with no commit to match; fails_when=the deploy check sees a path that
// is not on this server, the old host path is asked about, or --image is ignored; why_new=found in review;
// seam=stand-ins; no_claim=LiveKit reading the file
test("restore --install moves an external LiveKit file into the install, and takes --image", async (t) => {
  const env = "APP_DOMAIN=office.example.com\nLIVEKIT_DOMAIN=livekit.office.example.com\nLIVEKIT_CONFIG=/etc/livekit/custom.yaml\n";
  // The archive's settings bind the old host path; once .env.production points at the moved file, the install's bind that.
  const bind = ({ archived, projectDir }) => JSON.stringify({ services: { livekit: { volumes: [{ type: "bind", source: archived ? "/etc/livekit/custom.yaml" : `${projectDir}/livekit-config.yaml`, target: "/etc/livekit.yaml" }] } } });
  const s = freshServer(t, { config: bind });
  const { file } = archive(s.base, { db: database(s.base, "ops@example.com"), extraConfig: { ".env.production": env, "livekit-config.yaml": "port: 7881\n" } });
  const result = await s.restore([file, "--yes", "--trust-archive-config", "--public-ip", IP, "--image", "huddlecafe-app:built"]);
  assert.equal(result.exit, 0, s.lines.err);
  const target = path.join(s.installDir, "livekit-config.yaml");
  assert.equal(readFileSync(target, "utf8"), "port: 7881\n");
  assert.ok(readFileSync(path.join(s.installDir, ".env.production"), "utf8").includes(`LIVEKIT_CONFIG='${target}'`));
  assert.match(s.lines.err, /LIVEKIT_CONFIG \(\/etc\/livekit\/custom\.yaml\) is restored as .*livekit-config\.yaml, and \.env\.production points there/);
  assert.match(readFileSync(path.join(s.installDir, "VERSION"), "utf8"), /^app_image=huddlecafe-app:built$/m);

  // Without --trust-archive-config, the moved file is asked about as LiveKit config, not the old host path.
  const asked = freshServer(t, { config: bind });
  assert.equal((await asked.restore([archive(asked.base, { db: database(asked.base, "ops@example.com"), extraConfig: { ".env.production": env, "livekit-config.yaml": "port: 7881\n" } }).file, "--yes", "--public-ip", IP])).exit, 3);
  assert.match(asked.lines.err, /LiveKit config for \/etc\/livekit\/custom\.yaml/);
  assert.doesNotMatch(asked.lines.err, /a host path outside the install/);

  const missing = freshServer(t, { config: bind });
  assert.equal((await missing.restore([archive(missing.base, { db: database(missing.base, "ops@example.com"), extraConfig: { ".env.production": env } }).file, "--yes", "--public-ip", IP])).exit, 0, missing.lines.err);
  assert.doesNotMatch(readFileSync(path.join(missing.installDir, ".env.production"), "utf8"), /LIVEKIT_CONFIG/);
  assert.match(missing.lines.err, /WARN The archive's LIVEKIT_CONFIG \(\/etc\/livekit\/custom\.yaml\) is not in the archive: LiveKit starts with the release's config/);
});

// Value: protects=the archive's secrets are masked in errors and the run log from the plan on; fails_when=a secret
// the archive's .env.production holds reaches the terminal or journald; why_new=found in review; seam=a deploy
// check whose output repeats a secret; no_claim=every place a secret could appear
test("restore --install masks the archive's secrets", async (t) => {
  const s = freshServer(t, { envCheckFails: true, envCheckStderr: "SMTP_PASSWORD=supersecret123 refused\n" });
  const env = "APP_DOMAIN=office.example.com\nLIVEKIT_DOMAIN=livekit.office.example.com\nSMTP_PASSWORD=supersecret123\n";
  const result = await s.restore([archive(s.base, { db: database(s.base, "ops@example.com"), extraConfig: { ".env.production": env } }).file, "--yes", "--public-ip", IP]);
  assert.equal(result.exit, 10, s.lines.err);
  assert.match(s.lines.err, /SMTP_PASSWORD=/);
  assert.ok(!s.lines.err.includes("supersecret123"), s.lines.err);
});

// Value: protects=an attempt stopped after it wrote VERSION (it had finished) is closed by the rerun, not removed;
// fails_when=the rerun deletes a finished, maybe live, install; why_new=found in review; seam=a crash state;
// no_claim=none
test("restore --install closes a finished attempt's open record instead of removing the install", async (t) => {
  const s = freshServer(t, { volumes: ["huddlecafe_app_data", "huddlecafe_caddy_data"] });
  mkdirSync(s.installDir, { recursive: true });
  for (const name of [".env.production", "docker-compose.production.yml"]) writeFileSync(path.join(s.installDir, name), "live\n");
  // Whole, as a finished restore writes it (found in review: one cut short is not taken for finished).
  writeFileSync(path.join(s.installDir, "VERSION"), ["tag=v0.2.0", "commit=c0ffee", ...["app", "cli", "livekit", "caddy", "redis"].map((name) => `${name}_image=example.com/${name}@sha256:${"a".repeat(64)}`), ""].join("\n"));
  writeFileSync(path.join(s.dirs.huddlecafe_app_data, "live.db"), "live");
  recordStep(s.configDir, { op: "restore-install", step: "finish", install_dir: s.installDir, conf_before: null, livekit: null, volumes: ["huddlecafe_app_data", "huddlecafe_caddy_data"] });
  const result = await s.restore([archive(s.base, { db: database(s.base, "ops@example.com") }).file, "--yes", "--public-ip", IP]);
  assert.equal(result.exit, 0, s.lines.err);
  assert.match(s.lines.err, /had finished; only its record was left open/);
  assert.equal(readJournal(s.configDir), null);
  assert.equal(readFileSync(path.join(s.dirs.huddlecafe_app_data, "live.db"), "utf8"), "live", "nothing removed");
  assert.ok(!s.calls.some((call) => call.args[0] === "volume" && call.args[1] === "rm"));
});

// Value: protects=finishing a stopped restore's record: it removes that attempt's unpacked archive, refuses (exit 3,
// nothing reported done) when the record changed since the plan, and a VERSION cut short beside the record is refused at
// plan, never removed or planned only to fail under the lock; an archive whose VERSION lacks a key is refused before
// anything (it could never be closed); and AAAA records no resolver answered are said; fails_when=a stale close reports
// success, a cut VERSION loops on HC_PLAN_STALE, the old archive (its database and secrets) stays, or an unclosable
// archive is restored; why_new=found in review (PR 12 final); seam=stand-ins; no_claim=a real power cut
test("restore --install finishes, refuses and warns as install does", async (t) => {
  const WHOLE = ["tag=v0.2.0", "commit=c0ffee", ...["app", "cli", "livekit", "caddy", "redis"].map((name) => `${name}_image=example.com/${name}@sha256:${"a".repeat(64)}`), ""].join("\n");
  const finished = (s, extra = {}) => {
    mkdirSync(s.installDir, { recursive: true });
    writeFileSync(path.join(s.installDir, "VERSION"), WHOLE);
    const staging = path.join(s.installDir, ".restore-restore-old");
    mkdirSync(staging);
    writeFileSync(path.join(staging, "data.tar"), "old data");
    recordStep(s.configDir, { op: "restore-install", step: "finish", install_dir: s.installDir, conf_before: null, livekit: null, volumes: [], staging, ...extra });
    return staging;
  };
  const s = freshServer(t);
  const staging = finished(s);
  assert.equal((await s.restore([archive(s.base, { db: database(s.base, "ops@example.com") }).file, "--yes", "--public-ip", IP])).exit, 0, s.lines.err);
  assert.equal(existsSync(staging), false, "the stopped attempt's unpacked archive is removed with its record");

  const stale = freshServer(t);
  finished(stale);
  const result = await stale.restore([archive(stale.base, { db: database(stale.base, "ops@example.com") }).file, "--yes", "--public-ip", IP],
    { between: () => recordStep(stale.configDir, { ...readJournal(stale.configDir), at: "moved" }) });
  assert.equal(result.exit, 3, stale.lines.err);
  assert.match(stale.lines.err, /error\[HC_PLAN_STALE\]: the earlier restore's record changed since the plan/);
  assert.doesNotMatch(stale.lines.err, /is complete/);

  const cut = freshServer(t);
  finished(cut);
  writeFileSync(path.join(cut.installDir, "VERSION"), WHOLE.slice(0, -12));
  const cutRun = await cut.restore([archive(cut.base, { db: database(cut.base, "ops@example.com") }).file, "--public-ip", IP], { prompter: answering("yes") });
  assert.equal(cutRun.exit, 11, cut.lines.err);
  assert.match(cut.lines.err, /error\[HC_JOURNAL_UNFINISHED\]: .*\/VERSION is there but incomplete, beside an open restore record/);

  const lacking = freshServer(t);
  const noCommit = await lacking.restore([archive(lacking.base, { db: database(lacking.base, "ops@example.com"), extraConfig: { VERSION: "tag=v0.2.0\n" } }).file, "--yes", "--public-ip", IP]);
  assert.equal(noCommit.exit, 3, lacking.lines.err);
  assert.match(lacking.lines.err, /error\[HC_RESTORE_ARCHIVE\]: the archive's VERSION has no commit, app_image, livekit_image, caddy_image, redis_image/);

  const silent6 = freshServer(t, { lookup: async (_server, _host, type) => { if (type === "A") return [IP]; throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" }); } });
  assert.equal((await silent6.restore([archive(silent6.base, { db: database(silent6.base, "ops@example.com") }).file, "--yes", "--public-ip", IP])).exit, 0, silent6.lines.err);
  // The hand-over check's own line (the DNS wait before it says so in its own words).
  assert.match(silent6.lines.err, /: its AAAA records could not be checked \(no resolver answered for them\)/);
});

// Value: protects=a rerun is not refused by its own earlier attempt's volume under a non-default name (it holds a
// database too), a LiveKit file the earlier attempt did not write is never overwritten, and an archive without
// livekit.production.yaml gets the release's when its LIVEKIT_CONFIG is dropped; fails_when=the rerun is called
// another install, an operator's file is overwritten, or LiveKit starts with no config; why_new=found in review;
// seam=stand-ins; no_claim=none
test("restore --install reruns past its own volumes, keeps others' files, and always gives LiveKit a config", async (t) => {
  const renamed = () => '{"services":{},"volumes":{"app_data":{"name":"dropin_app_data"},"caddy_data":{"name":"dropin_caddy_data"}}}';
  const s = freshServer(t, { volumes: ["dropin_app_data"], config: renamed });
  writeFileSync(path.join(s.dirs.dropin_app_data, "huddlecafe.db"), "half");
  recordStep(s.configDir, { op: "restore-install", step: "volumes", install_dir: s.installDir, conf_before: null, livekit: null, volumes: ["dropin_app_data", "dropin_caddy_data"] });
  assert.equal((await s.restore([archive(s.base, { db: database(s.base, "ops@example.com") }).file, "--yes", "--public-ip", IP])).exit, 0, s.lines.err);
  assert.equal(s.users().email, "ops@example.com");

  const env = "APP_DOMAIN=office.example.com\nLIVEKIT_DOMAIN=livekit.office.example.com\nLIVEKIT_CONFIG=/etc/livekit/custom.yaml\n";
  const kept = freshServer(t);
  mkdirSync(kept.installDir, { recursive: true });
  writeFileSync(path.join(kept.installDir, "livekit-config.yaml"), "the operator's\n");
  recordStep(kept.configDir, { op: "restore-install", step: "write", install_dir: kept.installDir, conf_before: null, livekit: null, volumes: [] });
  const refused = await kept.restore([archive(kept.base, { db: database(kept.base, "ops@example.com"), extraConfig: { ".env.production": env, "livekit-config.yaml": "port: 7881\n" } }).file,
    "--yes", "--trust-archive-config", "--public-ip", IP]);
  assert.equal(refused.exit, 3, kept.lines.err);
  assert.match(kept.lines.err, /livekit-config\.yaml already exists/);
  assert.equal(readFileSync(path.join(kept.installDir, "livekit-config.yaml"), "utf8"), "the operator's\n");

  const bare = freshServer(t);
  const { file } = archive(bare.base, { db: database(bare.base, "ops@example.com"), extraConfig: { ".env.production": env },
    mutate: (parts) => { const rest = { ...parts }; delete rest["config/livekit.production.yaml"]; const m = JSON.parse(rest["manifest.json"]); delete m.files["config/livekit.production.yaml"]; return { ...rest, "manifest.json": Buffer.from(JSON.stringify(m)) }; } });
  assert.equal((await bare.restore([file, "--yes", "--public-ip", IP])).exit, 0, bare.lines.err);
  assert.equal(readFileSync(path.join(bare.installDir, "livekit.production.yaml"), "utf8"), "livekit of the installer\n", "the release's own, checked");
});

// Value: protects=install's own rerun never undoes a finished install (VERSION with an open install journal), while
// a restore --install record is let through to be closed; fails_when=the VERSION bypass covers install; why_new=found
// in review; seam=freshInstall on files; no_claim=none
test("only an install's or a restore --install's own record lets a rerun past VERSION", (t) => {
  const base = mkdtempSync(path.join(tmpdir(), "huddlecafe-fresh-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const env = { HC_CONFIG_DIR: path.join(base, "etc"), HC_INSTALL_DIR: path.join(base, "opt") };
  mkdirSync(env.HC_INSTALL_DIR, { recursive: true });
  writeFileSync(path.join(env.HC_INSTALL_DIR, "VERSION"), "tag=v0.2.0\n");
  recordStep(env.HC_CONFIG_DIR, { op: "update", step: "candidate" });
  assert.throws(() => freshInstall({ env }), (error) => error.code === "HC_ALREADY_INSTALLED", "another operation's record");
  // Found in 10d: an install's own record with VERSION there had finished; its rerun only closes the record.
  recordStep(env.HC_CONFIG_DIR, { op: "install", step: "start", install_dir: env.HC_INSTALL_DIR });
  assert.equal(freshInstall({ env }).installDir, env.HC_INSTALL_DIR);
  recordStep(env.HC_CONFIG_DIR, { op: "restore-install", step: "finish", install_dir: env.HC_INSTALL_DIR });
  assert.equal(freshInstall({ env }).installDir, env.HC_INSTALL_DIR);
});

// Value: protects=a host path another service binds is asked about even when it equals the archive's LIVEKIT_CONFIG,
// the settings on disk mount no host path outside the install that the plan did not check, and an attempt stopped
// at finish without VERSION is removed with the later-writes warning; fails_when=the LiveKit filter hides another
// mount, the .env rewrite adds an unchecked bind, or the warning is skipped; why_new=found in review; seam=stand-ins;
// no_claim=Compose
test("restore --install asks about every outside mount, and rechecks them on disk", async (t) => {
  const env = "APP_DOMAIN=office.example.com\nLIVEKIT_DOMAIN=livekit.office.example.com\nLIVEKIT_CONFIG=/var/run/docker.sock\n";
  const sock = () => '{"services":{"redis":{"volumes":[{"type":"bind","source":"/var/run/docker.sock","target":"/var/run/docker.sock"}]}}}';
  const s = freshServer(t, { config: sock });
  assert.equal((await s.restore([archive(s.base, { db: database(s.base, "ops@example.com"), extraConfig: { ".env.production": env } }).file, "--yes", "--public-ip", IP])).exit, 3);
  assert.match(s.lines.err, /a host path outside the install \(redis mounts \/var\/run\/docker\.sock\)/);

  const later = freshServer(t, { config: ({ archived }) => (archived ? '{"services":{}}' : sock()) });
  assert.equal((await later.restore([archive(later.base, { db: database(later.base, "ops@example.com") }).file, "--yes", "--public-ip", IP])).exit, 10, later.lines.err);
  assert.match(later.lines.err, /mount host paths outside the install that were not checked \(redis mounts \/var\/run\/docker\.sock\)/);
  nothingLeft(later);
  const secret = freshServer(t, { config: ({ archived }) => (archived ? '{"services":{}}' : '{"services":{},"secrets":{"key":{"file":"/etc/ssh/ssh_host_ed25519_key"}}}') });
  assert.equal((await secret.restore([archive(secret.base, { db: database(secret.base, "ops@example.com") }).file, "--yes", "--public-ip", IP])).exit, 10, secret.lines.err);
  assert.match(secret.lines.err, /not checked \(secrets key: \/etc\/ssh\/ssh_host_ed25519_key\)/);

  const ready = freshServer(t, { volumes: ["huddlecafe_app_data", "huddlecafe_caddy_data"] });
  recordStep(ready.configDir, { op: "restore-install", step: "finish", install_dir: ready.installDir, conf_before: null, livekit: null, volumes: ["huddlecafe_app_data", "huddlecafe_caddy_data"] });
  assert.equal((await ready.restore([archive(ready.base, { db: database(ready.base, "ops@example.com") }).file, "--public-ip", IP], { prompter: answering("yes") })).exit, 0, ready.lines.err);
  assert.match(ready.lines.err, /The earlier attempt had started the install: removing it deletes anything written to it since/);
});

// Value: protects=an install that answers degraded is kept (VERSION written, record closed, volumes kept) and exits
// 6, and the execute phase refuses a staged release that changed, or another operation's record, after the plan,
// before writing anything; fails_when=a degraded install is removed or left half-recorded, or execute trusts a stale
// plan; why_new=found in review; seam=stand-ins and the between hook; no_claim=none
test("restore --install keeps a degraded install, and refuses a plan that went stale", async (t) => {
  const s = freshServer(t, { degraded: true });
  const result = await s.restore([archive(s.base, { db: database(s.base, "ops@example.com") }).file, "--yes", "--public-ip", IP]);
  assert.equal(result.exit, 6, s.lines.err);
  assert.match(s.lines.err, /error\[HC_START_FAILED\]: Huddle Cafe v0\.2\.0 is restored and running at https:\/\/office\.example\.com, but reports degraded/);
  assert.ok(existsSync(path.join(s.installDir, "VERSION")));
  assert.equal(readJournal(s.configDir), null);
  assert.ok(s.existing.has("huddlecafe_app_data"));

  const moved = freshServer(t);
  const stale = await moved.restore([archive(moved.base, { db: database(moved.base, "ops@example.com") }).file, "--yes", "--public-ip", IP], { between: () => {
    const file = path.join(moved.configDir, "release", "release.json");
    const release = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, `${JSON.stringify({ ...release, tag: "v0.2.2" })}\n`);
    writeFileSync(path.join(moved.configDir, "release", "SHA256SUMS"), readFileSync(path.join(moved.configDir, "release", "SHA256SUMS"), "utf8").replace(/^[0-9a-f]{64}(?=  release\.json$)/m, sha(readFileSync(file))));
  } });
  assert.equal(stale.exit, 3, moved.lines.err);
  assert.match(moved.lines.err, /error\[HC_NO_RELEASE\]: the staged release changed since the plan \(v0\.2\.2, planned v0\.2\.1\)/);
  // Found in review (10e): the same tag and commit from another repository (another origin) staged meanwhile.
  const elsewhere = freshServer(t);
  const refused = await elsewhere.restore([archive(elsewhere.base, { db: database(elsewhere.base, "ops@example.com") }).file, "--yes", "--public-ip", IP], { between: () => {
    const file = path.join(elsewhere.configDir, "release", "release.json");
    const release = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, `${JSON.stringify({ ...release, origin: "https://github.com/someone-else/huddlecafe" })}\n`);
    writeFileSync(path.join(elsewhere.configDir, "release", "SHA256SUMS"), readFileSync(path.join(elsewhere.configDir, "release", "SHA256SUMS"), "utf8").replace(/^[0-9a-f]{64}(?=  release\.json$)/m, sha(readFileSync(file))));
  } });
  assert.equal(refused.exit, 3, elsewhere.lines.err);
  assert.match(elsewhere.lines.err, /error\[HC_NO_RELEASE\]: the staged release changed since the plan \(v0\.2\.1, planned v0\.2\.1\)/);
  nothingLeft(moved);

  const busy = freshServer(t);
  const other = await busy.restore([archive(busy.base, { db: database(busy.base, "ops@example.com") }).file, "--yes", "--public-ip", IP], { between: () => recordStep(busy.configDir, { op: "backup", step: "pack" }) });
  assert.equal(other.exit, 11, busy.lines.err);
  assert.match(busy.lines.err, /error\[HC_JOURNAL_UNFINISHED\]: an earlier backup stopped at step pack/);
  assert.ok(!existsSync(path.join(busy.installDir, ".env.production")));
});

// Value: protects=a restore is reported done only when both names point here: the app answering is not enough while
// calls still go to the old server, so the install waits (exit 7); fails_when=success is reported with the LiveKit
// name elsewhere; why_new=found in review; seam=stand-in lookups; no_claim=real DNS
test("restore --install waits while the calls name still points elsewhere", async (t) => {
  const s = freshServer(t, { dns: (host) => host === "office.example.com" });
  const result = await s.restore([archive(s.base, { db: database(s.base, "ops@example.com") }).file, "--yes", "--public-ip", IP]);
  assert.equal(result.exit, 7, s.lines.err);
  assert.match(s.lines.err, /Restored, waiting for DNS or the certificate for https:\/\/office\.example\.com \(livekit\.office\.example\.com does not point here yet\)/);
  assert.ok(existsSync(path.join(s.installDir, "VERSION")));
});

// Value: protects=restore --install writes the staged installer's release origin into VERSION, never the archive's,
// and checks the archive's release files against that repository; fails_when=the archive's origin= line reaches
// VERSION (the next update would follow another repository) or its checksums come from the public repository on a
// rehearsal server; why_new=found in review (10e); seam=the archive's VERSION, the staged release.json and the fetch
// stand-in; no_claim=GitHub's hosting
test("restore --install takes the release origin from this server's installer, never the archive", async (t) => {
  const origin = "https://github.com/example-owner/huddlecafe-rehearsal";
  for (const own of [undefined, origin]) {
    const s = freshServer(t, { origin: own });
    const { file } = archive(s.base, { db: database(s.base, "ops@example.com"), extraConfig: { VERSION: `${version("v0.2.0", OLD, 1)}origin=https://github.com/someone-else/huddlecafe\n  origin = https://github.com/someone-else/huddlecafe\n` } });
    const result = await s.restore([file, "--yes", "--trust-archive-config", "--public-ip", IP]);
    assert.equal(result.exit, 0, s.lines.err);
    const written = readFileSync(path.join(s.installDir, "VERSION"), "utf8");
    assert.doesNotMatch(written, /someone-else/, "never the archive's origin");
    if (own) assert.match(written, /^origin=https:\/\/github\.com\/example-owner\/huddlecafe-rehearsal$/m, "the installer's");
    else assert.doesNotMatch(written, /^origin=/m, "none: the public repository");
    const from = own ?? "https://github.com/metadot/huddlecafe";
    assert.ok(s.fetched.length > 0 && s.fetched.every((url) => url.startsWith(`${from}/releases/`)), "the archive's files checked against the installer's repository");
  }
});
