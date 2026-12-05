// Host settings the install needs that only the shim can apply (it restarts
// Docker, which would stop this container): /etc/docker/daemon.json. The shim
// runs `huddlecafe-cli host-config daemon` with /etc/docker mounted read-only at
// /host/etc/docker; this prints the keys that would change, one per line on
// stdout, writes the merged file to <config>/ops/daemon.json.proposed, and leaves
// the shim to show them, ask, back up, install and restart.
import fs from "node:fs";
import path from "node:path";
import { CliError } from "./codes.mjs";

/**
 * Published ports handled by iptables alone (no docker-proxy process per port)
 * and container logs capped (docs/INSTALL.md#prepare-the-server).
 */
export const DAEMON_SETTINGS = {
  "userland-proxy": false,
  "log-driver": "local",
  "log-opts": { "max-size": "20m", "max-file": "5" },
};

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** { config, changed }: the existing daemon.json with our keys set; keys of its own are kept. */
export function mergeDaemonConfig(text) {
  let existing = {};
  if (String(text ?? "").trim()) {
    try {
      existing = JSON.parse(text);
    } catch {
      throw new CliError("HC_HOST_DAEMON_JSON", "/etc/docker/daemon.json is not valid JSON, so it was not changed.");
    }
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      throw new CliError("HC_HOST_DAEMON_JSON", "/etc/docker/daemon.json does not hold a JSON object, so it was not changed.");
    }
  }
  const config = { ...existing };
  const changed = [];
  for (const [key, value] of Object.entries(DAEMON_SETTINGS)) {
    if (!same(existing[key], value)) {
      changed.push(key);
      config[key] = value;
    }
  }
  return { config, changed, existing };
}

/** The hidden `host-config daemon` command. Returns the exit code. */
export function hostConfig(argv, { env = process.env, stdout = process.stdout, out }) {
  if (argv[0] !== "daemon") {
    out.error("HC_USAGE", "host-config takes daemon.");
    return 2;
  }
  const dockerDir = env.HC_HOST_DOCKER_DIR || "/host/etc/docker";
  const configDir = env.HC_CONFIG_DIR || "/etc/huddlecafe";
  let text = "";
  try {
    text = fs.readFileSync(path.join(dockerDir, "daemon.json"), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") {
      out.error("HC_HOST_DAEMON_JSON", `/etc/docker/daemon.json could not be read (${error.code}).`);
      return 3;
    }
  }
  try {
    const { config, changed, existing } = mergeDaemonConfig(text);
    const proposed = path.join(configDir, "ops", "daemon.json.proposed");
    fs.mkdirSync(path.dirname(proposed), { recursive: true, mode: 0o700 });
    if (changed.length === 0) {
      fs.rmSync(proposed, { force: true });
      return 0;
    }
    fs.writeFileSync(proposed, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    for (const key of changed) {
      out.line(`  ${key}: ${key in existing ? JSON.stringify(existing[key]) : "(not set)"} -> ${JSON.stringify(config[key])}`);
      stdout.write(`${key}\n`);
    }
    return 0;
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    out.error(error.code, error.message);
    return error.exit;
  }
}
