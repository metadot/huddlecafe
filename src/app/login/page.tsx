"use client";

import { useState, useEffect, Suspense } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { requestMagicLink, checkAuthStatus, loginAsAdmin, loginAsSecondAdmin, signInWithCode } from "@/actions/auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AuthShell } from "@/components/auth-shell";
import { AuthLegalLine } from "@/components/auth-metadata";
import { Loader2, ShieldCheck } from "lucide-react";
import { safeRedirectPath } from "@/lib/redirect";
import { readPending, writePending } from "@/lib/sign-in-pending";

const REDIRECT_COOKIE_NAME = "auth_redirect";
function LoginContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const [isLoading, setIsLoading] = useState(false);
  // Which development login is in flight, if any.
  const [devLogin, setDevLogin] = useState<"admin" | "alex" | null>(null);
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The address a link and code were sent to: the code box is shown while it is set.
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [isCheckingCode, setIsCheckingCode] = useState(false);
  const isPending = isLoading || devLogin !== null;

  // Check if user is already authenticated on mount
  useEffect(() => {
    async function checkAuth() {
      const result = await checkAuthStatus();
      if (result.authenticated) {
        // Preserve the destination handed off by an invite or legacy bookmark.
        router.replace(safeRedirectPath(searchParams.get("redirect")) ?? "/");
      } else {
        setSentTo(readPending());
        setIsCheckingAuth(false);
      }
    }
    checkAuth();
  }, [router, searchParams]);

  // Store the redirect URL in a cookie when the page loads
  useEffect(() => {
    const redirect = searchParams.get("redirect");
    if (redirect) {
      // Store in cookie for use after verification
      document.cookie = `${REDIRECT_COOKIE_NAME}=${encodeURIComponent(redirect)}; path=/; max-age=3600; SameSite=Lax`;
    }
  }, [searchParams]);

  async function handleSubmit(formData: FormData) {
    setIsLoading(true);
    setError(null);

    // Carried by the link itself, so the invite survives opening the mail in
    // another browser. The cookie above stays as a same-browser fallback.
    const redirect = searchParams.get("redirect");
    if (redirect) formData.set("redirect", redirect);

    const result = await requestMagicLink(formData);

    setIsLoading(false);

    if (result.success) {
      const email = String(formData.get("email") ?? "").toLowerCase().trim();
      writePending(email);
      setSentTo(email);
    } else {
      setError(result.error || "Something went wrong");
    }
  }

  async function handleCode(formData: FormData) {
    if (!sentTo) return;
    setIsCheckingCode(true);
    setError(null);
    formData.set("email", sentTo);
    try {
      const result = await signInWithCode(formData);
      if (!result.success) {
        setError(result.error);
        return;
      }
      writePending(null);
      clearRedirectCookie();
      router.replace(result.redirect ?? safeRedirectPath(searchParams.get("redirect")) ?? "/");
      router.refresh();
    } catch {
      setError("Couldn’t check the code. Please try again.");
    } finally {
      setIsCheckingCode(false);
    }
  }

  function startOver() {
    writePending(null);
    setSentTo(null);
    setError(null);
  }

  async function handleDevLogin(who: "admin" | "alex") {
    setDevLogin(who);
    setError(null);

    try {
      const result = who === "admin" ? await loginAsAdmin() : await loginAsSecondAdmin();
      if (!result.success) {
        setError(result.error || "Failed to log in");
        return;
      }

      clearRedirectCookie();
      router.replace(safeRedirectPath(searchParams.get("redirect")) ?? "/");
      router.refresh();
    } catch {
      setError("Failed to log in. Please try again.");
    } finally {
      setDevLogin(null);
    }
  }

  // Show loading while checking authentication status
  if (isCheckingAuth) {
    return (
      <AuthShell>
        <p className="mt-2 flex items-center gap-2 text-sm text-ink-2">
          <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
          Checking whether you are already signed in…
        </p>
      </AuthShell>
    );
  }

  if (sentTo) {
    return (
      <AuthShell>
        <h1 className="mt-2 text-xl font-semibold tracking-tight text-ink">
          Check your email
        </h1>
        <p className="mt-1 border-l-2 border-open pl-3 text-sm text-ink-2 [overflow-wrap:anywhere]">
          We emailed <span className="font-medium text-ink">{sentTo}</span>. Open the link, or type the
          six-digit code here. Both expire in fifteen minutes and work once.
        </p>
        <form action={handleCode} className="mt-6 space-y-3">
          <div className="space-y-1.5">
            <label htmlFor="code" className="annot annot-caps block text-ink-3">
              Code from the email
            </label>
            <Input
              id="code"
              name="code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9 ]*"
              maxLength={7}
              placeholder="123456"
              required
              disabled={isCheckingCode}
              className="h-11 font-mono tracking-[0.2em]"
            />
          </div>
          {error && (
            <p role="alert" className="border-l-2 border-shut pl-3 text-sm text-shut">{error}</p>
          )}
          <Button type="submit" className="h-11 w-full" disabled={isCheckingCode}>
            {isCheckingCode ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Checking the code…
              </>
            ) : (
              "Sign in"
            )}
          </Button>
        </form>
        <p className="mt-6 text-sm text-ink-3">
          Nothing arrived, or wrong address?{" "}
          <button
            type="button"
            onClick={startOver}
            className="text-accent-text underline underline-offset-4"
          >
            Send another
          </button>
        </p>
      </AuthShell>
    );
  }

  return (
    <AuthShell>
      <h1 className="mt-2 text-xl font-semibold tracking-tight text-ink">
        Sign in to Huddle Cafe
      </h1>
      <p className="mt-1 mb-7 text-sm text-ink-2">
        We email you a link. No password to pick or remember.
      </p>
      <form action={handleSubmit} className="space-y-3">
        <div className="space-y-1.5">
          <label htmlFor="email" className="annot annot-caps block text-ink-3">
            Email address
          </label>
          <Input
            id="email"
            name="email"
            type="email"
            placeholder="you@company.com"
            required
            autoComplete="email"
            disabled={isPending}
            className="h-11"
          />
        </div>
        {error && (
          <p role="alert" className="border-l-2 border-shut pl-3 text-sm text-shut">{error}</p>
        )}
        <Button type="submit" className="h-11 w-full" disabled={isPending}>
          {isLoading ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              Sending the link…
            </>
          ) : (
            "Email me a sign-in link"
          )}
        </Button>
        <AuthLegalLine />
      </form>
          {process.env.NODE_ENV === "development" && (
            <section aria-labelledby="dev-login-heading" className="mt-7 border-t border-line pt-5">
              <h2 id="dev-login-heading" className="annot annot-caps text-ink-3">
                Development
              </h2>
              <p className="mt-2 mb-3 text-sm text-ink-2">
                Skip email and sign in as a seeded admin. Use one in each browser to try two people at once.
              </p>
              <div className="grid grid-cols-2 gap-2">
                {([["admin", "Log in as Admin"], ["alex", "Log in as Alex"]] as const).map(([who, label]) => (
                  <Button
                    key={who}
                    type="button"
                    variant="outline"
                    onClick={() => void handleDevLogin(who)}
                    disabled={isPending}
                    className="w-full"
                  >
                    {devLogin === who ? (
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    ) : (
                      <ShieldCheck className="mr-2 h-4 w-4" />
                    )}
                    {devLogin === who ? "Logging in…" : label}
                  </Button>
                ))}
              </div>
            </section>
          )}
    </AuthShell>
  );
}

function LoginFallback() {
  return (
    <AuthShell>
      <p className="mt-2 flex items-center gap-2 text-sm text-ink-2">
        <Loader2 aria-hidden className="h-4 w-4 animate-spin" />
        Loading…
      </p>
    </AuthShell>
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
