"use client";

import { useState, type FormEvent } from "react";
import { Pencil, Trash2 } from "lucide-react";
import { deleteMeetingRecording, renameMeetingRecording } from "@/actions/meeting-recordings";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { MeetingNameInput } from "./meeting-name-input";

type RecordingProps = { workspaceId: string; id: string; title: string };

export function RecordingActions(props: RecordingProps) {
  return (
    <div className="flex shrink-0 items-center gap-1">
      <RecordingAction {...props} action="rename" />
      <RecordingAction {...props} action="delete" />
    </div>
  );
}

function RecordingAction({ workspaceId, id, title, action }: RecordingProps & { action: "rename" | "delete" }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const deleting = action === "delete";
  const label = deleting ? "Delete" : "Rename";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const result = deleting
        ? await deleteMeetingRecording(workspaceId, id)
        : await renameMeetingRecording(workspaceId, id, String(new FormData(event.currentTarget).get("title")));
      if (result.success) setOpen(false);
      else setError(result.error ?? "Couldn’t change this recording.");
    } catch {
      setError("Couldn’t change this recording. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (busy) return;
      setError("");
      setOpen(next);
    }}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="sm" aria-label={`${label} “${title}”`}
          className={deleting ? "text-alert hover:text-alert" : undefined}>
          {deleting ? <Trash2 aria-hidden /> : <Pencil aria-hidden />}{label}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-md">
        <form className="grid min-w-0 gap-5" onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>{deleting ? "Delete recording?" : "Rename recording"}</DialogTitle>
            <DialogDescription className="[overflow-wrap:anywhere]">
              {deleting
                ? <>This permanently deletes “{title}” and its audio, transcript and recap for everyone.</>
                : "Everyone who attended will see the new name."}
            </DialogDescription>
          </DialogHeader>
          {!deleting && <MeetingNameInput defaultValue={title} />}
          {error && <p role="alert" className="text-sm text-alert">{error}</p>}
          <DialogFooter className="gap-y-2">
            <DialogClose asChild><Button type="button" variant="outline" disabled={busy}>Cancel</Button></DialogClose>
            <Button type="submit" variant={deleting ? "destructive" : "default"} disabled={busy}>
              {deleting ? (busy ? "Deleting…" : "Delete recording") : (busy ? "Saving…" : "Save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
