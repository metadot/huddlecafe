// Refuse a production configuration that still holds the example's values.
//
// Two modes, one set of rules:
// - Before `docker compose up`, pipe in what Compose itself resolved, so there
//   is no second env-file parser to disagree with it:
//     docker compose --env-file .env.production -f docker-compose.production.yml \
//       config --format json | docker run --rm -i \
//       -v "$PWD:$PWD:ro" "$NODE_IMAGE" node "$PWD/scripts/check-production-env.mjs" \
//       --raw-env "$PWD/.env.production"
//   ($NODE_IMAGE is the pinned Node image the Dockerfile builds on.)
//   Pass --raw-env "$PWD/.env.production" as well (read-only, never printed) so
//   a leftover NEXT_PUBLIC_APP_URL or NEXT_PUBLIC_LIVEKIT_URL line, which Compose
//   no longer reads, is reported: a notice to delete it, or an error when it
//   names another address than the one the app now derives from its domain.
//   Every placeholder and every public URL whose host is not its domain is refused,
//   and so is a LiveKit config (LIVEKIT_CONFIG) that is not a file at the path
//   Compose resolved: Docker would mount an empty directory in its place. The
//   container must see that path, so the command mounts the install directory
//   (and the config's own directory) read-only at the host paths.
// - At container start, scripts/migrate-production.mjs calls startCheck() before
//   it opens the database. The container sees only the app's own variables, so it
//   refuses only example credentials and warns about the rest.
//
// No dependencies beyond this repository: it runs on a stock Node image as well
// as in the app image.
import fs from "node:fs";
import { readSettingsLinkConfig } from "../src/lib/workspace-settings-link.mjs";
import { pathToFileURL } from "node:url";
import { isAddress, parseInstanceAdmins, parseLimit } from "../src/lib/instance.mjs";
import { parseAuthMetadata, readAuthMetadata } from "../src/lib/auth-metadata.mjs";
import { getSmtpConfig, SmtpSettingsError, smtpWarnings } from "../src/lib/email/smtp-settings.mjs";

