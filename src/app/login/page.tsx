"use client";

import { useState, useEffect, useRef, Suspense } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { requestMagicLink, checkAuthStatus, loginAsAdmin, loginAsSecondAdmin, signInWithCode } from "@/actions/auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AuthNote } from "@/components/auth-shell";
import { AuthLegalLine } from "@/components/auth-metadata";
import { ArrowRight, Loader2, ShieldCheck } from "lucide-react";
import { safeRedirectPath } from "@/lib/redirect";
import { installPlatform, runningAsApp } from "@/lib/install";
import { PENDING_MS, readPending, writePending, type PendingSignIn } from "@/lib/sign-in-pending";

const REDIRECT_COOKIE_NAME = "auth_redirect";
const SESSION_CHECK_MS = 10_000;
const fieldStyle = "h-12 border-ink-3 bg-surface text-[16px] md:text-base focus-visible:border-accent-text focus-visible:ring-0";
type Operation = "send" | "resend" | "verify" | "admin" | "alex";

function LoginContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const redirect = safeRedirectPath(searchParams.get("redirect"));
  const [session, setSession] = useState<"checking" | "failed" | {
    pending: PendingSignIn | null;
    iosApp: boolean;
  }>("checking");

  useEffect(() => {
    let active = true;
    const timeout = setTimeout(() => {
      active = false;
      setSession("failed");
    }, SESSION_CHECK_MS);
    async function checkAuth() {
      try {
        const result = await checkAuthStatus();
        if (!active) return;
        if (result.authenticated) {
          router.replace(redirect ?? "/");
        } else {
          setSession({ pending: readPending(), iosApp: installPlatform(navigator) === "ios" && runningAsApp() });
        }
      } catch {
        if (active) setSession("failed");
      } finally {
        clearTimeout(timeout);
      }
    }
    void checkAuth();
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [router, redirect]);

  useEffect(() => {
    if (redirect) {
      document.cookie = `${REDIRECT_COOKIE_NAME}=${encodeURIComponent(redirect)}; path=/; max-age=3600; SameSite=Lax`;
    }
  }, [redirect]);

  if (session === "checking") return <LoginFallback />;
  if (session === "failed") {
    // A new page can retry even if the original server action is still in flight.
    return (
      <>
        <h1>Sign in to Huddle Cafe</h1>
        <AuthNote tone="bad">We couldn’t check your session. Check your connection and try again.</AuthNote>
        <Button className="mt-6 h-11 w-full" onClick={() => window.location.reload()}>Try again</Button>
      </>
    );
  }

  // A home-screen launch starts at /. Resume the original request there,
  // but never send a new invite to a previously entered address.
  const saved = session.pending;
  const pending = redirect && redirect !== "/" && redirect !== saved?.redirect ? null : saved;
  return <SignIn key={redirect} initial={pending} iosApp={session.iosApp} redirect={redirect} />;
}

// The server decides whether a code is valid. This clock estimates what remains
// from the original request, including time spent away in the mail app.
function useMinutesLeft(requestedAt: number | null) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (requestedAt === null) return;
    const expiresAt = requestedAt + PENDING_MS;
    let timer: ReturnType<typeof setTimeout>;
    function update() {
      clearTimeout(timer);
      const time = Date.now();
      setNow(time);
      const remaining = expiresAt - time;
      if (remaining > 0) timer = setTimeout(update, remaining % 60_000 || 60_000);
    }
    update();
    document.addEventListener("visibilitychange", update);
    window.addEventListener("pageshow", update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("pageshow", update);
    };
  }, [requestedAt]);
  return requestedAt === null ? 0 : Math.ceil((PENDING_MS - Math.max(0, now - requestedAt)) / 60_000);
}

