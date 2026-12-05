/**
 * What a person's room is called.
 *
 * A personal office takes its tenant's name, so the room list read as a list
 * of people sitting among the rooms: "Lobby, Big room, daniel, sam". The
 * sign on the door fixes that without renaming anybody — the room is "Daniel's
 * Den", the person is still Daniel.
 *
 * The word is the tenant's to choose, from a short vocabulary or in their own
 * words, because what you call the place you work is not a thing an admin
 * should decide for you. A small team gets a Desk and a Workshop, a school
 * gets a Classroom and a Library, and the rules of the room (its door, its
 * chat, its occupancy) are the same either way.
 */

/**
 * What a room with no sign is called: every room made before signs existed, and
 * every new personal office until somebody picks one.
 */
export const DEFAULT_PLACE_WORD = "Office";

export const PLACE_WORD_MIN = 2;
export const PLACE_WORD_MAX = 20;

/**
 * The longest input the cleaner will look at. A sign is `PLACE_WORD_MAX` code
 * points, so a string ten times that is not a sign with noise around it: it is
 * a string sent to make the server work. Server actions accept up to a
 * megabyte, this process is one event loop in front of one SQLite file, and
 * every pass below is linear in what it is given — so the bound comes first,
 * before any of them.
 */
const MAX_INPUT_LENGTH = PLACE_WORD_MAX * 10;

/**
 * The picker's vocabulary. Grouped so a teacher finds "Classroom" without
 * reading past "Workshop", and nobody has to think up a word to get started.
 *
 * Every entry has to read after a name — "Daniel's Front Office" works,
 * "Daniel's Principal's Office" does not — so no possessives on this list.
 */
export const PLACE_WORD_GROUPS: { label: string; words: string[] }[] = [
  { label: "Work", words: ["Office", "Desk", "Studio", "Workshop", "Lab", "Garage"] },
  { label: "Cosy", words: ["Room", "Den", "Nook", "Corner", "Treehouse", "Hideout"] },
  { label: "School", words: ["Classroom", "Homeroom", "Library", "Art Room", "Music Room", "Gym"] },
];

/** Every word in the picker, flat, for "is this one of ours?" questions. */
export const PLACE_WORDS: string[] = PLACE_WORD_GROUPS.flatMap((group) => group.words);

/**
 * Clean a sign down to what can go on a door, or null if nothing is left.
 *
 * A sign is a word, not a name: letters, digits, their combining marks, the two
 * zero-width joiners that hold a Persian or Indic word together, spaces, and
 * the punctuation that shows up inside one ("Art Room", "Maker-Space"). A
 * joiner is a format character rather than a letter, so a filter written as
 * letters-and-marks ate it and ran the word together; it is allowed in the
 * middle and trimmed at the ends, exactly like a hyphen.
 * Composing first (NFC) and then keeping `\p{M}` is what stops "Café" arriving
 * decomposed from a PDF and going up on the door as "Cafe": a mark is not a
 * letter on its own, so it never counts toward the minimum. What decides a mark
 * is whether it has a letter to sit on, not where in the sign it is — Hindi
 * "कमरा", room, ends in a vowel sign, and "कमर" is a different word, while a
 * mark after a space combines into the space and floats between two words. Punctuation only shows
 * up *inside* one, so a sign cannot open or close on it — "-Den" and "--" get
 * through a filter that only removes characters, and read as a typo on the
 * door. What is left has to be a word: `PLACE_WORD_MIN` counts letters and
 * digits, not hyphens. The first letter is raised because the sign is read
 * beside a capitalised name, and "Daniel's den" would be the one line in the
 * room list set in lower case.
 *
 * Both bounds and the capital are counted in code points, not UTF-16 units,
 * so a sign written in a script outside the basic plane is measured in its own
 * letters: a single Gothic letter is one character here, not two.
 */
