"use client";

import { useState } from "react";
import { createOffice, getWorkspaceVisitors } from "@/actions/offices";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Loader2 } from "lucide-react";
import { possessive } from "@/lib/place-words";
import { useRouter } from "next/navigation";

interface CreateOfficeDialogProps {
  workspaceId: string;
  children: React.ReactNode;
}

export function CreateOfficeDialog({
  workspaceId,
  children,
}: CreateOfficeDialogProps) {
  const [open, setOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Members without a room of their own. Giving one a room makes them a
  // tenant; the room is named after them, so it needs no name.
  const [visitors, setVisitors] = useState<{ id: string; name: string }[]>([]);
  const [forUserId, setForUserId] = useState("");
  const router = useRouter();

  function handleOpenChange(next: boolean) {
    if (next) {
      setError(null);
      setForUserId("");
      void getWorkspaceVisitors(workspaceId).then(setVisitors, () => setVisitors([]));
    }
    setOpen(next);
  }

  async function handleSubmit(formData: FormData) {
    formData.append("workspaceId", workspaceId);
    if (forUserId) formData.set("forUserId", forUserId);

    setIsLoading(true);
    setError(null);

    const result = await createOffice(formData);

    setIsLoading(false);

    if (result.success) {
      setOpen(false);
      router.refresh();
    } else {
      setError(result.error || "Failed to create office");
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="bg-surface border-line">
        <DialogHeader>
          <DialogTitle className="text-ink">
            Create an Office
          </DialogTitle>
          <DialogDescription className="text-ink-2">
            A shared room anyone on the team can drop into, or an office of
            their own for someone who doesn&apos;t have one yet.
          </DialogDescription>
        </DialogHeader>
        <form action={handleSubmit} className="space-y-4">
          {visitors.length > 0 && (
            <div className="space-y-2">
              <label htmlFor="office-for" className="text-sm font-medium text-ink-2">
                For
              </label>
              <select
                id="office-for"
                value={forUserId}
                onChange={(e) => setForUserId(e.target.value)}
                disabled={isLoading}
                className="flex h-9 w-full rounded-row border border-line bg-raised px-3 py-1 text-sm text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent-text"
              >
                <option value="">Everyone (a shared room)</option>
                {visitors.map((visitor) => (
                  <option key={visitor.id} value={visitor.id}>
                    {possessive(visitor.name)} Office
                  </option>
                ))}
              </select>
              {forUserId && (
                <p className="text-xs text-ink-3">
                  Named after them. With a room of their own they become a tenant,
                  and can set their own door.
                </p>
              )}
            </div>
          )}
          <div hidden={Boolean(forUserId)}>
            <Input
              id="name"
              name="name"
              placeholder="e.g., Lobby, Design Room, Dev Cave..."
              required={!forUserId}
              minLength={4}
              maxLength={29}
              disabled={isLoading || Boolean(forUserId)}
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
              onClick={() => setOpen(false)}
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
                  Creating...
                </>
              ) : (
                "Create Office"
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
