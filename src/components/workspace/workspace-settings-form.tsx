"use client";

import { useWorkspaceState } from "./workspace-state-store";
import { WorkspaceSettingsButton } from "./workspace-settings-button";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { updateWorkspace, updateWorkspaceSlug, deleteWorkspace } from "@/actions/workspaces";
import { Button } from "@/components/ui/button";
import { SettingsSection } from "./settings-section";
import { ThemePicker } from "./theme-picker";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Loader2, CheckCircle } from "lucide-react";
import { slugify, workspacePath } from "@/lib/slug";

interface WorkspaceSettingsFormProps {
  workspaceId: string;
  /** The palette id currently stored for this workspace. */
  theme: string;
  workspaceName: string;
  workspaceSlug: string;
  /** The owner or an admin: rename the workspace and change its URL. */
  canManage: boolean;
  /** Only the owner deletes the workspace. */
  isOwner: boolean;
}

export function WorkspaceSettingsForm({
  workspaceId,
  theme,
  workspaceName,
  workspaceSlug,
  canManage,
  isOwner,
}: WorkspaceSettingsFormProps) {
  const operatorState = useWorkspaceState(workspaceId);
  const router = useRouter();
  const [name, setName] = useState(workspaceName);
  const [slug, setSlug] = useState(workspaceSlug);
  const [isSavingSlug, setIsSavingSlug] = useState(false);
  const [slugError, setSlugError] = useState<string | null>(null);
  const [slugSaved, setSlugSaved] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateSuccess, setUpdateSuccess] = useState(false);

  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [confirmText, setConfirmText] = useState("");

  const hasChanges = name !== workspaceName && name.trim().length > 0;
  const nextSlug = slugify(slug);
  const slugChanged = nextSlug.length > 0 && nextSlug !== workspaceSlug;
  const canDelete = confirmText === workspaceName;

  async function handleUpdate(e: React.FormEvent) {
    e.preventDefault();
    if (!hasChanges) return;

    setIsUpdating(true);
    setUpdateError(null);
    setUpdateSuccess(false);

    const formData = new FormData();
    formData.set("name", name);

    const result = await updateWorkspace(workspaceId, formData);

    setIsUpdating(false);

    if (result.success) {
      setUpdateSuccess(true);
      setTimeout(() => setUpdateSuccess(false), 3000);
    } else {
      setUpdateError(result.error || "Failed to update workspace");
    }
  }

  async function handleSlugUpdate(e: React.FormEvent) {
    e.preventDefault();
    if (!slugChanged) return;

    setIsSavingSlug(true);
    setSlugError(null);
    setSlugSaved(false);

    const formData = new FormData();
    formData.set("slug", nextSlug);
    const result = await updateWorkspaceSlug(workspaceId, formData);

    setIsSavingSlug(false);

    if (result.success && result.data) {
      setSlug(result.data.slug);
      setSlugSaved(true);
      // The page lives at the old URL until the router follows the new one.
      router.replace(workspacePath(result.data.slug, "settings"));
    } else {
      setSlugError(result.error || "Failed to update the workspace URL");
    }
  }

  async function handleDelete() {
    if (!canDelete) return;

    setIsDeleting(true);
    setDeleteError(null);

    const result = await deleteWorkspace(workspaceId);

    setIsDeleting(false);

    if (result.success) {
      setIsDeleteDialogOpen(false);
      router.push("/");
    } else {
      setDeleteError(result.error || "Failed to delete workspace");
    }
  }

  if (!canManage) {
    return (
      <div className="max-w-2xl p-4 sm:p-6 lg:p-8">
        <h2 className="text-base font-semibold text-ink">You cannot change these</h2>
        <p className="mt-1 text-sm text-ink-2">
          Only the workspace owner and admins can change settings.
        </p>
      </div>
    );
  }

  return (
    <div className="max-w-2xl space-y-10 p-4 sm:p-6 lg:p-8">
      {operatorState?.role === "owner" && operatorState.settingsLinkLabel ? <WorkspaceSettingsButton workspaceId={workspaceId} workspaceSlug={workspaceSlug} label={operatorState.settingsLinkLabel} /> : null}
      <SettingsSection
        title="Name"
        description="What this workspace is called in the sidebar and in invitations."
      >
          <form onSubmit={handleUpdate} className="space-y-4">
            <div className="space-y-2">
              <label
                htmlFor="workspace-name"
                className="text-sm font-medium text-ink-2"
              >
                Workspace Name
              </label>
              <Input
                id="workspace-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Enter workspace name"
                maxLength={50}
                disabled={isUpdating}
                className="bg-raised border-line text-ink placeholder:text-ink-2 focus:border-accent-text"
              />
              <p className="text-xs text-ink-3">
                This is the display name for your workspace.
              </p>
            </div>

            {updateError && (
              <p className="text-sm text-shut">{updateError}</p>
            )}

            {updateSuccess && (
              <p className="text-sm text-open flex items-center gap-1.5">
                <CheckCircle className="h-4 w-4" />
                Workspace updated successfully
              </p>
            )}

            <div className="flex justify-end">
              <Button
                type="submit"
                disabled={!hasChanges || isUpdating}
                className=""
              >
                {isUpdating ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Saving...
                  </>
                ) : (
                  "Save Changes"
                )}
              </Button>
            </div>
          </form>
      </SettingsSection>

      <SettingsSection
        title="Address"
        description="The address people use to reach this workspace. Renaming the workspace leaves it alone, so saved links keep working."
      >
          <form onSubmit={handleSlugUpdate} className="space-y-4">
            <div className="space-y-2">
              <label htmlFor="workspace-slug" className="text-sm font-medium text-ink-2">
                Address
              </label>
              <div className="flex items-center gap-2 rounded-lg border border-line bg-raised px-3 focus-within:border-accent-text">
                <span className="shrink-0 py-2 text-sm text-ink-2">/workspace/</span>
                <input
                  id="workspace-slug"
                  value={slug}
                  onChange={(e) => { setSlug(e.target.value); setSlugError(null); setSlugSaved(false); }}
                  placeholder="acme-design"
                  maxLength={48}
                  disabled={isSavingSlug}
                  spellCheck={false}
                  autoCapitalize="none"
                  className="min-w-0 flex-1 bg-transparent py-2 text-sm text-ink placeholder:text-ink-3 focus:outline-none"
                />
              </div>
              <p className="text-xs text-ink-3">
                Lowercase letters, numbers and hyphens. Saved as{" "}
                <span className="font-mono text-ink-2">/workspace/{nextSlug || workspaceSlug}</span>.
              </p>
            </div>

            {slugError && <p className="text-sm text-shut">{slugError}</p>}

            {slugSaved && (
              <p className="text-sm text-open flex items-center gap-1.5">
                <CheckCircle className="h-4 w-4" />
                Workspace URL updated. The old link no longer works.
              </p>
            )}

            <div className="flex justify-end">
              <Button
                type="submit"
                disabled={!slugChanged || isSavingSlug}
                className=""
              >
                {isSavingSlug ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Saving...
                  </>
                ) : (
                  "Update URL"
                )}
              </Button>
            </div>
          </form>
      </SettingsSection>

      <SettingsSection
        title="Theme"
        description="The default palette for this workspace. Members can pick their own under the cog in their user bar → Appearance."
      >
        <ThemePicker workspaceId={workspaceId} current={theme} />
      </SettingsSection>

      {isOwner && (
        <SettingsSection
          title="Delete this workspace"
          tone="danger"
          description="Every room, every saved office chat and every membership goes with it. Private conversations are kept. This cannot be undone."
        >
          <Button variant="destructive" onClick={() => setIsDeleteDialogOpen(true)}>
            Delete {workspaceName}
          </Button>
        </SettingsSection>
      )}

      {/* Delete Confirmation Dialog */}
      <Dialog open={isDeleteDialogOpen} onOpenChange={setIsDeleteDialogOpen}>
        <DialogContent className="bg-surface border-line">
          <DialogHeader>
            <DialogTitle className="text-ink">
              Delete Workspace
            </DialogTitle>
            <DialogDescription className="text-ink-2">
              This action cannot be undone. This will permanently delete the
              workspace <span className="font-semibold text-ink">{workspaceName}</span> and
              erase its offices, saved office chats, and memberships. Private
              conversations are kept.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <label className="text-sm font-medium text-ink-2">
                Type <span className="font-mono text-shut">{workspaceName}</span> to
                confirm
              </label>
              <Input
                value={confirmText}
                onChange={(e) => setConfirmText(e.target.value)}
                placeholder="Enter workspace name to confirm"
                disabled={isDeleting}
                className="bg-raised border-line text-ink placeholder:text-ink-2"
              />
            </div>

            {deleteError && (
              <p className="border-l-2 border-shut pl-3 text-sm text-shut">{deleteError}</p>
            )}
          </div>

          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setIsDeleteDialogOpen(false);
                setConfirmText("");
                setDeleteError(null);
              }}
              disabled={isDeleting}
              className="text-ink-2 hover:text-ink hover:bg-raised"
            >
              Cancel
            </Button>
            <Button
              onClick={handleDelete}
              disabled={!canDelete || isDeleting}
              className=" disabled:opacity-50"
            >
              {isDeleting ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Deleting...
                </>
              ) : (
                "Delete Workspace"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

