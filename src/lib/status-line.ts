/**
 * A status line is a few words someone sets about themselves ("At lunch"),
 * shown beside their name to everyone they share a workspace with, whatever
 * their presence. It is plain text: no links, no formatting, one line.
 */

export const STATUS_LINE_MAX = 100;
/** A line may end at most this far ahead; "Don't clear" means no end at all. */
export const STATUS_LINE_MAX_EXPIRY_MS = 7 * 24 * 60 * 60_000;

export type StatusLine = { text: string; emoji: string | null; expiresAt: number | null };

export type ClearAfterKey = "never" | "30m" | "1h" | "4h" | "today";

/** The "Clear after" choices, in menu order. */
export const STATUS_LINE_CLEAR_AFTER: { key: ClearAfterKey; label: string }[] = [
  { key: "never", label: "Don't clear" },
  { key: "30m", label: "30 minutes" },
  { key: "1h", label: "1 hour" },
  { key: "4h", label: "4 hours" },
  { key: "today", label: "Today" },
];

/**
 * When a "Clear after" choice ends, or null for never. Today is the end of
 * the person's own day, so it is worked out in the browser, where the local
 * time zone is.
 */
export function clearAfterExpiry(key: ClearAfterKey, now = Date.now()): number | null {
  switch (key) {
    case "never":
      return null;
    case "30m":
      return now + 30 * 60_000;
    case "1h":
      return now + 60 * 60_000;
    case "4h":
      return now + 4 * 60 * 60_000;
    case "today": {
      const midnight = new Date(now);
      midnight.setHours(24, 0, 0, 0);
      return midnight.getTime();
    }
  }
}

// One pictographic emoji, optionally with a skin tone, variation selector or
// a zero-width-joined sequence (👩‍💻), and nothing else.
const ONE_EMOJI = /^\p{Extended_Pictographic}(\p{Emoji_Modifier}|️|‍\p{Extended_Pictographic}️?)*$/u;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
// Every format character (Unicode Cf: invisible, direction-changing), which
// would read as a blank line or reorder the text around a line in a header.
// The joiners (U+200C, U+200D) and tag characters stay: emoji sequences and
// regional flags in the text need them.
const FORMAT = /(?![\u200c\u200d\u{e0020}-\u{e007f}])\p{Cf}/gu;
// What is left can still draw nothing, so a line needs one character that
// does: a letter, number, punctuation mark or symbol (emoji are symbols).
// Not Braille blank or the Hangul fillers, which Unicode counts as such but
// which are empty. Marks with nothing to sit on, joiners, noncharacters and
// private-use code points never count.
const DRAWS = /(?![\u2800\u115f\u1160\u3164\uffa0])[\p{L}\p{N}\p{P}\p{S}]/u;

/**
 * Validate a line as the server stores it. Text is trimmed and single-spaced
 * with control characters removed; an empty result is a clear, not a line.
 */
export function cleanStatusLine(
  input: { text: unknown; emoji: unknown; expiresAt: unknown },
  now = Date.now()
): { ok: true; line: StatusLine } | { ok: false; error: string } {
  if (typeof input.text !== "string") return { ok: false, error: "Write a few words." };
  const text = input.text.replace(FORMAT, "").replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  if (!DRAWS.test(text)) return { ok: false, error: "Write a few words, or clear the line." };
  if (text.length > STATUS_LINE_MAX) {
    return { ok: false, error: `Keep it under ${STATUS_LINE_MAX} characters.` };
  }

  let emoji: string | null = null;
  if (input.emoji !== null && input.emoji !== undefined && input.emoji !== "") {
    if (typeof input.emoji !== "string" || input.emoji.length > 16 || !ONE_EMOJI.test(input.emoji)) {
      return { ok: false, error: "Pick one emoji." };
    }
    emoji = input.emoji;
  }

  let expiresAt: number | null = null;
  if (input.expiresAt !== null && input.expiresAt !== undefined) {
    const at = input.expiresAt;
    if (typeof at !== "number" || !Number.isFinite(at) || at <= now || at - now > STATUS_LINE_MAX_EXPIRY_MS) {
      return { ok: false, error: "Pick when the line should clear." };
    }
    expiresAt = at;
  }

  return { ok: true, line: { text, emoji, expiresAt } };
}
