import type { ReactNode } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";

export function ExpiredInvite() {
  return <AuthShell><AuthTitle>This invite has expired</AuthTitle>
    <AuthNote tone="bad">Ask whoever sent it for a fresh one.</AuthNote>
    <Button asChild className="mt-6 min-h-11 w-full"><Link href="/">Go to your workspaces</Link></Button>
  </AuthShell>;
}

/**
 * The shell every signed-out page sits in: login, invite, magic-link verify.
 *
 * One column on the plain canvas. These four pages used to be four copies of the same
 * purple gradient wash with an icon in a tinted circle on top, which is the most
 * recognizable generated-interface pattern there is, and the icon never said anything
 * the heading had not already said.
 */
export function AuthShell({ children }: { children: ReactNode }) {
  return (
    <main className="flex flex-1 items-center justify-center bg-canvas p-4 text-base">
      <div className="w-full max-w-sm">{children}</div>
    </main>
  );
}

/** The wordmark, set as an annotation so the page's own heading stays the loudest thing. */
export function AuthEyebrow({ children = "Huddle Cafe" }: { children?: ReactNode }) {
  return <p className="annot annot-caps text-ink-3">{children}</p>;
}

export function AuthTitle({ children }: { children: ReactNode }) {
  return <h1 className="mt-2 text-xl font-semibold tracking-tight text-ink">{children}</h1>;
}

/**
 * A short line under the title. `tone` draws the rule beside it, so a failure and a
 * confirmation are told apart by more than the words.
 */
export function AuthNote({
  tone = "plain",
  children,
}: {
  tone?: "plain" | "good" | "bad" | "warn";
  children: ReactNode;
}) {
  if (tone === "plain") return <p className="mt-1 text-sm text-ink-2">{children}</p>;
  const rule = tone === "good" ? "border-open" : tone === "bad" ? "border-shut" : "border-ask";
  return (
    <p
      role={tone === "bad" ? "alert" : undefined}
      className={`mt-2 border-l-2 ${rule} pl-3 text-sm text-ink-2`}
    >
      {children}
    </p>
  );
}
