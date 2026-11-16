import type { Frame } from './dsp';

/**
 * Breathing rate (stretch feature, EXPERIMENTAL and unproven in a browser).
 *
 * A chest rising and falling by a few millimetres changes the path length of
 * its reflection, which turns the reflected tone's phase. That shows up as a
 * slow wobble in the complex value of the tone peak. This estimator watches
 * that wobble and looks for a steady rhythm between 6 and 30 breaths a minute.
 *
 * It works in the simulator. On a real laptop the chest reflection is far
 * weaker than everything else in the room, and the person must sit still.
 * Treat any number it shows as a curiosity, not a measurement.
 */
export class BreathingEstimator {
  private re: number[] = [];
  private im: number[] = [];
  private readonly size: number;

  /** @param fps frames a second (sampleRate / hop) */
  constructor(private fps: number, windowSeconds = 30) {
    this.size = Math.round(fps * windowSeconds);
  }

  push(frame: Frame): void {
    const b = frame.bands[0];
    if (!frame.ready || b.active) return; // gestures would swamp it
    this.re.push(b.re); this.im.push(b.im);
    if (this.re.length > this.size) { this.re.shift(); this.im.shift(); }
  }

  reset(): void { this.re = []; this.im = []; }

  /** Fraction of the window collected so far. */
  get progress(): number { return Math.min(1, this.re.length / this.size); }

  /** Breaths a minute and a 0..1 confidence, or null until enough still time has been collected. */
  estimate(): { bpm: number; confidence: number } | null {
    const n = this.re.length;
    if (n < this.size * 0.6) return null;

    // Decimate to ~12 Hz; breathing is far slower than the frame rate.
    const dec = Math.max(1, Math.round(this.fps / 12));
    const rate = this.fps / dec;
    const xs: number[] = [], ys: number[] = [];
    for (let i = 0; i + dec <= n; i += dec) {
      let a = 0, b = 0;
      for (let j = 0; j < dec; j++) { a += this.re[i + j]; b += this.im[i + j]; }
      xs.push(a / dec); ys.push(b / dec);
    }
    const m = xs.length;
    const detrend = (v: number[]) => {
      // Remove the mean and a straight-line drift.
      const mean = v.reduce((a, b) => a + b, 0) / m;
      let num = 0, den = 0;
      for (let i = 0; i < m; i++) { num += (i - (m - 1) / 2) * (v[i] - mean); den += (i - (m - 1) / 2) ** 2; }
      const slope = den ? num / den : 0;
      return v.map((x, i) => x - mean - slope * (i - (m - 1) / 2));
    };
    const x = detrend(xs), y = detrend(ys);

    let power = 0;
    for (let i = 0; i < m; i++) power += x[i] * x[i] + y[i] * y[i];
    if (power < 1e-14) return null;

    // Autocorrelation of the phasor's path (both axes together, because one axis
    // alone can repeat twice a breath). The shortest strong repeat between 2 s
    // and 10 s is the breath period.
    const minLag = Math.round((60 / 30) * rate), maxLag = Math.min(m - 2, Math.round((60 / 6) * rate));
    const ac = (lag: number) => {
      let acc = 0;
      for (let i = 0; i + lag < m; i++) acc += x[i] * x[i + lag] + y[i] * y[i + lag];
      return acc / (power * (1 - lag / m));
    };
    const curve: number[] = [];
    let top = -1;
    for (let lag = minLag; lag <= maxLag; lag++) { const v = ac(lag); curve.push(v); if (v > top) top = v; }
    let best = -1, bestLag = 0;
    for (let i = 1; i + 1 < curve.length; i++) {
      if (curve[i] >= 0.85 * top && curve[i] >= curve[i - 1] && curve[i] >= curve[i + 1]) { best = curve[i]; bestLag = minLag + i; break; }
    }
    if (bestLag === 0) return null;
    // Refine between samples.
    let lag = bestLag;
    if (bestLag > minLag && bestLag < maxLag) {
      const a = ac(bestLag - 1), b = best, d = ac(bestLag + 1);
      const den = a - 2 * b + d;
      if (den !== 0) lag += (0.5 * (a - d)) / den;
    }
    return { bpm: (60 * rate) / lag, confidence: Math.max(0, Math.min(1, best)) };
  }
}
