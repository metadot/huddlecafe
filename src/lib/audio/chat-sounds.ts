/**
 * Chat sounds, and the rules about when not to make one.
 *
 * The scheme follows what Messages and Discord settled on: you hear yourself
 * send, you hear someone arrive, and you hear a slightly more present cue when
 * the message landed somewhere you are not looking. Everything else is silence.
 *
 *   send     your own message committed. Short, rising, very quiet.
 *   receive  a message arrived in the thread you have open. Softest of the three.
 *   notify   a message arrived elsewhere: another thread, a closed panel, or a
 *            background tab. Brighter, so it reads as "go look".
 *   knock    taps on a door, the loudest cue: someone is waiting. For the
 *            person inside it is an arrival, two rounds of three taps (Do not
 *            disturb silences it); for the knocker it is feedback for their
 *            own knock, one quieter round played with `{ self: true }`.
 *            It sounds the same whether the room is occupied or empty, so
 *            hearing your own knock never tells you who is inside.
 *
 * Never make a sound for:
 *   - the first load of a thread or of the unread summary (history is not news),
 *   - your own messages arriving back from the server,
 *   - any message while the person is on Do not disturb,
 *   - anything at all while sounds are muted,
 *   - more than one event per batch, or more than one event per 1.5 seconds.
 */

import { readStorageItem } from "@/lib/browser-storage";

export type ChatSound = "send" | "receive" | "notify" | "knock";

const MUTE_KEY = "huddlecafe.chat-sounds-muted";
/** One cue per burst: a catch-up poll delivering six messages is one event. */
const MIN_GAP_MS = 1500;

let audioContext: AudioContext | null = null;
// null until the saved preference has been read, so the first read can do it.
let muted: boolean | null = null;
let doNotDisturb = false;
let lastPlayedAt = 0;
const listeners = new Set<() => void>();

function context(): AudioContext | null {
  if (typeof window === "undefined") return null;
  try {
    audioContext ??= new AudioContext();
    // Autoplay policy parks the context until the page has been interacted
    // with. Resuming is cheap and a no-op once it is running, but it resolves
    // later: a context still suspended now would schedule against a frozen
    // clock and fire whenever it eventually wakes, so the caller is told
    // nothing played instead.
    // ("interrupted" is Safari's state after a phone call or another app took
    // the audio; it resumes the same way.)
    if (audioContext.state !== "running") void audioContext.resume();
    if (audioContext.state === "running") return audioContext;
    // Still parked: wake it on the person's next click or key press, so the
    // next cue is heard even if this one is not.
    primeChatSounds();
    return null;
  } catch {
    return null;
  }
}

// Browsers only let audio start from a click or a key press. A cue that comes
// from a timer (a knock found by the door poll, a message by the unread poll)
// is never one, so without this the context stays suspended and every arrival
// is silent until the person happens to click again. Safari is stricter still:
// it does not count an earlier click, only a resume made inside one. So the
// first click or key press anywhere wakes the context, and the listeners go as
// soon as it runs.
const UNLOCK_EVENTS = ["pointerdown", "keydown", "touchend"] as const;
let unlockArmed = false;

function unlock(): void {
  let ctx: AudioContext;
  try {
    ctx = audioContext ??= new AudioContext();
    // The resume must start inside the gesture; it resolves a moment later.
    if (ctx.state !== "running") {
      void ctx.resume().then(() => { if (ctx.state === "running") disarmUnlock(); }, () => {});
    }
  } catch {
    return;
  }
  if (ctx.state === "running") disarmUnlock();
}

function disarmUnlock(): void {
  if (!unlockArmed) return;
  unlockArmed = false;
  for (const type of UNLOCK_EVENTS) window.removeEventListener(type, unlock, true);
}

/**
 * Get chat sounds ready before the first cue is due: call it when a component
 * that may sound later mounts (the knock inbox does). Safe to call often.
 */
export function primeChatSounds(): void {
  if (unlockArmed || typeof window === "undefined") return;
  if (audioContext?.state === "running") return;
  unlockArmed = true;
  for (const type of UNLOCK_EVENTS) window.addEventListener(type, unlock, true);
}

/**
 * The page's one audio context, for something else that needs Web Audio (the
 * muted-talking check measures the microphone through it). Made outside a
 * click it would stay suspended on Safari; this one is woken by the first
 * click or key press, as the cues are. Do not close it.
 */
export function sharedAudioContext(): AudioContext | null {
  if (typeof window === "undefined" || typeof AudioContext === "undefined") return null;
  try {
    audioContext ??= new AudioContext();
  } catch {
    return null;
  }
  if (audioContext.state !== "running") {
    void audioContext.resume().catch(() => {});
    primeChatSounds();
  }
  return audioContext;
}

/**
 * Whether chat sounds are muted in this browser. Reads the saved preference
 * the first time it is asked, so it works as a `useSyncExternalStore`
 * snapshot without an effect to seed it.
 */
export function chatSoundsMuted(): boolean {
  if (muted === null) {
    if (typeof window === "undefined") return false;
    try {
      muted = readStorageItem(window.localStorage, MUTE_KEY) === "1";
    } catch {
      muted = false;
    }
  }
  return muted;
}

export function setChatSoundsMuted(value: boolean): void {
  muted = value;
  try {
    window.localStorage.setItem(MUTE_KEY, value ? "1" : "0");
  } catch {
    // A browser that refuses storage still honours the choice for this tab.
  }
  for (const listener of listeners) listener();
}

