"use client";

import { Suspense, useState } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { AuthShell, AuthTitle, AuthNote } from "@/components/auth-shell";
import { Loader2 } from "lucide-react";
import Link from "next/link";
import { safeRedirectPath } from "@/lib/redirect";

const REDIRECT_COOKIE_NAME = "auth_redirect";

/**
 * Get and clear the redirect URL from cookie
 */
function getAndClearRedirectUrl(): string {
  const cookies = document.cookie.split(";");
  let redirectUrl = "/";

  for (const cookie of cookies) {
    const [name, value] = cookie.trim().split("=");
    if (name === REDIRECT_COOKIE_NAME && value) {
      redirectUrl = safeRedirectPath(decodeURIComponent(value)) ?? "/";
      // Clear the cookie
      document.cookie = `${REDIRECT_COOKIE_NAME}=; path=/; max-age=0`;
      break;
    }
  }

  return redirectUrl;
}

type Refusal = { code: string | null; detail: string; contact?: string; waitlistUrl?: string };

/** A contact the install gave: an address becomes a mail link, a web page a link, anything else plain text. */
function ContactLink({ contact }: { contact: string }) {
  if (/^[^\s@<>]+@[^\s@<>]+$/.test(contact)) {
    return <a className="underline underline-offset-2" href={`mailto:${contact}`}>{contact}</a>;
  }
  if (/^https?:\/\//i.test(contact)) {
    return <a className="underline underline-offset-2" href={contact} rel="noopener noreferrer" target="_blank">{contact}</a>;
  }
  return <>{contact}</>;
}

/** Ask whoever runs the install, or, with no contact set, someone who uses it. */
function AskLine({ contact }: { contact?: string }) {
  return contact
    ? <>Contact <ContactLink contact={contact} />.</>
    : <>Ask someone who already uses this install for an invite.</>;
}

function RefusalView({ refusal }: { refusal: Refusal }) {
  switch (refusal.code) {
    case "SIGNUP_CLOSED":
      return (
        <>
          <AuthTitle>Sign-up here is limited</AuthTitle>
          <AuthNote tone="bad">Sign-up on this install is limited. <AskLine contact={refusal.contact} /></AuthNote>
        </>
      );
    case "SIGNUP_CLOSED_INVITE":
      return (
        <>
          <AuthTitle>That invite no longer works</AuthTitle>
          <AuthNote tone="bad">It was replaced, or its workspace is not taking new people now. Ask whoever sent the invite for a new one.</AuthNote>
        </>
      );
    case "WORKSPACE_FULL":
      return (
        <>
          <AuthTitle>That workspace is full</AuthTitle>
          <AuthNote tone="bad">It has no free seats right now. Ask whoever sent the invite to make room, then open the invite again.</AuthNote>
        </>
      );
    case "SIGNUP_FULL_TODAY":
      return (
        <>
          <AuthTitle>Sign-up is full for today</AuthTitle>
          <AuthNote tone="bad">This install has opened as many new accounts as it takes in a day.</AuthNote>
          {refusal.waitlistUrl && /^https?:\/\//i.test(refusal.waitlistUrl) ? (
            <Button asChild className="mt-6 h-11 w-full">
              <a href={refusal.waitlistUrl} rel="noopener noreferrer">Join the waiting list</a>
            </Button>
          ) : (
            <p className="mt-4 text-sm text-ink-3">Try again tomorrow.</p>
          )}
        </>
      );
    case "ACCOUNT_DEACTIVATED":
      return (
        <>
          <AuthTitle>This account is deactivated</AuthTitle>
          <AuthNote tone="bad">
            {refusal.contact ? <AskLine contact={refusal.contact} /> : <>Ask whoever runs this install.</>}
          </AuthNote>
        </>
      );
    default:
      // An expired or used link, or something that went wrong: a new link helps.
      return (
        <>
          <AuthTitle>That link did not work</AuthTitle>
          <AuthNote tone="bad">{refusal.detail}</AuthNote>
          <p className="mt-4 text-sm text-ink-3">
            Sign-in links expire after fifteen minutes and only work once. Asking for a new
            one takes a moment.
          </p>
          <Button asChild className="mt-6 h-11 w-full">
            <Link href="/login">Email me a new link</Link>
          </Button>
        </>
      );
  }
}

/**
 * Opening the link does nothing by itself: a mail scanner or a second load
 * would otherwise spend it before the person gets here. The tap signs in this
 * browser, which on an iPhone is not the installed app.
 */
function VerifyContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const token = searchParams.get("token");
  const [refusal, setRefusal] = useState<Refusal | null>(
    token ? null : { code: "LINK_EXPIRED", detail: "This link has no sign-in code in it." }
  );
  const [isLoading, setIsLoading] = useState(false);

  async function verify() {
    if (!token || isLoading) return;
    setIsLoading(true);
    try {
      const response = await fetch("/api/auth/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });

      const data = await response.json();

      if (data.success) {
        // The link's own destination wins; the cookie is the fallback for
        // links issued before this field existed. Clear it either way.
        const fromCookie = getAndClearRedirectUrl();
        router.push(safeRedirectPath(data.redirect) ?? fromCookie);
      } else {
        setRefusal({
          code: typeof data.code === "string" ? data.code : null,
          detail: data.code === "LINK_EXPIRED"
            ? "This link has expired or was already used."
            : data.detail || data.error || "Something went wrong. Please try again.",
          contact: typeof data.contact === "string" ? data.contact : undefined,
          waitlistUrl: typeof data.waitlist_url === "string" ? data.waitlist_url : undefined,
        });
        setIsLoading(false);
      }
    } catch {
      setRefusal({ code: null, detail: "Something went wrong. Please try again." });
      setIsLoading(false);
    }
  }

  if (refusal) return <RefusalView refusal={refusal} />;

  return (
    <>
      <AuthTitle>Sign in to Huddle Cafe</AuthTitle>
      <AuthNote>This signs you in in this browser.</AuthNote>
      <Button className="mt-6 h-11 w-full" onClick={() => void verify()} disabled={isLoading}>
        {isLoading ? (
          <>
            <Loader2 aria-hidden className="mr-2 h-4 w-4 animate-spin" />
            Signing in…
          </>
        ) : (
          "Sign in"
        )}
      </Button>
      <p className="mt-4 text-sm text-ink-3">
        Using the Huddle Cafe app on an iPhone? Type the six-digit code from the email in the app
        instead: this link signs in the browser, not the app.
      </p>
    </>
  );
}

function VerifyFallback() {
  return (
    <>
      <p className="mt-2 flex items-center gap-2 text-sm text-ink-2">
        <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
        Loading…
      </p>
    </>
  );
}

export default function VerifyPage() {
  return (
    <AuthShell>
      <Suspense fallback={<VerifyFallback />}>
        <VerifyContent />
      </Suspense>
    </AuthShell>
  );
}
