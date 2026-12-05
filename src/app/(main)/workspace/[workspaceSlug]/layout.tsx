import { getCurrentUser } from "@/lib/auth";
import { memberWorkspaceStateForSegment } from "@/lib/workspace-state";
import { notFound, redirect } from "next/navigation";
import { WorkspaceStateProvider, WorkspaceRecovery } from "@/components/workspace/workspace-state-provider";
import { ThemeSync } from "@/components/workspace/theme-sync";
import { isThemeId } from "@/lib/themes";
import { db } from "@/lib/db";
import { readOnboarding } from "@/lib/onboarding";
import { OnboardingProvider } from "@/components/workspace/onboarding-provider";

export default async function WorkspaceLayout({ children, params }: { children: React.ReactNode; params: Promise<{ workspaceSlug: string }> }) {
  const user = await getCurrentUser(); if (!user) redirect("/login");
  const { workspaceSlug } = await params;
  const state = memberWorkspaceStateForSegment(user.id, workspaceSlug); if (!state) notFound();
  return <>
    {isThemeId(state.theme) ? <ThemeSync theme={state.theme} /> : null}
    <OnboardingProvider initial={readOnboarding(db, user.id, state.id)}><WorkspaceStateProvider initial={state}>{state.status === "suspended" ? <WorkspaceRecovery state={state} /> : children}</WorkspaceStateProvider></OnboardingProvider>
  </>;
}