// Anyone can read these in the public repository, so they are never a secret.
const CREDENTIALS = ["LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "ADMIN_API_TOKEN", "ADMIN_API_READ_TOKEN", "WORKSPACE_SETTINGS_LINK_SECRET", "MEETING_RECORDING_WORKER_SECRET"];
// Each credential's development value from .env.example (the LiveKit pair is also
// in livekit.yaml). tests/production-env.test.mjs reads them from .env.example.
const DEVELOPMENT_VALUES = {
  LIVEKIT_API_KEY: ["devkey"],
  LIVEKIT_API_SECRET: ["secretsecretsecretsecretsecretsecret"],
};
// Joined from LIVEKIT_API_KEY and LIVEKIT_API_SECRET, or built from APP_DOMAIN and
// LIVEKIT_DOMAIN by docker-compose.production.yml; the sources are reported by name.
const DERIVED = new Set(["LIVEKIT_KEYS", "APP_URL", "LIVEKIT_URL"]);
const URL_DOMAINS = [
  ["APP_URL", "APP_DOMAIN"],
  ["LIVEKIT_URL", "LIVEKIT_DOMAIN"],
];
// The build-time names the URLs had before they were read at runtime, and the
// scheme each now gets in front of its domain.
const LEGACY_URLS = [
  ["NEXT_PUBLIC_APP_URL", "APP_DOMAIN", "https"],
  ["NEXT_PUBLIC_LIVEKIT_URL", "LIVEKIT_DOMAIN", "wss"],
];

const FIXES = {
  MEETING_RECORDING_WORKER_SECRET: "a dedicated value from openssl rand -hex 32",
  MEETING_RECORDING_WORKSPACE_ID: "the ID of the workspace to enable recording in",
  LIVEKIT_API_KEY: 'echo "API$(openssl rand -hex 6)"',
  LIVEKIT_API_SECRET: "openssl rand -hex 32",
  ADMIN_API_TOKEN: "openssl rand -hex 32",
  ADMIN_API_READ_TOKEN: "a distinct value from openssl rand -hex 32",
  WORKSPACE_SETTINGS_LINK_SECRET: "openssl rand -hex 32",
  APP_DOMAIN: "the DNS name people open, e.g. office.yourcompany.com",
  LIVEKIT_DOMAIN: "the DNS name for calls, e.g. livekit.yourcompany.com",
  LIVEKIT_IMAGE: "a pinned tag, e.g. livekit/livekit-server:v1.13.11",
  SMTP_HOST: "your mail provider's SMTP host",
  SMTP_USER: "your mail provider's SMTP user name",
  SMTP_PASSWORD: "your mail provider's SMTP password or API key",
  SMTP_FROM: "a sender on a domain your mail provider has verified",
  VAPID_SUBJECT: "mailto: an address that reaches whoever runs the server, or leave it empty",
  INSTANCE_ADMINS: "the sign-in addresses of the people who run this install, comma-separated",
};
const fixFor = (name) => FIXES[name] ?? "the real value for your server";

/** A value as the operator meant it: surrounding space, CR and one pair of quotes removed. */
function clean(value) {
  let text = String(value ?? "").trim();
  const quoted = text.match(/^(["'])([\s\S]*)\1$/);
  if (quoted) text = quoted[2].trim();
  return text;
}

const normalHost = (host) => host.toLowerCase().replace(/\.$/, "");

/** The hosts a value names: a URL's host, an address's domain, or a bare host name. */
function hostsIn(value) {
  const hosts = [];
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      hosts.push(new URL(value).hostname);
    } catch {
      // Not a URL after all; the other forms below may still apply.
    }
  }
  for (const match of value.matchAll(/@([a-z0-9.-]+)/gi)) hosts.push(match[1]);
  if (/^[a-z0-9.-]+(:\d+)?$/i.test(value)) hosts.push(value.replace(/:\d+$/, ""));
  return hosts.map(normalHost);
}

const isExampleHost = (host) =>
  ["example.com", "example.net"].some((domain) => host === domain || host.endsWith(`.${domain}`));

function isPlaceholder(name, raw) {
  if (["TERMS_URL", "PRIVACY_URL", "ABUSE_CONTACT"].includes(name)) return false;
  if (name === "GATE_PASSWORD") return false; // retired; reported as a notice only
  const value = clean(raw);
  if (!value) return false;
  if (value.startsWith("replace-with-") || value.includes("CHANGE_ME")) return true;
  if (DEVELOPMENT_VALUES[name]?.includes(value)) return true;
  return hostsIn(value).some(isExampleHost);
}

/** The host of a URL or a bare domain, or null when there is none to compare. */
function hostOf(raw) {
  const value = clean(raw);
  if (!value) return null;
  if (value.includes("://")) {
    try {
      return normalHost(new URL(value).hostname) || null;
    } catch {
      return null;
    }
  }
  return normalHost(value.replace(/:\d+$/, "").replace(/\/+$/, ""));
}

export class UnreadableConfigError extends Error {}

function entries(environment) {
  if (Array.isArray(environment)) {
    return environment.map((line) => {
      const at = String(line).indexOf("=");
      return at === -1 ? [String(line), ""] : [line.slice(0, at), line.slice(at + 1)];
    });
  }
  return Object.entries(environment ?? {});
}

// Where the livekit service reads the file LIVEKIT_CONFIG names.
const LIVEKIT_CONFIG_TARGET = "/etc/livekit.yaml";

/** The host path Compose resolved for the LiveKit config, or null when there is no such mount. */
function livekitConfigSource(livekit) {
  for (const volume of livekit?.volumes ?? []) {
    if (typeof volume === "string") {
      const [source, target] = volume.split(":");
      if (target === LIVEKIT_CONFIG_TARGET) return source;
    } else if (volume?.target === LIVEKIT_CONFIG_TARGET && (volume.type ?? "bind") === "bind") {
      return volume.source ?? null;
    }
  }
  return null;
}

/** Why a bind source is not a usable file ("does not exist", "is a directory", ...), or null. */
function notAFile(source) {
  let stats;
  try {
    stats = fs.statSync(source);
  } catch {
    return "does not exist";
  }
  if (stats.isFile()) return null;
  return stats.isDirectory() ? "is a directory" : "is not a regular file";
}

/**
 * Check the JSON of `docker compose config --format json`. Returns the
 * variables that still hold placeholders, the URLs whose host is not their
 * domain, and the mounted files that are not files on this machine; throws
 * UnreadableConfigError when the input has no services.
 */
/**
 * Whether a SOURCE_CODE_URL value is usable: empty (the app links upstream), or
 * an http(s) address without credentials, a query string or a fragment, which the
 * sign-in pages show to anyone. lib/source-code.ts applies the same rule.
 */
export function isSourceCodeUrl(value) {
  const trimmed = String(value).trim();
  if (trimmed === "") return true;
  let url;
  try { url = new URL(trimmed); } catch { return false; }
  // No user:token@, no query string (?private_token=, a signed URL), and no
  // fragment (#access_token=, a bare token, a JWT): any of them could hold a
  // credential, and a source address needs none of them.
  return (url.protocol === "https:" || url.protocol === "http:") &&
    !url.username && !url.password && !url.search && !url.hash;
}

// Domains reserved for testing and local use (RFC 2606, RFC 6762): no mail
// reaches them, so an admin listed there could never sign in. The development
// seed's admin is one.
const RESERVED_TLDS = ["local", "test", "invalid", "localhost", "example"];
const RESERVED_DOMAINS = ["example.com", "example.net", "example.org"];
export const isReservedAddress = (address) => {
  const domain = address.slice(address.lastIndexOf("@") + 1);
  return RESERVED_TLDS.includes(domain.slice(domain.lastIndexOf(".") + 1)) ||
    RESERVED_DOMAINS.some((reserved) => domain === reserved || domain.endsWith(`.${reserved}`));
};

// Limits, each with what leaving it unset or empty means; anything else must
// be a whole number above zero.
const LIMITS = {
  MAX_WORKSPACES_PER_ACCOUNT: "no limit",
  MAX_CONCURRENT_PARTICIPANTS: "no limit",
  WORKSPACE_UPLOAD_QUOTA_MB: "no quota",
  SIGNUP_DAILY_LIMIT: "no limit",
  REFUSAL_EMAIL_HOURLY_CAP: "the default of 100",
  EMAIL_HOURLY_BUDGET: "the default of 500",
};

/**
 * What is wrong with the settings that say who runs the install and how far
 * it lets accounts go, as `{ name, code, problem }`, or [] when nothing is.
 * INSTANCE_ADMINS must name at least one address: without it nobody can set
 * who may sign up. `values` maps a name to its value, or undefined when unset.
 */
/**
 * SMTP settings the sender refuses (src/lib/email/smtp-settings.mjs), so all
 * mail would stop. The deploy refuses them; the container start only warns, so
 * an update that skips the deploy check loses mail, not the whole app.
 */
// Read by the sender's own reader, on the values exactly as the app receives
// them (no quote stripping), so the check and the sender cannot disagree.
const SMTP_PROBLEMS = {
  SMTP_PORT: { name: "SMTP_PORT", problem: "is not a port number" },
  SMTP_SECURE: { name: "SMTP_SECURE", problem: "must be tls, starttls or none (or the older true or false, in lower case)" },
  SMTP_AUTH: { name: "SMTP_PASSWORD", problem: "must be set together with SMTP_USER (one without the other fails every send)" },
};
export function smtpProblems(values) {
  const env = Object.fromEntries(["SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASSWORD"].map((name) => [name, typeof values[name] === "string" ? values[name] : undefined]));
  try {
    getSmtpConfig({ ...env, SMTP_PORT: env.SMTP_PORT ?? "587" });
    return [];
  } catch (error) {
    if (!(error instanceof SmtpSettingsError) || !SMTP_PROBLEMS[error.code]) throw error;
    return [{ ...SMTP_PROBLEMS[error.code], code: `PROD_ENV_${error.code}` }];
  }
}

export function configProblems(values) {
  const problems = [];
  const admins = parseInstanceAdmins(values.INSTANCE_ADMINS);
  if (admins.length === 0) {
    problems.push({ name: "INSTANCE_ADMINS", code: "PROD_ENV_INSTANCE_ADMINS", problem: "names nobody, so nobody could run this install" });
  } else if (!admins.every(isAddress)) {
    problems.push({ name: "INSTANCE_ADMINS", code: "PROD_ENV_INSTANCE_ADMINS", problem: "holds something that is not an email address sign-in accepts" });
  } else if (admins.some(isReservedAddress)) {
    problems.push({ name: "INSTANCE_ADMINS", code: "PROD_ENV_INSTANCE_ADMINS", problem: "names an address on a reserved domain (.local, .test, .invalid, .localhost, .example, example.com/.net/.org), which no mail reaches" });
  }
  for (const [name, whenEmpty] of Object.entries(LIMITS)) {
    if (Number.isNaN(parseLimit(values[name]))) {
      problems.push({ name, code: "PROD_ENV_LIMIT", problem: `is not a whole number above zero (leave it empty for ${whenEmpty})` });
    }
  }
  const recordingSecret = values.MEETING_RECORDING_WORKER_SECRET;
  if (clean(values.MEETING_RECORDING_WORKSPACE_ID) && !/^[!-~]{32,}$/.test(recordingSecret ?? "")) {
    problems.push({ name: "MEETING_RECORDING_WORKER_SECRET", code: "PROD_ENV_RECORDING_SECRET", problem: "must contain at least 32 printable ASCII characters without spaces when recording is enabled" });
  }
  if (recordingSecret && CREDENTIALS.some((name) => name !== "MEETING_RECORDING_WORKER_SECRET" && values[name] === recordingSecret)) {
    problems.push({ name: "MEETING_RECORDING_WORKER_SECRET", code: "PROD_ENV_RECORDING_SECRET", problem: "must be a separate credential" });
  }
  for (const name of ["ADMIN_API_TOKEN", "ADMIN_API_READ_TOKEN"]) {
    if (values[name] && [...values[name]].length < 32) problems.push({ name, code: `PROD_ENV_${name}`, problem: "must contain at least 32 characters" });
  }
  if (values.ADMIN_API_TOKEN && values.ADMIN_API_TOKEN === values.ADMIN_API_READ_TOKEN) problems.push({ name: "ADMIN_API_READ_TOKEN", code: "PROD_ENV_ADMIN_API_TOKEN_CONFLICT", problem: "must differ from the full token" });
  try { readSettingsLinkConfig(values); } catch (error) {
    problems.push({ name: error.code === "WORKSPACE_SETTINGS_LINK_SECRET" ? "WORKSPACE_SETTINGS_LINK_SECRET" : "WORKSPACE_SETTINGS_LINK_URL", code: `PROD_ENV_${error.code}`, problem: "does not satisfy the external settings configuration contract" });
  }
  return problems;
}

const problemLine = ({ name, code, problem }, outcome) => `error[${code}]: ${name} ${problem}. ${outcome}`;

const GATE_PASSWORD_NOTICE = "notice[GATE_PASSWORD_IGNORED]: the site gate was removed; access is set in Instance settings (/admin). Fix: delete GATE_PASSWORD from .env.production.";

const SOURCE_URL_ERROR = "error[PROD_ENV_SOURCE_URL]: SOURCE_CODE_URL is not an http(s) address without credentials, a query string or a fragment";

export function checkComposeConfig(config) {
  const services = config?.services;
  if (!services || typeof services !== "object" || Object.keys(services).length === 0) {
    throw new UnreadableConfigError("the input has no services");
  }

  const values = new Map();
  const add = (name, value) => {
    if (value === null || value === undefined) return;
    if (!values.has(name)) values.set(name, []);
    values.get(name).push(String(value));
  };
  for (const [service, definition] of Object.entries(services)) {
    for (const [name, value] of entries(definition?.environment)) add(name, value);
    for (const [name, value] of entries(definition?.build?.args)) add(name, value);
    // Compose resolves LIVEKIT_IMAGE into the service's image, so the name is gone.
    if (definition?.image) add(service === "livekit" ? "LIVEKIT_IMAGE" : `services.${service}.image`, definition.image);
  }

  const placeholders = [];
  for (const [name, list] of values) {
    if (DERIVED.has(name)) continue;
    if (list.some((value) => isPlaceholder(name, value))) placeholders.push(name);
  }

  // The domain variables reach only the caddy service, and the URLs only the
  // app; a variable that is not there is Compose's to require, not ours.
  // A domain is a host name alone: a scheme or path in it would give the app
  // https://https://... as its address, and a port is never published (Caddy
  // serves 80 and 443 only).
  const badDomains = URL_DOMAINS.map(([, domainName]) => domainName)
    .filter((name) => (values.get(name) ?? []).some((value) => /:\/\/|\/|:\d+$/.test(clean(value))));
  const mismatches = [];
  for (const [urlName, domainName] of URL_DOMAINS) {
    const url = values.get(urlName)?.[0];
    const domain = values.get(domainName)?.[0];
    if (url === undefined || domain === undefined || badDomains.includes(domainName)) continue;
    const urlHost = hostOf(url);
    const domainHost = hostOf(domain);
    if (urlHost !== domainHost) mismatches.push({ urlName, domainName, urlHost, domainHost });
  }

  const missingFiles = [];
  const livekitConfig = livekitConfigSource(services.livekit);
  if (livekitConfig !== null && notAFile(livekitConfig)) missingFiles.push({ name: "LIVEKIT_CONFIG", path: livekitConfig });

  // The "Source code" link (AGPL section 13): set means it must be a web
  // address, or the app would quietly link to the upstream repository instead.
  const invalidUrls = (values.get("SOURCE_CODE_URL") ?? []).some((value) => !isSourceCodeUrl(value)) ? ["SOURCE_CODE_URL"] : [];

  // Checked on the app service, the only one that reads them.
  const app = Object.fromEntries(entries(services.app?.environment));
  const invalid = services.app ? [...configProblems(app), ...smtpProblems(app)].filter(({ name }) => !placeholders.includes(name)) : [];
  // Only an update sets it, for the copy it checks; a deploy that carries it on
  // would run production without the call-access sweep.
  if (String(app.HUDDLECAFE_CANDIDATE ?? "").trim() === "1") {
    invalid.push({ name: "HUDDLECAFE_CANDIDATE", code: "PROD_ENV_CANDIDATE", problem: "is set to 1, which only an update sets for the copy it checks; it turns off the call-access sweep. Delete it from .env.production" });
  }
  for (const name of badDomains) {
    invalid.push({ name, code: "PROD_ENV_DOMAIN", problem: "holds a scheme, a path or a port; it must be the host name alone (Caddy serves it on 80 and 443 only)" });
  }

  for (const port of services.app?.ports ?? []) {
    // Compose's resolved JSON uses objects; refuse ambiguous short-form input.
    if (typeof port !== "object" || !["127.0.0.1", "::1"].includes(port.host_ip)) invalid.push({ name: "services.app.ports", code: "PROD_ENV_ADMIN_API_BIND_ADDRESS", problem: "must publish only on 127.0.0.1 or ::1; keep the operator API private" });
  }
  return { placeholders, mismatches, missingFiles, invalidUrls, invalid,
    notices: [...(clean(app.GATE_PASSWORD) ? [GATE_PASSWORD_NOTICE] : []), ...smtpWarnings(Object.fromEntries(["SMTP_PORT", "SMTP_SECURE", "SMTP_USER"].map((name) => [name, String(app[name] ?? "").trim()]))).map(({ code, message }) => `warning[${code}]: ${message}`), ...parseAuthMetadata(app).warnings.map((warning) => JSON.stringify({ service: "auth_metadata", ...warning }))] };
}

/**
 * One value with Compose's references resolved: `$$`, `$NAME`, `${NAME}` and
 * `${NAME:-x}`, `${NAME-x}`, `${NAME:+x}`, `${NAME+x}`, `${NAME:?x}`,
 * `${NAME?x}`, with references nested in x. `lookup(name)` gives a value or
 * undefined. Null when a reference cannot be resolved (unset, required or
 * malformed): the caller then compares nothing rather than guessing.
 */
function interpolate(value, lookup) {
  let out = "";
  for (let i = 0; i < value.length;) {
    if (value[i] !== "$") { out += value[i++]; continue; }
    if (value[i + 1] === "$") { out += "$"; i += 2; continue; }
    if (value[i + 1] === "{") {
      let depth = 1;
      let end = i + 2;
      for (; end < value.length && depth > 0; end++) {
        if (value[end] === "{") depth++;
        else if (value[end] === "}") depth--;
      }
      if (depth > 0) return null;
      const reference = value.slice(i + 2, end - 1).match(/^([A-Za-z_][A-Za-z0-9_]*)(?:(:?)([-+?])([\s\S]*))?$/);
      if (!reference) return null;
      const [, name, colon, operator, operand = ""] = reference;
      const set = lookup(name);
      if (set === null) return null;
      const present = colon ? set !== undefined && set !== "" : set !== undefined;
      let piece;
      if (operator === "-") piece = present ? set : interpolate(operand, lookup);
      else if (operator === "+") piece = present ? interpolate(operand, lookup) : "";
      else piece = present ? set : undefined;
      if (piece === undefined || piece === null) return null;
      out += piece;
      i = end;
      continue;
    }
    const bare = value.slice(i + 1).match(/^[A-Za-z_][A-Za-z0-9_]*/);
    if (!bare) { out += "$"; i++; continue; }
    const set = lookup(bare[0]);
    if (set === undefined || set === null) return null;
    out += set;
    i += 1 + bare[0].length;
  }
  return out;
}

/**
 * KEY=VALUE pairs of an env file as Compose reads them: comments skipped,
 * quotes and an unquoted trailing comment removed, and references resolved
 * against earlier lines, then `outside` (what Compose resolved). A
 * single-quoted value is literal. A value whose references cannot be resolved
 * is null.
 */
export function parseEnvFile(text, outside = {}) {
  const values = {};
  // What Compose resolved (the shell environment included) wins, as in Compose;
  // a line no earlier line or outside value resolves is null, and so is any
  // reference to it.
  const lookup = (name) => (Object.hasOwn(outside, name) && outside[name] !== undefined ? outside[name] : Object.hasOwn(values, name) ? values[name] : undefined);
  for (const line of String(text).split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (!match) continue;
    const raw = match[2].trim();
    // Up to the first quote that is not escaped, as Compose reads it. Inside
    // double quotes Compose unescapes \\, \", \$ and the control escapes and keeps
    // any other backslash; \$ becomes $$ so interpolate leaves it literal.
    const quoted = raw.match(/^"((?:[^"\\]|\\.)*)"/) ?? raw.match(/^'((?:[^'\\]|\\.)*)'/);
    const quote = quoted ? raw[0] : null;
    const ESCAPES = { "\\": "\\", '"': '"', $: "$$", a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
    const inner = quote === '"'
      ? quoted[1].replace(/\\(.)/g, (whole, c) => ESCAPES[c] ?? whole)
      : quote === "'" ? quoted[1].replace(/\\'/g, "'") : null;
    const written = clean(quoted ? inner : raw.replace(/\s+#.*$/, ""));
    values[match[1]] = quote === "'" ? written : interpolate(written, lookup);
  }
  return values;
}

/** scheme://host[:port] of a URL, the port only when it is not the scheme's default. */
function originOf(value) {
  try {
    const url = new URL(value);
    return `${url.protocol}//${normalHost(url.hostname)}${url.port ? `:${url.port}` : ""}`;
  } catch {
    return null;
  }
}

/**
 * Old build-time URL lines still in .env.production. Compose no longer reads
 * them, so each is a notice to delete it. One that named another address (a
 * different host, scheme or port) is an error, because the app now uses
 * https://APP_DOMAIN and wss://LIVEKIT_DOMAIN on the default port instead.
 * References such as ${APP_DOMAIN} are resolved first, as Compose did.
 * `domains` maps APP_DOMAIN and LIVEKIT_DOMAIN to what Compose resolved.
 */
export function checkLegacyUrls(envText, domains) {
  const file = parseEnvFile(envText, domains);
  const notices = [];
  const mismatches = [];
  for (const [name, domainName, scheme] of LEGACY_URLS) {
    if (file[name] === "" || file[name] === undefined) continue;
    const deleteLine = `Fix: delete the ${name} line.`;
    const value = file[name];
    const domain = clean(domains[domainName] ?? "");
    const domainHost = hostOf(domain);
    // The domain's own origin. A domain written as a URL or with a port is already
    // a PROD_ENV_DOMAIN error, so it is not compared (one report, not two).
    const expected = domainHost === null || domain.includes("://") || /:\d+$/.test(domain) ? null : originOf(`${scheme}://${domain}`);
    if (value === null || expected === null) {
      notices.push(`notice[PUBLIC_URL_IGNORED]: ${name} in .env.production is no longer read and could not be compared with ${domainName}; the address is now ${scheme}:// followed by ${domainName}. ${deleteLine}`);
      continue;
    }
    // The LiveKit client turns http(s):// into ws(s)://, so those name the same address.
    const origin = scheme === "wss" ? originOf(value)?.replace(/^http(s?):/, "ws$1:") ?? null : originOf(value);
    if (origin === expected) {
      notices.push(`notice[PUBLIC_URL_IGNORED]: ${name} in .env.production is no longer read; the address is now ${scheme}:// followed by ${domainName}. ${deleteLine}`);
    } else {
      mismatches.push({ name, domainName, origin, urlHost: hostOf(value), domainHost, expected });
    }
  }
  return { notices, mismatches };
}

function legacyReport(mismatches) {
  return mismatches.flatMap(({ name, domainName, origin, urlHost, domainHost, expected }) => [
    `error[PROD_ENV_LEGACY_URL]: ${name} in .env.production points at ${origin ?? "no address"} but the app now uses ${expected} ` +
      `(from ${domainName}). Nothing was built or started; the running version is unchanged.`,
    urlHost && urlHost !== domainHost
      ? `Fix: if people open ${urlHost}, set ${domainName}=${urlHost}; then delete the ${name} line.`
      : `Fix: make ${expected} reach this install (Caddy serves it on the default port), then delete the ${name} line.`,
  ]);
}

/**
 * Check the environment the app container received. Example credentials are
 * refused; any other example value is only a warning, and a variable the
 * container does not receive is not checked at all.
 */
export function checkStartEnv(env) {
  const refused = [];
  const warned = [];
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string" || !isPlaceholder(name, value)) continue;
    (CREDENTIALS.includes(name) ? refused : warned).push(name);
  }
  return { refused, warned };
}

function fixLines(names) {
  const width = Math.max(...names.map((name) => name.length));
  return names.map((name) => `  ${name.padEnd(width)}  ${fixFor(name)}`);
}

const listed = (names) => names.join(", ");

function composeReport({ placeholders, mismatches, missingFiles, invalidUrls = [], invalid = [] }) {
  const leftBehind = "Nothing was built or started; the running version is unchanged.";
  const lines = [];
  if (placeholders.length > 0) {
    lines.push(
      `error[PROD_ENV_PLACEHOLDER]: ${listed(placeholders)} still ${placeholders.length === 1 ? "holds an example value" : "hold example values"}. ${leftBehind}`,
      "Fix: set each one in .env.production, then run the check again:",
      ...fixLines(placeholders)
    );
  }
  if (mismatches.length > 0) {
    const described = mismatches.map(
      ({ urlName, domainName, urlHost, domainHost }) =>
        `${urlName} points at ${urlHost ?? "no host"} but ${domainName} is ${domainHost ?? "empty"}`
    );
    lines.push(
      `error[PROD_ENV_MISMATCH]: ${described.join("; ")}. ${leftBehind}`,
      `Fix: docker-compose.production.yml derives ${listed(mismatches.map(({ urlName }) => urlName))} from the domain; ` +
        "remove whatever sets it instead (an override file or an edited Compose file)."
    );
  }
  for (const name of invalidUrls) {
    lines.push(
      `${SOURCE_URL_ERROR}, so the app's "Source code" link would point at the upstream repository instead of your ` +
        `copy's source, or show a credential on the sign-in pages. ${leftBehind}`,
      `Fix: set ${name} in .env.production to the web address of the exact version you run ` +
        "(for example your fork's tag page), or remove it for an unmodified copy."
    );
  }
  for (const found of invalid) {
    lines.push(problemLine(found, leftBehind), `Fix: set ${found.name} in .env.production to ${fixFor(found.name)}, then run the check again.`);
  }
  for (const { name, path } of missingFiles) {
    lines.push(
      `error[PROD_ENV_MISSING_FILE]: ${name} names ${path}, which ${notAFile(path)}, so LiveKit would get an empty directory ` +
        `instead of its config and restart forever. ${leftBehind}`,
      `Fix: copy livekit.production.yaml to ${path} (remove the directory first if Docker left one there), ` +
        `or point ${name} in .env.production at an existing file, then run the check again.`
    );
  }
  return lines;
}

/**
 * The container's start check. Writes its messages to stderr and returns
 * false when the app must not start.
 */
export function startCheck(env = process.env, write = (line) => console.error(line)) {
  readAuthMetadata(env, write);
  if (clean(env.GATE_PASSWORD)) write(GATE_PASSWORD_NOTICE);
  const { refused, warned } = checkStartEnv(env);
  if (env.SOURCE_CODE_URL !== undefined && !isSourceCodeUrl(env.SOURCE_CODE_URL)) {
    write(`${SOURCE_URL_ERROR}. The database was not opened and the app did not start.`);
    write("Fix: set SOURCE_CODE_URL in .env.production to the web address of the exact version you run, or remove it, then recreate the app container.");
    return false;
  }
  // Without them every link and call would point at localhost. Compose derives
  // both from the domains, so this only fires when the app runs another way.
  const missingUrls = ["APP_URL", "LIVEKIT_URL"].filter((name) => !clean(env[name]));
  if (missingUrls.length > 0) {
    write(`error[PROD_ENV_PUBLIC_URL]: ${listed(missingUrls)} ${missingUrls.length === 1 ? "is" : "are"} not set, so links and calls would point at localhost. The database was not opened and the app did not start.`);
    write("Fix: start the app with docker-compose.production.yml, which derives them from APP_DOMAIN and LIVEKIT_DOMAIN in .env.production.");
  }
  // An example address in INSTANCE_ADMINS is no admin at all, so it stops the start.
  const problems = configProblems(env);
  for (const { name, code, problem } of smtpProblems(env)) {
    write(`warning[${code}]: ${name} ${problem}. The app starts, but it cannot send mail (sign-in links included) until it is fixed: set ${name} in .env.production, then recreate the app container.`);
  }
  if (warned.includes("INSTANCE_ADMINS")) {
    warned.splice(warned.indexOf("INSTANCE_ADMINS"), 1);
    if (!problems.some(({ name }) => name === "INSTANCE_ADMINS")) {
      problems.push({ name: "INSTANCE_ADMINS", code: "PROD_ENV_INSTANCE_ADMINS", problem: "still holds the example's address" });
    }
  }
  for (const found of problems) write(problemLine(found, "The database was not opened and the app did not start."));
  if (problems.length > 0) {
    write(`Fix: set ${problems.map(({ name }) => name).join(" and ")} in .env.production, then recreate the app container.`);
  }
  if (warned.length > 0) {
    const one = warned.length === 1;
    write(
      `warning[PROD_ENV_PLACEHOLDER]: ${listed(warned)} still ${one ? "holds an example value" : "hold example values"}; ` +
        `the app starts, but what ${one ? "it configures" : "they configure"} will not work until ${one ? "it is" : "they are"} set.`
    );
  }
  if (refused.length === 0) return problems.length === 0 && missingUrls.length === 0;
  write(
    `error[PROD_ENV_PLACEHOLDER]: ${listed(refused)} still ${refused.length === 1 ? "holds an example credential" : "hold example credentials"}, ` +
      "which anyone can read in the public repository. The database was not opened and the app did not start."
  );
  write("Fix: set each one in .env.production, then recreate the app container (docker compose ... up -d --wait):");
  for (const line of fixLines(refused)) write(line);
  return false;
}

function main() {
  // Not --env-file: Node takes that flag for itself, wherever it appears.
  const envFileAt = process.argv.indexOf("--raw-env");
  const envFile = envFileAt === -1 ? null : process.argv[envFileAt + 1];
  if (envFileAt !== -1 && !envFile) {
    console.error("error[PROD_ENV_USAGE]: --raw-env needs the path of the install's .env.production. Nothing was checked.");
    process.exitCode = 1;
    return;
  }
  const input = fs.readFileSync(0, "utf8");
  let result;
  try {
    result = checkComposeConfig(JSON.parse(input));
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof UnreadableConfigError)) throw error;
    console.error(
      "error[PROD_ENV_UNREADABLE]: the input is not a Compose configuration, so nothing was checked. " +
        "Nothing was built or started; the running version is unchanged."
    );
    console.error(
      "Fix: pipe in what Compose resolved, and read its own error first if it printed one: " +
        "docker compose --env-file .env.production -f docker-compose.production.yml config --format json | node scripts/check-production-env.mjs"
    );
    process.exitCode = 1;
    return;
  }
  let legacy = { notices: [], mismatches: [] };
  if (envFile) {
    let text = null;
    try {
      text = fs.readFileSync(envFile, "utf8");
    } catch {
      // A path that names nothing at all is a mistake in the command. Any other
      // failure (a permission, a loop) is only unreadable, below.
      let exists = true;
      try { fs.lstatSync(envFile); } catch (error) { exists = !["ENOENT", "ENOTDIR"].includes(error?.code); }
      if (!exists) {
        console.error(`error[PROD_ENV_UNREADABLE]: ${envFile} does not exist, so nothing was checked. Nothing was built or started; the running version is unchanged.`);
        console.error("Fix: pass the path of the install's .env.production to --raw-env.");
        process.exitCode = 1;
        return;
      }
      // A symlink to a file outside the directories the check can see reads
      // as missing here, while Compose on the host reads it fine. The leftover
      // lines are advice, so a file the check cannot read skips only them.
      console.error(`warning[PROD_ENV_RAW_ENV_UNREADABLE]: ${envFile} could not be read here, so leftover NEXT_PUBLIC_APP_URL and NEXT_PUBLIC_LIVEKIT_URL lines were not checked; everything else was. ` +
        "Fix: delete any such line from .env.production by hand; the app now uses https:// plus APP_DOMAIN and wss:// plus LIVEKIT_DOMAIN.");
    }
    if (text !== null) {
      const caddy = Object.fromEntries(entries(JSON.parse(input).services?.caddy?.environment));
      legacy = checkLegacyUrls(text, caddy);
    }
  }
  for (const notice of [...result.notices, ...legacy.notices]) console.error(notice);
  const lines = [...composeReport(result), ...legacyReport(legacy.mismatches)];
  if (lines.length > 0) {
    for (const line of lines) console.error(line);
    process.exitCode = 1;
    return;
  }
  console.log("Production environment check passed.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main();
}
