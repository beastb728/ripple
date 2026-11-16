import { DEFAULT_CONFIG, RippleConfig } from './config';
import type { Frame } from './dsp';

export type GestureName = 'push' | 'pull' | 'tap' | 'double-tap' | 'swipe-left' | 'swipe-right';
export const GESTURES: GestureName[] = ['push', 'pull', 'tap', 'double-tap', 'swipe-left', 'swipe-right'];

export interface Gesture {
  type: GestureName;
  /** Peak hand speed during the gesture, m/s. */
  speed: number;
  /** Peak shifted energy: bigger = closer or larger. */
  energy: number;
  /** Seconds from first to last moving frame. */
  duration: number;
  /** Frame time (s) of the last moving frame. */
  endT: number;
  /** Frame time (s) at which the recogniser decided. */
  t: number;
}

/** One continuous stretch of movement, cut out by the segmenter. */
export interface Segment {
  startT: number;
  endT: number;
  activeFrames: number;
  /** Per-frame forward/back signal in bins (+ toward the laptop). */
  common: number[];
  /** Per-frame right-minus-left signal in bins (stereo only, else zeros). */
  diff: number[];
  speed: number;
  energy: number;
}

interface Run { sign: 1 | -1; frames: number; sum: number }

/** Split a signed series into runs of one direction, dropping blips. */
export function signRuns(series: number[]): Run[] {
  const raw: Run[] = [];
  for (const v of series) {
    if (v === 0) continue;
    const sign = v > 0 ? 1 : -1;
    const last = raw[raw.length - 1];
    if (last && last.sign === sign) { last.frames++; last.sum += Math.abs(v); }
    else raw.push({ sign, frames: 1, sum: Math.abs(v) });
  }
  if (raw.length === 0) return raw;
  const biggest = Math.max(...raw.map((r) => r.sum));
  const kept = raw.filter((r) => r.frames >= 2 && r.sum >= 0.2 * biggest);
  const merged: Run[] = [];
  for (const r of kept) {
    const last = merged[merged.length - 1];
    if (last && last.sign === r.sign) { last.frames += r.frames; last.sum += r.sum; }
    else merged.push({ ...r });
  }
  return merged;
}

/** Stage-one rules: name a segment from the shape of its movement. Null = not a gesture. */
export function classifySegment(seg: Segment, cfg: RippleConfig, stereo: boolean): GestureName | null {
  if (seg.activeFrames < cfg.minActiveFrames) return null;
  const netDiff = seg.diff.reduce((a, b) => a + b, 0);
  const absCommon = seg.common.reduce((a, b) => a + Math.abs(b), 0);
  if (stereo && Math.abs(netDiff) >= cfg.swipeMin && Math.abs(netDiff) > cfg.swipeRatio * absCommon) {
    return netDiff > 0 ? 'swipe-right' : 'swipe-left';
  }
  let runs = signRuns(seg.common);
  if (runs.length === 0) return null;
  // A small flinch before the real movement does not count.
  if (runs.length >= 2 && runs[0].sum < 0.3 * runs[1].sum) runs = runs.slice(1);

  let inOuts = 0;
  for (let i = 0; i + 1 < runs.length; i++) if (runs[i].sign === 1 && runs[i + 1].sign === -1) { inOuts++; i++; }
  const durationMs = (seg.endT - seg.startT) * 1000;
  if (inOuts >= 2) return 'double-tap';
  if (runs[0].sign === 1) {
    if (inOuts === 1 && durationMs <= cfg.tapMaxMs) return 'tap';
    return 'push';
  }
  return 'pull';
}

/**
 * Cuts the frame stream into segments of movement and names them.
 * Timing is taken from frame timestamps, so it runs identically live and offline.
 */
export class Recognizer {
  cfg: RippleConfig;
  /**
   * Optional second opinion (the neural network, custom gestures). Receives the
   * segment and what the rules made of it; returns the final name, or null to reject.
   */
  classify: ((seg: Segment, rules: GestureName | null) => GestureName | null | Promise<GestureName | null>) | null = null;
  onGesture: (g: Gesture) => void = () => {};
  onSegment: (seg: Segment) => void = () => {};

