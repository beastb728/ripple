import type { AudioEngine } from './audio';
import { SPEED_OF_SOUND } from './config';
import { FFT } from './fft';

/**
 * Distance sensing (stretch feature). Replaces the steady tone with short
 * sweeps and times the echo. Resolution = c / (2 × sweep width): a 4 kHz sweep
 * gives about 4.3 cm. The direct speaker→mic sound is the timing reference, so
 * no clock sync between output and input is needed.
 *
 * Proven here only against the simulator. Whether laptop speakers reproduce an
 * 18–22 kHz sweep cleanly enough is the open question; narrow `hiHz` if not.
 */
export interface RangingOptions {
  loHz?: number;
  hiHz?: number;
  /** Sweep length in samples. */
  chirp?: number;
  /** Repeat period in samples (power of two). 2048 at 48 kHz = 23 sweeps a second. */
  period?: number;
  minM?: number;
  maxM?: number;
  /** Speaker-to-microphone distance, metres. The echo is timed against that direct path. */
  baselineM?: number;
  /** Echo must stand this far above the noise in the profile. */
  minRatio?: number;
  gain?: number;
}

export interface RangeReading {
  /** Metres from the screen, or null when nothing is in range. */
  distance: number | null;
  /** Echo strength against the noise floor. */
  strength: number;
  /** Echo profile across the range gate, for drawing. */
  profile: Float32Array;
  /** True once the empty-room background has been learned. */
  ready: boolean;
}

export function makeChirp(sampleRate: number, loHz: number, hiHz: number, length: number): Float32Array {
  const out = new Float32Array(length);
  const T = length / sampleRate;
  const k = (hiHz - loHz) / T;
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    // Fade the ends (no clicks) but keep the middle flat so the full sweep width counts.
    const edge = Math.min(i, length - 1 - i) / (0.15 * length);
    const env = edge >= 1 ? 1 : 0.5 - 0.5 * Math.cos(Math.PI * edge);
    out[i] = env * Math.sin(2 * Math.PI * (loHz * t + 0.5 * k * t * t));
  }
  return out;
}

/** The maths, separate from audio so it can be tested offline. */
export class RangeProcessor {
  readonly period: number;
  readonly emission: Float32Array;
  private readonly fft: FFT;
  private readonly tplRe: Float64Array;
  private readonly tplIm: Float64Array;
  private readonly acc: Float32Array;
  private fill = 0;
  private bgRe: Float64Array;
  private bgIm: Float64Array;
  private bgCount = 0;
  private smooth: Float64Array;
  private readonly minLag: number;
  private readonly maxLag: number;
  private readonly minRatio: number;
  private readonly baseline: number;
  private i0 = -1;
  private readonly bgFrames = 20;
  onReading: (r: RangeReading) => void = () => {};

  constructor(readonly sampleRate: number, opts: RangingOptions = {}) {
    const lo = opts.loHz ?? 18000, hi = Math.min(opts.hiHz ?? 22000, sampleRate / 2 - 500);
    const chirpLen = opts.chirp ?? 512;
    this.period = opts.period ?? 2048;
    this.minRatio = opts.minRatio ?? 6;
    this.baseline = opts.baselineM ?? 0.12;
    const toLag = (m: number) => Math.max(1, Math.round(((2 * m - this.baseline) / SPEED_OF_SOUND) * sampleRate));
    this.minLag = toLag(opts.minM ?? 0.06);
    this.maxLag = toLag(opts.maxM ?? 1.0);

    const chirp = makeChirp(sampleRate, lo, hi, chirpLen);
    this.emission = new Float32Array(this.period);
    this.emission.set(chirp);
    this.fft = new FFT(this.period);
    this.tplRe = new Float64Array(this.period);
    this.tplIm = new Float64Array(this.period);
    this.tplRe.set(chirp);
    this.fft.forward(this.tplRe, this.tplIm);
    this.acc = new Float32Array(this.period);
    this.bgRe = new Float64Array(this.period);
    this.bgIm = new Float64Array(this.period);
    this.smooth = new Float64Array(this.maxLag + 1);
  }

  /** Forget the background; learn it again over the next second with nothing in front of the screen. */
  relearn(): void { this.i0 = -1; this.bgRe.fill(0); this.bgIm.fill(0); this.bgCount = 0; this.smooth.fill(0); }

