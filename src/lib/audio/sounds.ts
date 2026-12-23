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
  | "screenShareOff"
  | "doorOpen"
  | "doorAsk"
  | "doorShut";

type SoundDefinition = {
  volume: number;
  tones: Array<{ frequency: number; duration: number; delay: number }>;
};

// Audio context singleton
let audioContext: AudioContext | null = null;

function getAudioContext(): AudioContext {
  if (!audioContext) {
    audioContext = new AudioContext();
  }
  return audioContext;
}

/**
 * Play a sequence of tones
 */
function playToneSequence({ tones, volume }: SoundDefinition): void {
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
 * Sound definitions - Discord-inspired tones. Data rather than functions, so the
 * development sounds page (/dev/sounds) can compare them.
 */
export const CALL_SOUNDS: Record<SoundType, SoundDefinition> = {
  // Room join - ascending two-note chime (like Discord)
  join: {
    volume: 0.2,
    tones: [
      { frequency: 587.33, duration: 0.1, delay: 0 },    // D5
      { frequency: 880, duration: 0.15, delay: 0.08 },   // A5
    ],
  },

  // Room leave - descending two-note chime
  leave: {
    volume: 0.2,
    tones: [
      { frequency: 880, duration: 0.1, delay: 0 },        // A5
      { frequency: 587.33, duration: 0.15, delay: 0.08 }, // D5
    ],
  },

  // Mute - low pop sound
  mute: { volume: 0.22, tones: [{ frequency: 280, duration: 0.06, delay: 0 }] },

  // Unmute - higher pop sound
  unmute: { volume: 0.22, tones: [{ frequency: 620, duration: 0.06, delay: 0 }] },

  // Camera off - shutter close sound (two quick descending tones)
  cameraOff: {
    volume: 0.18,
    tones: [
      { frequency: 800, duration: 0.04, delay: 0 },
      { frequency: 500, duration: 0.06, delay: 0.03 },
    ],
  },

  // Camera on - shutter open sound (two quick ascending tones)
  cameraOn: {
    volume: 0.18,
    tones: [
      { frequency: 500, duration: 0.04, delay: 0 },
      { frequency: 800, duration: 0.06, delay: 0.03 },
    ],
  },

  // Screen share on - subtle ascending
  screenShareOn: {
    volume: 0.15,
    tones: [
      { frequency: 440, duration: 0.06, delay: 0 },
      { frequency: 554.37, duration: 0.08, delay: 0.05 },
    ],
  },

  // A lighter, higher reply when someone opens the shared screen.
  screenViewed: {
    volume: 0.12,
    tones: [
      { frequency: 659.25, duration: 0.08, delay: 0 },
      { frequency: 987.77, duration: 0.14, delay: 0.07 },
    ],
  },

  // Screen share off - subtle descending
  screenShareOff: {
    volume: 0.15,
    tones: [
      { frequency: 554.37, duration: 0.06, delay: 0 },
      { frequency: 440, duration: 0.08, delay: 0.05 },
    ],
  },

  // Your own door, lower than everything else here: wood, not a chime.
  // Open - a latch lifts, then the door swings up and away
  doorOpen: {
    volume: 0.22,
    tones: [
      { frequency: 246.94, duration: 0.04, delay: 0 },
      { frequency: 329.63, duration: 0.09, delay: 0.06 },
      { frequency: 392, duration: 0.16, delay: 0.13 },
    ],
  },

  // Knock first - two soft raps, quieter and lower than a real knock
  doorAsk: {
    volume: 0.2,
    tones: [
      { frequency: 311.13, duration: 0.05, delay: 0 },
      { frequency: 311.13, duration: 0.05, delay: 0.13 },
    ],
  },

  // Shut - a swing down, a thud, and the latch
  doorShut: {
    volume: 0.26,
    tones: [
      { frequency: 220, duration: 0.05, delay: 0 },
      { frequency: 146.83, duration: 0.14, delay: 0.05 },
      { frequency: 466.16, duration: 0.03, delay: 0.17 },
    ],
  },
};

/**
 * Play a sound effect
 */
export function playSound(type: SoundType): void {
  const sound = CALL_SOUNDS[type];
  if (sound) playToneSequence(sound);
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