export function parsePlaceWord(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length > MAX_INPUT_LENGTH) return null;
  // Marks go before the whitespace collapse, not after: an orphan mark between
  // two spaces leaves a gap, and collapsing first meant the gap survived into
  // the result and only closed on a second parse.
  const cleaned = trimEdges(
    dropOrphanMarks(
      value
        .normalize("NFC")
        .trim()
        .replace(/[^\p{L}\p{N}\p{M}\s\-'’\u200c\u200d]/gu, "")
    ).replace(/\s+/g, " ")
  );
  const letters = [...cleaned.replace(/[^\p{L}\p{N}]/gu, "")];
  if (letters.length < PLACE_WORD_MIN) return null;
  // toUpperCase, not toLocaleUpperCase: the locale here is the server's, and a
  // Turkish one turns "istanbul" into "İstanbul" for everyone. Re-composing
  // afterwards keeps the result in the same normal form the input was put in,
  // so parsing a stored sign again returns the same string.
  const [first, ...rest] = [...cleaned];
  const capitalised = (first.toUpperCase() + rest.join("")).normalize("NFC");
  if ([...capitalised].length > PLACE_WORD_MAX) return null;
  return capitalised;
}

/** What a sign may not begin or end with, once the marks are settled. */
const EDGE_CHARS = new Set([" ", "-", "'", "’", "\u200c", "\u200d"]);

/**
 * Trim those from both ends, by walking in from each.
 *
 * This was `/^[\s\-'’]+|[\s\-'’]+$/`, which is quadratic on a long run of
 * hyphens in the middle of a string: the engine tries the trailing alternative
 * at every one of them and backtracks the whole run each time. Forty thousand
 * hyphens held the event loop for 933 ms. `MAX_INPUT_LENGTH` is what closes
 * that, and it runs first; this is the second line, so the shape cannot come
 * back if the bound is ever widened. Two scans cost one pass and cannot
 * backtrack at all.
 */
function trimEdges(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && EDGE_CHARS.has(value[start])) start += 1;
  while (end > start && EDGE_CHARS.has(value[end - 1])) end -= 1;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/**
 * Drop every combining mark with no letter to sit on, wherever it is: at the
 * front, after a space or a hyphen, or trailing. A mark that follows its own
 * base survives however many of them are stacked on it, which is the case that
 * rules out looking only at the character immediately before.
 */
function dropOrphanMarks(value: string): string {
  let kept = "";
  let hasBase = false;
  for (const point of value) {
    if (/\p{M}/u.test(point)) {
      if (hasBase) kept += point;
      continue;
    }
    hasBase = /[\p{L}\p{N}]/u.test(point);
    kept += point;
  }
  return kept;
}

/**
 * "Daniel" → "Daniel's", "Jess" → "Jess'".
 *
 * Only a name already ending in s takes the bare apostrophe. It is tempting to
 * group x and z with it — they are sibilants too — but English does not:
 * that rule shipped for an afternoon and put "Alex' Office" in the room list.
 */
export function possessive(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return trimmed;
  if (/['’]$/.test(trimmed)) return trimmed;
  // The s may be carrying a mark, which is still an s for this purpose.
  // The apostrophe is the typographic one: this lands in the largest text in
  // the app, beside prose that already sets `’`, and a typewriter quote there
  // is the single most visible place the type would read as unset.
  return /s\p{M}*$/iu.test(trimmed) ? `${trimmed}’` : `${trimmed}’s`;
}

/** The sign a personal office shows, falling back to Office. */
export function placeWordOf(placeWord?: string | null): string {
  return placeWord?.trim() || DEFAULT_PLACE_WORD;
}

/**
 * What a room is called wherever it appears. A shared room goes by the name
 * it was given; a person's room goes by their current name plus their sign,
 * so it follows a rename.
 */
export function officeTitle(office: {
  name: string;
  ownerId?: string | null;
  ownerName?: string | null;
  placeWord?: string | null;
}): string {
  if (!office.ownerId) return office.name;
  // `name` is the tenant's name as it was when the room was made, and is only
  // reached when the join that reads the live one found nothing.
  const who = office.ownerName?.trim() || office.name.trim();
  const word = placeWordOf(office.placeWord);
  // Both blank should not render as " Office" with a hole where the name goes.
  return who ? `${possessive(who)} ${word}` : word;
}
