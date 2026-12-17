// The parts of `huddlecafe install` that decide without touching anything
// (spec: install): mail provider presets, domain and address checks, the DNS
// classification, and the files an install writes. scripts/cli/install.mjs
// asks, runs and writes; everything here is plain functions, tested alone.
import { randomBytes } from "node:crypto";
import net from "node:net";
import { CliError } from "./codes.mjs";
import { asciiDomain, applyEnvUpdates } from "./env-file.mjs";
import { isReservedAddress } from "../check-production-env.mjs";
import { isAddress } from "../../src/lib/instance.mjs";
import { GITHUB_ORIGIN } from "./test-harness.mjs";

/**
 * Mail providers: what each fills in, what it still asks, and where to look
 * when a send fails. `user` is fixed when the provider fixes it; `userIsPassword`
 * means the token is both (Postmark). Hosts with a region take --smtp-region.
 * Every preset uses port 587 with STARTTLS: some hosting providers block
 * outbound ports 25 and 465 on new servers, and the test email then times out.
 */
export const SMTP_PRESETS = {
  resend: { host: "smtp.resend.com", port: "587", secure: "starttls", user: "resend", password: "API key",
    apiKeys: "https://resend.com/api-keys", dashboardLabel: "Verify a sending domain",
    hint: "The from address must be on a domain you verified in Resend.", dashboard: "https://resend.com/domains" },
  postmark: { host: "smtp.postmarkapp.com", port: "587", secure: "starttls", userIsPassword: true, password: "Server API token",
    dashboardLabel: "Postmark > your server > API Tokens",
    hint: "Use a Server API token; the from address needs a confirmed sender signature or domain.", dashboard: "https://account.postmarkapp.com/servers" },
  sendgrid: { host: "smtp.sendgrid.net", port: "587", secure: "starttls", user: "apikey", password: "API key",
    apiKeys: "https://app.sendgrid.com/settings/api_keys", dashboardLabel: "Verify a sender or domain",
    hint: "The from address must be a verified sender or on an authenticated domain.", dashboard: "https://app.sendgrid.com/settings/sender_auth" },
  mailgun: { host: (region) => (region === "eu" ? "smtp.eu.mailgun.org" : "smtp.mailgun.org"), port: "587", secure: "starttls", password: "SMTP password",
    dashboardLabel: "Mailgun > your domain > Domain settings > SMTP credentials",
    askUser: "Mailgun SMTP login (for example postmaster@mg.example.com)", regions: ["us", "eu"], defaultRegion: "us",
    hint: "Use the domain's SMTP credentials; an EU domain needs --smtp-region eu.", dashboard: "https://app.mailgun.com/mg/sending/domains" },
  ses: { host: (region) => `email-smtp.${region}.amazonaws.com`, port: "587", secure: "starttls", password: "SMTP password",
    dashboardLabel: "Amazon SES > SMTP settings (choose your sending region)",
    askUser: "Amazon SES SMTP user name (not your IAM access key)", needsRegion: true,
    hint: "SMTP credentials are not your IAM access key, the from address must be verified, and new accounts can only send to verified addresses.", dashboard: "https://console.aws.amazon.com/ses/home#/smtp" },
  other: { askHost: true, port: "587", secure: "starttls", password: "SMTP password",
    hint: "Check the host, port and security your provider documents.", dashboard: null },
};

export const SMTP_SECURE_CHOICES = ["tls", "starttls", "none"];

/** The settings a preset fills, and what is left to ask. */
export function presetSettings(name, { region = null } = {}) {
  const preset = SMTP_PRESETS[name];
  if (!preset) throw new CliError("HC_USAGE", `--smtp-preset takes one of ${Object.keys(SMTP_PRESETS).join(", ")}.`);
  if (preset.needsRegion && !region) return { preset, host: null, needsRegion: true };
  if (region !== null && !/^[a-z]{2}(-[a-z]+-\d)?$/.test(region)) throw new CliError("HC_USAGE", "--smtp-region takes a region such as us-east-1 (Amazon SES) or eu (Mailgun).");
  if (preset.regions && region && !preset.regions.includes(region)) throw new CliError("HC_USAGE", `--smtp-region for ${name} is one of ${preset.regions.join(", ")}.`);
  const host = typeof preset.host === "function" ? preset.host(region ?? preset.defaultRegion) : preset.host ?? null;
  return { preset, host, needsRegion: false };
}

