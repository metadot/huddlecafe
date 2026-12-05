"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  removeWorkspaceMember,
  setMemberTenancy,
  updateWorkspaceMemberRole,
  type WorkspaceRole,
  type WorkspaceTenancy,
} from "@/actions/workspaces";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { InvitePeople } from "@/components/workspace/invite-people";
import { Loader2, UserMinus, ChevronDown, X, DoorOpen } from "lucide-react";

const ROLE_LABELS: Record<WorkspaceRole, string> = {
  owner: "Owner",
  admin: "Admin",
  user: "User",
};

// Tenancy is a different axis from role: role is authority over the workspace,
// tenancy is whether you get a room. A teacher is a tenant and her students are
// visitors, all of them regular users.
const TENANCY_LABELS: Record<WorkspaceTenancy, string> = {
  tenant: "Has a room",
  visitor: "Visitor",
};

interface Member {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  role: WorkspaceRole;
  tenancy: WorkspaceTenancy;
  joinedAt: Date;
}

/**
 * The roles a viewer may pick for one member's row, or null for a plain
 * label. The owner changes anyone's role but their own; an admin may only
 * make a user an admin (the server enforces the same), so an admin gets a
 * menu on users' rows alone, without Owner.
 */
function roleChoicesFor({ isOwner, canManage, role }: {
  isOwner: boolean;
  canManage: boolean;
  role: WorkspaceRole;
}): WorkspaceRole[] | null {
  if (isOwner) {
    if (role === "owner") return null;
    return ["owner", "admin", "user"];
  }
  if (canManage && role === "user") return ["admin", "user"];
  return null;
}

interface WorkspaceUsersContentProps {
  workspaceId: string;
  inviteCode: string;
  isOwner: boolean;
  canManage: boolean;
  members: Member[];
  currentUserId: string;
}

