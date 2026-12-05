"use client";

import { useState } from "react";
import { Search, Smile } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { EMOJI_CATEGORIES, loadFrequentEmoji, rememberFrequentEmoji, searchEmoji, type EmojiEntry } from "@/lib/emoji";

interface EmojiPickerProps {
  disabled?: boolean;
  /** Insert an emoji at the composer's caret. */
  onInsertEmoji: (char: string) => void;
  /** Show this emoji on the button instead of the smiley: a picker that holds one choice. */
  selected?: string | null;
  /** Close after a pick, for a picker that holds one choice rather than typing several. */
  closeOnPick?: boolean;
}

/**
 * The composer's emoji button: a searchable Unicode emoji grid that inserts
 * at the caret. Emoji are plain text, so there is no backend behind this.
 */
export function EmojiPicker({ disabled, onInsertEmoji, selected = null, closeOnPick = false }: EmojiPickerProps) {
  const [open, setOpen] = useState(false);
  const [frequent, setFrequent] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const changeOpen = (next: boolean) => {
    if (next) setFrequent(loadFrequentEmoji());
    setOpen(next);
  };
  const pick = (char: string) => {
    setFrequent(rememberFrequentEmoji(char));
    onInsertEmoji(char);
    if (closeOnPick) setOpen(false);
  };
  const results = searchEmoji(query);
  const frequentEntries = frequent.flatMap((char) => {
    const found = EMOJI_CATEGORIES.flatMap((c) => c.emojis).find((entry) => entry.char === char);
    return found ? [found] : [{ char, name: char, keywords: "" }];
  });

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="icon" disabled={disabled}
          aria-label={selected ? `Emoji: ${selected}. Change it` : "Add an emoji"} title={selected ? "Change the emoji" : "Add an emoji"}
          className="h-9 w-9 shrink-0 rounded-row text-ink-3 hover:bg-raised-hover hover:text-ink">
          {selected ? <span aria-hidden className="text-[18px] leading-none">{selected}</span> : <Smile aria-hidden className="h-5 w-5" />}
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={8}
        className="w-[min(24rem,92vw)] overflow-hidden border-line bg-surface p-0 shadow-pop"
        onOpenAutoFocus={(event) => event.preventDefault()}>
        <div className="border-b border-line p-2">
          <label className="flex items-center gap-2 rounded-row border border-line bg-raised px-2.5 focus-within:border-accent-text/60 focus-within:ring-2 focus-within:ring-accent-text/25">
            <Search aria-hidden className="h-4 w-4 shrink-0 text-ink-3" />
            <span className="sr-only">Search emoji</span>
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search emoji"
              className="h-9 min-w-0 flex-1 bg-transparent text-[14px] text-ink placeholder:text-ink-3 focus:outline-none" />
          </label>
        </div>
        <div className="max-h-[min(22rem,55vh)] overflow-y-auto p-2">
          {query ? (results.length
            ? <EmojiGrid entries={results} onPick={pick} label={`Emoji matching ${query}`} />
            : <p className="p-2 text-[13px] text-ink-3">No emoji found. Try “cat”, “party” or “fire”.</p>)
          : <>
              {frequentEntries.length ? <section className="mb-2">
                <h3 className="px-1 pb-1 text-[11px] font-medium text-ink-3">Frequently used</h3>
                <EmojiGrid entries={frequentEntries} onPick={pick} label="Frequently used emoji" /></section> : null}
              {EMOJI_CATEGORIES.map((category) => (
                <section key={category.id} className="mb-2">
                  <h3 className="px-1 pb-1 text-[11px] font-medium text-ink-3">{category.label}</h3>
                  <EmojiGrid entries={category.emojis} onPick={pick} label={category.label} />
                </section>
              ))}
            </>}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function EmojiGrid({ entries, onPick, label }: { entries: EmojiEntry[]; onPick: (char: string) => void; label: string }) {
  return (
    <ul aria-label={label} className="grid grid-cols-8 gap-0.5">
      {entries.map((entry) => (
        <li key={entry.char}>
          <button type="button" onClick={() => onPick(entry.char)} aria-label={`Insert ${entry.name}`}
            className="flex h-9 w-full items-center justify-center rounded-row text-[20px] leading-none hover:bg-raised focus-visible:outline-2 focus-visible:outline-accent-text">
            <span aria-hidden>{entry.char}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