/**
 * A domain as typed (a URL, a trailing slash, upper case) as the host name the
 * install uses. IP addresses, wildcards, ports and names without a dot are refused.
 */
export function normalizeDomain(input, flag) {
  let text = String(input ?? "").trim().toLowerCase();
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "").replace(/\.$/, "");
  const refuse = (why) => { throw new CliError("HC_USAGE", `${flag} ${why}`); };
  if (!text) refuse("needs a domain name, such as office.example.com.");
  if (text.includes("*")) refuse("cannot be a wildcard; give the one name people will type.");
  if (/^\[.*\]$/.test(text) || net.isIP(text) || net.isIP(text.replace(/:\d+$/, ""))) refuse("must be a domain name, not an IP address: browsers need a name for its certificate.");
  if (/:\d*$/.test(text)) refuse("takes the name alone, without a port (the install serves 443).");
  const ascii = asciiDomain(text);
  if (!ascii.includes(".") || !/^[a-z0-9.-]+$/.test(ascii) || ascii.split(".").some((label) => !label || label.length > 63 || label.startsWith("-") || label.endsWith("-"))) {
    refuse("is not a domain name such as office.example.com.");
  }
  return ascii;
}

/** The LiveKit host offered as the default: livekit. plus the app host. */
export const suggestLivekit = (appDomain) => `livekit.${appDomain}`;

export function checkDomains(appDomain, livekitDomain) {
  if (appDomain === livekitDomain) throw new CliError("HC_USAGE", "the app and LiveKit need two different names (for example office.example.com and livekit.office.example.com).");
}

/** An admin address the app's sign-in accepts and mail can reach. */
export function checkAdminEmail(input) {
  const address = String(input ?? "").trim().toLowerCase();
  if (!isAddress(address)) throw new CliError("HC_USAGE", "--admin-email takes the email address you sign in with.");
  if (isReservedAddress(address)) throw new CliError("HC_USAGE", "--admin-email is on a reserved domain (.local, .test, .example, example.com …) that no mail reaches.");
  return address;
}

/** A public IPv4 address, or a refusal naming --public-ip. */
export function checkPublicIp(input) {
  const ip = String(input ?? "").trim();
  if (net.isIP(ip) !== 4) throw new CliError("HC_USAGE", "--public-ip takes this server's public IPv4 address.");
  const [a, b] = ip.split(".").map(Number);
  const isPrivate = a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  if (isPrivate) throw new CliError("HC_NO_PUBLIC_IP", `${ip} is not a public address, so browsers outside could not reach this server.`);
  return ip;
}

// Cloudflare's published proxy ranges (https://www.cloudflare.com/ips-v4/).
const CLOUDFLARE_V4 = ["173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
  "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14",
  "172.64.0.0/13", "131.0.72.0/22"];
const toInt = (ip) => ip.split(".").reduce((value, part) => (value << 8) + Number(part), 0) >>> 0;

export function isCloudflare(ip) {
  if (net.isIP(ip) !== 4) return false;
  return CLOUDFLARE_V4.some((range) => {
    const [base, bits] = range.split("/");
    const mask = bits === "0" ? 0 : (~0 << (32 - Number(bits))) >>> 0;
    return (toInt(ip) & mask) === (toInt(base) & mask);
  });
}

/**
 * One host's DNS as the public resolvers answered it, against this server's
 * address: { state, detail }. state is ok, missing, proxy, aaaa-only, wrong or aaaa.
 * `answers` is { a: [...], aaaa: [...] } from each resolver, merged by the caller.
 */
export function classifyRecord({ a = [], aaaa = [] }, publicIp) {
  if (a.length === 0 && aaaa.length === 0) return { state: "missing", detail: "not found yet" };
  if (a.length === 0) return { state: "aaaa-only", detail: `only an AAAA record (${aaaa.join(", ")}); add an A record for ${publicIp}` };
  if (a.some(isCloudflare)) return { state: "proxy", detail: "points at a CDN proxy; turn off the proxy (DNS only) for this record" };
  const wrong = a.filter((ip) => ip !== publicIp);
  if (wrong.length > 0) return { state: "wrong", detail: `points at ${wrong.join(", ")}, not ${publicIp}` };
  // This server's IPv6 is not set up by the install: a browser that prefers
  // IPv6 would try a record that leads nowhere.
  if (aaaa.length > 0) return { state: "aaaa", detail: `also has an AAAA record (${aaaa.join(", ")}); remove it unless IPv6 is set up and tested on this server` };
  return { state: "ok", detail: `resolves to ${publicIp}` };
}

