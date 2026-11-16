import { SPEED_OF_SOUND } from './config';

export interface SimTone { freq: number; pan: number }
export interface HandPos { x: number; d: number }

/**
 * A stand-in for the speaker, the air and the microphone.
 *
 * Geometry (metres): microphone at the origin, speakers at x = ±sep/2, the hand
 * at (x, d) where d is distance out from the screen. The microphone hears each
 * speaker directly plus one reflection off the hand whose delay changes as the
 * hand moves, which is exactly what produces the Doppler shift.
 *
 * It exists so the engine can be tested and demoed without hardware. It is a
 * simple physical model, not a measurement of any real laptop.
 */
export class SimRoom {
  readonly sampleRate: number;
  /** Where the hand is now. */
  hand: HandPos = { x: 0, d: 0.8 };
  /** Where the UI wants the hand; the hand eases toward it. */
  target: HandPos | null = null;
  /** Scripted path; overrides `target`. t is seconds since the script was set. */
  private script: ((t: number) => HandPos) | null = null;
  private scriptStart = 0;

  speakerSep = 0.24;
  /** Level of the direct speaker→mic path for a full-scale tone. */
  directGain = 0.4;
  /** Reflection strength relative to direct with the hand very close. */
  handReflect = 0.9;
  /** Distance at which the reflection has fallen to half that. */
  handFalloff = 0.3;
  /** Microphone noise, RMS-ish. */
  noise = 0.0015;
  /** Speaker+mic response against frequency (1 = flat). Lets tests fake weak hardware. */
  response: (freq: number) => number = () => 1;
  /** Someone else's tone in the room. */
  interferer: { freq: number; amp: number } | null = null;
  /** Broadband burst amplitude for the next block (a clap or key click). */
  burst = 0;

  private tones: SimTone[] = [];
  private gain = 0;
  private buffer: Float32Array | null = null;
  private bufferLoop = false;
  private bufferPos = 0;
  private n = 0;

  constructor(sampleRate = 48000) {
    this.sampleRate = sampleRate;
  }

  get time(): number { return this.n / this.sampleRate; }

  setTones(tones: SimTone[], gain: number): void { this.tones = tones.slice(); this.gain = gain; }
  setBuffer(buffer: Float32Array | null, loop = false): void { this.buffer = buffer; this.bufferLoop = loop; this.bufferPos = 0; }
  get bufferPlaying(): boolean { return !!this.buffer && (this.bufferLoop || this.bufferPos < this.buffer.length); }

  setScript(fn: ((t: number) => HandPos) | null): void { this.script = fn; this.scriptStart = this.time; }

  private reflectAmp(dist: number): number {
    return this.directGain * this.handReflect / (1 + (dist / this.handFalloff) ** 2);
  }

  private bufAt(pos: number): number {
    const b = this.buffer!;
    if (this.bufferLoop) return b[((pos % b.length) + b.length) % b.length];
    return pos >= 0 && pos < b.length ? b[pos] : 0;
  }

