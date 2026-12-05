"use client";

import { useWorkspaceState } from "./workspace-state-store";
import { WorkspaceSettingsButton } from "./workspace-settings-button";
import type { MemberWorkspaceState } from "@/lib/workspace-state-types";
import { OnboardingRows } from "./onboarding-provider";

export function WorkspaceNoticeContent({ state }: { state: MemberWorkspaceState | null }) {
  if (!state || state.status === "suspended" || (state.status === "open" && !state.notice)) return null;
  return <section aria-label="Workspace status" className="mb-5 min-w-0 border-b border-line py-3 text-sm leading-6 text-ink-2">
    {state.status === "closed" ? <p role="status">This workspace’s rooms are closed. {state.role === "owner" ? "Open workspace settings or contact the operator." : "Ask its owner."}</p> : null}
    {state.notice ? <p className="max-w-prose whitespace-normal break-words">
      {state.notice.text}{" "}
      {state.notice.link_url ? <a href={state.notice.link_url} referrerPolicy="no-referrer" rel="noreferrer" className="inline-flex min-h-11 items-center text-accent-text underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text">{state.notice.link_label}</a> : state.role === "admin" ? "Ask the owner." : null}
    </p> : null}
    {state.role === "owner" && state.status === "closed" && state.settingsLinkLabel ? <WorkspaceSettingsButton workspaceId={state.id} workspaceSlug={state.slug} label={state.settingsLinkLabel} /> : null}
  </section>;
}
export function WorkspaceStateNotice({ workspaceId }: { workspaceId: string }) {
  return <><WorkspaceNoticeContent state={useWorkspaceState(workspaceId)} /><OnboardingRows /></>;
}
