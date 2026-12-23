/**
 * What the development sounds page (/dev/sounds) shows: every cue the app can
 * play and every place that plays it. The places are read from the source each
 * time, so the page cannot fall behind the code. Development only: it needs
 * `src/` on disk and TypeScript, and a production image has neither.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { CALL_SOUNDS, type SoundType } from "@/lib/audio/sounds";
import { chatSoundNotes, type ChatSound } from "@/lib/audio/chat-sounds";

/** The functions that play a cue named in their first argument. `cue` is room-sounds.ts's. */
const PLAYERS = new Set(["playSound", "playChatSound", "cue"]);
/** The page's own play buttons are not uses. */
const OWN_FILES = "components/dev/";

export type SoundUse = {
  /** A sound's id, or null when the call does not name its sound. */
  sound: string | null;
  /** Relative to `src/`. */
  file: string;
  line: number;
  code: string;
};

export type SoundPlayback =
  | { kind: "call"; sound: SoundType }
  | { kind: "chat"; sound: ChatSound; self?: boolean };

export type ListedSound = {
  id: string;
  label: string;
  playback: SoundPlayback;
  uses: SoundUse[];
  /** Played from two places or more. */
  reused: boolean;
  /** Ids of other sounds that play the same notes in the same order. */
  sameNotesAs: string[];
};

const CALL_LABELS: Record<SoundType, string> = {
  join: "Someone enters the room",
  leave: "Someone leaves the room",
  mute: "Microphone off",
  unmute: "Microphone on",
  cameraOff: "Camera off",
  cameraOn: "Camera on",
  screenShareOn: "Screen share starts",
  screenViewed: "Someone opens your shared screen",
  doorOpen: "You open your door",
  doorAsk: "You set your door to Knock first",
  doorShut: "You shut your door",
  screenShareOff: "Screen share stops",
};

const CHAT_LABELS: Record<ChatSound, string> = {
  send: "Your message is sent",
  receive: "Message in the thread you are reading",
  notify: "Message somewhere you are not looking",
  knock: "Someone knocks at your door",
};

/** The sounds an argument can name: a string, or either side of a ternary. */
function namedSounds(node: ts.Expression | undefined): Array<string | null> {
  if (!node) return [null];
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isParenthesizedExpression(node)) return namedSounds(node.expression);
  if (ts.isConditionalExpression(node)) return [...namedSounds(node.whenTrue), ...namedSounds(node.whenFalse)];
  return [null];
}

function isOwnKnock(options: ts.Expression | undefined): boolean {
  return !!options && ts.isObjectLiteralExpression(options) && options.properties.some((property) =>
    ts.isPropertyAssignment(property) && property.name.getText() === "self"
    && property.initializer.kind === ts.SyntaxKind.TrueKeyword);
}

/** Every call under `root` that plays a cue, in file and line order. */
export function findSoundUses(root: string): SoundUse[] {
  const uses: SoundUse[] = [];
  const files = readdirSync(root, { recursive: true, encoding: "utf8" })
    .map((file) => file.split(path.sep).join("/"))
    .filter((file) => /\.tsx?$/.test(file) && !file.startsWith(OWN_FILES))
    .sort();
  for (const file of files) {
    const text = readFileSync(path.join(root, file), "utf8");
    // Parsing all of src/ is slow; few files play anything.
    if (![...PLAYERS].some((player) => text.includes(`${player}(`))) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const lines = text.split("\n");
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && PLAYERS.has(node.expression.text)) {
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line;
        for (const name of namedSounds(node.arguments[0])) {
          const sound = name === "knock" && isOwnKnock(node.arguments[1]) ? "knock:self" : name;
          uses.push({ sound, file, line: line + 1, code: lines[line].trim() });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return uses;
}

type Tone = { frequency: number; delay: number };
const tune = (tones: Tone[]) =>
  [...tones].sort((a, b) => a.delay - b.delay).map((tone) => tone.frequency).join(" ");

/** Every cue in the app, call sounds first, with its uses and what to flag. */
export function listSounds(uses: SoundUse[]): ListedSound[] {
  const call = (Object.keys(CALL_SOUNDS) as SoundType[]).map((sound) => ({
    id: sound as string,
    label: CALL_LABELS[sound],
    playback: { kind: "call", sound } as SoundPlayback,
    tune: tune(CALL_SOUNDS[sound].tones),
  }));
  const chat = (Object.keys(CHAT_LABELS) as ChatSound[]).map((sound) => ({
    id: sound as string,
    label: CHAT_LABELS[sound],
    playback: { kind: "chat", sound } as SoundPlayback,
    tune: tune(chatSoundNotes(sound)),
  }));
  const ownKnock = {
    id: "knock:self",
    label: "Your own knock",
    playback: { kind: "chat", sound: "knock", self: true } as SoundPlayback,
    tune: tune(chatSoundNotes("knock", { self: true })),
  };
  const all = [...call, ...chat, ownKnock];
  return all.map(({ tune: notes, ...sound }) => {
    const own = uses.filter((use) => use.sound === sound.id);
    return {
      ...sound,
      uses: own,
      reused: own.length > 1,
      sameNotesAs: all.filter((other) => other.id !== sound.id && other.tune === notes).map((other) => other.id),
    };
  });
}
