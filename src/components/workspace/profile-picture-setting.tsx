"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { useRouter } from "next/navigation";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { clampOffset, cropRect } from "@/lib/avatar-crop";
import { avatarTint, initials } from "@/lib/avatar";

/** The crop frame on screen, and the square that is saved. */
const FRAME = 240;
const OUTPUT = 256;

type Source = { url: string; width: number; height: number };

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = url;
  });
}

/**
 * Your profile picture: upload one (cropped square and shrunk in the
 * browser, like Discord), or remove it to fall back to Gravatar or initials.
 */
export function ProfilePictureSetting({
  userId,
  name,
  avatarUrl,
  uploaded,
}: {
  userId: string;
  name: string;
  avatarUrl: string | null;
  uploaded: boolean;
}) {
  const router = useRouter();
  const input = useRef<HTMLInputElement | null>(null);
  const drag = useRef<{ x: number; y: number; dx: number; dy: number } | null>(null);
  const [source, setSource] = useState<Source | null>(null);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ dx: 0, dy: 0 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Each pick is numbered: a slow one that finishes after a later pick is
  // dropped, so the dialog opens on the picture chosen last.
  const latestPick = useRef(0);
  // Let go of the picked file when it is replaced, dropped or the page goes
  // away with the dialog open; and of any pick still loading as it leaves.
  useEffect(() => {
    if (!source) return;
    const url = source.url;
    return () => URL.revokeObjectURL(url);
  }, [source]);
  useEffect(() => {
    const picks = latestPick;
    return () => {
      picks.current += 1;
    };
  }, []);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    const turn = ++latestPick.current;
    setError(null);
    const url = URL.createObjectURL(file);
    try {
      const image = await loadImage(url);
      if (turn !== latestPick.current) {
        URL.revokeObjectURL(url);
        return;
      }
      setSource({ url, width: image.naturalWidth, height: image.naturalHeight });
      setZoom(1);
      setOffset({ dx: 0, dy: 0 });
    } catch {
      URL.revokeObjectURL(url);
      if (turn === latestPick.current) setError("That file is not a picture Huddle Cafe can read. Try a PNG or JPEG.");
    }
  };

  // The effect above lets go of the file.
  const close = () => setSource(null);

  const move = (dx: number, dy: number, nextZoom = zoom) => {
    if (!source) return;
    setOffset(clampOffset(source.width, source.height, FRAME, nextZoom, dx, dy));
  };

  const save = async () => {
    if (!source) return;
    setBusy(true);
    setError(null);
    try {
      const image = await loadImage(source.url);
      const canvas = document.createElement("canvas");
      canvas.width = OUTPUT;
      canvas.height = OUTPUT;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("No canvas");
      const { sx, sy, side } = cropRect(source.width, source.height, FRAME, zoom, offset.dx, offset.dy);
      context.drawImage(image, sx, sy, side, side, 0, 0, OUTPUT, OUTPUT);
      // WebP where the browser can write it; PNG otherwise (toBlob falls back).
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.9));
      if (!blob) throw new Error("No image");
      const body = new FormData();
      body.set("file", new File([blob], "avatar", { type: blob.type }));
      const response = await fetch("/api/avatar", { method: "POST", body });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        setError(data?.error ?? "The picture could not be saved. Please try again.");
        return;
      }
      close();
      router.refresh();
    } catch {
      setError("The picture could not be saved. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/avatar", { method: "DELETE" });
      if (!response.ok) setError("The picture could not be removed. Please try again.");
      else router.refresh();
    } catch {
      setError("The picture could not be removed. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  const scale = source ? (FRAME / Math.min(source.width, source.height)) * zoom : 1;

  // While saving, the crop is fixed: the upload keeps the one Save was pressed on.
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (busy) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY, dx: offset.dx, dy: offset.dy };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start) return;
    move(start.dx + event.clientX - start.x, start.dy + event.clientY - start.y);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (busy) return;
    const step = event.shiftKey ? 40 : 10;
    const moves: Record<string, [number, number]> = {
      // Each key moves the picture its own way, as dragging does.
      ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step],
    };
    const by = moves[event.key];
    if (!by) return;
    event.preventDefault();
    move(offset.dx + by[0], offset.dy + by[1]);
  };

  return (
    <div className="flex flex-wrap items-center gap-5">
      <Avatar className="h-20 w-20 rounded-panel">
        {avatarUrl ? <AvatarImage src={avatarUrl} alt="" className="object-cover" /> : null}
        <AvatarFallback className="rounded-panel text-xl font-semibold" style={avatarTint(userId)}>
          {initials(name)}
        </AvatarFallback>
      </Avatar>

      <div className="space-y-2">
        <div className="flex flex-wrap gap-2">
          <Button type="button" onClick={() => input.current?.click()} disabled={busy}>
            {uploaded ? "Change picture" : "Upload a picture"}
          </Button>
          {uploaded ? (
            <Button type="button" variant="ghost" onClick={remove} disabled={busy} className="text-ink-2 hover:bg-raised hover:text-ink">
              Remove
            </Button>
          ) : null}
        </div>
        <p className="text-xs text-ink-3">PNG, JPEG, GIF or WebP. You can crop it square next.</p>
        {error && !source ? <p role="alert" className="text-xs text-shut">{error}</p> : null}
        <input
          ref={input}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          className="sr-only"
          aria-label="Choose a picture"
          onChange={(event) => {
            const file = event.target.files?.[0];
            // Forget the choice at once: a browser fires no change for the
            // same file twice, so a picture that failed could not be retried.
            event.target.value = "";
            void pick(file);
          }}
        />
      </div>

      {/* Not while saving: the upload would still land after a cancel. */}
      <Dialog open={source !== null} onOpenChange={(open) => { if (!open && !busy) close(); }}>
        <DialogContent className="max-w-sm border-line bg-surface">
          <DialogHeader>
            <DialogTitle className="text-ink">Crop your picture</DialogTitle>
            <DialogDescription className="text-ink-2">Drag to move it, and zoom to fit.</DialogDescription>
          </DialogHeader>
          {source ? (
            <div className="space-y-4">
              <div
                role="img"
                aria-label="Your picture, as it will be cropped. Use the arrow keys to move it."
                tabIndex={0}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={() => { drag.current = null; }}
                onPointerCancel={() => { drag.current = null; }}
                onKeyDown={onKeyDown}
                className="relative mx-auto cursor-grab touch-none overflow-hidden rounded-panel bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text active:cursor-grabbing"
                style={{ width: FRAME, height: FRAME }}
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- a local object URL, positioned by hand */}
                <img
                  src={source.url}
                  alt=""
                  draggable={false}
                  className="pointer-events-none absolute left-1/2 top-1/2 max-w-none select-none"
                  style={{
                    width: source.width * scale,
                    height: source.height * scale,
                    transform: `translate(calc(-50% + ${offset.dx}px), calc(-50% + ${offset.dy}px))`,
                  }}
                />
              </div>
              <label className="flex items-center gap-3 text-xs text-ink-2">
                Zoom
                <input
                  type="range"
                  min={1}
                  max={3}
                  step={0.01}
                  value={zoom}
                  disabled={busy}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    setZoom(next);
                    move(offset.dx, offset.dy, next);
                  }}
                  className="flex-1 accent-accent"
                />
              </label>
              {error ? <p role="alert" className="text-xs text-shut">{error}</p> : null}
            </div>
          ) : null}
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="ghost" onClick={close} disabled={busy} className="text-ink-2 hover:bg-raised hover:text-ink">
              Cancel
            </Button>
            <Button type="button" onClick={save} disabled={busy}>
              {busy ? "Saving…" : "Save picture"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
