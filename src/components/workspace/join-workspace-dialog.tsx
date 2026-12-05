"use client";

import { useRef, useState } from "react";
import { joinWorkspaceWithFeedback as joinWorkspaceByInvite } from "@/actions/entry-feedback";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";

interface JoinWorkspaceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function JoinWorkspaceDialog({
  open,
  onOpenChange,
}: JoinWorkspaceDialogProps) {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inviteCode, setInviteCode] = useState("");
  const guard = useRef(false);
  const router = useRouter();

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (guard.current) return;

    if (!inviteCode.trim()) {
      setError("Please enter an invite code");
      return;
    }

    guard.current = true;
    setIsLoading(true);
    setError(null);

    try {
      const result = await joinWorkspaceByInvite(inviteCode.trim());
      if (result.success && result.data) {
        setInviteCode("");
        onOpenChange(false);
        router.push(result.data.destination);
      } else if (result.code === "WORKSPACE_FULL" || result.code === "INVITE_EXPIRED") {
        onOpenChange(false); router.push(`/join/${encodeURIComponent(inviteCode.trim())}`);
      } else setError(result.error || "Failed to join workspace");
    } catch {
      setError("Couldn’t confirm the join. Your code is preserved; try again.");
    } finally { guard.current = false; setIsLoading(false); }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="bg-surface border-line">
        <DialogHeader>
          <DialogTitle className="text-ink">
            Join a Workspace
          </DialogTitle>
          <DialogDescription className="text-ink-2">
            Enter the invite code to join an existing workspace.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <Input
              id="inviteCode"
              value={inviteCode}
              onChange={(e) => setInviteCode(e.target.value)}
              placeholder="Enter invite code..."
              required
              disabled={isLoading}
              className="bg-raised border-line text-ink placeholder:text-ink-2"
            />
          </div>
          {error && (
            <p className="border-l-2 border-shut pl-3 text-sm text-shut">{error}</p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              disabled={isLoading}
              className="text-ink-2 hover:text-ink hover:bg-raised"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={isLoading}
              className=""
            >
              {isLoading ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Joining...
                </>
              ) : (
                "Join Workspace"
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

