import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const root = process.cwd();
const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
const composeText = readFileSync(path.join(root, "docker-compose.production.yml"), "utf8");
const service = (name) => {
  const start = composeText.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `service ${name}`);
  const next = composeText.slice(start + 1).search(/\n  [a-z]+:\n|\nvolumes:/);
  return composeText.slice(start, next === -1 ? undefined : start + 1 + next);
};
const stages = dockerfile.split(/^FROM /m).slice(1);
const stage = (name) => stages.find((text) => text.split("\n")[0].includes(` AS ${name}`));

const dockerCompose = spawnSync("docker", ["compose", "version"], { encoding: "utf8" });
const hasCompose = !dockerCompose.error && dockerCompose.status === 0;

const realEnv = {
  APP_DOMAIN: "office.acme.io",
  LIVEKIT_DOMAIN: "livekit.acme.io",
  LIVEKIT_IMAGE: "livekit/livekit-server:v1.13.10",
  LIVEKIT_API_KEY: "APIq83Jd0aZ1",
  LIVEKIT_API_SECRET: "0f7c2e9d4b1a8c3e6f5d2b9a7c4e1f8d0b3a6c9e2f5d8b1a",
  SMTP_HOST: "smtp.resend.com",
  SMTP_FROM: "noreply@acme.io",
  INSTANCE_ADMINS: "ops@acme.io",
};

function composeConfig(t, extra = {}, shellEnv = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "huddlecafe-compose-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const envFile = path.join(directory, ".env.production");
  writeFileSync(envFile, Object.entries({ ...realEnv, ...extra }).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  const env = { ...process.env, ...shellEnv };
  for (const name of ["COMMIT", "GRAVATAR_ENABLED", "LIVEKIT_CONFIG"]) if (!(name in shellEnv)) delete env[name];
  const result = spawnSync("docker", [
    "compose", "--project-directory", root, "--env-file", envFile,
    "-f", path.join(root, "docker-compose.production.yml"), "config", "--format", "json",
  ], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("the Docker build turns Next.js telemetry off", () => {
  const builder = stage("builder");
  assert.ok(builder, "a builder stage");
  const telemetry = builder.search(/^ENV NEXT_TELEMETRY_DISABLED=1$/m);
  assert.notEqual(telemetry, -1, "NEXT_TELEMETRY_DISABLED=1 in the builder stage");
  assert.ok(telemetry < builder.indexOf("RUN pnpm build"), "set before the build runs");
});

// Value: protects=/api/health and the start line can say which commit is running;
// fails_when=the commit is not a build argument, or does not reach the runtime
// environment; why_new=DX12/E7; seam=the Dockerfile text; no_claim=a real image build
test("the image takes the commit as a build argument and keeps it at run time", () => {
  const runner = stage("runner");
  assert.ok(runner, "a runner stage");
  assert.match(runner, /^ARG COMMIT=unknown$/m);
  assert.match(runner, /^ENV APP_COMMIT=\$\{?COMMIT\}?$/m);
});

// Value: protects=the version link's page lists the releases in the image, not an empty page;
// fails_when=the runner stage stops copying CHANGELOG.md beside the app; why_new=the changelog page;
// seam=the Dockerfile text; no_claim=a real image build
test("the image carries CHANGELOG.md beside the app", () => {
  assert.match(stage("runner"), /^COPY --from=builder \/app\/CHANGELOG\.md \.\/CHANGELOG\.md$/m);
  assert.doesNotMatch(readFileSync(path.join(root, ".dockerignore"), "utf8"), /^CHANGELOG\.md$/m, "the build context keeps it");
});

// Value: protects=the entrypoint can import what it needs in the image, which copies
// scripts/ but only single files from src/; fails_when=the entrypoint gains an import
// the Dockerfile does not copy; why_new=the start check and the database rename add
// imports; seam=the Dockerfile text; no_claim=a real image build
test("everything the container entrypoint imports is copied into the image", () => {
  const runner = stage("runner");
  const copied = [...runner.matchAll(/^COPY --from=builder \/app\/(\S+) \.\/(\S+)$/gm)].map((match) => match[2]);
  const covered = (file) => copied.some((target) => file === target || file.startsWith(`${target.replace(/\/$/, "")}/`));
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    assert.ok(covered(file), `${file} is imported by the entrypoint but not copied into the image`);
    const source = readFileSync(path.join(root, file), "utf8");
    for (const [, specifier] of source.matchAll(/^import [^;]*?from "(\.{1,2}\/[^"]+)";/gms)) {
      visit(path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)));
    }
  };
  assert.match(dockerfile, /node scripts\/migrate-production\.mjs && exec node server\.js/);
  visit("scripts/migrate-production.mjs");
  assert.ok(seen.has("scripts/check-production-env.mjs"));
  // Added by a coverage audit.
  // Value: protects=make prod-instance and prod-workspace-creation can run the settings script in the container;
  // fails_when=instance-settings.mjs gains an import from src/ the Dockerfile does not copy; why_new=the walk
  // started at the entrypoint only; seam=the Dockerfile text; no_claim=a real image build
  visit("scripts/instance-settings.mjs");
  assert.ok(seen.has("src/lib/instance.mjs"));
  // Value: protects=the installer's mail test runs in the image (docker compose run … scripts/mail-test.mjs);
  // fails_when=the SMTP modules it imports are not copied; why_new=new script; seam=the Dockerfile text;
  // no_claim=a real image build
  visit("scripts/mail-test.mjs");
  assert.ok(seen.has("src/lib/email/smtp.mjs") && seen.has("src/lib/email/smtp-settings.mjs"));
  // Value: protects=the update's health detail and the login link run in the image; fails_when=a module they
  // import is not copied; why_new=new scripts; seam=the Dockerfile text; no_claim=a real image build
  visit("scripts/health-detail.mjs");
  visit("scripts/login-link.mjs");
  assert.ok(seen.has("src/lib/health.mjs"));
});

