import { getCurrentUser } from "@/lib/auth";
import { ThemeSync } from "@/components/workspace/theme-sync";
import { effectiveTheme } from "@/lib/effective-theme";
import { getOffices } from "@/actions/offices";
import { resolveWorkspaceForPage as resolveWorkspace } from "@/lib/workspace-pages";
import { redirect } from "next/navigation";
import { UserSettingsNav } from "@/components/workspace/user-settings-nav";
import { ArrowLeft } from "lucide-react";
import { workspacePath } from "@/lib/slug";
import { resolvedAvatarUrl } from "@/lib/gravatar";
import { VoicePanel } from "@/components/office/voice-panel";
import Link from "next/link";
import { sourceCodeUrl } from "@/lib/source-code";
import { buildLabel } from "@/lib/build-info";
import { isInstanceAdmin } from "@/lib/instance-admins";

interface UserSettingsLayoutProps {
  children: React.ReactNode;
  params: Promise<{ workspaceSlug: string }>;
}

/**
 * Your settings: the signed-in person's own choices, as opposed to the
 * workspace settings an owner or admin runs. Every member lands here from
 * the cog in the bottom-left user bar; nothing here needs a role.
 */
export default async function UserSettingsLayout({
  children,
  params,
}: UserSettingsLayoutProps) {
  const { workspaceSlug } = await params;
  const user = await getCurrentUser();

  if (!user) {
    redirect("/login");
  }

  const workspaceResult = await resolveWorkspace(workspaceSlug);

  if (!workspaceResult.success || !workspaceResult.data) {
    redirect("/");
  }

  const workspace = workspaceResult.data;
  const ownOffice = (await getOffices(workspace.id)).find(office => office.ownerId === user.id) ?? null;

  return (
    <>
      <ThemeSync theme={effectiveTheme(workspace.myTheme, workspace.theme)} />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas">
        <header
          data-settings-header
          className="flex shrink-0 items-center gap-3 border-b border-line px-4 py-3 sm:px-6"
        >
          <Link
            href={workspacePath(workspace.slug)}
            aria-label={`Back to ${workspace.name}`}
            className="-m-2 flex h-10 w-10 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
          >
            <ArrowLeft aria-hidden className="h-5 w-5" />
          </Link>
          <div className="min-w-0">
            <p className="annot annot-caps truncate text-ink-3">{workspace.name}</p>
            <h1 className="truncate text-lg font-semibold tracking-tight text-ink">Your settings</h1>
          </div>
        </header>

        <div className="flex min-h-0 flex-1 flex-col overflow-auto sm:flex-row sm:overflow-hidden">
          <UserSettingsNav
            workspaceSlug={workspace.slug}
            sourceCodeUrl={sourceCodeUrl()}
            buildLabel={buildLabel()}
            instanceAdmin={isInstanceAdmin(user)}
            ownOffice={ownOffice}
            canDeleteRoom={workspace.isOwner || workspace.role === "admin"}
          />
          <div className="min-w-0 flex-1 sm:overflow-auto">{children}</div>
        </div>
      </div>
      {/*
        The same bottom-left user bar as the room list, reused rather than
        rebuilt: avatar, presence menu, mic/deafen (a call outlives this page)
        and the cog. Its presence is also what hides the rail's own user menu
        (globals.css), so there is only ever one. The panel is fixed and
        spans rail + column; here the column is the 14rem settings nav, not
        the 16rem room list, so say so rather than let it cover content.
        On a phone it has no drawer column to ride, so globals.css lifts
        the marked bar above the rail and scrim when the drawer opens.
      */}
      <div data-settings-user-bar style={{ "--voice-panel-width": "calc(var(--rail-width, 5rem) + 14rem)" } as React.CSSProperties}>
        <VoicePanel
          userId={user.id}
          userName={user.name}
          userAvatarUrl={resolvedAvatarUrl(user)}
          userSettingsHref={workspacePath(workspace.slug, "user-settings")}
        />
      </div>
    </>
  );
}
