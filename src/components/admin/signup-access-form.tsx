"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { saveSignupAccess } from "@/actions/instance-admin";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { SignupPolicy } from "@/lib/instance-settings";
import { signupPolicySummary, type SignupAccess } from "@/lib/signup-summary";
import { cn } from "@/lib/utils";
import { ChipField, asAddress, asDomain } from "./chip-field";

type Field = keyof SignupAccess;
type Phase = "idle" | "saving" | "saved" | "failed";

const POLICIES: { value: SignupPolicy; label: string; description: string }[] = [
  { value: "invite_only", label: "Invite only", description: "Someone opens an account only through a workspace's invite." },
  { value: "domains", label: "Listed domains", description: "Addresses at the domains you list, and anyone with an invite." },
  { value: "open", label: "Open", description: "Anyone who can receive a sign-in link opens an account." },
];

/** The id of the control that shows each field's error, so a failed save can move focus there. */
const FIELD_IDS: Record<Field, string> = {
  signupPolicy: "signup-policy-invite_only",
  allowedDomains: "allowed-domains",
  allowedEmails: "allowed-emails",
  blockedDomains: "blocked-domains",
  signupContact: "signup-contact",
  waitlistUrl: "waitlist-url",
};

export const inputClass = (invalid: boolean) =>
  cn(
    "h-11 w-full rounded-sm border bg-raised px-3 text-sm text-ink placeholder:text-ink-3 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-text md:h-9",
    invalid ? "border-shut" : "border-line"
  );

/**
 * Who may open an account on this install: the policy, the lists it reads,
 * and how refusal mail tells people to reach whoever runs it. One Save for the
 * lot, because the server checks them together (a domain can't be both
 * allowed and blocked).
 */