function SignIn({ initial, iosApp, redirect }: {
  initial: PendingSignIn | null;
  iosApp: boolean;
  redirect: string | null;
}) {
  const router = useRouter();
  const [email, setEmail] = useState(initial?.email ?? "");
  const [pending, setPending] = useState(initial);
  const requestedAt = pending?.at ?? null;
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<Operation | null>(null);
  const [feedback, setFeedback] = useState<"resent" | { operation: Operation; error: string } | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  const minutes = useMinutesLeft(requestedAt);
  const checkingCode = requestedAt !== null;
  const expired = checkingCode && minutes <= 0;
  const waiting = busy !== null;
  const resent = feedback === "resent" && !expired;
  const error = feedback && feedback !== "resent" && !(expired && feedback.operation === "verify")
    ? feedback.error : null;

  function changeEmail() {
    writePending(null);
    if (!redirect) clearRedirectCookie();
    setCode("");
    setFeedback(null);
    setPending(null);
  }

  function finish(destination?: string | null) {
    writePending(null);
    clearRedirectCookie();
    router.replace(destination ?? redirect ?? "/");
    router.refresh();
  }

  // Handle the submit event directly so the pending state paints before the
  // server action resolves and a failed action never resets the form.
  async function submit(operation: Operation) {
    if (inFlight.current) return;
    const fail = (error: string) => setFeedback({ operation, error });
    if (operation === "verify" && !/^\d{6}$/.test(code)) {
      fail("Enter the six digits from your email.");
      field.current?.select();
      return;
    }

    inFlight.current = true;
    setBusy(operation);
    setFeedback(null);
    const address = email.trim().toLowerCase();
    const data = new FormData();
    data.set("email", address);
    try {
      if (operation === "verify") {
        data.set("code", code);
        const result = await signInWithCode(data);
        if (result.success) return finish(result.redirect);
        fail(result.error);
        field.current?.select();
      } else if (operation === "send" || operation === "resend") {
        // Carry the invite on the link as well as in the same-browser cookie.
        const target = pending?.redirect ?? redirect;
        if (target) data.set("redirect", target);
        const result = await requestMagicLink(data);
        if (!result.success) {
          fail(result.error || "Couldn’t request a sign-in email. Try again.");
          return;
        }
        // A throttled resend looks just like a new email. Keep the field
        // available for a possible new code without extending the old one's countdown.
        const next = { email: address, at: Date.now(), redirect: target, resent: operation === "resend" };
        writePending(next);
        setEmail(address);
        setPending(next);
        setCode("");
        if (operation === "resend") setFeedback("resent");
      } else {
        const result = operation === "admin" ? await loginAsAdmin() : await loginAsSecondAdmin();
        if (result.success) return finish();
        fail(result.error || "Couldn’t sign in. Try again.");
      }
    } catch {
      fail(operation === "send" || operation === "resend"
        ? "Couldn’t confirm your request. Check your inbox before trying again."
        : "Couldn’t finish signing in. Check your connection and try again.");
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }

  const progress = busy === "verify" ? "Checking the code…" :
    busy === "send" || busy === "resend" ? "Requesting email…" : "Signing in…";
  const primary = expired ? "resend" : checkingCode ? "verify" : "send";
  const primaryLabel = {
    resend: "Request a new email",
    verify: "Sign in",
    send: iosApp ? "Email me a sign-in code" : "Email me a sign-in link",
  }[primary];

  return (
    <>
      <h1>{checkingCode ? "Check your email" : "Sign in to Huddle Cafe"}</h1>
      {checkingCode ? (
        <div id="instructions" className="mt-2 space-y-2 text-base text-ink-2">
          <p className="[overflow-wrap:anywhere]">Look for instructions at{" "}
            <strong className="font-medium text-ink">{email}</strong>.
          </p>
          {!expired && <p>{iosApp
            ? "Enter the six-digit code here to sign in to this app. The link opens in your browser."
            : "If you received a link, open it or enter the six-digit code here."}</p>}
        </div>
      ) : (
        <p id="instructions" className="mt-2 text-base text-ink-2">
          {iosApp ? "Use the code from your email to sign in to this app." : "Use a link or code. No password needed."}
        </p>
      )}

      <form className="mt-6 space-y-3" onSubmit={event => {
        event.preventDefault();
        void submit(primary);
      }}>
        {expired ? (
          <p role="status" className="border-l-2 border-ask pl-3 text-base">
            The 15-minute sign-in window has ended. Request a new Huddle Cafe email to continue.
          </p>
        ) : checkingCode ? (
          <div className="space-y-1.5" key={requestedAt}>
            <label htmlFor="code" className="annot annot-caps block text-ink-2">Huddle Cafe sign-in code</label>
            <Input
              ref={field} id="code" name="code" type="text" inputMode="numeric" autoComplete="one-time-code"
              autoFocus required readOnly={waiting} placeholder="123456" value={code}
              aria-describedby="instructions validity"
              className={`${fieldStyle} font-mono tracking-[0.2em]`}
              onChange={event => {
                setCode(event.target.value.replace(/\s/g, ""));
                setFeedback(null);
              }}
            />
            <p id="validity" className="text-sm text-ink-2">
              Each link or code works once for 15 minutes.{" "}
              {pending?.resent
                ? "Requesting another email won’t extend an earlier code."
                : `About ${minutes} ${minutes === 1 ? "minute" : "minutes"} left.`}
            </p>
          </div>
        ) : (
          <div className="space-y-1.5" key="email">
            <label htmlFor="email" className="annot annot-caps block text-ink-2">Email address</label>
            <Input
              ref={field} id="email" name="email" type="email" autoComplete="email"
              autoFocus={!!email} required readOnly={waiting} placeholder="you@company.com" value={email}
              aria-describedby="instructions" className={fieldStyle}
              onChange={event => { setEmail(event.target.value); setFeedback(null); }}
            />
          </div>
        )}
        {error && <AuthNote tone="bad">{error}</AuthNote>}
        <Button type="submit" className="h-12 w-full text-base font-semibold" disabled={waiting}>
          {busy === primary ? <><Loader2 aria-hidden className="animate-spin" />{progress}</> : <>{primaryLabel}<ArrowRight aria-hidden /></>}
        </Button>
        {!checkingCode && <AuthLegalLine />}
      </form>
      <p role="status" className={resent ? "mt-3 text-sm text-ink-2" : "sr-only"}>
        {waiting ? progress : resent ? "New email requested. Check your inbox for next steps." : ""}
      </p>

      {checkingCode ? (
        <div className="mt-5 border-t border-line pt-3">
          {!expired && <p className="text-sm text-ink-2">Nothing yet? Check spam or wait a few minutes.</p>}
          <div className="flex flex-wrap items-center justify-between gap-x-4">
            {!expired && <Button type="button" variant="link" className="h-11 px-0"
              disabled={waiting} onClick={() => void submit("resend")}>
              {busy === "resend" ? progress : "Resend email"}
            </Button>}
            <Button type="button" variant="link" className="h-11 px-0" disabled={waiting} onClick={changeEmail}>
              Change email
            </Button>
          </div>
        </div>
      ) : process.env.NODE_ENV === "development" && (
        <section aria-labelledby="dev-login-heading" className="mt-7 border-t border-line pt-5">
          <h2 id="dev-login-heading" className="annot annot-caps text-ink-3">Development</h2>
          <p className="mt-2 mb-3 text-sm text-ink-2">
            Skip email. Use a different account in each browser to try a two-person call.
          </p>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8.75rem),1fr))] gap-2">
            {(["admin", "alex"] as const).map(who => (
              <Button key={who} type="button" variant="outline" onClick={() => void submit(who)}
                disabled={waiting} className="h-11 w-full px-2">
                {busy === who ? <><Loader2 aria-hidden className="animate-spin" />{progress}</>
                  : <><ShieldCheck aria-hidden />Sign in as {who === "admin" ? "Admin" : "Alex"}</>}
              </Button>
            ))}
          </div>
        </section>
      )}
    </>
  );
}

function LoginFallback() {
  return (
    <p role="status" className="mt-2 flex items-center gap-2 text-sm text-ink-2">
      <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
      Checking your session…
    </p>
  );
}

/** The pending-redirect cookie is spent once a login has decided where to go. */
function clearRedirectCookie() {
  document.cookie = `${REDIRECT_COOKIE_NAME}=; path=/; max-age=0; SameSite=Lax`;
}

export default function LoginPage() {
  return (
    <Suspense fallback={<LoginFallback />}>
      <LoginContent />
    </Suspense>
  );
}
