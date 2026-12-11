"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Bell, Code, DoorOpen, LogOut, Palette, ShieldCheck, UserRound, Volume2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { workspacePath } from "@/lib/slug";
import type { Office } from "@/actions/offices";
import { OfficeSettingsDialog } from "@/components/office/office-settings-dialog";
import { signOut } from "@/actions/auth";
import { releasePush } from "@/lib/push/client";

/**
 * The sections of Your settings, in the order they are shown. Adding a
 * section later is one row here and one page beside the others.
 */
const navItems = [
  { label: "Profile", segment: "profile", icon: UserRound },
  { label: "Appearance", segment: "appearance", icon: Palette },
  { label: "Chat sounds", segment: "sounds", icon: Volume2 },
  { label: "Notifications", segment: "notifications", icon: Bell },
];

export function UserSettingsNav({ workspaceSlug, ownOffice, canDeleteRoom = false, sourceCodeUrl, buildLabel, instanceAdmin = false }: { workspaceSlug: string; ownOffice?: Office | null; canDeleteRoom?: boolean; sourceCodeUrl: string; /** Which build this server runs (lib/build-info.ts). */ buildLabel: string; /** Offer Instance settings: only to the install's admins. */ instanceAdmin?: boolean }) {
  const pathname = usePathname();

  return (
    <nav
      aria-label="Your settings"
      className="flex shrink-0 flex-col border-b border-line p-2 sm:w-56 sm:border-b-0 sm:border-r sm:px-3 sm:pt-3 sm:[padding-bottom:calc(var(--voice-panel-height,4.5rem)+0.75rem)]"
    >
      {/* On a phone the sections scroll sideways in one row, and the source
          link and Sign out get a row of their own below, always in view. */}
      <ul className="flex gap-1 overflow-x-auto sm:flex-col sm:overflow-visible">
        {navItems.map((item) => {
          const href = workspacePath(workspaceSlug, "user-settings", item.segment);
          const isActive = pathname === href;

          return (
            <li key={item.label}>
              <Link
                href={href}
                aria-current={isActive ? "page" : undefined}
                className={cn(
                  "flex h-10 items-center gap-2.5 whitespace-nowrap rounded-sm px-3 text-sm transition-colors",
                  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text",
                  isActive
                    ? "bg-raised font-medium text-ink shadow-[inset_2px_0_0_var(--accent)]"
                    : "text-ink-2 hover:bg-raised hover:text-ink"
                )}
              >
                <item.icon aria-hidden className="h-4 w-4 shrink-0" />
                {item.label}
              </Link>
            </li>
          );
        })}
        {ownOffice ? (
          <li>
            <OfficeSettingsDialog office={ownOffice} workspaceSlug={workspaceSlug} canDelete={canDeleteRoom}>
              <button
                type="button"
                className="flex h-10 w-full items-center gap-2.5 whitespace-nowrap rounded-sm px-3 text-sm text-ink-2 transition-colors hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
              >
                <DoorOpen aria-hidden className="h-4 w-4 shrink-0" />
                Your room setup
              </button>
            </OfficeSettingsDialog>
          </li>
        ) : null}
      </ul>
      <div className="mt-1 flex flex-wrap justify-end gap-1 sm:mt-auto sm:flex-col sm:justify-start">
        {/* Inside a workspace the user bar stands where the rail's account
            menu would, so the install's admins reach their page from here. */}
        {instanceAdmin ? (
          <Link
            href="/admin"
            className="flex h-10 shrink-0 items-center gap-2.5 whitespace-nowrap rounded-sm px-3 text-sm text-ink-2 transition-colors hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
          >
            <ShieldCheck aria-hidden className="h-4 w-4 shrink-0" />
            Instance settings
          </Link>
        ) : null}
        {/* The AGPL asks a modified copy run over a network to offer its users
            its source; this link is that offer (lib/source-code.ts). */}
        <a
          href={sourceCodeUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="flex h-10 shrink-0 items-center gap-2.5 whitespace-nowrap rounded-sm px-3 text-sm text-ink-2 transition-colors hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
        >
          <Code aria-hidden className="h-4 w-4 shrink-0" />
          Source code
        </a>
        {/* Sign out lives here, at the foot of the nav: the user bar's cog
            leads to these settings from every view, so this is the one place
            it is always reachable. Push is released first, as in the rail
            menu, so this browser stops hearing about the next person's DMs. */}
        <button
          type="button"
          onClick={async () => { await releasePush().catch(() => {}); await signOut(); }}
          className="flex h-10 shrink-0 items-center gap-2.5 whitespace-nowrap rounded-sm px-3 text-sm text-shut transition-colors hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
        >
          <LogOut aria-hidden className="h-4 w-4 shrink-0" />
          Sign out
        </button>
        {/* Last and quiet: read it out, or copy it, when asking for help.
            It leads to what changed in this release and the ones before. */}
        <Link
          data-build
          href="/changelog"
          title="What's new"
          className="annot flex min-h-10 items-center rounded-sm px-3 text-ink-3 transition-colors hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
        >
          Version {buildLabel}
        </Link>
      </div>
    </nav>
  );
}
