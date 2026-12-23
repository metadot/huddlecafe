"use client";

import { useState, useEffect } from "react";
import { getWorkspaceMembers } from "@/actions/workspaces";
import { inviteToOffice } from "@/actions/messages";
import { workspacePath } from "@/lib/slug";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Input } from "@/components/ui/input";
import { Check, Copy, Send, Users } from "lucide-react";
import { cn } from "@/lib/utils";
import { getOfficeRoomName } from "@/lib/livekit";
import { createPollGate } from "@/lib/poll-gate";
import { statusWords } from "@/lib/presence";
import { PresenceAvatar } from "@/components/presence/presence-avatar";
import { usePresence } from "@/components/presence/presence-provider";

interface Member {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  role: string;
  joinedAt: Date;
}

interface InviteMemberToRoomDialogProps {
  workspaceId: string;
  workspaceSlug: string;
  officeId: string;
  officeName: string;
  /** The trigger. Optional so a caller can keep the dialog (and an open
   * invite) mounted while its trigger comes and goes. */
  children?: React.ReactNode;
  /** Where focus goes when the dialog closes (Radix's onCloseAutoFocus). */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * One person you can ask in, shown as everywhere else in Huddle Cafe: their face
 * and how they are (status line, else Online, Away...), never their email.
 */
export function InviteeRow({ member, officeId, session, sent, onSent }: {
  member: Pick<Member, "id" | "name" | "email" | "avatarUrl">;
  officeId: string;
  session: string;
  sent?: boolean;
  onSent?: (memberId: string, session: string) => void;
}) {
  const presence = usePresence();
  const status = presence.statusOf(member.id);
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg bg-raised p-3 transition-colors hover:bg-raised-hover">
      <div className="flex min-w-0 items-center gap-3">
        <PresenceAvatar name={member.name} seed={member.id} avatarUrl={member.avatarUrl} status={status} ring="ring-raised" />
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-ink">{member.name}</p>
          <p className="truncate text-xs text-ink-2">{statusWords(status, presence.lineOf(member.id))}</p>
        </div>
      </div>
      <InviteButton officeId={officeId} memberId={member.id} memberName={member.name || member.email} session={session}
        sent={sent} onSent={onSent} />
    </div>
  );
}

/**
 * Ask one person in: a private message with the room's link, sent from the
 * server so it reaches them wherever they are (push included). `session`
 * names this opening of the dialog, so a retry after an error carries the
 * same send key and a message that did land is never sent twice.
 */
