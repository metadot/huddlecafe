import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadDevelopmentEnv } from "./dev.mjs";

/**
 * Repair the Docker state that `make dev` cannot recover from on its own:
 *
 * 1. Docker Desktop sometimes starts a container with its host ports recorded
 *    but never published, so nothing listens on localhost:11025 or :7880 and
 *    the service check fails with ECONNREFUSED. Recreating the container fixes it.
 * 2. The same checkout reached through another path (a Conductor symlink, for
 *    example) used to get its own Compose project, and its containers then held
 *    the ports this project needs. Those are stopped, like `make down` would.
 * 3. Another checkout of this project (a second worktree) already runs the same
 *    stateless dev service on our ports. That container is shared instead of
 *    being duplicated or treated as a failure, so parallel worktrees set up.
 * 4. Any other container holding one of our ports is reported with the command
 *    that frees it. Nothing outside this checkout is stopped automatically.
 *
 * It then starts the LiveKit and Mailpit containers it still needs and waits
 * until they are up.
 */

export const SERVICES = ["livekit", "mailpit"];

function docker(args, { help, timeout = 60_000, inherit = false } = {}) {
  const result = spawnSync("docker", args, {
    encoding: "utf8", timeout, stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || result.stderr?.trim();
    throw new Error(`${help ?? `docker ${args.slice(0, 2).join(" ")} failed.`}${detail ? `\n${detail}` : ""}`);
  }
  return result.stdout ?? "";
}

function samePath(a, b) {
  const resolve = (p) => { try { return realpathSync(p); } catch { return path.resolve(p); } };
  return resolve(a) === resolve(b);
}

/** Image and host ports Compose uses per service, from `compose config --format json`. */
export function projectServicesOf(config) {
  return new Map(Object.entries(config.services ?? {}).map(([name, service]) => [name, {
    image: service.image,
    ports: new Set((service.ports ?? [])
      .map((port) => (port.published == null ? "" : String(port.published)))
      .filter(Boolean)),
  }]));
}

/**
 * Classify running containers (`docker inspect` output) relative to this checkout.
 * Returns the project services whose published ports were lost, the names of
 * containers started from this directory under another project name, the
 * containers of another checkout that already serve one of our services, and
 * the foreign containers that hold one of our ports.
 */
export function diagnoseContainers(containers, { project, directory, services }) {
  const publishedPorts = new Set([...services.values()].flatMap(({ ports }) => [...ports]));
  const stale = new Set();
  const sameCheckout = [];
  const shared = [];
  const conflicts = [];
  for (const container of containers) {
    if (!container.State?.Running) continue;
    const labels = container.Config?.Labels ?? {};
    const name = (container.Name ?? "").replace(/^\//, "");
    const bindings = container.HostConfig?.PortBindings ?? {};
    const published = container.NetworkSettings?.Ports ?? {};
    if (labels["com.docker.compose.project"] === project) {
      const service = labels["com.docker.compose.service"];
      const lost = Object.entries(bindings)
        .some(([port, hosts]) => hosts?.length > 0 && !(published[port]?.length > 0));
      if (lost && service) stale.add(service);
      continue;
    }
    const held = [...new Set(Object.values(published).flat()
      .map((binding) => binding?.HostPort).filter((port) => port && publishedPorts.has(port)))];
    if (held.length === 0) continue;
    const workingDir = labels["com.docker.compose.project.working_dir"];
    if (workingDir && samePath(workingDir, directory)) {
      sameCheckout.push(name);
      continue;
    }
    // Same service, same image, only our ports for it: another checkout of this
    // project. Its LiveKit and Mailpit serve ours just as well, so share them.
    const service = labels["com.docker.compose.service"];
    const ours = services.get(service);
    if (ours && container.Config?.Image === ours.image && held.every((port) => ours.ports.has(port))) {
      shared.push({ name, service, directory: workingDir });
      continue;
    }
    conflicts.push({ name, ports: held });
  }
  return { stale: [...stale], sameCheckout, shared, conflicts };
}

export async function repairDocker(directory = process.cwd()) {
  await loadDevelopmentEnv(directory);
  const project = process.env.COMPOSE_PROJECT_NAME;
  const config = JSON.parse(docker(["compose", "config", "--format", "json"], {
    help: "Cannot read docker-compose.yml. Start Docker Desktop and check the file.",
  }));
  const ids = docker(["ps", "-q"], { help: "Cannot list containers. Start Docker Desktop." })
    .split("\n").filter(Boolean);
  const containers = ids.length ? JSON.parse(docker(["inspect", ...ids])) : [];
  const { stale, sameCheckout, shared, conflicts } = diagnoseContainers(containers, {
    project, directory, services: projectServicesOf(config),
  });

  if (conflicts.length > 0) {
    const list = conflicts.map(({ name, ports }) => `${name} (port ${ports.join(", ")})`).join(", ");
    throw new Error(`Other containers hold ports this project needs: ${list}.\n`
      + `Stop them (docker stop ${conflicts.map((c) => c.name).join(" ")}) or change SMTP_PORT and MAILPIT_UI_PORT in .env.local.`);
  }
  if (sameCheckout.length > 0) {
    console.log(`Stopping ${sameCheckout.join(", ")}: started from this checkout under another Compose project name.`);
    docker(["stop", ...sameCheckout]);
  }
  for (const { name, service, directory: from } of shared) {
    console.log(`Sharing ${name} for ${service}: another checkout${from ? ` (${from})` : ""} already serves this port.\n`
      + `  Its config, not this checkout's, is live. Run docker stop ${name} first to use yours.`);
  }
  // A shared service already holds the host port, so recreating or starting our
  // own container for it would only fail to bind.
  const sharedServices = new Set(shared.map(({ service }) => service));
  const recreate = stale.filter((service) => !sharedServices.has(service));
  if (recreate.length > 0) {
    console.log(`Docker lost the published ports for ${recreate.join(", ")}. Recreating...`);
    docker(["compose", "up", "-d", "--wait", "--force-recreate", ...recreate], {
      inherit: true, timeout: 180_000, help: "Recreating the containers failed. Check make logs.",
    });
  }
  const start = SERVICES.filter((service) => !sharedServices.has(service));
  if (start.length > 0) {
    docker(["compose", "up", "-d", "--wait", ...start], {
      inherit: true, timeout: 180_000, help: "Starting LiveKit and Mailpit failed. Check make logs.",
    });
  }
  const state = [recreate.length ? "repaired" : "ok", sharedServices.size ? `sharing ${[...sharedServices].join(" and ")}` : ""];
  console.log(`Docker (project ${project}): ${state.filter(Boolean).join(", ")}. `
    + `Mailpit: http://localhost:${process.env.MAILPIT_UI_PORT || 18025}`);
}

/** One line saying whether the maintainer push guard (`make maintainer-guard`) is this checkout's pre-push hook. */
export function pushGuardStatus(directory = process.cwd()) {
  const result = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push"], {
    cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0) return "Push guard: not checked (not a git checkout).";
  const hook = result.stdout.trim();
  let installed;
  try { installed = readFileSync(hook, "utf8"); } catch {
    return "Push guard: not installed. Maintainers who push to the public repository: make maintainer-guard";
  }
  const guard = readFileSync(fileURLToPath(new URL("./pre-push-guard.sh", import.meta.url)), "utf8");
  if (installed === guard) {
    const root = spawnSync("git", ["config", "--get", "huddlecafe.privateRoot"], {
      cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).stdout?.trim();
    if (!root) {
      return `Push guard: installed (${hook}), but git config huddlecafe.privateRoot is not set, so it refuses every push to the public repository. `
        + "Run make maintainer-guard PRIVATE_ROOT=<sha of the private repository's first commit>";
    }
    return `Push guard: installed (${hook}).`;
  }
  if (installed.includes("huddlecafe-pre-push-guard")) return `Push guard: out of date (${hook}). Run make maintainer-guard`;
  return `Push guard: not installed; ${hook} is another pre-push hook. See make maintainer-guard`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv[2] === "push-guard") console.log(pushGuardStatus());
  else repairDocker().catch((error) => { console.error(`Doctor failed: ${error.message}`); process.exitCode = 1; });
}