  private seg: Segment | null = null;
  private quiet = 0;
  private pendingTap: Gesture | null = null;
  private last: { type: GestureName; endT: number } | null = null;
  private now = 0;

  constructor(cfg: Partial<RippleConfig> = {}) {
    this.cfg = { ...DEFAULT_CONFIG, ...cfg };
  }

  reset(): void { this.seg = null; this.quiet = 0; this.pendingTap = null; this.last = null; }

  /** True while a gesture is in progress. */
  get busy(): boolean { return this.seg !== null; }

  feed(frame: Frame): void {
    const cfg = this.cfg;
    this.now = frame.t;
    if (this.pendingTap && (frame.t - this.pendingTap.endT) * 1000 > cfg.doubleTapMs && !this.seg) {
      const tap = this.pendingTap;
      this.pendingTap = null;
      this.emit({ ...tap, t: frame.t });
    }
    if (!frame.ready) return;

    const bands = frame.bands;
    const stereo = bands.length >= 2;
    const signed = bands.map((b) => (b.active ? b.approachBins - b.retreatBins : 0));
    const widest = Math.max(...bands.map((b) => (b.active ? Math.max(b.approachBins, b.retreatBins) : 0)));
    const common = signed.reduce((a, b) => a + b, 0) / signed.length;
    const diff = stereo ? (signed[1] - signed[0]) / 2 : 0;
    const moving = widest >= cfg.minWidthBins;

    if (moving) {
      if (!this.seg) this.seg = { startT: frame.t, endT: frame.t, activeFrames: 0, common: [], diff: [], speed: 0, energy: 0 };
      const s = this.seg;
      for (let i = 0; i < this.quiet; i++) { s.common.push(0); s.diff.push(0); }
      this.quiet = 0;
      s.endT = frame.t; s.activeFrames++;
      s.common.push(common); s.diff.push(diff);
      for (const b of bands) {
        s.speed = Math.max(s.speed, Math.abs(b.velocity));
        s.energy = Math.max(s.energy, b.approachEnergy, b.retreatEnergy);
      }
    } else if (this.seg) {
      if (++this.quiet >= cfg.endQuietFrames) {
        const seg = this.seg;
        this.seg = null; this.quiet = 0;
        this.finish(seg, stereo);
      }
    }
  }

  private finish(seg: Segment, stereo: boolean): void {
    this.onSegment(seg);
    const rules = classifySegment(seg, this.cfg, stereo);
    const verdict = this.classify ? this.classify(seg, rules) : rules;
    if (verdict instanceof Promise) verdict.then((v) => this.conclude(seg, v), () => this.conclude(seg, rules));
    else this.conclude(seg, verdict);
  }

  private conclude(seg: Segment, type: GestureName | null): void {
    if (!type) return;
    const now = this.now;

    // The hand travelling back after a push is not a pull (and vice versa).
    const opposite = (type === 'pull' && this.last?.type === 'push') || (type === 'push' && this.last?.type === 'pull');
    if (opposite && (seg.startT - this.last!.endT) * 1000 < this.cfg.returnMs) { this.last = null; return; }

    const g: Gesture = { type, speed: seg.speed, energy: seg.energy, duration: seg.endT - seg.startT, endT: seg.endT, t: now };
    if (type === 'tap') {
      if (this.pendingTap && (seg.startT - this.pendingTap.endT) * 1000 <= this.cfg.doubleTapMs) {
        this.pendingTap = null;
        this.emit({ ...g, type: 'double-tap' });
      } else {
        if (this.pendingTap) this.emit({ ...this.pendingTap, t: now });
        this.pendingTap = g;
      }
      return;
    }
    if (this.pendingTap) { const tap = this.pendingTap; this.pendingTap = null; this.emit({ ...tap, t: now }); }
    this.emit(g);
  }

  private emit(g: Gesture): void {
    this.last = { type: g.type, endT: g.endT };
    this.onGesture(g);
  }
}
