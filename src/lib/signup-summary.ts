import type { SignupPolicy } from "./instance-settings";

// The parts of the sign-up settings the browser needs too: no Node modules
// here. The server's cleaning is src/lib/instance-settings-input.ts.

/** The install's sign-up rules as the Instance settings page edits and saves them. */
export type SignupAccess = {
  signupPolicy: SignupPolicy;
  allowedDomains: string[];
  allowedEmails: string[];
  blockedDomains: string[];
  signupContact: string | null;
  waitlistUrl: string | null;
};

/** One entry per item of a pasted list: split on commas, semicolons, spaces and new lines. */
export function splitList(text: string): string[] {
  return text.split(/[\s,;]+/).map((item) => item.trim()).filter(Boolean);
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function named(domains: string[]): string {
  if (domains.length <= 2) return domains.join(" and ");
  return `${domains.slice(0, 2).join(", ")} and ${plural(domains.length - 2, "other domain", "other domains")}`;
}

/**
 * What the policy allows, in one sentence, as the page shows it under the
 * choice. It follows decideSignup's order: listed addresses always may (even
 * at a blocked domain), a blocked domain otherwise never may (invite or not),
 * a valid invite skips the domain rule, then the policy.
 */
export function signupPolicySummary(settings: Pick<SignupAccess, "signupPolicy" | "allowedDomains" | "allowedEmails" | "blockedDomains">): string {
  const base = {
    invite_only: "Only people with a valid workspace invite can open an account",
    domains: settings.allowedDomains.length > 0
      ? `People with an address at ${named(settings.allowedDomains)} can open an account, and a valid invite skips the domain rule`
      : "Nobody can open an account by domain until you list one; a valid invite skips the domain rule",
    open: "Anyone who can receive a sign-in link can open an account",
  }[settings.signupPolicy];
  const listed = settings.allowedEmails.length > 0 ? `, as can ${plural(settings.allowedEmails.length, "listed address", "listed addresses")}` : "";
  const blocked = settings.blockedDomains.length > 0
    ? `; nobody else at ${plural(settings.blockedDomains.length, "blocked domain", "blocked domains")} can, invite or not`
    : "";
  return `${base}${listed}${blocked}.`;
}
