import { DEFAULT_CONFIG, RippleConfig, shiftToSpeed, snapTone } from './config';
import { FFT, hann } from './fft';

/** What one tone's band looked like in one frame. */
export interface BandFrame {
  /** Tone frequency, Hz (snapped to a bin centre). */
  tone: number;
  /** Absolute magnitude of the tone peak (0..~1 for a full-scale sine). */
  peak: number;
  /** Tone peak against the median of its own band, dB. */
  snrDb: number;
  /** Width of shifted energy above the tone, in bins: something is approaching. */
  approachBins: number;
  /** Width of shifted energy below the tone, in bins: something is retreating. */
  retreatBins: number;
  /** Summed shifted energy on each side: a rough "how big / how close". */
  approachEnergy: number;
  retreatEnergy: number;
  /** Signed hand speed estimate, m/s. Positive = toward the laptop. */
  velocity: number;
  /** Broadband burst (clap, key click) rather than a Doppler shift. */
  noisy: boolean;
  /** The tone is too close to the noise floor to trust this frame. */
  weak: boolean;
  /** Passed the energy gate and is not noise. */
  active: boolean;
  /** Any above-noise residual at all, even too weak for a gesture. Drives presence. */
  stirred: boolean;
  /** Residual after rest subtraction: `half` bins below the tone then `half` above (centre bin left out). */
  bins: Float32Array;
  /** Normalised magnitudes across the band, 2·half+1 bins, for drawing. */
  mags: Float32Array;
  /** Phase-stable complex value of the tone peak. Used by the breathing estimator. */
  re: number;
  im: number;
}

export interface Frame {
  index: number;
  /** Seconds since the processor started, by sample count. */
  t: number;
  /** False while the resting spectrum is still being learned. */
  ready: boolean;
  /** Loudest sample in the hop; ≥ 0.98 means the microphone is clipping. */
  level: number;
  bands: BandFrame[];
}

interface BandState {
  tone: number;
  centre: number;
  restMean: Float64Array;
  restSq: Float64Array;
  restStd: Float64Array;
  learned: number;
}

/**
 * Turns raw microphone audio into a small picture of the band around each tone.
 * Feed it hop-sized blocks; get one Frame back per block.
 */
export class SignalProcessor {
  readonly cfg: RippleConfig;
  readonly sampleRate: number;
  readonly binHz: number;
  /** Bins analysed on each side of a tone. */
  readonly half: number;

  private readonly fft: FFT;
  private readonly window: Float64Array;
  private readonly ring: Float32Array;
  private readonly re: Float64Array;
  private readonly im: Float64Array;
  private readonly mag: Float64Array;
  private filled = 0;
  private frameIndex = 0;
  private bands: BandState[] = [];

