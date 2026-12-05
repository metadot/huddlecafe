"use client";

import { useState } from "react";
import { X } from "lucide-react";
import { splitList } from "@/lib/signup-summary";
import { cn } from "@/lib/utils";

/** A domain as typed into a list: a leading `@` dropped, lowercased. The server also converts it to punycode. */
export const asDomain = (text: string) => text.trim().replace(/^@/, "").toLowerCase();
/** An address as typed into a list: lowercased. */
export const asAddress = (text: string) => text.trim().toLowerCase();

/**
 * A list of domains or addresses as removable chips, with one box to add more:
 * Enter or a comma adds what is typed, and a pasted list (commas, spaces or new
 * lines between entries) adds every entry at once. Leaving the box adds what
 * is in it, so nothing typed is lost to a Save. The server checks each entry
 * again; its error shows under the field.
 */
export function ChipField({
  id,
  label,
  hint,
  values,
  onChange,
  normalize,
  error,
  placeholder,
}: {
  id: string;
  label: string;
  hint: string;
  values: string[];
  onChange: (values: string[]) => void;
  normalize: (text: string) => string;
  error?: string;
  placeholder?: string;
}) {
  const [draft, setDraft] = useState("");

  function add(text: string) {
    const added = splitList(text).map(normalize).filter(Boolean);
    const next = [...values];
    for (const value of added) if (!next.includes(value)) next.push(value);
    if (next.length !== values.length) onChange(next);
    setDraft("");
  }

  const describedBy = [`${id}-hint`, error ? `${id}-error` : null].filter(Boolean).join(" ");

  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-sm font-medium text-ink">
        {label}
      </label>
      <p id={`${id}-hint`} className="text-xs text-ink-2">
        {hint}
      </p>
      {values.length > 0 ? (
        <ul aria-label={label} className="flex flex-wrap gap-1.5">
          {values.map((value) => (
            <li
              key={value}
              className="flex items-center gap-1 rounded-xs border border-line bg-raised py-0.5 pl-2 pr-0.5 font-mono text-xs text-ink"
            >
              {value}
              <button
                type="button"
                onClick={() => onChange(values.filter((other) => other !== value))}
                aria-label={`Remove ${value}`}
                className="flex h-6 w-6 items-center justify-center rounded-xs text-ink-3 transition-colors hover:bg-raised-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-text"
              >
                <X aria-hidden className="h-3.5 w-3.5" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <input
        id={id}
        type="text"
        autoComplete="off"
        spellCheck={false}
        value={draft}
        placeholder={placeholder}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if ((event.key === "Enter" || event.key === ",") && draft.trim()) {
            event.preventDefault();
            add(draft);
          }
        }}
        onPaste={(event) => {
          const text = event.clipboardData.getData("text");
          if (splitList(text).length > 1) {
            event.preventDefault();
            add(`${draft} ${text}`);
          }
        }}
        onBlur={() => {
          if (draft.trim()) add(draft);
        }}
        className={cn(
          "h-11 w-full rounded-sm border bg-raised px-3 text-sm text-ink placeholder:text-ink-3 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-text md:h-9",
          error ? "border-shut" : "border-line"
        )}
      />
      {error ? (
        <p id={`${id}-error`} className="border-l-2 border-shut pl-2 text-xs text-shut">
          {error}
        </p>
      ) : null}
    </div>
  );
}
