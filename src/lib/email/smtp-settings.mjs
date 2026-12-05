// SMTP settings read from the environment. Shared by the app's mail sender
// (src/lib/email/smtp.mjs), the mail test (scripts/mail-test.mjs) and the
// production environment check (scripts/check-production-env.mjs), so it has
// no dependencies: the check runs where the app's packages may not be.

/**
 * SMTP_SECURE, the connection's security:
 * - `tls`: TLS from the first byte (port 465);
 * - `starttls`: the connection must upgrade with STARTTLS, or nothing is sent;
 * - `none`: no TLS at all (a relay on a private network only);
 * - `true` and `false`, the older spellings, exactly as written: `true` is `tls`;
 *   `false` upgrades with STARTTLS when the server offers it and sends in the
 *   clear when it does not. Another casing (`TRUE`, `False`) is refused: the old
 *   reader took it as unset, so its meaning depended on the port.
 * Unset, port 465 means `tls` and any other port behaves as `false`.
 * Certificates are always verified; there is no setting that turns that off.
 */
export const SMTP_SECURE_VALUES = ["tls", "starttls", "none", "true", "false"];

export class SmtpSettingsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** "tls", "starttls", "none" or "opportunistic"; null for a value SMTP_SECURE does not take. */
export function smtpSecureMode(value, port) {
  const written = String(value ?? "").trim();
  if (written === "") return port === 465 ? "tls" : "opportunistic";
  if (written === "true") return "tls";
  if (written === "false") return "opportunistic";
  const mode = written.toLowerCase();
  if (mode === "tls" || mode === "starttls" || mode === "none") return mode;
  return null;
}

/**
 * Warnings for settings that are accepted but probably wrong: each is
 * { code, message }. The port and mode disagree (465 expects TLS from the first
 * byte, other ports a plain greeting), or a password may cross in the clear.
 */
export function smtpWarnings(env) {
  const port = smtpPort(env);
  if (Number.isNaN(port)) return [];
  const mode = smtpSecureMode(env.SMTP_SECURE, port);
  const warnings = [];
  if (mode === "none") {
    warnings.push({ code: "SMTP_NO_TLS", message: "SMTP_SECURE=none sends mail, sign-in links and the relay password without encryption; use it only for a relay on a private network." });
  } else if (mode === "opportunistic") {
    warnings.push({ code: "SMTP_TLS_OPTIONAL", message: `SMTP_SECURE=${String(env.SMTP_SECURE ?? "").trim() || "(unset)"} sends mail, sign-in links${env.SMTP_USER ? " and the relay password" : ""} in the clear if the relay does not offer STARTTLS (or someone in between hides it); set SMTP_SECURE=starttls to require it.` });
  }
  if (port === 465 && mode !== null && mode !== "tls") {
    warnings.push({ code: "SMTP_PORT_MODE", message: "SMTP_PORT=465 expects TLS from the first byte; set SMTP_SECURE=tls, or every send waits for a greeting that never comes." });
  } else if (port !== 465 && mode === "tls") {
    warnings.push({ code: "SMTP_PORT_MODE", message: `SMTP_SECURE=tls on port ${port}: TLS from the first byte is usually port 465; on 587 use starttls.` });
  }
  return warnings;
}

/** SMTP_PORT as a number (11025, development's Mailpit, when unset); NaN when it is not a port. */
export function smtpPort(env) {
  const written = String(env.SMTP_PORT ?? "").trim();
  if (written === "") return 11025;
  const port = /^\d+$/.test(written) ? Number(written) : Number.NaN;
  return port >= 1 && port <= 65535 ? port : Number.NaN;
}

/** nodemailer's connection options for the configured relay; throws SmtpSettingsError on a bad setting. */
export function getSmtpConfig(env = process.env) {
  const port = smtpPort(env);
  if (Number.isNaN(port)) throw new SmtpSettingsError("SMTP_PORT", "SMTP_PORT must be a port number.");
  const username = env.SMTP_USER;
  const password = env.SMTP_PASSWORD;

  if (Boolean(username) !== Boolean(password)) {
    throw new SmtpSettingsError("SMTP_AUTH", "SMTP_USER and SMTP_PASSWORD must be configured together.");
  }
  const mode = smtpSecureMode(env.SMTP_SECURE, port);
  if (mode === null) {
    throw new SmtpSettingsError("SMTP_SECURE", "SMTP_SECURE must be tls, starttls or none (or the older true or false).");
  }

  return {
    host: env.SMTP_HOST || "localhost",
    port,
    secure: mode === "tls",
    ...(mode === "starttls" ? { requireTLS: true } : {}),
    ...(mode === "none" ? { ignoreTLS: true } : {}),
    ...(username && password ? { auth: { user: username, pass: password } } : {}),
  };
}

/** The sender address every message goes from. */
export const smtpFrom = (env = process.env) => env.SMTP_FROM || "noreply@huddlecafe.local";

/**
 * The parts of an SMTP answer that are safe to print: nodemailer's error code
 * (EAUTH, ETIMEDOUT, EENVELOPE…), the reply code (535) and the enhanced status
 * code (5.7.8), and the SMTP verb that drew it. Never the reply text, which
 * can quote an address, and never the full command, which can hold one.
 */
export function smtpReplyCodes(answer) {
  const { code, responseCode, response, command } = answer ?? {};
  const text = typeof response === "string" ? response : "";
  const reply = text.match(/^(\d{3})[ -](?:([245]\.\d{1,3}\.\d{1,3})\b)?/);
  const verb = typeof command === "string" ? command.trim().split(/\s+/)[0].toUpperCase() : "";
  return {
    code: typeof code === "string" && /^[A-Z_]+$/.test(code) ? code : null,
    reply: typeof responseCode === "number" ? responseCode : reply ? Number(reply[1]) : null,
    status: reply?.[2] ?? null,
    command: /^[A-Z]{3,9}$/.test(verb) ? verb : null,
  };
}
