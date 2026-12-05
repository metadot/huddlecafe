"use client";

import { useState } from "react";
import Link from "next/link";
import { getWorkspaceSettingsLink } from "@/actions/workspace-settings-link";
import { workspacePath } from "@/lib/slug";

export function WorkspaceSettingsButton({ workspaceId, workspaceSlug, label }: { workspaceId: string; workspaceSlug: string; label: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signIn, setSignIn] = useState(false);
  return <form className="inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-1" onSubmit={async (event) => {
    event.preventDefault(); if (pending) return;
    setPending(true); setError(null); setSignIn(false);
    try {
      const result = await getWorkspaceSettingsLink(workspaceId);
      if (!result.success) {
        setError(`${result.error}${result.requestId ? ` Reference: ${result.requestId}` : ""}`);
        setSignIn(result.code === "UNAUTHENTICATED"); return;
      }
      // Fresh authorized URL only, same tab, without putting a bearer in referrers.
      const anchor = document.createElement("a"); anchor.href = result.url; anchor.referrerPolicy = "no-referrer";
      anchor.rel = "noreferrer"; anchor.click();
    } catch { setError("Couldn’t open settings. Try again."); }
    finally { setPending(false); }
  }}>
    <button type="submit" aria-disabled={pending} aria-label={`${label} for this workspace`} className="inline-flex min-h-11 items-center text-sm font-medium text-accent-text underline underline-offset-4 hover:text-accent-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text aria-disabled:cursor-wait aria-disabled:opacity-60">
      {pending ? "Opening…" : label}
    </button>
    <span className="text-xs text-ink-3">Opens an external page</span>
    <span role="status" className="basis-full text-sm text-ink-2">{error ?? (pending ? "Opening settings…" : "")}</span>
    {signIn ? <Link className="min-h-11 text-sm text-accent-text underline" href={`/login?redirect=${encodeURIComponent(workspacePath(workspaceSlug, "settings"))}`}>Sign in again</Link> : null}
  </form>;
}
