"use client";

import { useState } from "react";
import { createWorkspace } from "@/actions/workspaces";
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
import { useRouter } from "next/navigation";
import { workspacePath } from "@/lib/slug";

interface CreateWorkspaceDialogProps {
  children: React.ReactNode;
}

export function CreateWorkspaceDialog({ children }: CreateWorkspaceDialogProps) {
  const [open, setOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();

  async function handleSubmit(formData: FormData) {
    setIsLoading(true);
    setError(null);

    const result = await createWorkspace(formData);

    setIsLoading(false);

    if (result.success && result.data) {
      setOpen(false);
      router.push(workspacePath(result.data.slug));
    } else {
      setError(result.error || "Failed to create workspace");
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="bg-surface border-line">
        <DialogHeader>
          <DialogTitle className="text-ink">
            Create a Workspace
          </DialogTitle>
          <DialogDescription className="text-ink-2">
            A workspace is your virtual office where your team can meet.
          </DialogDescription>
        </DialogHeader>
        <form action={handleSubmit} className="space-y-4">
          <div>
            <Input
              id="name"
              name="name"
              placeholder="e.g., Austin HQ, Remote Team..."
              required
              maxLength={50}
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
                "Create Workspace"
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