  push(block: Float32Array): void {
    let i = 0;
    while (i < block.length) {
      const n = Math.min(block.length - i, this.period - this.fill);
      this.acc.set(block.subarray(i, i + n), this.fill);
      this.fill += n; i += n;
      if (this.fill === this.period) { this.fill = 0; this.onReading(this.process()); }
    }
  }

  private process(): RangeReading {
    const n = this.period;
    const re = new Float64Array(n), im = new Float64Array(n);
    re.set(this.acc);
    this.fft.forward(re, im);
    // Matched filter in the frequency domain; keeping only positive frequencies
    // gives the analytic signal, whose magnitude is the echo envelope.
    for (let k = 0; k < n; k++) {
      if (k === 0 || k >= n / 2) { re[k] = 0; im[k] = 0; continue; }
      const a = re[k], b = im[k], c = this.tplRe[k], d = -this.tplIm[k];
      re[k] = 2 * (a * c - b * d); im[k] = 2 * (a * d + b * c);
    }
    this.fft.inverse(re, im);

    // The loudest arrival is the direct speaker→mic path: time zero. It is found
    // once, with nothing in front of the screen, then held: output and input run
    // off the same clock, and a close hand would otherwise drag the peak.
    if (this.i0 < 0) {
      let top = 0;
      for (let i = 0; i < n; i++) { const m = re[i] * re[i] + im[i] * im[i]; if (m > top) { top = m; this.i0 = i; } }
    }
    const i0 = this.i0;

    const profile = new Float32Array(this.maxLag + 1);
    if (this.bgCount < this.bgFrames) {
      // Static echoes (lid, desk, wall) are phase-stable, so they average into a background.
      for (let lag = 0; lag <= this.maxLag; lag++) { const j = (i0 + lag) % n; this.bgRe[lag] += re[j]; this.bgIm[lag] += im[j]; }
      if (++this.bgCount === this.bgFrames) for (let lag = 0; lag <= this.maxLag; lag++) { this.bgRe[lag] /= this.bgFrames; this.bgIm[lag] /= this.bgFrames; }
      return { distance: null, strength: 0, profile, ready: false };
    }

    let best = 0, bestLag = -1;
    const mags: number[] = [];
    for (let lag = 0; lag <= this.maxLag; lag++) {
      const j = (i0 + lag) % n;
      const m = Math.hypot(re[j] - this.bgRe[lag], im[j] - this.bgIm[lag]);
      this.smooth[lag] += 0.4 * (m - this.smooth[lag]);
      profile[lag] = this.smooth[lag];
      if (lag >= this.minLag) { mags.push(this.smooth[lag]); if (this.smooth[lag] > best) { best = this.smooth[lag]; bestLag = lag; } }
    }
    mags.sort((a, b) => a - b);
    const floor = Math.max(mags[mags.length >> 1], 1e-12);
    const strength = best / floor;
    if (strength < this.minRatio || bestLag < 0) return { distance: null, strength, profile, ready: true };

    // Parabolic interpolation around the peak for sub-sample delay.
    let lag = bestLag;
    if (bestLag > 0 && bestLag < this.maxLag) {
      const a = this.smooth[bestLag - 1], b = this.smooth[bestLag], c = this.smooth[bestLag + 1];
      const denom = a - 2 * b + c;
      if (denom < 0) lag += Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / denom));
    }
    return { distance: ((lag / this.sampleRate) * SPEED_OF_SOUND + this.baseline) / 2, strength, profile, ready: true };
  }
}

/** Runs ranging on a live AudioEngine. Silence the gesture tone first (ripple.pause()). */
export class Ranger {
  processor: RangeProcessor | null = null;
  private off: (() => void) | null = null;
  constructor(private engine: AudioEngine, private opts: RangingOptions = {}) {}

  start(onReading: (r: RangeReading) => void): void {
    this.stop();
    const p = (this.processor = new RangeProcessor(this.engine.sampleRate, this.opts));
    p.onReading = onReading;
    this.engine.playBuffer(p.emission, { loop: true, gain: this.opts.gain ?? 0.5 });
    this.off = this.engine.onBlock((b) => p.push(b));
  }

  stop(): void {
    this.off?.(); this.off = null;
    if (this.processor) this.engine.stopBuffer();
    this.processor = null;
  }
}
