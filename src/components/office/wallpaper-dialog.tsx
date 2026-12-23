"use client";

import { useEffect, useRef, useState } from "react";
import { Check, ImageUp } from "lucide-react";
import { setRoomWallpaper } from "@/actions/offices";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { shrinkWallpaper } from "@/lib/wallpaper-image";
import { motionRenderer } from "@/lib/wallpaper-shader";
import {
  MOTION_PATTERNS, PHOTO_GROUPS, STOCK_PHOTOS, WALLPAPER_SOURCE_MAX_BYTES, parseWallpaper, photoThumbAddress, uploadAddress, type MotionPattern,
} from "@/lib/wallpapers";
import { STILL_SECONDS, patternGround } from "./wallpaper-layer";

/** What is being tried on: a wallpaper to pick, or a picture from this computer. */
export type WallpaperDraft = { value: string | null; local?: { url: string; blob: Blob } };

/**
 * Choose what hangs in a room. The room itself is the preview, so the dialog
 * stands to one side (along the bottom on a phone) and leaves it in view.
 * Nothing changes for anybody else, and no picture leaves this computer, until
 * Save; closing puts the room back as it was.
 */
export function WallpaperDialog({ open, officeId, current, draft, onDraft, onSaved, onClose, returnFocus }: {
  open: boolean;
  officeId: string;
  /** What hangs there now. */
  current: string | null;
  draft: WallpaperDraft | null;
  onDraft: (draft: WallpaperDraft | null) => void;
  onSaved: (value: string | null) => void;
  onClose: () => void;
  returnFocus?: () => HTMLElement | null;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  // The latest file asked for: a slow one must not replace a later choice.
  const latestPick = useRef(0);
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const localUrl = draft?.local?.url;
  // The address of a picked file holds it in memory until it is let go.
  useEffect(() => () => { if (localUrl) URL.revokeObjectURL(localUrl); }, [localUrl]);

  const chosen = draft ? draft.value : current;
  const upload = parseWallpaper(current);
  const pick = (value: string | null) => {
    latestPick.current += 1;
    setReading(false);
    setError(null);
    onDraft(value === current ? null : { value });
  };

  const pickFile = async (file: File | undefined) => {
    if (!file) return;
    const turn = ++latestPick.current;
    setError(null);
    if (file.size > WALLPAPER_SOURCE_MAX_BYTES) {
      setError("That file is too large. Pictures can be up to 40 MB.");
      return;
    }
    setReading(true);
    try {
      const blob = await shrinkWallpaper(file);
      if (turn === latestPick.current) onDraft({ value: null, local: { url: URL.createObjectURL(blob), blob } });
    } catch {
      if (turn === latestPick.current) setError("That file is not a picture Huddle Cafe can read. Try a PNG or JPEG.");
    } finally {
      if (turn === latestPick.current) setReading(false);
    }
  };

  const close = () => {
    latestPick.current += 1;
    setReading(false);
    setError(null);
    onDraft(null);
    onClose();
  };

  const save = async () => {
    if (!draft) return close();
    setSaving(true);
    setError(null);
    try {
      let value = draft.value;
      if (draft.local) {
        const body = new FormData();
        body.set("file", new File([draft.local.blob], "wallpaper", { type: draft.local.blob.type }));
        const response = await fetch(`/api/offices/${encodeURIComponent(officeId)}/wallpaper`, { method: "POST", body });
        const data = await response.json().catch(() => null);
        if (!response.ok || typeof data?.wallpaper !== "string") {
          setError(data?.error ?? "The picture could not be saved. Please try again.");
          return;
        }
        value = data.wallpaper;
      } else {
        const result = await setRoomWallpaper(officeId, value);
        if (!result.success) {
          setError(result.error ?? "The wallpaper could not be saved. Please try again.");
          return;
        }
      }
      onSaved(value);
      close();
    } catch {
      setError("Couldn’t reach the server. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !saving) close(); }}>
      <DialogContent
        data-wallpaper-dialog
        overlayClassName="bg-transparent"
        onCloseAutoFocus={(event) => {
          const target = returnFocus?.();
          if (!target) return;
          event.preventDefault();
          target.focus();
        }}
        className="bottom-0 top-auto flex max-h-[62dvh] translate-y-0 flex-col gap-0 border-line bg-surface p-0 sm:bottom-auto sm:left-auto sm:right-4 sm:top-1/2 sm:max-h-[calc(100dvh-2rem)] sm:w-96 sm:-translate-y-1/2 sm:translate-x-0"
      >
        <DialogHeader className="border-b border-line p-5 pr-12">
          <DialogTitle className="text-ink">Wallpaper</DialogTitle>
          <DialogDescription className="text-ink-2">Everyone who walks in sees it too.</DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5">
          <Group label="Your own">
            {upload?.kind === "upload" ? (
              <Tile label="Your picture" selected={!draft} onPick={() => pick(current)}
                style={{ backgroundImage: `url("${uploadAddress(officeId, upload.version)}")` }} />
            ) : null}
            {draft?.local ? <Tile label="New picture" selected onPick={() => {}} style={{ backgroundImage: `url("${draft.local.url}")` }} /> : null}
            <button
              type="button"
              disabled={reading || saving}
              onClick={() => fileInput.current?.click()}
              className="flex aspect-[8/5] flex-col items-center justify-center gap-1 rounded-sm border border-dashed border-line text-xs font-medium text-ink-2 transition-colors hover:bg-raised hover:text-ink disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
            >
              <ImageUp aria-hidden className="h-4 w-4" />
              {reading ? "Opening…" : "Upload"}
            </button>
            <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="sr-only" tabIndex={-1}
              aria-label="Upload a picture" onChange={(event) => { void pickFile(event.target.files?.[0]); event.target.value = ""; }} />
          </Group>
          <Group label="Moving">
            {MOTION_PATTERNS.map((pattern) => (
              <Tile key={pattern.id} label={pattern.label} selected={!draft?.local && chosen === `motion:${pattern.id}`}
                onPick={() => pick(`motion:${pattern.id}`)} style={patternGround(pattern)}>
                <PatternThumb pattern={pattern} />
              </Tile>
            ))}
          </Group>
          {PHOTO_GROUPS.map((group) => (
            <Group key={group} label={group}>
              {STOCK_PHOTOS.filter((photo) => photo.group === group).map((photo) => (
                <Tile key={photo.id} label={photo.label} selected={!draft?.local && chosen === `photo:${photo.id}`}
                  onPick={() => pick(`photo:${photo.id}`)} style={{ backgroundImage: `url("${photoThumbAddress(photo.id)}")` }} />
              ))}
            </Group>
          ))}
          <Group label="None">
            <Tile label="Plain wall" selected={!draft?.local && chosen === null} onPick={() => pick(null)} />
          </Group>
        </div>

        <div className="border-t border-line p-4">
          {error ? <p role="alert" className="mb-3 text-sm text-shut">{error}</p> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" disabled={saving} onClick={close}>Cancel</Button>
            <Button type="button" disabled={saving || reading || !draft} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Group({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section aria-label={label}>
      <h3 className="annot annot-caps mb-2 text-ink-3">{label}</h3>
      <div className="grid grid-cols-3 gap-2">{children}</div>
    </section>
  );
}

function Tile({ label, selected, onPick, style, children }: {
  label: string;
  selected: boolean;
  onPick: () => void;
  style?: React.CSSProperties;
  children?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={selected}
      title={label}
      onClick={onPick}
      style={style}
      className={cn(
        "relative aspect-[8/5] overflow-hidden rounded-sm border bg-canvas bg-cover bg-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text",
        selected ? "border-accent-text ring-1 ring-accent-text" : "border-line hover:border-ink-3"
      )}
    >
      {children}
      {selected ? (
        <span aria-hidden className="absolute bottom-1 right-1 rounded-xs bg-canvas p-0.5 text-accent-text"><Check className="h-3 w-3" /></span>
      ) : null}
    </button>
  );
}

/** One still of a pattern. Drawn once and copied, so six tiles do not hold six graphics contexts. */
function PatternThumb({ pattern }: { pattern: MotionPattern }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const shown = canvas.current;
    if (!shown) return;
    const scratch = document.createElement("canvas");
    scratch.width = shown.width;
    scratch.height = shown.height;
    const renderer = motionRenderer(scratch);
    if (!renderer) return;
    renderer.draw(pattern, STILL_SECONDS);
    shown.getContext("2d")?.drawImage(scratch, 0, 0);
    renderer.dispose();
  }, [pattern]);
  return <canvas ref={canvas} width={56} height={35} aria-hidden className="absolute inset-0 h-full w-full [image-rendering:pixelated]" />;
}