  /** Produce the next `count` microphone samples. */
  render(count: number): Float32Array {
    const out = new Float32Array(count);
    const sr = this.sampleRate;
    const half = this.speakerSep / 2;
    const SUB = 64;
    for (let start = 0; start < count; start += SUB) {
      const len = Math.min(SUB, count - start);
      const from = { ...this.hand };
      let to: HandPos;
      if (this.script) to = this.script((this.n + len) / sr - this.scriptStart);
      else if (this.target) {
        const k = 1 - Math.exp(-(len / sr) / 0.06);
        to = { x: from.x + (this.target.x - from.x) * k, d: from.d + (this.target.d - from.d) * k };
      } else to = from;
      to = { x: to.x, d: Math.max(0.02, to.d) };

      for (let i = 0; i < len; i++) {
        const f = i / len;
        const hx = from.x + (to.x - from.x) * f;
        const hd = from.d + (to.d - from.d) * f;
        const toMic = Math.hypot(hx, hd);
        const amp = this.reflectAmp(toMic);
        const t = this.n / sr;
        let v = 0;

        for (const tone of this.tones) {
          const g = this.gain * this.response(tone.freq);
          if (g === 0) continue;
          const w = 2 * Math.PI * tone.freq;
          const left = tone.pan <= 0 ? (tone.pan === 0 ? 0.5 : 1) : 0;
          const right = tone.pan >= 0 ? (tone.pan === 0 ? 0.5 : 1) : 0;
          if (left) {
            const tau = (Math.hypot(hx + half, hd) + toMic) / SPEED_OF_SOUND;
            v += g * left * (this.directGain * Math.cos(w * (t - half / SPEED_OF_SOUND)) + amp * Math.cos(w * (t - tau)));
          }
          if (right) {
            const tau = (Math.hypot(hx - half, hd) + toMic) / SPEED_OF_SOUND;
            v += g * right * (this.directGain * Math.cos(w * (t - half / SPEED_OF_SOUND)) + amp * Math.cos(w * (t - tau)));
          }
        }

        if (this.buffer) {
          const direct = Math.round((half / SPEED_OF_SOUND) * sr);
          const echo = Math.round(((Math.hypot(hx, hd) + toMic) / SPEED_OF_SOUND) * sr);
          v += this.directGain * this.bufAt(this.bufferPos - direct) + amp * this.bufAt(this.bufferPos - echo);
          this.bufferPos++;
        }

        if (this.interferer) v += this.interferer.amp * Math.cos(2 * Math.PI * this.interferer.freq * t + 1.3);
        v += (Math.random() + Math.random() + Math.random() - 1.5) * 1.63 * (this.noise + this.burst);
        out[start + i] = v;
        this.n++;
      }
      this.hand = to;
    }
    this.burst = 0;
    return out;
  }
}

/** Ready-made hand paths for tests, the synthetic dataset and the "try without a mic" demo. */
export const PATHS = {
  rest: (d = 0.5, x = 0) => () => ({ x, d }),
  /** Smooth move from `from` to `to` over `ms`, then hold. */
  move: (from: HandPos, to: HandPos, ms: number, delayMs = 0) => (t: number) => {
    const u = Math.min(1, Math.max(0, (t * 1000 - delayMs) / ms));
    const e = u * u * (3 - 2 * u);
    return { x: from.x + (to.x - from.x) * e, d: from.d + (to.d - from.d) * e };
  },
  push: (ms = 350, far = 0.45, near = 0.15, delayMs = 0) => PATHS.move({ x: 0, d: far }, { x: 0, d: near }, ms, delayMs),
  pull: (ms = 350, near = 0.15, far = 0.45, delayMs = 0) => PATHS.move({ x: 0, d: near }, { x: 0, d: far }, ms, delayMs),
  /** In and straight back out. */
  tap: (ms = 320, far = 0.35, near = 0.15, delayMs = 0) => (t: number) => {
    const u = Math.min(1, Math.max(0, (t * 1000 - delayMs) / ms));
    return { x: 0, d: far - (far - near) * Math.sin(Math.PI * u) ** 2 };
  },
  doubleTap: (ms = 300, gapMs = 120, far = 0.35, near = 0.15, delayMs = 0) => (t: number) => {
    const tm = t * 1000 - delayMs;
    const second = tm - ms - gapMs;
    const u = tm < ms + gapMs / 2 ? Math.min(1, Math.max(0, tm / ms)) : Math.min(1, Math.max(0, second / ms));
    return { x: 0, d: far - (far - near) * Math.sin(Math.PI * u) ** 2 };
  },
  /** Sideways pass in front of the screen. dir = +1 moves left→right. */
  swipe: (dir: 1 | -1, ms = 350, span = 0.3, d = 0.18, delayMs = 0) => PATHS.move({ x: -dir * span, d }, { x: dir * span, d }, ms, delayMs),
  /** Chest rising and falling. */
  breathing: (perMinute = 15, d = 0.5, depth = 0.006) => (t: number) => ({ x: 0, d: d + depth * Math.sin((2 * Math.PI * perMinute * t) / 60) }),
};