export function SignupAccessForm({ initial }: { initial: SignupAccess }) {
  // What the stored settings were when this form last saw them: the server
  // refuses a save over someone else's change (STALE_SETTINGS).
  const [loaded, setLoaded] = useState<SignupAccess>(initial);
  const [policy, setPolicy] = useState<SignupPolicy>(initial.signupPolicy);
  const [allowedDomains, setAllowedDomains] = useState(initial.allowedDomains);
  const [allowedEmails, setAllowedEmails] = useState(initial.allowedEmails);
  const [blockedDomains, setBlockedDomains] = useState(initial.blockedDomains);
  const [contact, setContact] = useState(initial.signupContact ?? "");
  const [waitlist, setWaitlist] = useState(initial.waitlistUrl ?? "");
  const [phase, setPhase] = useState<Phase>("idle");
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<Field, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  // The field a failed save sends focus to: a new object each time, so the
  // same field is focused again after another failed save.
  const [focusField, setFocusField] = useState<{ field: Field } | null>(null);

  // After the failed state renders: the form is unlocked by then, and a field
  // the error revealed (Allowed domains under Invite only) exists.
  useEffect(() => {
    if (focusField && typeof document !== "undefined") document.getElementById(FIELD_IDS[focusField.field])?.focus();
  }, [focusField]);

  const saving = phase === "saving";
  // Any edit makes "Saved" stale.
  const edit = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    if (phase === "saved") setPhase("idle");
  };

  function choose(next: SignupPolicy) {
    // Opening the install to anyone is the one choice that is asked twice.
    if (next === "open" && policy !== "open") setConfirmOpen(true);
    else edit(setPolicy)(next);
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    setPhase("saving");
    setFieldErrors({});
    setFormError(null);
    let result: Awaited<ReturnType<typeof saveSignupAccess>>;
    try {
      result = await saveSignupAccess({
        signupPolicy: policy,
        allowedDomains,
        allowedEmails,
        blockedDomains,
        signupContact: contact,
        waitlistUrl: waitlist,
      }, loaded);
    } catch {
      result = { success: false, error: "Couldn't reach the server. Check your connection and try again." };
    }
    if (result.success && result.data) {
      // What was stored, cleaned: lowercased, punycode, each once.
      setAllowedDomains(result.data.allowedDomains);
      setAllowedEmails(result.data.allowedEmails);
      setBlockedDomains(result.data.blockedDomains);
      setContact(result.data.signupContact ?? "");
      setWaitlist(result.data.waitlistUrl ?? "");
      setLoaded(result.data);
      setPhase("saved");
      return;
    }
    const errors = result.fieldErrors ?? {};
    setFieldErrors(errors);
    setFormError(result.error ?? "Couldn't save. Try again.");
    setPhase("failed");
    const first = (Object.keys(FIELD_IDS) as Field[]).find((field) => errors[field]);
    if (first) setFocusField({ field: first });
  }

  const summary = signupPolicySummary({ signupPolicy: policy, allowedDomains, allowedEmails, blockedDomains });
  const domainsApply = policy === "domains" || policy === "open";
  // Under Invite only the list is still saved, so an error in it must stay
  // visible and fixable rather than point at a field that is not there.
  const showDomains = domainsApply || Boolean(fieldErrors.allowedDomains);

  return (
    <form onSubmit={save} noValidate>
      <fieldset disabled={saving} className="min-w-0 space-y-6">
        <fieldset className="min-w-0" aria-describedby={fieldErrors.signupPolicy ? "signup-policy-error" : undefined}>
          <legend className="text-sm font-medium text-ink">Who may open an account</legend>
          <div className="mt-2 divide-y divide-line border-y border-line">
            {POLICIES.map((option) => (
              <label
                key={option.value}
                htmlFor={`signup-policy-${option.value}`}
                className="flex min-h-11 cursor-pointer items-start gap-3 py-2.5 transition-colors hover:bg-raised"
              >
                <input
                  id={`signup-policy-${option.value}`}
                  type="radio"
                  name="signupPolicy"
                  value={option.value}
                  checked={policy === option.value}
                  onChange={() => choose(option.value)}
                  className="mt-1 h-4 w-4 shrink-0 accent-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
                />
                <span className="min-w-0">
                  <span className="block text-sm text-ink">{option.label}</span>
                  <span className="block text-xs text-ink-2">{option.description}</span>
                </span>
              </label>
            ))}
          </div>
          <p className="mt-3 border-l-2 border-accent-text pl-3 text-sm text-ink-2" data-policy-summary>
            {summary}
          </p>
          {fieldErrors.signupPolicy ? (
            <p id="signup-policy-error" className="mt-2 border-l-2 border-shut pl-2 text-xs text-shut">
              {fieldErrors.signupPolicy}
            </p>
          ) : null}
        </fieldset>

        {showDomains ? (
          <ChipField
            id="allowed-domains"
            label="Allowed domains"
            hint={
              policy === "domains"
                ? "Addresses at these domains open an account. Each domain matches exactly: list subdomains on their own."
                : policy === "open"
                  ? "Under Open these are exempt from one domain's share of the daily sign-up limit."
                  : "Kept for Listed domains and Open; Invite only does not use them."
            }
            values={allowedDomains}
            onChange={edit(setAllowedDomains)}
            normalize={asDomain}
            error={fieldErrors.allowedDomains}
            placeholder="example.com"
          />
        ) : null}

        <ChipField
          id="allowed-emails"
          label="Allowed addresses"
          hint="These addresses may always open an account, whatever the policy, unless today's limit is reached."
          values={allowedEmails}
          onChange={edit(setAllowedEmails)}
          normalize={asAddress}
          error={fieldErrors.allowedEmails}
          placeholder="name@example.com"
        />

        <ChipField
          id="blocked-domains"
          label="Blocked domains"
          hint="Nobody at these domains opens an account, invite or not, unless their address is under Allowed addresses. Paste a list: commas, spaces or new lines between them."
          values={blockedDomains}
          onChange={edit(setBlockedDomains)}
          normalize={asDomain}
          error={fieldErrors.blockedDomains}
          placeholder="example.net"
        />

        <div className="grid gap-6 md:grid-cols-2">
          <TextField
            id="signup-contact"
            label="Contact for refused people"
            hint="An email address or a web page. Refusal emails tell people to reach you here."
            value={contact}
            onChange={edit(setContact)}
            error={fieldErrors.signupContact}
            placeholder="admin@example.com"
          />
          <TextField
            id="waitlist-url"
            label="Waiting list"
            hint="A web page. When today's sign-ups are full, the refusal email links it."
            value={waitlist}
            onChange={edit(setWaitlist)}
            error={fieldErrors.waitlistUrl}
            placeholder="https://example.com/waitlist"
            type="url"
          />
        </div>

        <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
          <Button type="submit" className="h-11 md:h-9">
            {saving ? <Loader2 aria-hidden className="animate-spin" /> : null}
            {saving ? "Saving…" : "Save sign-up access"}
          </Button>
          <p
            id="signup-access-status"
            role="status"
            className={cn("text-sm", formError ? "border-l-2 border-shut pl-2 text-shut" : phase === "saved" ? "text-open" : "text-ink-2")}
          >
            {saving ? "Saving…" : formError ?? (phase === "saved" ? "Saved" : "")}
          </p>
        </div>
      </fieldset>

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent
          className="border-line bg-surface"
          // Opened from a radio, not a trigger, so Radix has nowhere to put
          // focus back: return it to the policy now chosen.
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            document.querySelector<HTMLInputElement>('input[name="signupPolicy"]:checked')?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle className="text-ink">Let anyone open an account?</DialogTitle>
            <DialogDescription className="text-ink-2">
              Anyone who can receive a sign-in link will be able to open an account here once you
              save. Blocked domains and the daily sign-up limit still apply.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="ghost" className="h-11 md:h-9" onClick={() => setConfirmOpen(false)}>
              Keep it as it is
            </Button>
            <Button
              type="button"
              className="h-11 md:h-9"
              onClick={() => {
                edit(setPolicy)("open");
                setConfirmOpen(false);
              }}
            >
              Choose Open
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </form>
  );
}

function TextField({
  id,
  label,
  hint,
  value,
  onChange,
  error,
  placeholder,
  type = "text",
}: {
  id: string;
  label: string;
  hint: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  placeholder?: string;
  type?: "text" | "url";
}) {
  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor={id} className="block text-sm font-medium text-ink">
        {label}
      </label>
      <p id={`${id}-hint`} className="text-xs text-ink-2">
        {hint}
      </p>
      <input
        id={id}
        type={type}
        autoComplete="off"
        spellCheck={false}
        value={value}
        placeholder={placeholder}
        aria-invalid={error ? true : undefined}
        aria-describedby={[`${id}-hint`, error ? `${id}-error` : null].filter(Boolean).join(" ")}
        onChange={(event) => onChange(event.target.value)}
        className={inputClass(Boolean(error))}
      />
      {error ? (
        <p id={`${id}-error`} className="border-l-2 border-shut pl-2 text-xs text-shut">
          {error}
        </p>
      ) : null}
    </div>
  );
}