export function WorkspaceUsersContent({
  workspaceId,
  inviteCode,
  isOwner,
  canManage,
  members,
  currentUserId,
}: WorkspaceUsersContentProps) {
  const router = useRouter();
  const [isRemoveDialogOpen, setIsRemoveDialogOpen] = useState(false);
  const [memberToRemove, setMemberToRemove] = useState<Member | null>(null);
  const [isRemoving, setIsRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  // Members whose role change is still in flight; several can overlap.
  const [updatingIds, setUpdatingIds] = useState<ReadonlySet<string>>(new Set());
  // Shown when a removed member couldn't be cut off from a live call at once.
  const [removeNotice, setRemoveNotice] = useState<string | null>(null);
  // A failed role change, shown under the member's row.
  const [roleError, setRoleError] = useState<{ memberId: string; message: string } | null>(
    null
  );
  // Ownership transfer can't be undone by the old owner, so it asks first.
  const [transferTarget, setTransferTarget] = useState<Member | null>(null);
  // An admin promoting someone cannot take it back (only the owner demotes an
  // admin), so they confirm first; the owner can undo it and is not asked.
  const [promoteTarget, setPromoteTarget] = useState<Member | null>(null);
  // Members whose tenancy change is still in flight.
  const [tenancyIds, setTenancyIds] = useState<ReadonlySet<string>>(new Set());
  const [tenancyError, setTenancyError] = useState<{ memberId: string; message: string } | null>(
    null
  );
  // Taking away a room deletes it and its chat, so it asks first.
  const [visitorTarget, setVisitorTarget] = useState<Member | null>(null);
  const [, startTransition] = useTransition();

  function getInitials(name: string | null, email: string) {
    if (name) {
      return name
        .split(" ")
        .map((n) => n[0])
        .join("")
        .toUpperCase()
        .slice(0, 2);
    }
    return email[0].toUpperCase();
  }

  function handleRemoveClick(member: Member) {
    setMemberToRemove(member);
    setIsRemoveDialogOpen(true);
    setRemoveError(null);
  }

  async function handleRemove() {
    if (!memberToRemove) return;

    setIsRemoving(true);
    setRemoveError(null);

    try {
      const result = await removeWorkspaceMember(workspaceId, memberToRemove.id);

      if (result.success) {
        setRemoveNotice(
          result.data?.disconnected === false
            ? `${memberToRemove.name || memberToRemove.email} was removed, but we couldn't disconnect them from their call yet. The server keeps trying for about a minute.`
            : null
        );
        setIsRemoveDialogOpen(false);
        setMemberToRemove(null);
        router.refresh();
      } else {
        setRemoveError(result.error || "Failed to remove member");
      }
    } catch {
      setRemoveError("Couldn't reach the server. Try again.");
    } finally {
      setIsRemoving(false);
    }
  }

  function handleRoleChange(member: Member, role: WorkspaceRole) {
    if (role === member.role) return;
    if (role === "owner") {
      setTransferTarget(member);
      return;
    }
    if (role === "admin" && !isOwner) {
      setPromoteTarget(member);
      return;
    }
    changeRole(member, role);
  }

  function changeRole(member: Member, role: WorkspaceRole) {
    setRoleError(null);
    setUpdatingIds((ids) => new Set(ids).add(member.id));

    startTransition(async () => {
      try {
        const result = await updateWorkspaceMemberRole(workspaceId, member.id, role);

        if (result.success) {
          router.refresh();
        } else {
          setRoleError({
            memberId: member.id,
            message: result.error || "Failed to update role",
          });
        }
      } catch {
        setRoleError({ memberId: member.id, message: "Couldn't reach the server. Try again." });
      } finally {
        setUpdatingIds((ids) => {
          const next = new Set(ids);
          next.delete(member.id);
          return next;
        });
      }
    });
  }

  function handleTenancyChange(member: Member, tenancy: WorkspaceTenancy) {
    // No short-circuit on the tenancy this page was rendered with. Someone
    // else may have deleted the room since, leaving a list that says "Has a
    // room" for a member who has none; `setMemberTenancy` is idempotent in
    // both directions precisely so that picking it again puts the room back.
    // Losing a room deletes it, and that room's chat with it.
    if (tenancy === "visitor") {
      setVisitorTarget(member);
      return;
    }
    changeTenancy(member, tenancy);
  }

  function changeTenancy(member: Member, tenancy: WorkspaceTenancy) {
    setTenancyError(null);
    setTenancyIds((ids) => new Set(ids).add(member.id));

    startTransition(async () => {
      try {
        const result = await setMemberTenancy(workspaceId, member.id, tenancy);

        if (result.success) {
          router.refresh();
        } else {
          setTenancyError({
            memberId: member.id,
            message: result.error || "Failed to update whether they have a room",
          });
        }
      } catch {
        setTenancyError({ memberId: member.id, message: "Couldn't reach the server. Try again." });
      } finally {
        setTenancyIds((ids) => {
          const next = new Set(ids);
          next.delete(member.id);
          return next;
        });
      }
    });
  }

  if (!canManage) {
    return (
      <div className="max-w-3xl p-4 sm:p-6 lg:p-8">
        <Card className="bg-surface border-line">
          <CardHeader>
            <CardTitle className="text-ink">Access Denied</CardTitle>
            <CardDescription className="text-ink-2">
              Only workspace owners and admins can manage users.
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  return (
    <div className="max-w-3xl p-4 sm:p-6 lg:p-8 space-y-6">
      {/* Invite */}
      <Card className="bg-surface border-line">
        <CardHeader>
          <CardTitle className="text-ink text-lg">Invite people</CardTitle>
          <CardDescription className="text-ink-2">
            Anyone with the link can join after signing in with their email
          </CardDescription>
        </CardHeader>
        <CardContent>
          <InvitePeople workspaceId={workspaceId} inviteCode={inviteCode} />
        </CardContent>
      </Card>

      {/* Members List */}
      <Card className="bg-surface border-line">
        <CardHeader>
          <CardTitle className="text-ink text-lg">All Users</CardTitle>
          <CardDescription className="text-ink-2">
            Manage users who have access to this workspace
          </CardDescription>
        </CardHeader>
        <CardContent>
          {removeNotice && (
            <div role="status" className="mb-4 flex items-start gap-2 text-sm text-ask">
              <p className="min-w-0 flex-1">{removeNotice}</p>
              <button
                type="button"
                onClick={() => setRemoveNotice(null)}
                aria-label="Dismiss"
                className="-m-1.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-ask hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ask"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          <div className="divide-y divide-line">
            {members.map((member) => {
              const isCurrentOwner = member.role === "owner";
              const roleChoices = roleChoicesFor({ isOwner, canManage, role: member.role });
              const isUpdating = updatingIds.has(member.id);
              const isChangingTenancy = tenancyIds.has(member.id);

              return (
                <div key={member.id} className="py-3 first:pt-0 last:pb-0">
                  <div className="flex items-center justify-between gap-4">
                    <div className="flex items-center gap-3 min-w-0">
                      <Avatar className="h-10 w-10 shrink-0">
                        <AvatarImage src={member.avatarUrl || undefined} />
                        <AvatarFallback className="bg-raised text-ink-2">
                          {getInitials(member.name, member.email)}
                        </AvatarFallback>
                      </Avatar>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-ink truncate">
                            {member.name || member.email}
                          </span>
                          {member.id === currentUserId && (
                            <span className="px-1.5 py-0.5 text-xs font-medium bg-raised-hover/50 text-ink-2 rounded-sm">
                              You
                            </span>
                          )}
                        </div>
                        <p className="text-sm text-ink-2 truncate">
                          {member.email}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {/* Whether they get a room. Owners and admins always
                          keep one (a CHECK insists), so for them it only
                          says so. */}
                      {member.role === "user" ? (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              disabled={isChangingTenancy}
                              aria-label={`Change whether ${member.name || member.email} has a room, currently ${TENANCY_LABELS[member.tenancy]}`}
                              className="flex items-center gap-1.5 rounded-sm border border-line bg-raised px-2.5 py-1 text-xs font-medium text-ink hover:bg-raised-hover transition-colors disabled:opacity-50"
                            >
                              {isChangingTenancy ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <DoorOpen className="h-3.5 w-3.5 text-ink-2" />
                              )}
                              {TENANCY_LABELS[member.tenancy]}
                              <ChevronDown className="h-3.5 w-3.5 text-ink-2" />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent
                            align="end"
                            className="bg-surface border-line text-ink"
                          >
                            <DropdownMenuLabel className="text-ink-2">
                              Room of their own
                            </DropdownMenuLabel>
                            <DropdownMenuRadioGroup
                              value={member.tenancy}
                              onValueChange={(value) =>
                                handleTenancyChange(member, value as WorkspaceTenancy)
                              }
                            >
                              <DropdownMenuRadioItem value="tenant">
                                {TENANCY_LABELS.tenant}
                              </DropdownMenuRadioItem>
                              <DropdownMenuRadioItem value="visitor">
                                {TENANCY_LABELS.visitor}
                              </DropdownMenuRadioItem>
                            </DropdownMenuRadioGroup>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : (
                        <span
                          title="Anyone who runs this workspace always keeps a room"
                          className="px-2 py-1 text-xs font-medium rounded-sm bg-raised text-ink-2"
                        >
                          {TENANCY_LABELS.tenant}
                        </span>
                      )}

                      {/* The owner changes any role but their own; an admin
                          may only make a user an admin, so they get a menu on
                          users' rows alone, without Owner. Everyone else sees
                          roles without changing them. */}
                      {roleChoices ? (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              disabled={isUpdating}
                              aria-label={`Change role for ${member.name || member.email}, currently ${ROLE_LABELS[member.role]}`}
                              className="flex items-center gap-1.5 rounded-md border border-line bg-raised px-2.5 py-1 text-xs font-medium text-ink hover:bg-raised-hover transition-colors disabled:opacity-50"
                            >
                              {isUpdating ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : null}
                              {ROLE_LABELS[member.role]}
                              <ChevronDown className="h-3.5 w-3.5 text-ink-2" />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent
                            align="end"
                            className="bg-surface border-line text-ink"
                          >
                            <DropdownMenuLabel className="text-ink-2">
                              Change role
                            </DropdownMenuLabel>
                            <DropdownMenuRadioGroup
                              value={member.role}
                              onValueChange={(value) =>
                                handleRoleChange(member, value as WorkspaceRole)
                              }
                            >
                              {roleChoices.map((choice) => (
                                <DropdownMenuRadioItem key={choice} value={choice}>
                                  {ROLE_LABELS[choice]}
                                </DropdownMenuRadioItem>
                              ))}
                            </DropdownMenuRadioGroup>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : (
                        <span
                          className={
                            isCurrentOwner
                              ? "px-2 py-1 text-xs font-medium rounded-sm border border-accent-text text-accent-text"
                              : "px-2 py-1 text-xs font-medium rounded-sm bg-raised text-ink-2"
                          }
                        >
                          {ROLE_LABELS[member.role]}
                        </span>
                      )}

                      {member.id !== currentUserId &&
                        !isCurrentOwner &&
                        (isOwner || member.role !== "admin") && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleRemoveClick(member)}
                          aria-label={`Remove ${member.name || member.email}`}
                          title={`Remove ${member.name || member.email}`}
                          className="text-ink-2 hover:bg-shut hover:text-canvas"
                        >
                          <UserMinus className="h-4 w-4" />
                        </Button>
                      )}
                    </div>
                  </div>
                  {roleError?.memberId === member.id && (
                    <p role="alert" className="mt-1 text-right text-xs text-shut">
                      {roleError.message}
                    </p>
                  )}
                  {tenancyError?.memberId === member.id && (
                    <p role="alert" className="mt-1 text-right text-xs text-shut">
                      {tenancyError.message}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </CardContent>
      </Card>

      {/* Remove Member Dialog */}
      <Dialog
        open={isRemoveDialogOpen}
        onOpenChange={(open) => {
          // Stay open while the removal runs, so it can't be started twice.
          if (!isRemoving) setIsRemoveDialogOpen(open);
        }}
      >
        <DialogContent className="bg-surface border-line">
          <DialogHeader>
            <DialogTitle className="text-ink">Remove Member</DialogTitle>
            <DialogDescription className="text-ink-2">
              Are you sure you want to remove{" "}
              <span className="font-semibold text-ink">
                {memberToRemove?.name || memberToRemove?.email}
              </span>{" "}
              from this workspace? They will lose access immediately, and existing
              invite links will stop working.
            </DialogDescription>
          </DialogHeader>

          {removeError && (
            <p className="border-l-2 border-shut pl-3 text-sm text-shut">{removeError}</p>
          )}

          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setIsRemoveDialogOpen(false);
                setMemberToRemove(null);
                setRemoveError(null);
              }}
              disabled={isRemoving}
              className="text-ink-2 hover:text-ink hover:bg-raised"
            >
              Cancel
            </Button>
            <Button
              onClick={handleRemove}
              disabled={isRemoving}
              className=""
            >
              {isRemoving ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Removing...
                </>
              ) : (
                "Remove Member"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* Make Visitor Dialog */}
      <Dialog
        open={visitorTarget !== null}
        onOpenChange={(open) => {
          if (!open) setVisitorTarget(null);
        }}
      >
        <DialogContent className="bg-surface border-line">
          <DialogHeader>
            <DialogTitle className="text-ink">Take away their room</DialogTitle>
            <DialogDescription className="text-ink-2">
              <span className="font-semibold text-ink">
                {visitorTarget?.name || visitorTarget?.email}
              </span>{" "}
              becomes a visitor: still a member, and in other rooms by invitation
              or an accepted knock, but without a room of their own. Their
              personal office and everything said in it are deleted, and anyone
              in it now is dropped from the call. This cannot be undone; giving
              them a room again creates an empty one.
            </DialogDescription>
          </DialogHeader>

          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="ghost"
              onClick={() => setVisitorTarget(null)}
              className="text-ink-2 hover:text-ink hover:bg-raised"
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (visitorTarget) changeTenancy(visitorTarget, "visitor");
                setVisitorTarget(null);
              }}
              variant="destructive"
            >
              Take away their room
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* Admin promotes a user: they cannot undo it, so ask */}
      <Dialog
        open={promoteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setPromoteTarget(null);
        }}
      >
        <DialogContent className="bg-surface border-line">
          <DialogHeader>
            <DialogTitle className="text-ink">Make them an admin</DialogTitle>
            <DialogDescription className="text-ink-2">
              <span className="font-semibold text-ink">
                {promoteTarget?.name || promoteTarget?.email}
              </span>{" "}
              will run this workspace with you: rooms, settings and members.
              Only the owner can make them a user again.
            </DialogDescription>
          </DialogHeader>

          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="ghost"
              onClick={() => setPromoteTarget(null)}
              className="text-ink-2 hover:text-ink hover:bg-raised"
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (promoteTarget) changeRole(promoteTarget, "admin");
                setPromoteTarget(null);
              }}
            >
              Make admin
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* Transfer Ownership Dialog */}
      <Dialog
        open={transferTarget !== null}
        onOpenChange={(open) => {
          if (!open) setTransferTarget(null);
        }}
      >
        <DialogContent className="bg-surface border-line">
          <DialogHeader>
            <DialogTitle className="text-ink">Transfer ownership</DialogTitle>
            <DialogDescription className="text-ink-2">
              Make{" "}
              <span className="font-semibold text-ink">
                {transferTarget?.name || transferTarget?.email}
              </span>{" "}
              the owner of this workspace? You will become an admin, and only the
              new owner can transfer it back.
            </DialogDescription>
          </DialogHeader>

          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="ghost"
              onClick={() => setTransferTarget(null)}
              className="text-ink-2 hover:text-ink hover:bg-raised"
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (transferTarget) changeRole(transferTarget, "owner");
                setTransferTarget(null);
              }}
              className=""
            >
              Transfer ownership
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