export function subscribeToChatSounds(listener: () => void): () => void {
  listeners.add(listener);
  startSync();
  return () => { listeners.delete(listener); };
}

// One browser, one choice: without this a second tab keeps playing cues after
// you muted them here, and its own menu keeps showing them as on.
let syncing = false;
function startSync(): void {
  if (syncing || typeof window === "undefined") return;
  syncing = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== MUTE_KEY) return;
    muted = event.newValue === "1";
    for (const listener of listeners) listener();
  });
}

/**
 * Do not disturb silences arrivals, the way it does on a phone. Your own send
 * still clicks: that is feedback for something you just did, not an
 * interruption from someone else.
 */
export function setChatSoundsDoNotDisturb(value: boolean): void {
  doNotDisturb = value;
}

type Note = { frequency: number; duration: number; delay: number; volume: number; wave?: OscillatorType };

const VOICES: Record<ChatSound, Note[]> = {
  // A single soft tick, up a fifth at the tail: "gone".
  send: [
    { frequency: 659.25, duration: 0.05, delay: 0, volume: 0.05 },
    { frequency: 987.77, duration: 0.07, delay: 0.035, volume: 0.04 },
  ],
  // Two quiet notes falling a third: "someone spoke".
  receive: [
    { frequency: 880, duration: 0.06, delay: 0, volume: 0.05 },
    { frequency: 698.46, duration: 0.09, delay: 0.05, volume: 0.045 },
  ],
  // Same shape, brighter and a touch longer: "go and look".
  notify: [
    { frequency: 1046.5, duration: 0.07, delay: 0, volume: 0.075 },
    { frequency: 1318.51, duration: 0.11, delay: 0.07, volume: 0.065 },
  ],
  // The knocker's own knock: one round of three taps.
  knock: knockRound(0, 0.3),
};

/**
 * Three taps: a knuckle on wood, not a chime. Each tap is a short body tone
 * plus a sharper click for the knuckle. The body sits around 350 Hz on
 * purpose: laptop and phone speakers barely play anything under ~250 Hz, so
 * a lower knock is lost there, however loud it is set.
 */
function knockRound(at: number, volume: number): Note[] {
  const taps = [
    { delay: 0, frequency: 349.23 },
    { delay: 0.16, frequency: 349.23 },
    { delay: 0.32, frequency: 293.66 },
  ];
  return taps.flatMap((tap) => [
    { frequency: tap.frequency, duration: 0.09, delay: at + tap.delay, volume, wave: "triangle" as const },
    { frequency: 1400, duration: 0.025, delay: at + tap.delay, volume: volume * 0.3 },
  ]);
}

/**
 * A knock heard by the person inside is the one cue that asks for action, so
 * it is the loudest and plays two rounds ("knock knock knock, knock knock
 * knock"), still well inside the 1.5 s gap between cues.
 */
const KNOCK_ARRIVAL: Note[] = [...knockRound(0, 0.5), ...knockRound(0.75, 0.5)];

/** The notes `sound` plays. A knock differs for the person inside and the knocker. */
export function chatSoundNotes(sound: ChatSound, options?: { self?: boolean }): Note[] {
  return sound === "knock" && !options?.self ? KNOCK_ARRIVAL : VOICES[sound];
}

function emit(notes: Note[], ctx = context()): boolean {
  if (!ctx) return false;
  try {
    for (const note of notes) {
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      oscillator.connect(gain);
      gain.connect(ctx.destination);
      oscillator.type = note.wave ?? "sine";
      const start = ctx.currentTime + note.delay;
      oscillator.frequency.setValueAtTime(note.frequency, start);
      // A short ramp in and an exponential tail: a click with no edge to it.
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(note.volume, start + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + note.duration);
      oscillator.start(start);
      oscillator.stop(start + note.duration + 0.02);
    }
    return true;
  } catch {
    // Audio is a courtesy; never let it break a send or a refresh.
    return false;
  }
}

/**
 * Play `sound`, unless one of the rules above says to stay quiet. Returns
 * whether anything was played, so a caller can tell a skipped cue from a
 * played one.
 */
export function playChatSound(sound: ChatSound, options?: { self?: boolean }): boolean {
  if (chatSoundsMuted()) return false;
  // Your own send — and your own knock — are feedback for something you
  // just did, so Do not disturb does not silence them. A knock heard by
  // the person inside is an arrival and is silenced like the others.
  if (doNotDisturb && sound !== "send" && !(sound === "knock" && options?.self)) return false;
  const now = Date.now();
  if (now - lastPlayedAt < MIN_GAP_MS) return false;
  // Only a cue that actually sounded spends the window; a silent one would
  // otherwise swallow the next, real one.
  if (!emit(chatSoundNotes(sound, options))) return false;
  lastPlayedAt = now;
  return true;
}

/**
 * Play `sound` because someone pressed a button to hear it (/dev/sounds): mute,
 * Do not disturb and the gap between cues do not apply. Call it from a click.
 */
export async function previewChatSound(sound: ChatSound, options?: { self?: boolean }): Promise<boolean> {
  const ctx = sharedAudioContext();
  if (!ctx) return false;
  try {
    // The very first click may find the context still waking up.
    if (ctx.state !== "running") await ctx.resume();
  } catch {
    return false;
  }
  return emit(chatSoundNotes(sound, options), ctx);
}

/** Let the next cue through immediately, for tests and for explicit previews. */
export function resetChatSoundThrottle(): void {
  lastPlayedAt = 0;
}
