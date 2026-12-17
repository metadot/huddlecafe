/**
 * Sound effects utility for Discord-like audio feedback
 * Uses Web Audio API to generate tones
 */

export type SoundType =
  | "join"
  | "leave"
  | "mute"
  | "unmute"
  | "cameraOff"
  | "cameraOn"
  | "screenShareOn"
  | "screenViewed"
  | "screenShareOff";

// Audio context singleton
let audioContext: AudioContext | null = null;

function getAudioContext(): AudioContext {
  if (!audioContext) {
    audioContext = new AudioContext();
  }
  return audioContext;
}

/**
 * Play a tone with the given frequency and duration
 */
function playTone(
  frequency: number,
  duration: number,
  volume: number = 0.3,
  type: OscillatorType = "sine"
): void {
  try {
    const ctx = getAudioContext();

    // Resume context if suspended (browser autoplay policy)
    if (ctx.state === "suspended") {
      ctx.resume();
    }

    const oscillator = ctx.createOscillator();
    const gainNode = ctx.createGain();

    oscillator.connect(gainNode);
    gainNode.connect(ctx.destination);

    oscillator.type = type;
    oscillator.frequency.setValueAtTime(frequency, ctx.currentTime);

    // Fade in
    gainNode.gain.setValueAtTime(0, ctx.currentTime);
    gainNode.gain.linearRampToValueAtTime(volume, ctx.currentTime + 0.01);

    // Fade out
    gainNode.gain.linearRampToValueAtTime(0, ctx.currentTime + duration);

    oscillator.start(ctx.currentTime);
    oscillator.stop(ctx.currentTime + duration);
  } catch (error) {
    // Silently fail if audio is not available
    console.debug("Audio playback failed:", error);
  }
}

/**
 * Play a sequence of tones
 */
function playToneSequence(
  tones: Array<{ frequency: number; duration: number; delay: number }>,
  volume: number = 0.25
): void {
  try {
    const ctx = getAudioContext();

    if (ctx.state === "suspended") {
      ctx.resume();
    }

    tones.forEach(({ frequency, duration, delay }) => {
      const oscillator = ctx.createOscillator();
      const gainNode = ctx.createGain();

      oscillator.connect(gainNode);
      gainNode.connect(ctx.destination);

      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(frequency, ctx.currentTime + delay);

      gainNode.gain.setValueAtTime(0, ctx.currentTime + delay);
      gainNode.gain.linearRampToValueAtTime(volume, ctx.currentTime + delay + 0.01);
      gainNode.gain.linearRampToValueAtTime(0, ctx.currentTime + delay + duration);

      oscillator.start(ctx.currentTime + delay);
      oscillator.stop(ctx.currentTime + delay + duration);
    });
  } catch (error) {
    console.debug("Audio playback failed:", error);
  }
}

/**
 * Sound definitions - Discord-inspired tones
 */
const sounds: Record<SoundType, () => void> = {
  // Room join - ascending two-note chime (like Discord)
  join: () => {
    playToneSequence([
      { frequency: 587.33, duration: 0.1, delay: 0 },    // D5
      { frequency: 880, duration: 0.15, delay: 0.08 },   // A5
    ], 0.2);
  },

  // Room leave - descending two-note chime
  leave: () => {
    playToneSequence([
      { frequency: 880, duration: 0.1, delay: 0 },       // A5
      { frequency: 587.33, duration: 0.15, delay: 0.08 }, // D5
    ], 0.2);
  },

  // Mute - low pop sound
  mute: () => {
    playTone(280, 0.06, 0.22, "sine");
  },

  // Unmute - higher pop sound
  unmute: () => {
    playTone(620, 0.06, 0.22, "sine");
  },

  // Camera off - shutter close sound (two quick descending tones)
  cameraOff: () => {
    playToneSequence([
      { frequency: 800, duration: 0.04, delay: 0 },
      { frequency: 500, duration: 0.06, delay: 0.03 },
    ], 0.18);
  },

  // Camera on - shutter open sound (two quick ascending tones)
  cameraOn: () => {
    playToneSequence([
      { frequency: 500, duration: 0.04, delay: 0 },
      { frequency: 800, duration: 0.06, delay: 0.03 },
    ], 0.18);
  },

  // Screen share on - subtle ascending
  screenShareOn: () => {
    playToneSequence([
      { frequency: 440, duration: 0.06, delay: 0 },
      { frequency: 554.37, duration: 0.08, delay: 0.05 },
    ], 0.15);
  },

  // A lighter, higher reply when someone opens the shared screen.
  screenViewed: () => {
    playToneSequence([
      { frequency: 659.25, duration: 0.08, delay: 0 },
      { frequency: 987.77, duration: 0.14, delay: 0.07 },
    ], 0.12);
  },

  // Screen share off - subtle descending
  screenShareOff: () => {
    playToneSequence([
      { frequency: 554.37, duration: 0.06, delay: 0 },
      { frequency: 440, duration: 0.08, delay: 0.05 },
    ], 0.15);
  },
};

/**
 * Play a sound effect
 */
export function playSound(type: SoundType): void {
  sounds[type]?.();
}

/**
 * Initialize audio context on user interaction
 * Call this on first user interaction to enable sounds
 */
export function initializeAudio(): void {
  try {
    const ctx = getAudioContext();
    if (ctx.state === "suspended") {
      ctx.resume();
    }
  } catch (error) {
    console.debug("Failed to initialize audio:", error);
  }
}

