"use client";

import { useActionState, useId, useRef, useState } from "react";
import { createWorkspace } from "@/actions/workspaces";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { workspacePath } from "@/lib/slug";

export function CreateWorkspaceDialog({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  // Dismissing the dialog would unmount the form while its request is still running.
  const saving = useRef(false);
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!saving.current) setOpen(next); }}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="bg-surface border-line">
        <DialogHeader>
          <DialogTitle>Create a workspace</DialogTitle>
          <DialogDescription>
            Your workspace starts with a shared Common Room and your own office.
          </DialogDescription>
        </DialogHeader>
        <CreateWorkspaceForm onClose={() => setOpen(false)} onSavingChange={(pending) => { saving.current = pending; }} />
      </DialogContent>
    </Dialog>
  );
}

/** Inline for the first workspace, in the sidebar dialog for subsequent ones. */
export function CreateWorkspaceForm({ onClose, onSavingChange }: {
  onClose?: () => void;
  onSavingChange?: (pending: boolean) => void;
}) {
  const id = useId();
  const [name, setName] = useState("");
  const created = useRef(false);
  const router = useRouter();

  const [error, handleSubmit, isLoading] = useActionState(async (_previous: string | null, formData: FormData) => {
    // React queues actions. Ignore any second submit queued before the button disabled.
    if (created.current) return null;
    onSavingChange?.(true);
    try {
      const result = await createWorkspace(formData);
      if (!result.success || !result.data) {
        return result.error || "Couldn’t create the workspace. Try again.";
      }
      created.current = true;
      onClose?.();
      router.push(workspacePath(result.data.slug));
      return null;
    } catch {
      return "Couldn’t confirm whether the workspace was created. Reload the page to check before trying again.";
    } finally {
      onSavingChange?.(false);
    }
  }, null);

  return (
    <form action={handleSubmit} className="space-y-4">
      <div>
        <label htmlFor={id} className="text-base font-medium text-ink">Workspace name</label>
        <Input
          id={id}
          name="name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="e.g. Maple Studio"
          autoComplete="organization"
          required
          maxLength={50}
          disabled={isLoading}
          aria-describedby={`${id}-hint`}
          className="mt-2 h-11 border-line bg-raised text-ink placeholder:text-ink-3 focus-visible:ring-accent-text"
        />
        <p id={`${id}-hint`} className="mt-2 text-sm text-ink-2">
          Use your team or company name. Rename it anytime.
        </p>
      </div>
      {error && <p role="alert" className="border-l-2 border-shut pl-3 text-sm text-shut">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        {onClose && (
          <Button type="button" variant="ghost" onClick={onClose} disabled={isLoading} className="min-h-11">
            Cancel
          </Button>
        )}
        <Button type="submit" disabled={isLoading} className={onClose ? "min-h-11" : "min-h-11 w-full text-base"}>
          {isLoading ? <><Loader2 aria-hidden className="animate-spin" />Creating…</> : "Create workspace"}
        </Button>
      </div>
    </form>
  );
}
