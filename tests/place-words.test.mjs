import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";

const root = process.cwd();

function loadSource(relativePath) {
  const filename = path.join(root, relativePath);
  const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  });
  const sourceModule = { exports: {} };
  new Function("require", "module", "exports", outputText)(createRequire(filename), sourceModule, sourceModule.exports);
  return sourceModule.exports;
}

const {
  DEFAULT_PLACE_WORD,
  PLACE_WORDS,
  PLACE_WORD_GROUPS,
  PLACE_WORD_MAX,
  officeTitle,
  parsePlaceWord,
  placeWordOf,
  possessive,
} = loadSource("src/lib/place-words.ts");

// Value: protects=a room's displayed name, for both kinds of room and for a tenant with no sign
// yet; fails_when=a personal office falls back to the bare name (the bug this exists to fix) or a
// shared room gains a possessive; why_new=signs are new; seam=none; no_claim=who may set a sign,
// covered in workspace-roles
//
// Extended by a coverage audit: a blank live name.
// Value (extension): protects=a blank owner name falls back to the stored one instead of leaving
// "'s Lab" on the door; fails_when=the fallback is written `??` (as the code it replaced was),
// which only catches null; why_new=the existing cases leave ownerName absent, never blank;
// seam=none; no_claim=none
test("what a room is called", () => {
  // A shared room goes by the name it was given, sign or not.
  assert.equal(officeTitle({ name: "Lobby", ownerId: null, placeWord: null }), "Lobby");
  assert.equal(officeTitle({ name: "Lobby", ownerId: null, placeWord: "Den" }), "Lobby");
  // No name on either side leaves the word alone rather than a leading space.
  assert.equal(officeTitle({ name: "  ", ownerId: "u1", ownerName: "", placeWord: null }), "Office");

  // A person's room reads as a room, not as a person in a list of rooms.
  assert.equal(
    officeTitle({ name: "daniel", ownerId: "u1", ownerName: "Daniel", placeWord: "Den" }),
    "Daniel’s Den"
  );
  // Made before signs existed, or never changed: Office.
  assert.equal(
    officeTitle({ name: "daniel", ownerId: "u1", ownerName: "Daniel", placeWord: null }),
    "Daniel’s Office"
  );
  // The live name wins, so the room follows a rename.
  assert.equal(
    officeTitle({ name: "joanna", ownerId: "u2", ownerName: "Joanna Reyes", placeWord: "Classroom" }),
    "Joanna Reyes’ Classroom"
  );
  // Only reached when the join that reads the live name found nothing. A
  // person's own spelling of their name is left alone; only the sign is raised.
  assert.equal(officeTitle({ name: "jdoe", ownerId: "u3", placeWord: "Lab" }), "jdoe’s Lab");
  // A blank live name is no name: the stored one is used rather than "'s Lab".
  assert.equal(officeTitle({ name: "jdoe", ownerId: "u3", ownerName: "  ", placeWord: "Lab" }), "jdoe’s Lab");
  assert.equal(officeTitle({ name: "jdoe", ownerId: "u3", ownerName: "", placeWord: null }), "jdoe’s Office");
});

// Value: protects=the possessive the sign is read with, including names that already end in a
// sibilant, and the typographic apostrophe it is written with; fails_when="Jess's Den" or
// "Alex's Den" comes back doubled or bare, or the apostrophe regresses to a typewriter quote
// (this string is the largest text in the app, beside prose that sets `’`);
// why_new=signs are new; seam=none; no_claim=none
test("whose room it is", () => {
  assert.equal(possessive("Daniel"), "Daniel’s");
  assert.equal(possessive("Jess"), "Jess’");
  // x and z are sibilants, but English still writes them out.
  assert.equal(possessive("Alex"), "Alex’s");
  assert.equal(possessive("Liz"), "Liz’s");
  assert.equal(possessive("Ms. Rivera"), "Ms. Rivera’s");
  // An s carrying a combining mark is still an s.
  assert.equal(possessive("Ross\u0301"), "Ross\u0301’");
  // Already possessive: left alone rather than given a second apostrophe.
  assert.equal(possessive("Jess'"), "Jess'");
  assert.equal(possessive("  Daniel  "), "Daniel’s");
  assert.equal(possessive("   "), "");
});