/** Random credentials LiveKit and the app share. */
export function livekitCredentials(bytes = randomBytes) {
  return { key: `API${bytes(9).toString("hex")}`, secret: bytes(36).toString("base64url") };
}

/** The .env.production a new install starts with. */
export function renderEnvFile(answers, now = new Date()) {
  const header = [
    `# Huddle Cafe settings, written by huddlecafe install on ${now.toISOString().slice(0, 10)}.`,
    "# huddlecafe keeps a backup when it changes a line. docs/CONFIGURATION.md lists every setting.",
    "",
  ].join("\n");
  return applyEnvUpdates(header, Object.fromEntries([
    ["APP_DOMAIN", answers.appDomain],
    ["LIVEKIT_DOMAIN", answers.livekitDomain],
    ["INSTANCE_ADMINS", answers.adminEmail],
    ["LIVEKIT_API_KEY", answers.livekit.key],
    ["LIVEKIT_API_SECRET", answers.livekit.secret],
    ["SMTP_HOST", answers.smtp.host],
    ["SMTP_PORT", answers.smtp.port],
    ["SMTP_SECURE", answers.smtp.secure],
    ["SMTP_USER", answers.smtp.user ?? ""],
    ["SMTP_PASSWORD", answers.smtp.password ?? ""],
    ["SMTP_FROM", answers.smtp.from],
  ]));
}

/** <install>/VERSION: what is running, by digest (spec: install directory and state). */
export function renderVersionFile(release) {
  return [
    `tag=${release.tag}`,
    `commit=${release.commit}`,
    ...["app", "cli", "livekit", "caddy", "redis"].map((name) => `${name}_image=${release.images[name]}`),
    // Where this release came from, so update and restore follow it (absent: the public repository).
    ...(release.origin ? [`origin=${release.origin}`] : []),
    "",
  ].join("\n");
}

/**
 * A VERSION text without any assignment to `keys`, however it is written (spaces around the key, repeated lines):
 * found in review, the reader trims keys and takes the last value, so only removing every such line is safe.
 */
export function withoutVersionKeys(text, keys) {
  const lines = String(text).split("\n").filter((line) => !keys.includes(line.split("=")[0].trim()) || !line.includes("="));
  // Trailing empty lines dropped in one pass (found in review: a regular expression here was quadratic).
  while (lines.length && lines.at(-1) === "") lines.pop();
  return `${lines.join("\n")}\n`;
}

/** The keys install sets in /etc/huddlecafe/install.conf (other lines are kept). */
export function installConfUpdates({ installDir, publicIp }, before = "") {
  const updates = { INSTALL_DIR: installDir, COMPOSE_PROJECT: "huddlecafe", BACKUP_DIR: `${installDir}/backups`, BACKUP_AT: "03:30", PUBLIC_IP: publicIp };
  // Found in review: an operator's own BACKUP_AT (a time, or off) is kept; the default fills only its absence.
  if (/^\s*BACKUP_AT\s*=/m.test(before)) delete updates.BACKUP_AT;
  return updates;
}

// An optional registry port (host:port/), then name[:tag]@sha256:<64 hex>.
const DIGEST = /^(?:[a-z0-9.-]+:\d+\/)?[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;

/** The staged release.json, checked: a tag, a commit and every image by digest. */
export function checkRelease(release) {
  const ok = release && /^v\d+\.\d+\.\d+$/.test(release.tag ?? "") && /^[0-9a-f]{40}$/.test(release.commit ?? "")
    && ["app", "cli", "livekit", "caddy", "redis"].every((name) => DIGEST.test(release.images?.[name] ?? ""));
  if (!ok) throw new CliError("HC_NO_RELEASE", "the staged release.json does not name a tag, a commit and every image by digest.");
  if (release.origin !== undefined && !GITHUB_ORIGIN.test(release.origin)) {
    throw new CliError("HC_NO_RELEASE", `the staged release.json names ${JSON.stringify(release.origin)} as its origin, which is not a GitHub repository's address.`);
  }
  return release;
}
