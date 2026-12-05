"use client";

import { useId, useState } from "react";
import {
  PLACE_WORD_GROUPS,
  PLACE_WORD_MAX,
  parsePlaceWord,
  placeWordOf,
  possessive,
} from "@/lib/place-words";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { Signpost } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * The sign on a person's door: the word their room goes by after their
 * name. The room list is otherwise a list of names sitting among the rooms,
 * which reads as people rather than as doors.
 *
 * This control only ever drafts. It lives in the room settings dialog — the
 * one place a sign changes — and reports the word through `onChange`, so the
 * dialog's Save is the single commit. A control inside a form belongs to
 * that form's Save: Radix throws a dialog's content away when it closes, so
 * a request started inside one has nobody left to tell when it fails, and
 * the sign silently goes back to what it was.
 */
export function PlaceWordPicker({
  ownerName,
  placeWord,
  size = "sm",
  align = "start",
  onChange,
  disabled = false,
}: {
  /** Whose room it is, for the line showing how the sign will read. */
  ownerName: string;
  placeWord: string | null;
  size?: "sm" | "md";
  align?: "start" | "center" | "end";
  /** The picker reports the word and saves nothing; the caller commits it. */
  onChange: (placeWord: string) => void;
  /** While the form around it is saving, so a later pick cannot be dropped. */
  disabled?: boolean;
}) {
  const stored = placeWordOf(placeWord);
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(stored);
  const [custom, setCustom] = useState("");
  // What you typed is wrong, which only means anything while you can see the
  // field.
  const [inputError, setInputError] = useState<string | null>(null);
  const customId = useId();

  // A fresh value from the server wins. That means this tab's own revalidation
  // or a re-render with a new prop; a sign is not polled, so a change made in
  // somebody else's tab does not arrive here on its own.
  const [lastServer, setLastServer] = useState(stored);
  if (stored !== lastServer) {
    setLastServer(stored);
    setShown(stored);
  }

  const who = possessive(ownerName);

  function choose(next: string) {
    if (next === shown) {
      setOpen(false);
      return;
    }
    setInputError(null);
    setShown(next);
    setCustom("");
    setOpen(false);
    onChange(next);
  }

  function submitCustom(event: React.SyntheticEvent) {
    event.preventDefault();
    // The popover is portalled, but React events still bubble up the tree it
    // was rendered in, so inside the office settings dialog this submit would
    // otherwise also submit that form.
    event.stopPropagation();
    const word = parsePlaceWord(custom);
    if (!word) {
      setInputError(`A sign is a word of up to ${PLACE_WORD_MAX} characters, like Den or Art Room`);
      return;
    }
    choose(word);
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setInputError(null);
          setCustom("");
        }
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={`Change the sign on this door, now ${shown}`}
          title="Change the sign on this door"
          className={cn(
            "inline-flex items-center gap-1.5 whitespace-nowrap rounded-row border border-line bg-canvas px-2.5",
            "text-[12px] font-medium text-ink-2 transition-colors",
            "hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-text",
            "disabled:cursor-wait disabled:text-ink-3",
            size === "md" ? "h-9" : "h-7"
          )}
        >
          <Signpost aria-hidden className="h-4 w-4 shrink-0 text-ink-3" />
          {shown}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align={align}
        // Tall enough for every word, and only ever bounded by the room Radix
        // measures below the trigger — a fixed cap cut the last group's second
        // row in half, which reads as a broken list rather than a scrollable one.
        className="max-h-[var(--radix-popover-content-available-height)] w-[19.5rem] overflow-y-auto border-line bg-surface p-0 shadow-pop"
      >
        <div className="border-b border-line px-3 py-2.5">
          <p className="annot annot-caps text-ink-3">Sign on the door</p>
          {/* The one line that shows how the sign reads; a long name and a long
              word together outrun it, so the whole thing is on the title. */}
          <p title={`${who} ${shown}`} className="mt-1 truncate text-[15px] font-semibold tracking-[-0.01em] text-ink">
            {who} {shown}
          </p>
        </div>

        <div className="space-y-3 p-3">
          {PLACE_WORD_GROUPS.map((group) => (
            <div key={group.label}>
              <p className="annot annot-caps mb-1.5 text-ink-3">{group.label}</p>
              {/* Cells share walls: this is a table of words, not a floor. */}
              <div className="grid grid-cols-3 border-l border-t border-line">
                {group.words.map((word) => {
                  const selected = word === shown;
                  return (
                    <button
                      key={word}
                      type="button"
                      aria-pressed={selected}
                      disabled={disabled}
                      onClick={() => choose(word)}
                      title={`${who} ${word}`}
                      className={cn(
                        "min-h-10 truncate border-b border-r border-line px-2 py-2.5 text-left text-[13px] transition-colors",
                        "focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-text disabled:cursor-wait",
                        selected
                          ? "bg-raised font-semibold text-ink shadow-[inset_2px_0_0_var(--accent)]"
                          : "text-ink-2 hover:bg-raised hover:text-ink"
                      )}
                    >
                      {word}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        <form onSubmit={submitCustom} className="border-t border-line p-3">
          <label htmlFor={customId} className="annot annot-caps text-ink-3">
            Or your own word
          </label>
          <div className="mt-1.5 flex items-center gap-2">
            <Input
              id={customId}
              value={custom}
              onChange={(event) => {
                setCustom(event.target.value);
                setInputError(null);
              }}
              placeholder="Dojo, Reading Nook…"
              // No maxLength: the attribute counts UTF-16 units, so it would cut
              // a sign written outside the basic plane in half, silently, at ten
              // letters. parsePlaceWord counts letters and says so.
              autoCapitalize="words"
              autoComplete="off"
              disabled={disabled}
              className="h-9 min-w-0 flex-1 rounded-row border-line bg-raised px-2.5 text-base text-ink placeholder:text-ink-3 md:text-[13px]"
            />
            <button
              type="submit"
              disabled={disabled || custom.trim().length === 0}
              className="h-9 shrink-0 rounded-row bg-accent px-3 text-[13px] font-medium text-accent-ink transition-colors hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text disabled:bg-raised disabled:text-ink-3"
            >
              Put it up
            </button>
          </div>
          {inputError ? (
            <p role="alert" className="mt-2 border-l-2 border-shut pl-2 text-[12px] leading-5 text-shut">
              {inputError}
            </p>
          ) : null}
        </form>
      </PopoverContent>
    </Popover>
  );
}
