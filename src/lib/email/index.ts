// design-allow-file: mail clients strip custom properties and an email cannot know
// which theme a workspace picked, so this file states its colours literally. They
// are measured against a white ground; see ACCENT below.
import { db as database } from "@/lib/db";
import { queueMail, type Transport } from "@/lib/mail/outbox";
import { sendSmtpMail } from "./smtp.mjs";
import { appUrl } from "@/lib/public-urls";

const isDev = process.env.NODE_ENV === "development";

type Queue = Pick<typeof database, "insert">;

/**
 * Deliver one message through the configured SMTP server (any SMTP relay in
 * production, Mailpit in development). Only the outbox sender calls this
 * (src/lib/mail/outbox.ts); requests queue mail instead. The send itself is
 * src/lib/email/smtp.mjs, which the mail test (scripts/mail-test.mjs) uses too:
 * each send has its own socket, destroyed when the outbox's deadline aborts it.
 */
export const smtpTransport: Transport = async (payload, signal) => {
  await sendSmtpMail(payload, signal);
};

/** Print a link to the dev server console so email is optional locally. */
function logDevLink(title: string, email: string, link: string) {
  if (!isDev) return;
  console.log("\n");
  console.log("═".repeat(60));
  console.log(`${title} (Development Mode)`);
  console.log("═".repeat(60));
  console.log(`📧 Email: ${email}`);
  console.log(`🔗 Link:  ${link}`);
  console.log("═".repeat(60));
  console.log("\n");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Shared HTML shell for transactional emails. `body` must already be escaped. */

/**
 * The email's own accent.
 *
 * Mail clients strip custom properties and an email cannot know which theme a workspace
 * picked, so this one is fixed and stated here rather than read from the token contract.
 * It is the one value that has to work in both roles against a white ground, and it does:
 * white on it is 6.72:1 and it reads as link text at 6.43:1. The gradient it replaced put
 * white on #667eea at 3.66:1, its links at 3.50:1 and its footer at 2.43:1, all under AA,
 * in the first Huddle Cafe surface anyone ever sees.
 */
const ACCENT = "#2456bb";

function emailLayout({ heading, body, buttonLabel, link, footnote }: {
  heading: string;
  body: string;
  /** Without a link the email has no button and no paste-this line. */
  buttonLabel?: string;
  link?: string;
  footnote: string;
}): string {
  const button = link ? `
            <a href="${link}" style="display: inline-block; background: ${ACCENT}; color: #ffffff; padding: 12px 20px; border-radius: 3px; text-decoration: none; font-weight: 600; font-size: 15px; margin: 20px 0;">
              ${buttonLabel}
            </a>` : "";
  const paste = link ? `
            <hr style="border: none; border-top: 1px solid #d9dce4; margin: 24px 0;">
            <p style="color: #5b6170; font-size: 13px; margin: 0;">
              If the button does not work, paste this into your browser:<br>
              <a href="${link}" style="color: ${ACCENT}; word-break: break-all;">${link}</a>
            </p>` : "";
  return `
        <!DOCTYPE html>
        <html>
          <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
          </head>
          <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; color: #1d2130; max-width: 560px; margin: 0 auto; padding: 24px; background: #ffffff;">
            <p style="margin: 0 0 24px; font-size: 12px; letter-spacing: 0.09em; text-transform: uppercase; color: #5b6170;">Huddle Cafe</p>
            <h1 style="margin: 0 0 12px; font-size: 20px; font-weight: 600; color: #1d2130;">${heading}</h1>
            <div style="font-size: 15px; color: #3d4356;">${body}</div>${button}
            <div style="font-size: 14px; color: #3d4356;">${footnote}</div>${paste}
          </body>
        </html>
      `;
}

interface SendMagicLinkEmailParams {
  email: string;
  token: string;
  /** Six digits; links from before codes have none. */
  code?: string | null;
}

/**
 * Queue a sign-in link. `store` is the caller's transaction when it has one.
 */
export function queueMagicLinkEmail({
  email,
  token,
  code = null,
}: SendMagicLinkEmailParams, store: Queue = database): void {
  const magicLink = `${appUrl()}/auth/verify?token=${token}`;
  // Six digits only, so it is safe in HTML as it is.
  const digits = code && /^\d{6}$/.test(code) ? code : null;

  // In development, always log the magic link to the console
  logDevLink("🔐 MAGIC LINK", email, digits ? `${magicLink} (code ${digits})` : magicLink);

  // The code comes first, so a phone's notification shows it without opening the mail.
  queueMail(store, {
    kind: "signin",
    to: email,
    subject: "Sign in to Huddle Cafe",
    text: digits
      ? `Your Huddle Cafe sign-in code is ${digits}.\n\nType it on the sign-in screen, or open this link:\n\n${magicLink}\n\nBoth expire in 15 minutes and work once. In the Huddle Cafe app on an iPhone, type the code: the link signs in your browser, not the app.\n\nIf you did not ask for it, you can ignore this email.`
      : `You asked for a sign-in link for Huddle Cafe. Here it is:\n\n${magicLink}\n\nIt expires in 15 minutes and works once.\n\nIf you did not ask for it, you can ignore this email.`,
    html: emailLayout({
      heading: "Sign in to Huddle Cafe",
      body: digits
        ? `<p style="margin: 0 0 4px;">Your sign-in code is</p>
              <p style="margin: 0 0 12px; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 28px; font-weight: 600; letter-spacing: 0.2em; color: #1d2130;">${digits}</p>
              <p style="margin: 0;">Type it on the sign-in screen, or use the button.</p>`
        : "<p>You asked for a link. Here it is.</p>",
      buttonLabel: "Sign in to Huddle Cafe",
      link: magicLink,
      footnote: digits
        ? `<p style="margin: 0 0 8px;">Both expire in 15 minutes and work once. In the Huddle Cafe app on an iPhone, type the code: the link signs in your browser, not the app.</p>
              <p style="margin: 0;">If you did not ask for it, you can ignore this email.</p>`
        : `<p style="margin: 0 0 8px;">It expires in 15 minutes and works once.</p>
              <p style="margin: 0;">If you did not ask for it, you can ignore this email.</p>`,
    }),
  });
}

interface SendWorkspaceInviteEmailParams {
  email: string;
  inviterName: string;
  inviterEmail: string;
  workspaceName: string;
  inviteUrl: string;
}

/**
 * A word a mail client may turn into a link: one with a scheme, or with a dot
 * (or a dot form browsers also read as one) followed by a letter, digit, mark
 * or symbol, which covers hostnames in any script and emoji hostnames alike.
 */
const LINK_LIKE = /:\/\/|[.\u3002\uff0e\uff61][\p{L}\p{M}\p{N}\p{S}]/u;

/** How long a name in invite mail may be. */
export const INVITE_NAME_MAX = 60;

/**
 * A person's or workspace's name as invite mail may show it: plain text, with
 * anything that reads as a link taken out and at most INVITE_NAME_MAX
 * characters. These names are typed by whoever sends the invite, and the mail
 * goes from this install's domain to any address, so a name must not carry a
 * link or a paragraph of its own.
 */
export function inviteDisplayName(name: string, fallback: string): string {
  const cleaned = name
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
    .split(/\s+/u)
    // The test reads a normalized copy without invisible formatting (bidi
    // overrides, zero-width characters), so a domain split by one is still
    // caught; what is shown keeps the word as written, minus that formatting
    // except the joiners that Persian, Indic scripts and emoji need.
    .filter((word) => !LINK_LIKE.test(word.normalize("NFKC").replace(/\p{Cf}/gu, "")))
    .map((word) => word.replace(/(?![\u200c\u200d])\p{Cf}/gu, ""))
    .join(" ")
    .trim();
  const chars = Array.from(cleaned || fallback);
  return chars.length > INVITE_NAME_MAX ? `${chars.slice(0, INVITE_NAME_MAX - 1).join("").trimEnd()}…` : chars.join("");
}

/**
 * Queue an invitation to join a workspace. Replies go to the person who sent it.
 */
export function queueWorkspaceInviteEmail({
  email,
  inviterName,
  inviterEmail,
  workspaceName,
  inviteUrl,
}: SendWorkspaceInviteEmailParams, store: Queue = database): void {
  logDevLink("✉️  WORKSPACE INVITE", email, inviteUrl);

  // A name nobody chose is the address's local part ("john.smith"), so its
  // dots and underscores separate words rather than end in a fallback.
  const localPart = inviterEmail.split("@")[0];
  inviterName = inviteDisplayName(inviterName === localPart ? localPart.replace(/[._]+/g, " ") : inviterName, "Someone");
  workspaceName = inviteDisplayName(workspaceName, "a workspace");
  const name = escapeHtml(inviterName);
  const workspace = escapeHtml(workspaceName);

  queueMail(store, {
    kind: "invite",
    to: email,
    replyTo: inviterEmail,
    subject: `${inviterName} invited you to ${workspaceName} on Huddle Cafe`,
    text: `${inviterName} (${inviterEmail}) invited you to join ${workspaceName} on Huddle Cafe.\n\nJoin here:\n\n${inviteUrl}\n\nHuddle Cafe is a virtual office where your team can work and talk together. You'll sign in with your email address, no password needed.`,
    html: emailLayout({
      heading: `Join ${workspace}`,
      body: `<p><strong>${name}</strong> (${escapeHtml(inviterEmail)}) invited you to join <strong>${workspace}</strong> on Huddle Cafe, a virtual office where your team can work and talk together.</p>`,
      buttonLabel: "Open the workspace",
      link: inviteUrl,
      footnote: `<p style="margin: 0;">You will sign in with your email address. There is no password to pick.</p>`,
    }),
  });
}

/** Why a sign-in request was answered with a refusal instead of a link. */
export type SignupRefusalKind = "closed" | "invite" | "workspace_full" | "full_today" | "deactivated";

interface QueueSignupRefusalParams {
  email: string;
  kind: SignupRefusalKind;
  /** `signup_contact`: an address or a web page, or null. */
  contact: string | null;
  /** `waitlist_url`, or null. */
  waitlistUrl: string | null;
}

/** A web address that is safe to put in a link: http or https only. */
function webLink(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** How to reach whoever runs the install, as text and as a link, or null. */
function contactLine(contact: string | null): { text: string; href: string } | null {
  const value = contact?.trim();
  if (!value) return null;
  // A web address first: one with an `@` in its path (https://host/@name)
  // would otherwise read as an email address, as the settings page does not.
  if (!value.includes("://") && /^[^\s@<>]+@[^\s@<>]+$/.test(value)) return { text: value, href: `mailto:${value}` };
  const href = webLink(value);
  return href ? { text: href, href } : null;
}

/**
 * Queue the email that answers a sign-in request this install refuses. The
 * page says the same thing for every request ("check your email"), so this is
 * the only place the person learns why: sign-up is limited here, the invite no
 * longer works, the workspace is full, today's sign-ups are used up, or the
 * account is deactivated. It names how to reach whoever runs the install, and
 * never the rule or the address that decided it.
 */
export function queueSignupRefusalEmail(
  { email, kind, contact, waitlistUrl }: QueueSignupRefusalParams,
  store: Queue = database,
): void {
  const reach = contactLine(contact);
  const ask = reach
    ? { text: `Contact ${reach.text}.`, html: `Contact <a href="${escapeHtml(reach.href)}" style="color: ${ACCENT};">${escapeHtml(reach.text)}</a>.` }
    : { text: "Ask someone who already uses this install for an invite.", html: "Ask someone who already uses this install for an invite." };
  const waitlist = webLink(waitlistUrl);

  const copy: Record<SignupRefusalKind, { subject: string; heading: string; lines: string[]; html: string; link?: string; button?: string }> = {
    closed: {
      subject: "About your Huddle Cafe sign-in",
      heading: "Sign-up here is limited",
      lines: ["You asked to sign in to Huddle Cafe, but this install only opens accounts for people it invites or knows.", ask.text],
      html: `<p>You asked to sign in to Huddle Cafe, but this install only opens accounts for people it invites or knows.</p><p>${ask.html}</p>`,
    },
    invite: {
      subject: "About your Huddle Cafe invite",
      heading: "That invite no longer works",
      lines: ["You asked to sign in with an invite that no longer opens an account: it was replaced, or its workspace is not taking new people now.", "Ask whoever sent it for a new one."],
      html: "<p>You asked to sign in with an invite that no longer opens an account: it was replaced, or its workspace is not taking new people now.</p><p>Ask whoever sent it for a new one.</p>",
    },
    workspace_full: {
      subject: "About your Huddle Cafe invite",
      heading: "That workspace is full",
      lines: ["The workspace you were invited to has no free seats right now.", "Ask whoever sent the invite to make room, then try again."],
      html: "<p>The workspace you were invited to has no free seats right now.</p><p>Ask whoever sent the invite to make room, then try again.</p>",
    },
    full_today: {
      subject: "About your Huddle Cafe sign-in",
      heading: "Sign-up is full for today",
      lines: [
        "This install has opened as many new accounts as it takes in a day.",
        waitlist ? `Join the waiting list: ${waitlist}` : "Try again tomorrow.",
      ],
      html: `<p>This install has opened as many new accounts as it takes in a day.</p><p>${waitlist ? "Join the waiting list to hear when there is room." : "Try again tomorrow."}</p>`,
      ...(waitlist ? { link: waitlist, button: "Join the waiting list" } : {}),
    },
    deactivated: {
      subject: "About your Huddle Cafe sign-in",
      heading: "This account is deactivated",
      lines: ["You asked to sign in to Huddle Cafe, but the account for this address has been deactivated.", reach ? ask.text : "Ask whoever runs this install."],
      html: `<p>You asked to sign in to Huddle Cafe, but the account for this address has been deactivated.</p><p>${reach ? ask.html : "Ask whoever runs this install."}</p>`,
    },
  };
  const mail = copy[kind];
  queueMail(store, {
    kind: "refusal",
    to: email,
    subject: mail.subject,
    text: `${mail.lines.join("\n\n")}\n\nIf you did not ask to sign in, you can ignore this email.`,
    html: emailLayout({
      heading: mail.heading,
      body: mail.html,
      buttonLabel: mail.button,
      link: mail.link ? escapeHtml(mail.link) : undefined,
      footnote: `<p style="margin: 0;">If you did not ask to sign in, you can ignore this email.</p>`,
    }),
  });
}
