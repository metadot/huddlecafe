"use client";

import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { OnboardingView } from "@/lib/onboarding";
import { dismissOnboardingNotice } from "@/actions/onboarding";
import { createOnboardingReader, OnboardingAccessLost } from "./onboarding-reader";
import { useWorkspaceState, useWorkspaceUnavailable } from "./workspace-state-store";
import { CopyField } from "./copy-field";
import { useAppOrigin } from "@/components/app-origin";

const readers = new Map<string, ReturnType<typeof createOnboardingReader>>();
const Context = createContext<{ view: OnboardingView; refresh: () => Promise<OnboardingView>; confirmDismissal: (key: string) => void } | null>(null);
const INVALIDATE = "huddlecafe:onboarding";
export function invalidateOnboarding() { window.dispatchEvent(new Event(INVALIDATE)); }
function readerFor(initial: OnboardingView) {
  // SSR must never retain a session's projection in a process-wide registry.
  const cache = typeof window === "undefined" ? new Map<string, ReturnType<typeof createOnboardingReader>>() : readers;
  const key = JSON.stringify([initial.readerId, initial.workspaceId]);
  if (!cache.has(key)) cache.set(key, createOnboardingReader(initial, {
    now: Date.now, visible: () => document.visibilityState === "visible",
    every(callback) { const timer = window.setInterval(callback, 5000); return () => window.clearInterval(timer); },
    listen(callback) {
      window.addEventListener("focus", callback); window.addEventListener(INVALIDATE, callback); document.addEventListener("visibilitychange", callback);
      const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(`${INVALIDATE}:${initial.readerId}`);
      if (channel) channel.onmessage = callback;
      const broadcast = () => channel?.postMessage({ invalidated: true });
      window.addEventListener(INVALIDATE, broadcast);
      return () => { window.removeEventListener("focus", callback); window.removeEventListener(INVALIDATE, callback); window.removeEventListener(INVALIDATE, broadcast); document.removeEventListener("visibilitychange", callback); channel?.close(); };
    },
    async read(scope, signal) {
      const query = scope.workspaceId ? `?workspaceId=${encodeURIComponent(scope.workspaceId)}` : "";
      const response = await fetch(`/api/viewer/onboarding${query}`, { cache: "no-store", signal });
      if (response.status === 401 || response.status === 403) throw new OnboardingAccessLost();
      if (!response.ok) throw new Error("ONBOARDING_UNAVAILABLE");
      return response.json();
    },
  }));
  return cache.get(key)!;
}

export function OnboardingProvider({ initial, children }: { initial: OnboardingView; children: ReactNode }) {
  const reader = useMemo(() => readerFor(initial), [initial]);
  useLayoutEffect(() => reader.adoptServer(initial), [initial, reader]);
  const view = useSyncExternalStore(reader.subscribe, reader.snapshot, () => initial);
  return <Context value={{ view, refresh: reader.refresh, confirmDismissal: reader.confirmDismissal }}>{children}</Context>;
}

/** Only non-workspace pages need the shell's self-only reader. */
export function SelfOnboarding({ initial }: { initial: OnboardingView }) {
  const path = usePathname();
  if (path.startsWith("/workspace/")) return null;
  return <OnboardingProvider initial={initial}><div data-self-onboarding className="px-4"><OnboardingRows /></div></OnboardingProvider>;
}

function useRemovalFocus(shown: boolean) {
  const region = useRef<HTMLElement | null>(null);
  const path = usePathname();
  useLayoutEffect(() => {
    if (!shown) return;
    const element = region.current;
    return () => {
      if (path && window.location.pathname !== path) return;
      if (!element?.contains(document.activeElement)) return;
      const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-onboarding-notice]"));
      const index = rows.indexOf(element!);
      const next = index >= 0 ? rows.slice(index + 1).find((row) => row !== element)?.querySelector<HTMLElement>("[data-notice-heading]") : undefined;
      const heading = next ?? document.querySelector<HTMLElement>("h1") ?? document.querySelector<HTMLElement>("main");
      if (heading) { if (!heading.hasAttribute("tabindex")) heading.tabIndex = -1; heading.focus(); }
    };
  }, [shown, path]);
  return region;
}

function NoticeRow({ children, notice = true, className }: { children: ReactNode; notice?: boolean; className?: string }) {
  const region = useRemovalFocus(true);
  return <section ref={region} data-onboarding-notice={notice || undefined} className={className ?? "flex min-w-0 flex-wrap items-center gap-3 border-b border-line py-3 text-base [overflow-wrap:anywhere]"}>{children}</section>;
}

export function OnboardingRows() {
  const context = useContext(Context);
  const state = useWorkspaceState(context?.view.workspaceId);
  const unavailable = useWorkspaceUnavailable(context?.view.workspaceId);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!context || unavailable || state?.status === "suspended") return null;
  const { view, confirmDismissal } = context;
  async function dismiss(key: string) {
    if (pending) return;
    setPending(key); setError(null);
    try {
      const result = await dismissOnboardingNotice(key, view.workspaceId);
      if (!result.success) {
        if (result.code === "NOTICE_INVALID") invalidateOnboarding();
        setError(`${result.error ?? "Couldn’t save the dismissal."} ${result.fix ?? ""}${result.reference ? ` Reference: ${result.reference}.` : ""}`); return;
      }
      // Confirmation is monotone: it only removes this user's committed dismissal.
      // An unknown result keeps the notice; an older read cannot resurrect a confirmed one.
      confirmDismissal(key);
      invalidateOnboarding();
    } catch { setError("Couldn’t confirm the dismissal. Check again or retry; repeating it is safe."); }
    finally { setPending(null); }
  }
  return <>
    {view.notices.map((notice) => <NoticeRow key={notice.key}>
      <p data-notice-heading tabIndex={-1} className="min-w-0 flex-1 text-ink-2">{notice.text}{" "}<Link className="text-accent-text underline visited:text-ink-2" href={notice.href}>{notice.label}</Link></p>
      <button data-onboarding-dismiss type="button" aria-label={notice.kind === "instance-setup" ? "Dismiss install setup notice" : "Dismiss invite-link change notice"} aria-disabled={pending !== null} onClick={() => void dismiss(notice.key)} className="min-h-11 shrink-0 px-2 text-ink-2 underline">{pending === notice.key ? "Dismissing…" : "Dismiss"}</button>
    </NoticeRow>)}
    {view.workspace?.ownerDeactivated && <p className="border-b border-line py-3 text-base text-ink-2 [overflow-wrap:anywhere]">This workspace’s owner is deactivated; ask an administrator to transfer ownership.{view.workspace.contact ? ` Contact ${view.workspace.contact}.` : " No public contact is configured. Ask whoever runs this install."}</p>}
    {error && <p role="status" className="py-2 text-base text-shut">{error}</p>}
  </>;
}

export function FirstTeamHelp() {
  const context = useContext(Context);
  const state = useWorkspaceState(context?.view.workspaceId);
  const unavailable = useWorkspaceUnavailable(context?.view.workspaceId);
  const workspace = context?.view.workspace;
  const origin = useAppOrigin();
  const shown = !unavailable && state?.status !== "suspended" && !!workspace?.firstTeamPending && !!workspace.invitePath;
  if (!shown) return null;
  return <NoticeRow notice={false} className="mb-5 min-w-0 border-b border-line py-4 text-base">
    <p className="mb-3 text-ink">Huddle Cafe works when your team is here. Send this link.</p>
    <CopyField label="Invite link" value={`${origin}${workspace!.invitePath}`} />
  </NoticeRow>;
}