// Value: protects=what a sign may say, so a hand-typed word cannot carry markup, a newline or
// 200 characters into every room list in the workspace; fails_when=the cleaner stops stripping,
// stops capitalising, or measures length before capitalising; why_new=signs are new; seam=none;
// no_claim=the action's authorization, covered in workspace-roles
test("a sign is a word", () => {
  assert.equal(parsePlaceWord("Den"), "Den");
  assert.equal(parsePlaceWord("  art room  "), "Art room");
  assert.equal(parsePlaceWord("den"), "Den", "a sign is read beside a capitalised name");
  assert.equal(parsePlaceWord("Reading\n  Nook"), "Reading Nook");
  assert.equal(parsePlaceWord("Maker-Space"), "Maker-Space");
  assert.equal(parsePlaceWord("Kai’s spot"), "Kai’s spot");
  // A zero-width joiner holds a Persian or Indic word together. It is a format
  // character, not a letter, so a letters-and-marks filter eats it and runs the
  // word into one; it belongs inside a word and nowhere else.
  assert.equal(parsePlaceWord("کتاب\u200cخانه"), "کتاب\u200cخانه");
  assert.equal(parsePlaceWord("\u200cDen\u200d"), "Den");
  // Parsing a stored sign again returns the same string: the capital is taken
  // without a locale and the result is put back into NFC.
  const once = parsePlaceWord("\u0390abc");
  assert.equal(parsePlaceWord(once), once);
  // An orphan mark between two spaces leaves a gap behind it, so the marks have
  // to go before the whitespace collapses, not after.
  assert.equal(parsePlaceWord("Den \u094d\u0345 \u{1D49C}"), "Den \u{1D49C}");
  // An accent pasted in decomposed form composes instead of being filed off.
  assert.equal(parsePlaceWord("Cafe\u0301"), "Café");
  assert.equal(parsePlaceWord("Atelier"), "Atelier");
  // A mark is not a letter, so it cannot pad the sign out to a word on its own.
  assert.equal(parsePlaceWord("a\u0301"), null);
  // An orphan mark goes wherever it is, because with no letter in front of it
  // a mark combines into whatever is: the space after the name, or a space or
  // hyphen in the middle, where it floats between two words.
  assert.equal(parsePlaceWord("\u0301Den"), "Den");
  assert.equal(parsePlaceWord("Den \u0301"), "Den");
  assert.equal(parsePlaceWord("Den-\u0301"), "Den");
  assert.equal(parsePlaceWord("Art \u0301Room"), "Art Room");
  assert.equal(parsePlaceWord("Maker-\u0301Space"), "Maker-Space");
  // A mark that belongs to the letter before it stays, whatever else is true of
  // it: Hindi "कमरा" (room) ends in a vowel sign, and "कमर" is a different word.
  assert.equal(parsePlaceWord("कमरा"), "कमरा");
  assert.equal(parsePlaceWord(" कमरा "), "कमरा");
  // Stacked on one letter, they all belong to it: looking only at the code
  // point before the outermost one takes a tone mark off a Thai syllable.
  assert.equal(parsePlaceWord("ห้อง"), "ห้อง");
  // NFC composes the first of the two onto the n; the second stays combining.
  assert.equal(parsePlaceWord("Den\u0301\u0308"), "Den\u0301\u0308".normalize("NFC"));

  // Anything that is not part of a word goes.
  assert.equal(parsePlaceWord("<b>Den</b>"), "BDenb");
  assert.equal(parsePlaceWord("Den 🚪"), "Den");

  // Punctuation belongs inside a word, not at either end of one.
  assert.equal(parsePlaceWord("-Den"), "Den");
  assert.equal(parsePlaceWord("'Nook' "), "Nook");
  assert.equal(parsePlaceWord("--"), null);
  assert.equal(parsePlaceWord("''"), null);
  assert.equal(parsePlaceWord("D-"), null, "one letter is not a word, hyphen or no hyphen");
  // The length floor counts letters and digits, so punctuation cannot pad it.
  assert.equal(parsePlaceWord("A-1"), "A-1");
  // The capital is the first character, not the first letter. A sign opening
  // with a digit is not in lower case, and reaching past it spells "2Nd room".
  assert.equal(parsePlaceWord("2nd room"), "2nd room");

  // Nothing left, too short, or too long to fit a row.
  assert.equal(parsePlaceWord("   "), null);
  assert.equal(parsePlaceWord("<>"), null);
  assert.equal(parsePlaceWord("D"), null);
  assert.equal(parsePlaceWord("x".repeat(PLACE_WORD_MAX)), "X" + "x".repeat(PLACE_WORD_MAX - 1));
  assert.equal(parsePlaceWord("x".repeat(PLACE_WORD_MAX + 1)), null);
  assert.equal(parsePlaceWord(null), null);
  assert.equal(parsePlaceWord(42), null);
});

