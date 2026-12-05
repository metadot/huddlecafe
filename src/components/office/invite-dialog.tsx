"use client";

import { useState } from "react";
import { regenerateInviteCode } from "@/actions/workspaces";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { InvitePeople } from "@/components/workspace/invite-people";
import { RefreshCw } from "lucide-react";

interface InviteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  inviteCode: string;
  workspaceName: string;
  workspaceId: string;
  /** Owners and admins can rotate the invite code. */
  canRegenerate: boolean;
}

export function InviteDialog({
  open,
  onOpenChange,
  inviteCode,
  workspaceName,
  workspaceId,
  canRegenerate,
}: InviteDialogProps) {
  const [isRegenerating, setIsRegenerating] = useState(false);
  const [currentCode, setCurrentCode] = useState(inviteCode);

  async function handleRegenerate() {
    setIsRegenerating(true);
    const result = await regenerateInviteCode(workspaceId);
    setIsRegenerating(false);

    if (result.success && result.data) {
      setCurrentCode(result.data.inviteCode);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="bg-surface border-line">
        <DialogHeader>
          <DialogTitle className="text-ink">
            Invite to {workspaceName}
          </DialogTitle>
          <DialogDescription className="text-ink-2">
            Copy the link to share it, or send it by email.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <InvitePeople workspaceId={workspaceId} inviteCode={currentCode} />

          {canRegenerate && (
            <div className="pt-4 border-t border-line">
              <Button
                onClick={handleRegenerate}
                variant="ghost"
                disabled={isRegenerating}
                className="w-full text-ink-2 hover:text-ink hover:bg-raised"
              >
                <RefreshCw
                  className={`mr-2 h-4 w-4 ${isRegenerating ? "animate-spin" : ""}`}
                />
                Generate New Code
              </Button>
              <p className="mt-2 text-xs text-ink-3">
                This will invalidate the current invite code
              </p>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
