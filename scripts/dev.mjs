import { spawnSync } from "node:child_process";
import { constants, copyFileSync, existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { LEGACY_DATABASE_NAME } from "../src/lib/db/legacy-database.mjs";

export function ensureLocalEnv(directory = process.cwd()) {
  // Preserve every environment file Next.js already knows how to load.
  for (const filename of [".env.development.local", ".env.local", ".env.development", ".env"]) {
    if (existsSync(path.join(directory, filename))) return false;
  }
  try {
    copyFileSync(
      path.join(directory, ".env.example"),
      path.join(directory, ".env.local"),
      constants.COPYFILE_EXCL
    );
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

// Variables a development install needs that an environment file from before
// them lacks, with the line .env.example sets for each.
const ADDED_SETTINGS = ["INSTANCE_ADMINS"];

/**
 * The value an environment file gives `name`, read the way dotenv reads it
 * (an `export ` prefix, spaces around =, a trailing ` # comment`, one pair of
 * quotes), or undefined when the file does not set it.
 */
function dotenvValue(text, name) {
  let found;
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=(.*)$`));
    if (!match) continue;
    let value = match[1].trim();
    const quoted = value.match(/^(["'])(.*)\1/);
    value = quoted ? quoted[2] : value.replace(/\s+#.*$/, "").replace(/^#.*$/, "").trim();
    found = value;
  }
  return found;
}

/**
 * The lines to add to an existing environment file so it matches what
 * .env.example now sets: none when every added setting already has a value.
 * The value is the one Next.js would use: the shell's when it sets the name
 * (even empty), else the first file in Next's order that defines it (even
 * empty). Never edits the file: it is the developer's.
 */
export function missingLocalSettings(directory = process.cwd(), env = process.env) {
  const example = readFileSync(path.join(directory, ".env.example"), "utf8");
  return ADDED_SETTINGS
    .filter((name) => !winningSetting(directory, env, name).value)
    .map((name) => example.match(new RegExp(`^${name}=.*$`, "m"))?.[0] ?? `${name}=`);
}

const ENV_FILES = [".env.development.local", ".env.local", ".env.development", ".env"];

/**
 * Where the value Next.js uses for `name` comes from and what it is: the shell
 * when it sets the name (even empty), else the first file in Next's order that
 * defines it (even empty), else nowhere.
 * @returns {{ source: string | null, value: string | undefined }}
 */
export function winningSetting(directory, env, name) {
  if (env[name] !== undefined) return { source: "your shell", value: env[name] };
  for (const filename of ENV_FILES) {
    const file = path.join(directory, filename);
    if (!existsSync(file)) continue;
    const value = dotenvValue(readFileSync(file, "utf8"), name);
    if (value !== undefined) return { source: filename, value };
  }
  return { source: null, value: undefined };
}

/**
 * Derive the Compose project name from the real directory, the way Compose
 * does by default, but through symlinks. Conductor exposes each worktree
 * under a symlink, and naming the project after the link created a second
 * set of containers (and a Compose warning) for the same checkout.
 */
export function composeProjectName(directory = process.cwd()) {
  const base = path.basename(realpathSync(directory)).toLowerCase()
    .replace(/[^a-z0-9_-]/g, "").replace(/^[^a-z0-9]+/, "");
  return base || "huddlecafe";
}

/** Load the environment Next.js uses, plus the Compose project name. */
export async function loadDevelopmentEnv(directory = process.cwd()) {
  // Docker Compose does not load .env.local by itself. Pass on the same
  // resolved environment that Next.js uses, including shell overrides.
  const { default: nextEnv } = await import("@next/env");
  nextEnv.loadEnvConfig(directory, true);
  process.env.COMPOSE_PROJECT_NAME ||= composeProjectName(directory);
}

/**
 * Delete the development database so the next migrate+seed starts from scratch.
 * Resolves DATABASE_PATH the way Next.js does and removes SQLite's WAL sidecars
 * too, so a stale -wal file can't resurrect old rows into the fresh database.
 * Returns the paths it removed.
 */
export async function resetDevelopmentDatabase(directory = process.cwd()) {
  if (process.env.NODE_ENV && process.env.NODE_ENV !== "development") {
    throw new Error("Database reset requires NODE_ENV=development or unset. Nothing was deleted.");
  }
  await loadDevelopmentEnv(directory);
  const databasePath = path.resolve(directory, process.env.DATABASE_PATH || "./data/huddlecafe.db");
  // An old dropin.db beside it would be adopted by the migrate that follows,
  // bringing back exactly what the reset was meant to remove.
  const legacyPath = path.join(path.dirname(databasePath), LEGACY_DATABASE_NAME);
  const databases = legacyPath === databasePath ? [databasePath] : [databasePath, legacyPath];
  const removed = [];
  for (const file of databases.flatMap((base) => [base, `${base}-wal`, `${base}-shm`])) {
    if (!existsSync(file)) continue;
    rmSync(file);
    removed.push(file);
  }
  return { databasePath, removed };
}

function commandOutput(command, args, help) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 10_000 });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || result.stderr.trim();
    throw new Error(`${help}${detail ? `\n${detail}` : ""}`);
  }
  return result.stdout.trim();
}

function prerequisites() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 18)) {
    throw new Error("Use Node.js 22.18+; Node 24 is recommended (nvm install && nvm use).");
  }
  if (process.env.NODE_ENV && process.env.NODE_ENV !== "development") {
    throw new Error("Development setup requires NODE_ENV=development or unset. No seed data was written.");
  }
  const { packageManager } = JSON.parse(readFileSync("package.json", "utf8"));
  const version = packageManager.split("@")[1];
  const actual = commandOutput("pnpm", ["--version"], `Install pnpm: npm install -g pnpm@${version}`);
  if (actual !== version) {
    throw new Error(`Use pnpm ${version} for this lockfile: npm install -g pnpm@${version}`);
  }
  commandOutput("docker", ["compose", "version"],
    "Install Docker with Compose 2.17 or later: Docker Desktop on macOS; on Linux, Docker Engine and the docker-compose-plugin package.");
  commandOutput("docker", ["info", "--format", "{{.ServerVersion}}"],
    "Cannot access Docker. Start it (Docker Desktop on macOS; sudo systemctl start docker on Linux) and check that your user may use the Docker socket.");
  console.log(`Prerequisites ready: Node ${process.versions.node}, pnpm ${version}, Docker Compose.`);
}

/** Fail before setup instead of after it when another app already holds the port. */
export function checkPort(port) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", (error) => {
      if (error.code !== "EADDRINUSE") return reject(error);
      reject(new Error(`Port ${port} is already in use (see: lsof -nP -iTCP:${port} -sTCP:LISTEN).\n` +
        `Stop that process or pick another port: make dev PORT=${Number(port) + 1}`));
    });
    server.listen(Number(port), () => server.close(() => resolve()));
  });
}

async function main() {
  switch (process.argv[2]) {
    case "prerequisites": prerequisites(); break;
    case "port": await checkPort(process.argv[3] || "3000"); break;
    case "env": {
      console.log(ensureLocalEnv() ? "Created .env.local from .env.example." : "Kept existing environment configuration.");
      for (const line of missingLocalSettings()) {
        const name = line.slice(0, line.indexOf("="));
        const { source } = winningSetting(process.cwd(), process.env, name);
        console.log(source === null
          ? `Your environment files predate ${name}. Add this line to .env.local:\n  ${line}`
          : `${name} is empty in ${source}, which Next.js reads first. Give it a value there, for example:\n  ${line}`);
        if (name === "INSTANCE_ADMINS") console.log("Without it nobody is an instance admin, so a new database lets nobody create a workspace.");
      }
      break;
    }
    case "compose": {
      await loadDevelopmentEnv();
      const args = process.argv.slice(3);
      if (args.length === 0) throw new Error("Provide a Docker Compose command.");
      const result = spawnSync("docker", ["compose", ...args], { stdio: "inherit" });
      if (result.error) throw result.error;
      process.exitCode = result.status ?? 1;
      if (result.status === 0 && args[0] === "up") {
        console.log(`Mailpit: http://localhost:${process.env.MAILPIT_UI_PORT || 18025}`);
      }
      break;
    }
    case "db-reset": {
      const { databasePath, removed } = await resetDevelopmentDatabase();
      const relative = path.relative(process.cwd(), databasePath);
      const shown = relative.startsWith("..") ? databasePath : relative;
      console.log(removed.length > 0
        ? `Deleted ${shown} (${removed.length} file(s)).`
        : `No database at ${shown}; nothing to delete.`);
      break;
    }
    default: throw new Error("Usage: node scripts/dev.mjs prerequisites|env|port <port>|compose <args>|db-reset");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(`Setup failed: ${error.message}`); process.exitCode = 1; });
}