  constructor(sampleRate: number, tones: number[], cfg: Partial<RippleConfig> = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...cfg };
    this.sampleRate = sampleRate;
    const n = this.cfg.fftSize;
    this.binHz = sampleRate / n;
    this.half = Math.floor(this.cfg.bandHz / this.binHz);
    this.fft = new FFT(n);
    this.window = hann(n);
    this.ring = new Float32Array(n);
    this.re = new Float64Array(n);
    this.im = new Float64Array(n);
    this.mag = new Float64Array(n / 2);
    this.setTones(tones);
  }

  get tones(): number[] {
    return this.bands.map((b) => b.tone);
  }

  /** Change tones and relearn the resting spectrum. */
  setTones(tones: number[]): void {
    const width = 2 * this.half + 1;
    this.bands = tones.map((t) => {
      const tone = snapTone(t, this.sampleRate, this.cfg.fftSize);
      return {
        tone,
        centre: Math.round(tone / this.binHz),
        restMean: new Float64Array(width),
        restSq: new Float64Array(width),
        restStd: new Float64Array(width),
        learned: 0,
      };
    });
  }

  /** Throw away the resting spectrum and learn it again over the next second. */
  relearn(): void {
    for (const b of this.bands) {
      b.restMean.fill(0); b.restSq.fill(0); b.restStd.fill(0); b.learned = 0;
    }
  }

  get ready(): boolean {
    return this.bands.every((b) => b.learned >= this.cfg.restFrames);
  }

  /** Raw magnitude spectrum of the last frame (for calibration and the wide visualiser). */
  get spectrum(): Float64Array {
    return this.mag;
  }

  push(block: Float32Array): Frame {
    const n = this.cfg.fftSize;
    const len = block.length;
    let level = 0;
    for (let i = 0; i < len; i++) {
      const a = Math.abs(block[i]);
      if (a > level) level = a;
    }
    if (len >= n) {
      this.ring.set(block.subarray(len - n));
    } else {
      this.ring.copyWithin(0, len);
      this.ring.set(block, n - len);
    }
    this.filled = Math.min(n, this.filled + len);

    const { re, im, mag, window, ring } = this;
    for (let i = 0; i < n; i++) { re[i] = ring[i] * window[i]; im[i] = 0; }
    this.fft.forward(re, im);
    // Scale so a full-scale sine on a bin centre reads 1.0 (Hann coherent gain = 0.5).
    const scale = 4 / n;
    for (let i = 0; i < n / 2; i++) mag[i] = Math.hypot(re[i], im[i]) * scale;

    const index = this.frameIndex++;
    const warm = this.filled >= n;
    const bands = this.bands.map((b) => this.analyse(b, warm, index));
    return {
      index,
      t: (index * this.cfg.hop) / this.sampleRate,
      ready: warm && this.ready,
      level,
      bands,
    };
  }

  private analyse(b: BandState, warm: boolean, index: number): BandFrame {
    const { half, cfg, mag } = this;
    const width = 2 * half + 1;

    // 1. Find the tone's peak and normalise by its height.
    let kp = b.centre;
    for (let k = b.centre - 2; k <= b.centre + 2; k++) if (mag[k] > mag[kp]) kp = k;
    const peak = mag[kp];
    const norm = peak > 1e-9 ? 1 / peak : 0;

    const mags = new Float32Array(width);
    for (let i = 0; i < width; i++) mags[i] = mag[kp - half + i] * norm;

    const sorted = Float32Array.from(mags).sort();
    const median = sorted[width >> 1] || 1e-9;
    const snrDb = 20 * Math.log10(1 / Math.max(median, 1e-9));

    // The tone sits on a bin centre and the hop is N/4, so its phase turns by a
    // known quarter-turn multiple each frame. Undo that to get a stable phasor.
    const turn = (-2 * Math.PI * ((kp * cfg.hop * index) % cfg.fftSize)) / cfg.fftSize;
    const c = Math.cos(turn), s = Math.sin(turn);
    const pr = (this.re[kp] * c - this.im[kp] * s) * (4 / cfg.fftSize);
    const pi = (this.re[kp] * s + this.im[kp] * c) * (4 / cfg.fftSize);

    const bins = new Float32Array(2 * half);
    const out: BandFrame = {
      tone: b.tone, peak, snrDb,
      approachBins: 0, retreatBins: 0, approachEnergy: 0, retreatEnergy: 0,
      velocity: 0, noisy: false, weak: snrDb < cfg.minSnrDb, active: false, stirred: false, bins, mags, re: pr, im: pi,
    };
    if (!warm || norm === 0) return out;

    // 2. Learn, then subtract, the resting spectrum.
    if (b.learned < cfg.restFrames) {
      for (let i = 0; i < width; i++) { b.restMean[i] += mags[i]; b.restSq[i] += mags[i] * mags[i]; }
      b.learned++;
      if (b.learned === cfg.restFrames) {
        for (let i = 0; i < width; i++) {
          const m = b.restMean[i] / b.learned;
          b.restStd[i] = Math.sqrt(Math.max(0, b.restSq[i] / b.learned - m * m));
          b.restMean[i] = m;
        }
      }
      return out;
    }

    const resid = (i: number) => mags[i] - b.restMean[i];
    const thr = (i: number) => Math.max(cfg.shiftThreshold, cfg.noiseSigmas * b.restStd[i]);
    for (let o = 1; o <= half; o++) {
      bins[half - o] = Math.max(0, resid(half - o));
      bins[half + o - 1] = Math.max(0, resid(half + o));
    }

    // 3. How far out from the peak does shifted energy reach on each side?
    // A steady hand speed gives a peak detached from the tone, so the whole side is
    // scanned rather than stopping at the first gap. A real spectral peak is at
    // least two bins wide under a Hann window; a lone bin is noise.
    const scan = (dir: 1 | -1) => {
      let w = 0;
      for (let o = half; o >= 1; o--) {
        const i = half + dir * o;
        if (resid(i) <= thr(i)) continue;
        const inner = o > 1 ? resid(i - dir) : 0;
        const outer = o < half ? resid(i + dir) : 0;
        if (Math.max(inner, outer) > thr(i) * 0.5) { w = o; break; }
      }
      let energy = 0;
      for (let o = 1; o <= w; o++) energy += Math.max(0, resid(half + dir * o));
      return { w, energy };
    };
    const hi = scan(1), lo = scan(-1);

    // Broadband bursts light up the far edges on both sides at once; Doppler does not.
    let farHi = 0, farLo = 0;
    const edge = Math.min(5, half);
    for (let o = half - edge + 1; o <= half; o++) { farHi += Math.max(0, resid(half + o)); farLo += Math.max(0, resid(half - o)); }
    out.noisy = farHi / edge > cfg.shiftThreshold * 0.5 && farLo / edge > cfg.shiftThreshold * 0.5;

    // 4. Energy each side, and 5. reject weak shifts.
    out.approachBins = hi.w; out.retreatBins = lo.w;
    out.approachEnergy = hi.energy; out.retreatEnergy = lo.energy;
    out.stirred = !out.weak && (hi.w > 0 || lo.w > 0);
    out.active = !out.weak && !out.noisy && Math.max(hi.energy, lo.energy) >= cfg.minEnergy;
    if (out.active) {
      const a = hi.energy >= cfg.minEnergy ? hi.w : 0;
      const r = lo.energy >= cfg.minEnergy ? lo.w : 0;
      out.approachBins = a; out.retreatBins = r;
      out.velocity = shiftToSpeed((a - r) * this.binHz, b.tone);
    } else {
      out.approachBins = 0; out.retreatBins = 0;
      // Nothing moving: let the resting spectrum follow slow drift.
      if (!out.stirred) {
        const a = cfg.restAdapt;
        for (let i = 0; i < width; i++) b.restMean[i] += a * (mags[i] - b.restMean[i]);
      }
    }
    return out;
  }
}
