"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import type { MemberWorkspaceState } from "@/lib/workspace-state-types";
import { InitialWorkspaceState, beginWorkspaceStateRead, publishWorkspaceState, refreshWorkspaceState, setWorkspaceStateReader,
  subscribeWorkspaceStates, useWorkspaceState, workspaceState, workspaceUnavailable } from "./workspace-state-store";

export function WorkspaceStateIdentity({ userId }: { userId: string }) {
  useEffect(() => { setWorkspaceStateReader(userId); }, [userId]); return null;
}

export function WorkspaceRecovery({ state }: { state: MemberWorkspaceState | null }) {
  const router = useRouter();
  const [pending, setPending] = useState(false), [error, setError] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [state?.id, state?.status]);
  return <section className="min-w-0 flex-1 overflow-auto bg-canvas px-5 py-8 sm:px-8">
    <h1 tabIndex={-1} ref={heading} className="text-lg font-semibold text-ink">{state?.status === "suspended" ? "This workspace is suspended" : "Workspace unavailable"}</h1>
    {state?.status === "suspended" ? <>
      <p className="mt-3 text-sm text-ink-2">{state.name}</p>
      {state.reason ? <p className="mt-2 max-w-prose whitespace-normal break-words text-sm text-ink-2">Reason: {state.reason}</p> : null}
      {state.contact ? <p className="mt-2 max-w-prose break-words text-sm text-ink-2">Questions: {state.contact}</p> : null}
    </> : <p className="mt-3 text-sm text-ink-2">Choose another workspace or sign in again.</p>}
    <div className="mt-5 flex flex-wrap items-center gap-4">
      <Link href="/" className="inline-flex min-h-11 items-center text-sm text-accent-text underline underline-offset-4">Your workspaces</Link>
      {state ? <button type="button" disabled={pending} className="inline-flex min-h-11 items-center text-sm text-accent-text underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text disabled:opacity-60"
        onClick={async () => { setPending(true); setError(null); const next = await refreshWorkspaceState(state.id); setPending(false); if (next && next.status !== "suspended") router.refresh(); else if (!next) setError("Couldn’t check this workspace. Try again."); }}>
        {pending ? "Checking…" : "Check again"}
      </button> : <Link href="/login" className="inline-flex min-h-11 items-center text-sm text-accent-text underline">Sign in</Link>}
    </div>
    <p role="status" className="mt-3 text-sm text-ink-2">{error ?? (pending ? "Checking workspace access…" : "")}</p>
  </section>;
}

export function WorkspaceStateProvider({ initial, children }: { initial: MemberWorkspaceState; children: React.ReactNode }) {
  const router = useRouter();
  const value = useWorkspaceState(initial.id) ?? initial;
  const lost = useSyncExternalStore(subscribeWorkspaceStates, () => workspaceUnavailable(initial.id), () => false);
  useEffect(() => {
    setWorkspaceStateReader(initial.readerId);
    if (!workspaceState(initial.id) && !workspaceUnavailable(initial.id)) publishWorkspaceState(initial, beginWorkspaceStateRead([initial.id]));
    let cancelled = false, refreshing = false;
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      void refreshWorkspaceState(initial.id).then((next) => {
        // Suspended server output intentionally contains no descendants.
        // A mount/focus recovery needs fresh server output once access returns;
        // ordinary room polling never refreshes the route.
        if (!cancelled && !refreshing && initial.status === "suspended" && next && next.status !== "suspended") {
          refreshing = true; router.refresh();
        }
      });
    };
    window.addEventListener("focus", refresh); document.addEventListener("visibilitychange", refresh);
    refresh();
    return () => { cancelled = true; window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [initial, router]);
  return <InitialWorkspaceState.Provider value={value}>
    {lost ? <WorkspaceRecovery state={null} /> : value.status === "suspended" ? <WorkspaceRecovery state={value} /> : children}
  </InitialWorkspaceState.Provider>;
}