test("production Compose tags the app image by commit, health-checks it, and passes the new switches", () => {
  const app = service("app");
  assert.match(app, /^    image: huddlecafe-app:\$\{COMMIT:-latest\}$/m, "a commit tag keeps the previous image for a rollback");
  assert.match(app, /^        COMMIT: \$\{COMMIT:-unknown\}$/m, "the build receives the commit");
  assert.match(app, /^      GRAVATAR_ENABLED: \$\{GRAVATAR_ENABLED-true\}$/m);
  // Found in review: a default of false sent port 465 a plain greeting; empty keeps the port rule.
  assert.match(app, /^      SMTP_SECURE: \$\{SMTP_SECURE:-\}$/m);
  assert.match(app, /healthcheck:[\s\S]*"node", "-e"[\s\S]*\/api\/health/);
  const startPeriod = app.match(/start_period: (\d+)([sm])/);
  assert.ok(startPeriod, "a start period");
  const seconds = Number(startPeriod[1]) * (startPeriod[2] === "m" ? 60 : 1);
  assert.ok(seconds >= 120, "long enough for the pre-migration backup of a real database");

  assert.match(service("livekit"), /^      - \$\{LIVEKIT_CONFIG:-\.\/livekit\.production\.yaml\}:\/etc\/livekit\.yaml:ro$/m);
});

test("Compose resolves the commit tag, the switches and the LiveKit config as intended", { skip: !hasCompose && "docker compose is not available" }, (t) => {
  const defaults = composeConfig(t);
  assert.equal(defaults.services.app.image, "huddlecafe-app:latest");
  assert.equal(defaults.services.app.build.args.COMMIT, "unknown");
  assert.equal(defaults.services.app.environment.GRAVATAR_ENABLED, "true");
  assert.equal(defaults.services.livekit.volumes[0].source, path.join(root, "livekit.production.yaml"));
  assert.equal(defaults.services.livekit.volumes[0].target, "/etc/livekit.yaml");
  assert.ok(defaults.services.app.healthcheck, "the app has a healthcheck");
  // Found on a live server: a deploy replaced Redis under a running LiveKit, and rooms with people in them looked empty.
  const redis = defaults.services.livekit.depends_on.redis;
  assert.deepEqual([redis.condition, redis.restart], ["service_healthy", true], "LiveKit restarts when Compose replaces Redis");

  const chosen = composeConfig(t, { GRAVATAR_ENABLED: "false", LIVEKIT_CONFIG: "./livekit.local.yaml" }, { COMMIT: "abc1234" });
  assert.equal(chosen.services.app.image, "huddlecafe-app:abc1234");
  assert.equal(chosen.services.app.build.args.COMMIT, "abc1234");
  assert.equal(chosen.services.app.environment.GRAVATAR_ENABLED, "false");
  assert.equal(chosen.services.livekit.volumes[0].source, path.join(root, "livekit.local.yaml"));
});

// Value: protects=`up -d --wait` fails when the app does not come up; fails_when=the
// one-liner exits 0 on a 503 or on a refused connection, or has a quoting error that only
// shows inside the container; why_new=E7; seam=a local HTTP server standing in for the app,
// reached through PORT; no_claim=the container's network
test("the healthcheck one-liner passes on 200 and fails on 503 or no answer", { skip: !hasCompose && "docker compose is not available" }, async (t) => {
  const healthcheck = composeConfig(t).services.app.healthcheck;
  assert.deepEqual(healthcheck.test.slice(0, 3), ["CMD", "node", "-e"]);
  const script = healthcheck.test[3];

  let status = 200;
  const paths = [];
  const server = createServer((request, response) => {
    paths.push(request.url);
    response.writeHead(status, { "content-type": "application/json" }).end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const probe = (portNumber) => new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", script], { env: { ...process.env, PORT: String(portNumber) } });
    child.on("exit", (code) => resolve(code));
  });

  assert.equal(await probe(port), 0);
  assert.deepEqual(paths, ["/api/health"]);
  status = 503;
  assert.notEqual(await probe(port), 0);
  server.close();
  await new Promise((resolve) => server.once("close", resolve));
  assert.notEqual(await probe(port), 0, "nothing listening is a failure, not a hang or a pass");
});

test("the tracked LiveKit config the default points at exists", () => {
  assert.ok(existsSync(path.join(root, "livekit.production.yaml")));
});