// Added after a pre-landing security review (critical). Rewritten in a second pass: the
// testing specialist proved the first version green against the quadratic code, because the old
// cleaner returned these same values, only slowly. A synchronous hang cannot be caught by a test
// timeout either — nothing interrupts it — so this test does not claim to measure speed.
// What it pins is the bound, which is the actual protection: with it in place the edge trim never
// sees more than MAX_INPUT_LENGTH characters, so the quadratic shape is unreachable through this
// function and the linear trimEdges is defence in depth behind it.
// Value: protects=the bound that stops an unbounded string reaching any pass of the cleaner, at
// both ends — long enough for a real word wrapped in noise, short enough that nothing walks a
// megabyte; fails_when=the bound is removed (nothing then limits what the trim and the three
// character passes walk) or tightened until "Den" padded with spaces stops being read;
// why_new=the bound is new, and the cleaner is reachable by any signed-in member through two
// server actions before either one authorizes anything; seam=none; no_claim=the speed itself, and
// trimEdges' own linearity, which cannot be measured through this function without a seam
test("a sign longer than any sign is refused before it is walked", () => {
  // Ten times the maximum is still read; a sign with noise around it fits here.
  assert.equal(parsePlaceWord(`${" ".repeat(150)}Den${" ".repeat(40)}`), "Den");
  assert.equal(parsePlaceWord("x".repeat(PLACE_WORD_MAX * 10)), null);
  assert.equal(parsePlaceWord("x".repeat(PLACE_WORD_MAX * 10 + 1)), null);

  // The shape that used to backtrack: hyphens in the middle, letters at both
  // ends, so neither end trims and every one of them is tried as a start.
  for (const n of [1_000, 50_000, 500_000]) {
    assert.equal(parsePlaceWord(`ab${"-".repeat(n)}cd`), null);
  }
  // And a run that is short enough to be read is still cleaned, not refused.
  assert.equal(parsePlaceWord("ab-cd"), "Ab-cd");
});

// Value: protects=a sign written outside the basic plane is measured in its own letters, so the
// bounds mean what they say and its first letter is still raised; fails_when=length or the capital
// is taken in UTF-16 units, which passes a one-letter Gothic sign and refuses an eleven-letter
// Deseret one; why_new=signs are new; seam=none; no_claim=none
test("a sign is counted in letters, not in bytes", () => {
  const gothic = "\u{10330}"; // one letter, two UTF-16 units, no upper case of its own
  const deseret = "\u{10428}"; // one letter, two units, uppercases to U+10400
  assert.equal(parsePlaceWord(gothic), null, "one letter is not a word, however it is stored");
  assert.equal(parsePlaceWord(gothic.repeat(2)), gothic.repeat(2));
  assert.equal(parsePlaceWord(deseret.repeat(2)), "\u{10400}" + deseret);
  assert.equal(parsePlaceWord(deseret.repeat(PLACE_WORD_MAX)), "\u{10400}" + deseret.repeat(PLACE_WORD_MAX - 1));
  assert.equal(parsePlaceWord(deseret.repeat(PLACE_WORD_MAX + 1)), null);
});

// Value: protects=every word the picker offers survives the server's own cleaner unchanged and
// reads after a name; fails_when=a word is added that the action would rewrite or refuse, or one
// that carries its own possessive ("Daniel's Principal's Office"); why_new=signs are new;
// seam=none; no_claim=none
test("the picker only offers signs the server accepts", () => {
  assert.ok(PLACE_WORDS.includes(DEFAULT_PLACE_WORD), "the default has to be pickable");
  assert.equal(PLACE_WORDS.length, new Set(PLACE_WORDS).size, "no word twice");
  for (const word of PLACE_WORDS) {
    assert.equal(parsePlaceWord(word), word, `${word} is rewritten by the cleaner`);
    assert.ok(!word.includes("'") && !word.includes("’"), `${word} carries its own possessive`);
  }
  // Groups are what the picker draws: three full rows of a three-column grid.
  for (const group of PLACE_WORD_GROUPS) {
    assert.equal(group.words.length % 3, 0, `${group.label} would leave a notch in the grid`);
  }
});

// Value: protects=a blank or missing sign reading as Office rather than as an empty gap after a
// name; fails_when=the fallback is dropped or only covers null; why_new=signs are new; seam=none;
// no_claim=none
test("a room with no sign is an Office", () => {
  assert.equal(placeWordOf(null), DEFAULT_PLACE_WORD);
  assert.equal(placeWordOf(undefined), DEFAULT_PLACE_WORD);
  assert.equal(placeWordOf("   "), DEFAULT_PLACE_WORD);
  assert.equal(placeWordOf("Den"), "Den");
});
