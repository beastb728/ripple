/** Speed of sound in air at room temperature, m/s. */
export const SPEED_OF_SOUND = 343;

/** Tones calibration will try, highest first (higher = fewer people and pets hear it). */
export const CANDIDATE_TONES = [21000, 20500, 20000, 19500, 19000, 18500, 18000];

export interface RippleConfig {
  /** Requested sample rate. The engine uses whatever the hardware actually gives. */
  sampleRate: number;
  /** FFT window length in samples (Hann windowed). */
  fftSize: number;
  /** Samples advanced per frame. 1024 at 48 kHz = ~47 frames a second. */
  hop: number;
  /** Half-width of the analysed band around each tone, Hz. */
  bandHz: number;
  /** A bin counts as "shifted energy" above this fraction of the tone peak (after rest subtraction). */
  shiftThreshold: number;
  /** ...and above this many standard deviations of the resting noise in that bin. */
  noiseSigmas: number;
  /** Shifts with less summed energy than this are rejected (far-away walkers). */
  minEnergy: number;
  /**
   * Below this tone-to-noise ratio the band is too noisy to trust and nothing is
   * recognised. On real hardware a 25 dB signal produced a false gesture every
   * couple of seconds; 38 dB produced none.
   */
  minSnrDb: number;
  /** Frames used to learn the resting spectrum (~1 s). */
  restFrames: number;
  /** How quickly the resting spectrum follows slow change while nothing moves. */
  restAdapt: number;

  // --- recogniser ---
  /** Smallest shift, in bins, that starts a gesture. */
  minWidthBins: number;
  /** Quiet frames that end a gesture. */
  endQuietFrames: number;
  /** A gesture shorter than this many active frames is ignored. */
  minActiveFrames: number;
  /** In-and-out movements shorter than this are taps; longer are pushes. */
  tapMaxMs: number;
  /** A second tap inside this window makes a double tap. */
  doubleTapMs: number;
  /** After a push, the hand coming back is ignored for this long (and vice versa). */
  returnMs: number;
  /** Sideways-vs-forward ratio needed to call a swipe (stereo only). */
  swipeRatio: number;
  /** Minimum summed left/right difference (bins) for a swipe. */
  swipeMin: number;
  /** No movement for this long means the user has left. */
  awayMs: number;

  // --- output ---
  /** Master gain cap, 0..1. Calibration picks the lowest gain that works under this. */
  maxGain: number;
}

export const DEFAULT_CONFIG: RippleConfig = {
  sampleRate: 48000,
  fftSize: 4096,
  hop: 1024,
  bandHz: 300,
  shiftThreshold: 0.1,
  noiseSigmas: 4,
  minEnergy: 0.25,
  minSnrDb: 30,
  restFrames: 47,
  restAdapt: 0.02,

  minWidthBins: 2,
  endQuietFrames: 4,
  minActiveFrames: 3,
  tapMaxMs: 650,
  doubleTapMs: 420,
  returnMs: 800,
  swipeRatio: 0.3,
  swipeMin: 6,
  awayMs: 15000,

  maxGain: 0.6,
};

export type ModeName = 'default' | 'cooking' | 'sheet-music' | 'presentation' | 'accessibility';

/** Sensitivity presets. What each gesture *does* in a mode is decided by the action layer. */
export const MODE_TUNING: Record<ModeName, Partial<RippleConfig>> = {
  default: {},
  // Messy hands, big deliberate waves, nothing fiddly.
  cooking: { minWidthBins: 3, minActiveFrames: 4, minEnergy: 0.4, returnMs: 1100 },
  // One clear gesture per page turn; never double fire.
  'sheet-music': { minWidthBins: 3, minActiveFrames: 4, returnMs: 1400, doubleTapMs: 500 },
  // Standing further back from the laptop.
  presentation: { shiftThreshold: 0.07, minEnergy: 0.18, returnMs: 1000 },
  // Large, slow, forgiving movements.
  accessibility: {
    shiftThreshold: 0.07,
    minWidthBins: 1,
    minEnergy: 0.15,
    endQuietFrames: 8,
    tapMaxMs: 1100,
    doubleTapMs: 800,
    returnMs: 1500,
  },
};

/** Doppler shift (Hz) → speed of the reflecting hand (m/s). shift = 2·v·f / c. */
export function shiftToSpeed(shiftHz: number, toneHz: number): number {
  return (shiftHz * SPEED_OF_SOUND) / (2 * toneHz);
}

/** Snap a frequency onto an exact FFT bin centre so the tone does not leak between bins. */
export function snapTone(freq: number, sampleRate: number, fftSize: number): number {
  const binHz = sampleRate / fftSize;
  return Math.round(freq / binHz) * binHz;
}