export function InviteButton({
  officeId,
  memberId,
  memberName,
  session,
  sent = false,
  onSent,
  label = "Invite",
}: {
  officeId: string;
  memberId: string;
  memberName: string;
  session: string;
  /**
   * Already invited in this opening of the dialog. A row can go and come
   * back (they walked in and out); it stays sent rather than offering an
   * Invite that would replay the same send and reach nobody.
   */
  sent?: boolean;
  /** Told which opening the send belonged to: one can finish after the dialog closed. */
  onSent?: (memberId: string, session: string) => void;
  /** What the button says before it is pressed. */
  label?: string;
}) {
  const [state, setState] = useState<"idle" | "sending" | "sent">(sent ? "sent" : "idle");
  const [error, setError] = useState<string | null>(null);

  const send = async () => {
    setState("sending");
    setError(null);
    try {
      const result = await inviteToOffice(officeId, memberId, `invite-${session}-${memberId}`);
      if (result.success) {
        setState("sent");
        onSent?.(memberId, session);
      } else {
        setState("idle");
        setError(result.error);
      }
    } catch {
      setState("idle");
      setError("Couldn't reach the server. Try again.");
    }
  };

  return (
    <div className="flex shrink-0 flex-col items-end gap-1">
      <Button
        size="sm"
        variant="ghost"
        onClick={send}
        disabled={state !== "idle"}
        aria-label={state === "sent" ? `Invited ${memberName}` : `${label} ${memberName}`}
        className={cn(
          "text-ink-2 hover:bg-raised-hover hover:text-ink",
          state === "sent" && "text-open hover:text-open disabled:opacity-100"
        )}
      >
        {state === "sent" ? (
          <>
            <Check className="mr-1 h-4 w-4" />
            Sent
          </>
        ) : (
          <>
            <Send className="mr-1 h-4 w-4" />
            {state === "sending" ? "Sending…" : label}
          </>
        )}
      </Button>
      {error ? (
        <p role="alert" className="max-w-48 text-right text-[11px] leading-4 text-shut">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** How often the open dialog re-reads who is in the room, as the room list polls. */
const PARTICIPANTS_REFRESH_MS = 5_000;

export function InviteMemberToRoomDialog({
  workspaceId,
  workspaceSlug,
  officeId,
  officeName,
  children,
  onCloseAutoFocus,
}: InviteMemberToRoomDialogProps) {
  const [open, setOpen] = useState(false);
  // A fresh name for each opening: its invites' send keys, see InviteButton.
  const [session, setSession] = useState("");
  // Who has been invited, as "<opening>:<member>", so a row that goes and
  // comes back stays sent, and a send from an earlier opening (finishing
  // after the dialog closed) counts for nothing in this one.
  const [invited, setInvited] = useState<string[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [currentParticipants, setCurrentParticipants] = useState<string[]>([]);

  const roomLink = typeof window !== "undefined"
    ? `${window.location.origin}${workspacePath(workspaceSlug, "office", officeId)}`
    : "";

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const roomName = getOfficeRoomName(officeId);
    // Who is in the room changes while the dialog is open: someone who walks
    // in stops being offered, so nobody already inside gets "Join me".
    // One refresh at a time, as the room list polls: a slow answer still
    // lands, and one that stalls is replaced after a while, its late answer
    // dropped rather than putting someone who walked in back on offer.
    const gate = createPollGate();
    const refreshParticipants = async () => {
      const token = gate.begin();
      if (token === null) return;
      try {
        const response = await fetch(`/api/livekit/participants?rooms=${roomName}`);
        if (!response.ok || cancelled || !gate.isCurrent(token)) return;
        const data = await response.json();
        if (cancelled || !gate.isCurrent(token)) return;
        const participants: { identity: string }[] = data.participants?.[roomName] || [];
        setCurrentParticipants(participants.map((p) => p.identity));
      } catch {
        // The next refresh tries again; the list stays as it was.
      } finally {
        gate.end(token);
      }
    };

    async function fetchData() {
      setIsLoading(true);
      try {
        const workspaceMembers = await getWorkspaceMembers(workspaceId);
        if (!cancelled) setMembers(workspaceMembers as Member[]);
        await refreshParticipants();
      } catch (error) {
        console.error("Failed to fetch data:", error);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }

    void fetchData();
    const timer = window.setInterval(() => void refreshParticipants(), PARTICIPANTS_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, workspaceId, officeId]);

  const getInitials = (name: string) => {
    return name
      .split(" ")
      .map((n) => n[0])
      .join("")
      .toUpperCase()
      .slice(0, 2);
  };

  const handleCopyRoomLink = async () => {
    await navigator.clipboard.writeText(roomLink);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2000);
  };

  // Filter out members who are already in the room
  const availableMembers = members.filter(
    (member) => !currentParticipants.includes(member.id)
  );
  const membersInRoom = members.filter(
    (member) => currentParticipants.includes(member.id)
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setSession(`${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`);
        }
        setOpen(next);
      }}
    >
      {children ? <DialogTrigger asChild>{children}</DialogTrigger> : null}
      <DialogContent className="bg-surface border-line max-w-md" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle className="text-ink">
            Ask someone into {officeName}
          </DialogTitle>
          <DialogDescription className="text-ink-2">
            Invite someone and they get a private message with a link to this room. Or copy the link.
          </DialogDescription>
        </DialogHeader>

        <div className="mt-4 space-y-4">
          <div className="space-y-1.5">
            <p className="text-sm font-medium text-ink-2">Invite link</p>
            <div className="flex gap-2">
              <Input
                value={roomLink}
                readOnly
                onFocus={(e) => e.currentTarget.select()}
                className="bg-raised border-line text-ink"
              />
              <Button
                type="button"
                onClick={handleCopyRoomLink}
                variant="outline"
                aria-label="Copy invite link"
                className="shrink-0 border-line text-ink-2 hover:text-ink hover:bg-raised"
              >
                {copiedLink ? (
                  <>
                    <Check className="h-4 w-4 text-open" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-4 w-4" />
                    Copy
                  </>
                )}
              </Button>
            </div>
          </div>

          {isLoading ? (
            <div className="flex items-center justify-center py-8">
              {/* design-allow: a spinner is round because it turns */}
              <div className="h-6 w-6 animate-spin rounded-full border-2 border-accent-text border-t-transparent" />
            </div>
          ) : availableMembers.length === 0 && membersInRoom.length === members.length ? (
            <div className="text-center py-8">
              <Users className="h-12 w-12 text-ink-3 mx-auto mb-3" />
              <p className="text-ink-2">All members are already in this room</p>
            </div>
          ) : availableMembers.length === 0 ? (
            <div className="text-center py-8">
              <Users className="h-12 w-12 text-ink-3 mx-auto mb-3" />
              <p className="text-ink-2">No other members available to invite</p>
            </div>
          ) : (
            <>
              <div className="max-h-64 overflow-y-auto space-y-2">
                {availableMembers.map((member) => (
                  <InviteeRow key={member.id} member={member} officeId={officeId} session={session}
                    sent={invited.includes(`${session}:${member.id}`)}
                    onSent={(id, sentIn) => setInvited((sends) => [...sends, `${sentIn}:${id}`])} />
                ))}
              </div>

              {membersInRoom.length > 0 && (
                <div className="pt-4 border-t border-line">
                  <p className="text-xs text-ink-3 mb-2">Already in room:</p>
                  <div className="flex flex-wrap gap-2">
                    {membersInRoom.map((member) => (
                      <div
                        key={member.id}
                        className="flex items-center gap-2 px-2 py-1 rounded-sm bg-raised text-sm text-ink-2"
                      >
                        <Avatar className="h-5 w-5">
                          <AvatarFallback className="bg-open text-xs text-canvas">
                            {getInitials(member.name)}
                          </AvatarFallback>
                        </Avatar>
                        <span>{member.name}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
