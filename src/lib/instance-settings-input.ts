import { domainToASCII } from "node:url";
import { z } from "zod";
import { isAddress } from "./instance.mjs";
import { splitList, type SignupAccess } from "./signup-summary";

export { splitList, signupPolicySummary, type SignupAccess } from "./signup-summary";

/**
 * What the Instance settings page may save as the install's sign-up rules,
 * cleaned into the form src/lib/signup.ts compares against: lists of
 * lowercased, punycode domains and addresses, each once; a contact that is an
 * address or a web page; a waiting list that is a web page. Refusal mail links
 * only http(s) and addresses (src/lib/email), so nothing else is stored.
 */

export type SignupAccessField = keyof SignupAccess;
export type FieldErrors = Partial<Record<SignupAccessField, string>>;

export const SUBDOMAIN_ERROR = "Subdomains don't match; list each one";
const TOO_LONG = "That's too long; shorten it";
/** Entries a list may hold, counted after a pasted item is split. */
const MAX_ENTRIES = 500;

const entries = z.array(z.string().max(320)).max(MAX_ENTRIES);
const schema = z.object({
  signupPolicy: z.enum(["invite_only", "domains", "open"]),
  allowedDomains: entries,
  allowedEmails: entries,
  blockedDomains: entries,
  signupContact: z.string().max(500),
  waitlistUrl: z.string().max(2000),
});

// domainToASCII stops at a URL delimiter and decodes percent escapes, so
// `example.com/typo` would come back as `example.com`: a different rule from
// the one typed. Entries holding one are refused before conversion.
const URL_PART = /[/?#\\%]/;

// A hostname of two labels or more, as punycode: letters, digits and inner
// hyphens, an alphabetic (or punycode) top-level label.
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

type Clean = { ok: true; value: string } | { ok: false; error: string };

/** A domain as stored: a leading `@` dropped, lowercased, punycode. `*.` is refused: domains match exactly. */
export function cleanDomain(raw: string): Clean {
  const text = raw.trim().replace(/^@/, "").replace(/\.$/, "").toLowerCase();
  if (text.startsWith("*.")) return { ok: false, error: SUBDOMAIN_ERROR };
  if (text.includes("@")) return { ok: false, error: `${raw.trim()} is an address; list its domain` };
  const ascii = URL_PART.test(text) ? "" : domainToASCII(text);
  if (!ascii || !DOMAIN.test(ascii)) return { ok: false, error: `${raw.trim()} isn't a domain` };
  return { ok: true, value: ascii };
}

/** An address as stored: lowercased, its domain punycode, and one sign-in would accept. */
export function cleanAddress(raw: string): Clean {
  const text = raw.trim().toLowerCase();
  const at = text.lastIndexOf("@");
  const domain = at > 0 && !URL_PART.test(text) ? domainToASCII(text.slice(at + 1)) : "";
  const address = `${text.slice(0, at)}@${domain}`;
  if (at <= 0 || !domain || !isAddress(address)) return { ok: false, error: `${raw.trim()} isn't an email address` };
  return { ok: true, value: address };
}

/** Clean every entry, each kept once; the first problem is the field's error. */
function cleanList(items: string[], clean: (raw: string) => Clean): { values: string[]; error?: string } {
  // Counted after splitting: one pasted item can hold many entries.
  const entries = items.flatMap(splitList);
  if (entries.length > MAX_ENTRIES) return { values: [], error: TOO_LONG };
  const values = new Set<string>();
  const problems: string[] = [];
  for (const raw of entries) {
    const cleaned = clean(raw);
    if (cleaned.ok) values.add(cleaned.value);
    else problems.push(cleaned.error);
  }
  // The subdomain rule is the one people trip over; say it in its own words.
  const error = problems.includes(SUBDOMAIN_ERROR) ? SUBDOMAIN_ERROR : problems[0];
  return error ? { values: [...values], error } : { values: [...values] };
}

/** A web address that refusal mail can link: http or https with a host, normalized. */
function webAddress(text: string): string | null {
  try {
    const url = new URL(text);
    return (url.protocol === "https:" || url.protocol === "http:") && url.hostname ? url.toString() : null;
  } catch {
    return null;
  }
}

export type ParsedSignupAccess = { ok: true; value: SignupAccess } | { ok: false; fieldErrors: FieldErrors };

/** Check and clean what the sign-up access form sent. */
export function parseSignupAccess(input: unknown): ParsedSignupAccess {
  const shape = schema.safeParse(input);
  if (!shape.success) {
    const fieldErrors: FieldErrors = {};
    for (const issue of shape.error.issues) {
      const field = issue.path[0] as SignupAccessField | undefined;
      if (field && !fieldErrors[field]) {
        fieldErrors[field] = issue.code === "too_big" ? TOO_LONG : "Choose or enter a valid value";
      }
    }
    return { ok: false, fieldErrors: Object.keys(fieldErrors).length ? fieldErrors : { signupPolicy: "Choose who may open an account" } };
  }
  const raw = shape.data;
  const fieldErrors: FieldErrors = {};

  const allowedDomains = cleanList(raw.allowedDomains, cleanDomain);
  const allowedEmails = cleanList(raw.allowedEmails, cleanAddress);
  const blockedDomains = cleanList(raw.blockedDomains, cleanDomain);
  if (allowedDomains.error) fieldErrors.allowedDomains = allowedDomains.error;
  if (allowedEmails.error) fieldErrors.allowedEmails = allowedEmails.error;
  if (blockedDomains.error) fieldErrors.blockedDomains = blockedDomains.error;

  if (raw.signupPolicy === "domains" && !fieldErrors.allowedDomains && allowedDomains.values.length === 0) {
    fieldErrors.allowedDomains = "List at least one domain, or choose another policy";
  }
  const allowed = new Set(allowedDomains.values);
  const both = blockedDomains.values.filter((domain) => allowed.has(domain));
  if (both.length > 0 && !fieldErrors.blockedDomains) {
    fieldErrors.blockedDomains = `${both.join(", ")} ${both.length === 1 ? "is" : "are"} both allowed and blocked; remove ${both.length === 1 ? "it" : "them"} from one list`;
  }

  let signupContact: string | null = null;
  const contact = raw.signupContact.trim();
  if (contact) {
    if (!contact.includes("://") && contact.includes("@")) {
      const address = cleanAddress(contact);
      if (address.ok) signupContact = address.value;
      else fieldErrors.signupContact = address.error;
    } else {
      signupContact = webAddress(contact);
      if (!signupContact) fieldErrors.signupContact = "Enter an email address, or a web address starting with https://";
    }
  }

  let waitlistUrl: string | null = null;
  const waitlist = raw.waitlistUrl.trim();
  if (waitlist) {
    waitlistUrl = webAddress(waitlist);
    if (!waitlistUrl) fieldErrors.waitlistUrl = "Enter a web address starting with https://";
  }

  if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors };
  return {
    ok: true,
    value: {
      signupPolicy: raw.signupPolicy,
      allowedDomains: allowedDomains.values,
      allowedEmails: allowedEmails.values,
      blockedDomains: blockedDomains.values,
      signupContact,
      waitlistUrl,
    },
  };
}
