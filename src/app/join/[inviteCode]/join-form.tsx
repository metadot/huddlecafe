"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { joinWorkspaceWithFeedback as joinWorkspaceByInvite } from "@/actions/entry-feedback";
import { Button } from "@/components/ui/button";
import { AuthShell, AuthTitle, AuthNote, ExpiredInvite } from "@/components/auth-shell";
import { Loader2 } from "lucide-react";

interface JoinWorkspaceFormProps {
  workspaceName: string;
  memberCount: number | null;
  ownerName?: string | null;
  full?: boolean;
  inviteCode: string;
}

export function JoinWorkspaceForm({
  workspaceName,
  memberCount,
  inviteCode,
  ownerName,
  full: initialFull = false,
}: JoinWorkspaceFormProps) {
  const router = useRouter();
  const [isJoining, setIsJoining] = useState(false);
  const [expired, setExpired] = useState(false);
  const guard = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [full, setFull] = useState(initialFull);

  const handleJoin = async () => {
    if (guard.current) return;
    guard.current = true;
    setIsJoining(true);
    setError(null);

    try {
      const result = await joinWorkspaceByInvite(inviteCode);
      if (result.success && result.data) {
        router.push(result.data.destination);
      } else {
        if (result.code === "INVITE_EXPIRED") setExpired(true);
        if (result.code === "WORKSPACE_FULL") setFull(true);
        setError(`${result.error || "Failed to join workspace"}${result.result === "unknown" ? ` ${result.fix ?? "Open your workspaces before trying again."}${result.reference ? ` Reference: ${result.reference}.` : ""}` : ""}`);
        setIsJoining(false);
        guard.current = false;
      }
    } catch {
      setError("Couldn’t confirm whether you joined. Open your workspaces before trying again.");
      setIsJoining(false);
      guard.current = false;
    }
  };

  return (
    expired ? <ExpiredInvite /> :
    <AuthShell>
      <AuthTitle>{full ? `${workspaceName} is full` : `Join ${workspaceName}`}</AuthTitle>
      {full ? <><p className="mt-2 text-base text-ink-2 [overflow-wrap:anywhere]">Ask {ownerName || "the person who invited you"} to make room, then try joining again.</p>
        <p className="mt-2 text-base text-ink-2">If you try to join while it is full, your name and email may be included in a daily summary for its owner. A summary can be delayed or expire; this does not mean the owner has been notified.</p></> : <p className="annot mt-2 text-ink-3">
        {memberCount} {memberCount === 1 ? "member" : "members"} already on this floor
      </p>}
      <div id="join-feedback" role="status">{error && <AuthNote tone="bad">{error}</AuthNote>}</div>
      <div className="mt-6 space-y-2">
        <Button onClick={handleJoin} aria-disabled={isJoining} aria-describedby="join-feedback" className="h-11 w-full">
          {isJoining ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              Joining…
            </>
          ) : (
            full ? "Try again" : `Join ${workspaceName}`
          )}
        </Button>
        <Button
          variant="ghost"
          onClick={() => { if (!guard.current) router.push("/"); }}
          aria-disabled={isJoining}
          className="h-11 w-full"
        >
          Go to your workspaces
        </Button>
      </div>
    </AuthShell>
  );
}

