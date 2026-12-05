import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EmojiPicker } from "@/components/chat/emoji-picker";
import {
  clearAfterExpiry,
  STATUS_LINE_CLEAR_AFTER,
  STATUS_LINE_MAX,
  type ClearAfterKey,
  type StatusLine,
} from "@/lib/status-line";
import { untilLabel } from "@/lib/presence";
import { cn } from "@/lib/utils";

type SaveResult = { success: true } | { success: false; error: string };

/**
 * Write, change or clear your status line. Mount it with a fresh `key` each
 * time it opens so it starts from the line you have now.
 */
export function StatusLineDialog({
  open,
  onOpenChange,
  current,
  onSave,
  initialError = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  current: { text: string; emoji: string | null; expiresAt?: number | null } | null;
  onSave: (line: StatusLine | null) => Promise<SaveResult>;
  /** Shown on opening, for a clear that failed from the menu. */
  initialError?: string | null;
}) {
  // A line that clears at a set time keeps that time unless you pick another:
  // fixing a typo must not make a 30-minute line permanent.
  // Read once per opening (the dialog is remounted each time), not per render.
  const [{ keepUntil, keepLabel }] = useState(() => {
    const until = current?.expiresAt && current.expiresAt > Date.now() ? current.expiresAt : null;
    return { keepUntil: until, keepLabel: until ? untilLabel(until) : null };
  });
  const [text, setText] = useState(current?.text ?? "");
  const [emoji, setEmoji] = useState<string | null>(current?.emoji ?? null);
  const [clearAfter, setClearAfter] = useState<ClearAfterKey | "keep">(keepUntil ? "keep" : "never");
  // The kept end passed while the dialog was open: no longer on offer.
  const [keepPassed, setKeepPassed] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [saving, setSaving] = useState(false);

  const finish = async (line: StatusLine | null) => {
    setSaving(true);
    setError(null);
    try {
      const result = await onSave(line);
      if (result.success) onOpenChange(false);
      else setError(result.error);
    } catch {
      setError("Your status line could not be saved. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="border-line bg-surface">
        <DialogHeader>
          <DialogTitle className="text-ink">Set a status line</DialogTitle>
          <DialogDescription className="text-ink-2">
            Everyone in your workspaces sees it beside your name, even while you are offline.
          </DialogDescription>
        </DialogHeader>

        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!text.trim() || saving) return;
            if (clearAfter === "keep" && (keepUntil === null || keepUntil <= Date.now())) {
              // Sending it would be refused on every Save; say so and move on.
              setKeepPassed(true);
              setClearAfter("never");
              setError("That time has passed. Pick when the line should clear.");
              return;
            }
            const expiresAt = clearAfter === "keep" ? keepUntil : clearAfterExpiry(clearAfter);
            return finish({ text, emoji, expiresAt });
          }}
        >
          <div className="flex items-center gap-2">
            <EmojiPicker selected={emoji} closeOnPick onInsertEmoji={setEmoji} />
            {emoji ? (
              <button
                type="button"
                aria-label="Remove the emoji"
                title="Remove the emoji"
                onClick={() => setEmoji(null)}
                className="-ml-1 shrink-0 rounded-sm px-1 text-[12px] text-ink-3 hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text"
              >
                ×
              </button>
            ) : null}
            <Input
              aria-label="Status line"
              value={text}
              maxLength={STATUS_LINE_MAX}
              placeholder="At lunch"
              autoFocus
              onChange={(event) => setText(event.target.value)}
              className="h-10 border-line bg-raised text-[14px] text-ink"
            />
          </div>

          <fieldset>
            <legend className="mb-1.5 text-[12px] font-medium text-ink-2">Clear after</legend>
            <div className="flex flex-wrap gap-1.5">
              {[
                ...(keepLabel && !keepPassed ? [{ key: "keep" as const, label: keepLabel.replace(/^until/, "Until") }] : []),
                ...STATUS_LINE_CLEAR_AFTER,
              ].map((choice) => (
                <label
                  key={choice.key}
                  className={cn(
                    "cursor-pointer rounded-row border px-2.5 py-1 text-[12px] transition-colors",
                    "has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent-text",
                    clearAfter === choice.key
                      ? "border-accent-text bg-raised text-ink"
                      : "border-line text-ink-2 hover:bg-raised-hover"
                  )}
                >
                  <input
                    type="radio"
                    name="status-line-clear-after"
                    value={choice.key}
                    checked={clearAfter === choice.key}
                    onChange={() => setClearAfter(choice.key)}
                    className="sr-only"
                  />
                  {choice.label}
                </label>
              ))}
            </div>
          </fieldset>

          {error ? (
            <p role="alert" className="text-[12px] text-shut">
              {error}
            </p>
          ) : null}

          <DialogFooter className="gap-2 sm:gap-0">
            {current ? (
              <Button
                type="button"
                variant="ghost"
                disabled={saving}
                onClick={() => finish(null)}
                className="text-ink-2 hover:bg-raised hover:text-ink sm:mr-auto"
              >
                Clear
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              className="text-ink-2 hover:bg-raised hover:text-ink"
            >
              Cancel
            </Button>
            <Button type="submit" disabled={!text.trim() || saving}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
