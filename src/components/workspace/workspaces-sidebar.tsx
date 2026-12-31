"use client";

import { useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { type WorkspaceWithMemberCount } from "@/actions/workspaces";
import { type User } from "@/lib/db/schema";
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { CreateWorkspaceDialog } from "./create-workspace-dialog";
import { JoinWorkspaceDialog } from "./join-workspace-dialog";
import { UserMenuContent } from "./user-menu-content";
import { isMessagesPath, useChatPanel } from "@/components/chat/chat-panel";
import { useDrawerHidden } from "@/components/layout/nav-drawer";
import { PresenceAvatar } from "@/components/presence/presence-avatar";
import { usePresence } from "@/components/presence/presence-provider";
import { initials } from "@/lib/avatar";
import { statusWords } from "@/lib/presence";
import { workspacePath } from "@/lib/slug";
import { Plus, UserPlus, MessageCircle, Home, Wrench, AudioLines } from "lucide-react";
import { cn } from "@/lib/utils";

const subscribeToNothing = () => () => {};

interface WorkspacesSidebarProps {
  workspaces: WorkspaceWithMemberCount[];
  user: User;
  /** False when the install keeps workspace creation to its administrators. */
  canCreateWorkspace: boolean;
  /** Whether the account menu offers Instance settings. */
  instanceAdmin?: boolean;
  recordingWorkspaceId?: string;
}

export function WorkspacesSidebar({ workspaces, user, canCreateWorkspace, instanceAdmin = false, recordingWorkspaceId }: WorkspacesSidebarProps) {
  const pathname = usePathname();
  const [isJoinDialogOpen, setIsJoinDialogOpen] = useState(false);
  const chat = useChatPanel();
  const onMessages = isMessagesPath(pathname);
  const presence = usePresence();
  const ownStatus = statusWords(presence.statusOf(user.id), presence.lineOf?.(user.id));
  // Off the screen in the closed drawer: visible to nobody, so not tabbable.
  const drawerHidden = useDrawerHidden();

  // Prevent hydration mismatch with Radix UI components: false on the server
  // and during hydration, true afterwards.
  const isMounted = useSyncExternalStore(
    subscribeToNothing,
    () => true,
    () => false
  );

  const railItem =
    "flex h-11 items-center gap-3 rounded-panel transition-[transform,background-color,color] duration-100 active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text";
  const railItemLayout = "mx-auto w-11 justify-center";
  // The rail never widens (a user report: the hover expansion shoved the
  // whole office sideways). Each entry names itself in a floating card instead, the
  // way the profile popover floats: a surface, a hairline, the popover shadow.
  const card = "border border-line bg-surface px-3 py-2 text-ink shadow-pop";

  // HQ is the floor of the workspace you are looking at (falling back to
  // your first one off a workspace route), a rail entry like Messages.
  const currentWorkspace =
    workspaces.find((workspace) => {
      const href = workspacePath(workspace.slug);
      return pathname === href || pathname.startsWith(`${href}/`);
    }) ?? workspaces[0];
  const hqHref = currentWorkspace ? workspacePath(currentWorkspace.slug) : null;
  const messagesHref = currentWorkspace ? workspacePath(currentWorkspace.slug, "chat") : "/chat";
  const onHq = hqHref !== null && pathname === hqHref;
  const onDevTools = pathname === "/dev" || pathname.startsWith("/dev/");
  const recordingsHref = currentWorkspace && currentWorkspace.id === recordingWorkspaceId
    ? workspacePath(currentWorkspace.slug, "recordings") : null;

  return (
    <div
      data-workspace-rail
      id="huddlecafe-nav-drawer"
      inert={drawerHidden}
      className="flex w-20 shrink-0 flex-col overflow-hidden border-r border-line bg-canvas"
    >
      {/* Brand */}
      <div className="flex h-14 shrink-0 items-center justify-center px-2">
        <span
          data-rail-logo
          aria-hidden
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-sm bg-accent text-[13px] font-bold text-accent-ink"
        >
          D
        </span>
      </div>

      {/* HQ: the floor of the workspace you are in, above Messages. */}
      {hqHref ? (
        <div className="px-3 pb-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <Link href={hqHref}
                aria-label="HQ"
                aria-current={onHq ? "page" : undefined}
                className={cn(railItem, railItemLayout, "relative",
                  onHq
                    ? "bg-raised text-ink"
                    : "text-ink-2 hover:bg-raised-hover hover:text-ink")}>
                {onHq ? (
                  <span aria-hidden className="absolute -left-3 top-1/2 h-6 w-[3px] -translate-y-1/2 bg-accent" />
                ) : null}
                <Home aria-hidden className="h-[18px] w-[18px] shrink-0" />
              </Link>
            </TooltipTrigger>
            <TooltipContent side="right" sideOffset={10} className={card}>HQ</TooltipContent>
          </Tooltip>
        </div>
      ) : null}

      {/* Private messages, and only those: a page of their own, with the
          conversation list standing where a workspace's room list stands. */}
      <div className="px-3 pb-2">
        <Tooltip>
          <TooltipTrigger asChild>
            <Link href={messagesHref}
              aria-label={`Messages${chat.totalUnread ? `, ${chat.totalUnread} unread` : ""}`}
              aria-current={onMessages ? "page" : undefined}
              className={cn(railItem, railItemLayout, "relative",
                onMessages
                  ? "bg-raised text-ink"
                  : "text-ink-2 hover:bg-raised-hover hover:text-ink")}>
              {onMessages ? (
                <span aria-hidden className="absolute -left-3 top-1/2 h-6 w-[3px] -translate-y-1/2 bg-accent" />
              ) : null}
              <MessageCircle aria-hidden className="h-[18px] w-[18px] shrink-0" />
              {chat.totalUnread ? (
                <span className="absolute -right-0.5 -top-0.5 rounded-xs bg-accent px-1.5 py-px text-[10px] font-bold tabular-nums text-accent-ink">
                  {chat.totalUnread > 99 ? "99+" : chat.totalUnread}
                </span>
              ) : null}
            </Link>
          </TooltipTrigger>
          <TooltipContent side="right" sideOffset={10} className={card}>Messages{chat.totalUnread ? ` · ${chat.totalUnread} unread` : ""}</TooltipContent>
        </Tooltip>
      </div>

      {recordingsHref && <div className="px-3 pb-2">
        <Tooltip>
          <TooltipTrigger asChild>
            <Link href={recordingsHref} aria-label="Meeting recordings"
              aria-current={pathname === recordingsHref ? "page" : undefined}
              className={cn(railItem, railItemLayout, pathname === recordingsHref ? "bg-raised text-ink" : "text-ink-2 hover:bg-raised-hover hover:text-ink")}>
              <AudioLines aria-hidden className="h-[18px] w-[18px] shrink-0" />
            </Link>
          </TooltipTrigger>
          <TooltipContent side="right" sideOffset={10} className={card}>Meeting recordings</TooltipContent>
        </Tooltip>
      </div>}

      <div className="mx-3 h-px shrink-0 bg-line" />

      {/* Workspaces */}
      <div
        data-rail-list
        className="min-h-0 flex-1 space-y-1 overflow-y-auto overflow-x-hidden px-3 py-3"
      >
        {workspaces.map((workspace) => {
          const href = workspacePath(workspace.slug);
          const isActive = pathname === href || pathname.startsWith(`${href}/`);
          const unread = chat.unreadByWorkspace[workspace.id] ?? 0;
          return (
            <Tooltip key={workspace.id}>
              <TooltipTrigger asChild>
                <Link
                  href={href}
                  // Only the workspace on screen is prefetched. The proxy remembers
                  // the workspace of every page request for the theme, and cannot
                  // tell a prefetch from a visit, so prefetching another workspace
                  // here would dress the pages outside any workspace in its palette.
                  prefetch={isActive ? undefined : false}
                  aria-label={unread ? `${workspace.name}, ${unread} unread` : workspace.name}
                  aria-current={isActive ? "page" : undefined}
                  className={cn(railItem, railItemLayout, "relative", isActive ? "bg-raised" : "hover:bg-raised-hover")}
                >
                  {isActive ? (
                    <span aria-hidden className="absolute -left-3 top-1/2 h-6 w-[3px] -translate-y-1/2 bg-accent" />
                  ) : null}
                  <span
                    aria-hidden
                    className={cn(
                      "flex h-8 w-8 shrink-0 items-center justify-center rounded-row text-[12px] font-bold transition-colors",
                      isActive ? "bg-accent text-accent-ink" : "bg-raised text-ink-2"
                    )}
                  >
                    {initials(workspace.name)}
                  </span>
                  {unread ? (
                    <span aria-label={`${unread} unread in ${workspace.name}`}
                      className="absolute -bottom-1 -right-1 min-w-5 rounded-xs bg-shut px-1 py-px text-center text-[10px] font-bold tabular-nums text-canvas">
                      {unread > 99 ? "99+" : unread}
                    </span>
                  ) : null}
                </Link>
              </TooltipTrigger>
              <TooltipContent side="right" sideOffset={10} className={cn(card, "max-w-64")}>
                <span className="block break-words text-[13px] font-semibold">{workspace.name}</span>
                <span className="block text-[11px] text-ink-3">
                  {workspace.memberCount} {workspace.memberCount === 1 ? "member" : "members"}
                  {unread ? ` · ${unread} unread` : ""}
                </span>
              </TooltipContent>
            </Tooltip>
          );
        })}

        {/* Add Workspace Button */}
        {!canCreateWorkspace ? null : isMounted ? (
          <Tooltip>
            <CreateWorkspaceDialog>
              <TooltipTrigger asChild>
                <button
                  aria-label="Create a workspace"
                  className={cn(railItem, railItemLayout, "border border-dashed border-line text-ink-3 hover:border-accent-text/60 hover:text-accent-text")}
                >
                  <Plus aria-hidden className="h-[18px] w-[18px] shrink-0" />
                </button>
              </TooltipTrigger>
            </CreateWorkspaceDialog>
            <TooltipContent side="right" sideOffset={10} className={card}>Create a workspace</TooltipContent>
          </Tooltip>
        ) : (
          <div className={cn(railItem, railItemLayout, "border border-dashed border-line text-ink-3")}>
            <Plus aria-hidden className="h-[18px] w-[18px] shrink-0" />
          </div>
        )}

        {/* Join Workspace Button */}
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              onClick={() => setIsJoinDialogOpen(true)}
              aria-label="Join a workspace"
              className={cn(railItem, railItemLayout, "border border-dashed border-line text-ink-3 hover:border-open/60 hover:text-open")}
            >
              <UserPlus aria-hidden className="h-[18px] w-[18px] shrink-0" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="right" sideOffset={10} className={card}>Join a workspace</TooltipContent>
        </Tooltip>
      </div>

      {/* The pages it leads to exist on the development server only (next.config.ts).
          globals.css lifts it clear of the voice panel. */}
      {process.env.NODE_ENV === "development" ? (
        <div data-rail-dev-tools className="shrink-0 border-t border-line px-3 py-2">
          <Tooltip>
            <TooltipTrigger asChild>
              <Link href="/dev"
                aria-label="Dev tools"
                aria-current={onDevTools ? "page" : undefined}
                className={cn(railItem, railItemLayout, "relative",
                  onDevTools
                    ? "bg-raised text-ink"
                    : "text-ink-2 hover:bg-raised-hover hover:text-ink")}>
                {onDevTools ? (
                  <span aria-hidden className="absolute -left-3 top-1/2 h-6 w-[3px] -translate-y-1/2 bg-accent" />
                ) : null}
                <Wrench aria-hidden className="h-[18px] w-[18px] shrink-0" />
              </Link>
            </TooltipTrigger>
            <TooltipContent side="right" sideOffset={10} className={card}>Dev tools</TooltipContent>
          </Tooltip>
        </div>
      ) : null}

      {/* User menu (hidden by globals.css while the voice panel shows the same avatar) */}
      <div data-rail-user-menu className="shrink-0 border-t border-line p-3">
        {isMounted ? (
          <Tooltip>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <TooltipTrigger asChild>
                  <button aria-label={`${user.name}, account menu`} className={cn(railItem, railItemLayout, "hover:bg-raised")}>
                    <PresenceAvatar
                      name={user.name}
                      seed={user.id}
                      avatarUrl={user.avatarUrl}
                      status={presence.statusOf(user.id)}
                      ring="ring-canvas"
                    />
                  </button>
                </TooltipTrigger>
              </DropdownMenuTrigger>
              <UserMenuContent name={user.name} email={user.email} instanceAdmin={instanceAdmin} />
            </DropdownMenu>
            <TooltipContent side="right" sideOffset={10} className={cn(card, "max-w-64")}>
              <span className="block truncate text-[13px] font-semibold">{user.name}</span>
              {/* How you are, not your address: your line, else your status. */}
              <span className="block truncate text-[11px] text-ink-3">{ownStatus}</span>
            </TooltipContent>
          </Tooltip>
        ) : (
          <div className={cn(railItem, railItemLayout)}>
            <PresenceAvatar name={user.name} seed={user.id} avatarUrl={user.avatarUrl} ring="ring-canvas" />
          </div>
        )}
      </div>

      {/* Join Workspace Dialog */}
      <JoinWorkspaceDialog
        open={isJoinDialogOpen}
        onOpenChange={setIsJoinDialogOpen}
      />
    </div>
  );
}
