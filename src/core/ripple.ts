import { AudioEngine, Tone } from './audio';
import { calibrate, CalibrationOptions, CalibrationResult, loadCalibration, saveCalibration } from './calibration';
import { CANDIDATE_TONES, DEFAULT_CONFIG, MODE_TUNING, ModeName, RippleConfig, snapTone } from './config';
import { Frame, SignalProcessor } from './dsp';
import { CustomGestures, mergeVerdicts, NeuralClassifier, PatchBuffer, simpleEmbedding } from './ml';
import { Gesture, GestureName, Recognizer, Segment } from './recognizer';
import type { SimRoom } from './sim';

export interface RippleOptions extends Partial<RippleConfig> {
  /** 'mic' (default) uses the real speaker and microphone. 'sim' needs no hardware. */
  source?: 'mic' | 'sim';
  sim?: SimRoom;
  /** Two tones, one per speaker, for left/right swipes. Default false. */
  stereo?: boolean;
  /** Tone in Hz for mono. Default: the calibrated tone, else 20 kHz. */
  tone?: number;
  /** [left, right] tones for stereo. Default: calibrated pair, else 18.5 / 20 kHz. */
  tones?: [number, number];
  /** Output gain 0..1. Default: the calibrated gain, else 0.3. */
  gain?: number;
  mode?: ModeName;
  /** Use a calibration saved by an earlier visit. Default true. */
  useSavedCalibration?: boolean;
  /** Move to another tone when the current one is being interfered with. Default true. */
  hopping?: boolean;
  /** URL of the capture worklet, for pages where blob: scripts are blocked. */
  workletUrl?: string;
  /** Where custom gestures are stored in localStorage; null keeps them in memory only. */
  customStorageKey?: string | null;
}

export interface GestureEvent extends Gesture {
  /** How long after the movement ended the gesture was reported, ms. */
  latencyMs: number;
  /** Which stage decided: rules or the neural network. */
  by: 'rules' | 'model';
}
export interface CustomEvent_ { name: string; similarity: number; t: number }
export interface MotionEvent_ { velocity: number; energy: number; t: number }
export interface HopEvent { from: number[]; to: number[]; reason: string }

export interface RippleEvents {
  gesture: GestureEvent;
  push: GestureEvent;
  pull: GestureEvent;
  tap: GestureEvent;
  'double-tap': GestureEvent;
  'swipe-left': GestureEvent;
  'swipe-right': GestureEvent;
  /** A user-recorded gesture matched. */
  custom: CustomEvent_;
  /** Fires every frame the hand is moving. Use it for speed-controlled scrolling. */
  motion: MotionEvent_;
  /** The user walked away / came back. */
  leave: { t: number };
  return: { t: number };
  /** Every analysed frame (~47 a second). For visualisers. */
  frame: Frame;
  /** Every finished stretch of movement with its network-ready patch. For recording datasets. */
  segment: { segment: Segment; patch: Float32Array; rules: GestureName | null };
  hop: HopEvent;
  /** The microphone stopped hearing the tone (sound moved to headphones or Bluetooth, or was muted). */
  lost: { t: number };
  /** ...and it came back. */
  found: { t: number };
  state: { running: boolean; paused: boolean; tones: number[]; gain: number; stereo: boolean; ready: boolean; signal: 'ok' | 'weak' | 'lost' };
  error: Error;
}

type Handler<T> = (event: T) => void;

/**
 * Touchless gestures from sound.
 *
 *   const ripple = new Ripple();
 *   ripple.on('push', () => video.pause());
 *   button.onclick = () => ripple.start();
 */
export class Ripple {
  readonly engine: AudioEngine;
  readonly custom: CustomGestures;
  cfg: RippleConfig;
  calibration: CalibrationResult | null = null;
  processor: SignalProcessor | null = null;
  model: NeuralClassifier | null = null;
  present = true;

  private opts: RippleOptions;
  private recognizer: Recognizer;
  private patches = new PatchBuffer();
  private handlers = new Map<string, Set<Handler<any>>>();
  private unsubscribe: (() => void) | null = null;
  private tones: Tone[] = [];
  private gain = 0.3;
  private paused = false;
  private lastStir = 0;
  private stirRun = 0;
  private lastRelearn = -1e9;
  private lastHop = -1e9;
  private peakLog: number[] = [];
  private unstable = 0;
  private lowSnr = 0;
  private wasReady = false;
  /** 'weak': too noisy to recognise anything. 'lost': the tone is gone altogether. */
  signal: 'ok' | 'weak' | 'lost' = 'ok';
  private healthyPeak = 0;
  private goodRun = 0;
  private capture: { want: number; got: Float32Array[]; kind: 'simple' | 'model'; resolve: (v: Float32Array[]) => void; progress?: (n: number) => void } | null = null;

  constructor(opts: RippleOptions = {}) {
    this.opts = opts;
    this.cfg = { ...DEFAULT_CONFIG, ...MODE_TUNING[opts.mode ?? 'default'], ...stripUndefined(opts) };
    this.engine = new AudioEngine({ source: opts.source, sim: opts.sim, workletUrl: opts.workletUrl, sampleRate: this.cfg.sampleRate, hop: this.cfg.hop });
    this.custom = new CustomGestures(opts.customStorageKey === undefined ? 'ripple:custom' : opts.customStorageKey);
    this.recognizer = new Recognizer(this.cfg);
    this.recognizer.classify = (seg, rules) => this.judge(seg, rules);
    this.recognizer.onGesture = (g) => this.report(g);
    if (opts.useSavedCalibration !== false && opts.source !== 'sim') this.calibration = loadCalibration();
  }

  on<K extends keyof RippleEvents>(type: K, handler: Handler<RippleEvents[K]>): () => void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(handler);
    return () => this.off(type, handler);
  }
  off<K extends keyof RippleEvents>(type: K, handler: Handler<RippleEvents[K]>): void {
    this.handlers.get(type)?.delete(handler);
  }
  private emit<K extends keyof RippleEvents>(type: K, event: RippleEvents[K]): void {
    const set = this.handlers.get(type);
    if (!set) return;
    for (const h of set) {
      try { h(event); } catch (err) { console.error('[ripple] handler threw', err); }
    }
  }

  get running(): boolean { return this.engine.running; }
  get stereo(): boolean { return this.tones.length === 2; }
  get mode(): ModeName { return this.opts.mode ?? 'default'; }
  get sampleRate(): number { return this.engine.sampleRate; }

  /** Start the tone and the microphone. Call from a click or key press. */
  async start(): Promise<void> {
    if (this.engine.running) return;
    try {
      await this.engine.start();
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      this.emit('error', e);
      throw e;
    }
    this.chooseTones();
    this.processor = new SignalProcessor(this.engine.sampleRate, this.tones.map((t) => t.freq), this.cfg);
    this.unsubscribe = this.engine.onBlock((b) => this.onBlock(b));
    this.paused = false;
    this.engine.setTones(this.tones, this.gain);
    this.emitState();
  }

  async stop(): Promise<void> {
    this.unsubscribe?.(); this.unsubscribe = null;
    await this.engine.stop();
    this.processor = null;
    this.recognizer.reset();
    this.emitState();
  }

  /** Silence the tone and stop recognising, keeping the microphone open (for ranging / data). */
  pause(): void {
    if (!this.running || this.paused) return;
    this.paused = true;
    this.engine.setTones([], 0);
    this.recognizer.reset();
    this.emitState();
  }
  resume(): void {
    if (!this.running || !this.paused) return;
    this.paused = false;
    this.engine.setTones(this.tones, this.gain);
    this.processor?.relearn();
    this.emitState();
  }

  /** Change sensitivity preset without restarting. */
  setMode(mode: ModeName): void {
    this.opts.mode = mode;
    this.configure({});
  }

  /** Change tuning values live. */
  configure(patch: Partial<RippleConfig>): void {
    Object.assign(this.opts, patch);
    const next = { ...DEFAULT_CONFIG, ...MODE_TUNING[this.mode], ...stripUndefined(this.opts) };
    Object.assign(this.cfg, pickConfig(next));
    Object.assign(this.recognizer.cfg, this.cfg);
    if (this.processor) Object.assign(this.processor.cfg, this.cfg);
  }

  setStereo(stereo: boolean): void {
    this.opts.stereo = stereo;
    if (!this.running) return;
    this.chooseTones();
    this.retune('stereo changed', false);
  }

  /** Forget the resting spectrum and learn it again. Use after the laptop or the room changes. */
  relearn(): void { this.processor?.relearn(); }

  /** Find the best tone and volume for this laptop (~6 s; keep still). Starts the engine if needed. */
  async calibrate(options: CalibrationOptions = {}): Promise<CalibrationResult> {
    if (!this.running) await this.start();
    const wasPaused = this.paused;
    this.paused = true;
    this.recognizer.reset();
    let result: CalibrationResult;
    try {
      result = await calibrate(this.engine, { maxGain: this.cfg.maxGain, ...options });
    } finally {
      this.paused = wasPaused;
    }
    this.calibration = result;
    if (this.engine.source === 'mic') saveCalibration(result);
    this.chooseTones();
    this.retune('calibrated', false);
    return result;
  }

  /** Load the neural network. Once loaded it replaces the rules for naming gestures. */
  async useModel(model: string | ArrayBuffer | Uint8Array, ort?: any): Promise<void> {
    this.model = await NeuralClassifier.load(model, ort);
  }
  dropModel(): void { this.model = null; }

  /**
   * Record a custom gesture: resolves after `count` movements have been captured.
   * Then `custom` events fire with this name whenever the movement is repeated.
   */
  async recordCustom(name: string, count = 10, onProgress?: (done: number) => void): Promise<void> {
    const kind = this.model ? 'model' : 'simple';
    const examples = await new Promise<Float32Array[]>((resolve) => {
      this.capture = { want: count, got: [], kind, resolve, progress: onProgress };
    });
    this.custom.add(name, examples, kind);
  }
  cancelRecording(): void { this.capture = null; }

  // ---------------------------------------------------------------- internals

  private chooseTones(): void {
    const o = this.opts, cal = this.calibration, sr = this.engine.sampleRate, n = this.cfg.fftSize;
    const snap = (f: number) => snapTone(f, sr, n);
    this.gain = Math.min(this.cfg.maxGain, o.gain ?? (cal?.ok ? cal.gain : 0.3));
    if (o.stereo && (o.tones || cal?.stereo || !cal?.ok)) {
      const [l, r] = o.tones ?? cal?.stereo ?? [18500, 20000];
      this.tones = [{ freq: snap(l), pan: -1 }, { freq: snap(r), pan: 1 }];
      this.gain = Math.min(this.cfg.maxGain, this.gain * 2);
    } else {
      this.tones = [{ freq: snap(o.tone ?? (cal?.ok ? cal.tone : 20000)), pan: 0 }];
    }
  }

  private retune(reason: string, announce: boolean, from?: number[]): void {
    this.processor?.setTones(this.tones.map((t) => t.freq));
    if (!this.paused) this.engine.setTones(this.tones, this.gain);
    this.recognizer.reset();
    this.peakLog = []; this.unstable = 0; this.lowSnr = 0; this.stirRun = 0; this.healthyPeak = 0; this.goodRun = 0;
    if (announce && from) this.emit('hop', { from, to: this.tones.map((t) => t.freq), reason });
    this.emitState();
  }

  private emitState(): void {
    this.emit('state', {
      running: this.running, paused: this.paused, tones: this.tones.map((t) => t.freq),
      gain: this.gain, stereo: this.stereo, ready: !!this.processor?.ready, signal: this.signal,
    });
  }

  private onBlock(block: Float32Array): void {
    const proc = this.processor;
    if (!proc || this.paused) return;
    const frame = proc.push(block);
    this.patches.push(frame);
    this.emit('frame', frame);
    if (frame.ready !== this.wasReady) { this.wasReady = frame.ready; this.emitState(); }
    this.recognizer.feed(frame);
    if (!frame.ready) { this.lastStir = frame.t; return; }

    let velocity = 0, energy = 0, moving = 0, stirred = false;
    for (const b of frame.bands) {
      stirred ||= b.stirred;
      if (b.active) { velocity += b.velocity; energy = Math.max(energy, b.approachEnergy, b.retreatEnergy); moving++; }
    }
    if (moving) this.emit('motion', { velocity: velocity / moving, energy, t: frame.t });

    // Presence: anything stirring the band counts as someone being there.
    if (stirred) {
      this.lastStir = frame.t;
      if (!this.present && moving) { this.present = true; this.emit('return', { t: frame.t }); }
    } else if (this.present && (frame.t - this.lastStir) * 1000 > this.cfg.awayMs) {
      this.present = false;
      this.emit('leave', { t: frame.t });
    }

    if (this.opts.hopping !== false) this.watchInterference(frame, stirred);
  }

  /** Spot a tone that has gone bad, and move off it. */
  private watchInterference(frame: Frame, stirred: boolean): void {
    const fps = this.engine.sampleRate / this.cfg.hop;
    const t = frame.t;

    // 0. Nothing below means anything unless the tone itself is arriving cleanly.
    if (!this.signalHealthy(frame, fps)) { this.stirRun = 0; this.peakLog = []; return; }

    // 1. The band never settles: first relearn the room, and if that does not hold, hop.
    this.stirRun = stirred ? this.stirRun + 1 : 0;
    if (this.stirRun > 3 * fps) {
      this.stirRun = 0;
      if (t - this.lastRelearn < 15) return this.hop('the band will not settle', t);
      this.lastRelearn = t;
      this.processor!.relearn();
      return;
    }

    // 2. The tone's own level is wobbling hard: another source is beating against it.
    //    Real speakers wander by 15-25% on their own (measured), so the bar is well above that.
    if (!this.recognizer.busy) {
      this.peakLog.push(frame.bands[0].peak);
      if (this.peakLog.length >= 2 * fps) {
        const mean = this.peakLog.reduce((a, b) => a + b, 0) / this.peakLog.length;
        const sd = Math.sqrt(this.peakLog.reduce((a, b) => a + (b - mean) ** 2, 0) / this.peakLog.length);
        this.peakLog = [];
        this.unstable = mean > 0 && sd / mean > 0.4 ? this.unstable + 1 : 0;
        if (this.unstable >= 3) return this.hop('another tone is clashing with ours', t);
      }
    }

  }

  /** Is the tone arriving well enough to trust? Handles 'weak', 'lost' and 'found'. */
  private signalHealthy(frame: Frame, fps: number): boolean {
    const t = frame.t;
    const snr = Math.min(...frame.bands.map((b) => b.snrDb));
    const peak = Math.min(...frame.bands.map((b) => b.peak));
    const weak = snr < this.cfg.minSnrDb;
    if (!weak) {
      this.healthyPeak = this.healthyPeak ? this.healthyPeak + 0.05 * (peak - this.healthyPeak) : peak;
      this.lowSnr = 0;
      if (this.signal !== 'ok' && ++this.goodRun > fps) {
        const was = this.signal;
        this.signal = 'ok';
        if (was === 'lost') { this.processor!.relearn(); this.emit('found', { t }); }
        this.peakLog = []; this.unstable = 0; this.stirRun = 0;
        this.emitState();
      }
      return this.signal === 'ok';
    }
    this.goodRun = 0;
    if (++this.lowSnr < 2 * fps) return false;
    this.lowSnr = 0;
    // A tone that has dropped to a fraction of its healthy level was not drowned
    // out, it stopped arriving: the output moved to headphones or Bluetooth, or
    // was muted. Hopping frequency cannot fix that, so say so instead.
    if (this.healthyPeak > 0 && peak < 0.15 * this.healthyPeak) {
      if (this.signal !== 'lost') { this.signal = 'lost'; this.recognizer.reset(); this.emit('lost', { t }); this.emitState(); }
      return false;
    }
    if (this.signal === 'lost') return false;
    if (this.signal !== 'weak') { this.signal = 'weak'; this.emitState(); }
    // Real rooms put deep, position-dependent fades on any single frequency (20 dB
    // was measured when the user merely leaned in). Another tone will fade elsewhere.
    this.hop(snr < 15 ? 'the tone is buried in noise' : 'the tone has faded here', t);
    return false;
  }

  private hop(reason: string, t: number): void {
    this.stirRun = 0; this.unstable = 0; this.lowSnr = 0; this.peakLog = [];
    if (t - this.lastHop < 5) return;
    const sr = this.engine.sampleRate, n = this.cfg.fftSize;
    const pool = (this.calibration?.ok ? this.calibration.usable : CANDIDATE_TONES)
      .filter((f) => f + this.cfg.bandHz < sr / 2)
      .map((f) => snapTone(f, sr, n));
    const current = this.tones.map((x) => x.freq);
    // Move every tone to the next candidate that is clear of the tones in use.
    const start = pool.indexOf(current[current.length - 1]);
    const order = pool.slice(start + 1).concat(pool.slice(0, Math.max(0, start)));
    const pick = order.find((f) => current.every((c) => Math.abs(c - f) >= 400));
    if (pick === undefined) return;
    this.lastHop = t;
    if (this.tones.length === 2) {
      const pair = [pick, order.find((f) => Math.abs(f - pick) >= 1000 && current.every((c) => Math.abs(c - f) >= 400)) ?? current[0]].sort((a, b) => a - b);
      this.tones = [{ freq: pair[0], pan: -1 }, { freq: pair[1], pan: 1 }];
    } else {
      this.tones = [{ freq: pick, pan: 0 }];
    }
    this.retune(reason, true, current);
  }

  /** Decide what a finished segment was: custom gesture, network, or rules. */
  private judge(seg: Segment, rules: GestureName | null): GestureName | null | Promise<GestureName | null> {
    const patch = this.patches.snapshot();
    this.emit('segment', { segment: seg, patch, rules });
    if (seg.activeFrames < this.cfg.minActiveFrames) return null;
    const model = this.model;

    const withEmbedding = (embedding: Float32Array, kind: 'simple' | 'model'): boolean => {
      const cap = this.capture;
      if (cap && cap.kind === kind) {
        cap.got.push(embedding);
        cap.progress?.(cap.got.length);
        if (cap.got.length >= cap.want) { this.capture = null; cap.resolve(cap.got); }
        return true; // while recording, movements are examples, not commands
      }
      const hit = this.custom.match(embedding, kind);
      if (hit) { this.emit('custom', { ...hit, t: seg.endT }); return true; }
      return false;
    };

    if (!model) {
      const needEmbedding = this.capture || this.custom.gestures.length > 0;
      if (needEmbedding && withEmbedding(simpleEmbedding(patch), 'simple')) return null;
      this.decidedBy = 'rules';
      return rules;
    }
    return model.predict(patch).then((pred) => {
      if (withEmbedding(pred.embedding, 'model')) return null;
      this.decidedBy = pred.confidence >= 0.5 ? 'model' : 'rules';
      return mergeVerdicts(pred, rules);
    });
  }
  private decidedBy: 'rules' | 'model' = 'rules';

  private report(g: Gesture): void {
    const event: GestureEvent = { ...g, latencyMs: Math.max(0, (g.t - g.endT) * 1000), by: this.decidedBy };
    this.emit('gesture', event);
    this.emit(g.type, event);
  }
}

const CONFIG_KEYS = Object.keys(DEFAULT_CONFIG) as (keyof RippleConfig)[];
function pickConfig(o: Record<string, any>): Partial<RippleConfig> {
  const out: Record<string, any> = {};
  for (const k of CONFIG_KEYS) if (o[k] !== undefined) out[k] = o[k];
  return out;
}
function stripUndefined(o: Record<string, any>): Partial<RippleConfig> {
  return pickConfig(o);
}

let shared: Ripple | null = null;
/**
 * The one-line API. A shared instance that starts itself on the visitor's first
 * click or key press (browsers require that before audio or the microphone).
 *
 *   import { ripple } from 'ripple-gestures';
 *   ripple.on('push', () => next());
 */
export const ripple = {
  get instance(): Ripple {
    if (!shared) {
      shared = new Ripple();
      if (typeof window !== 'undefined') {
        const kick = () => {
          window.removeEventListener('pointerdown', kick, true);
          window.removeEventListener('keydown', kick, true);
          shared!.start().catch(() => { /* reported through the 'error' event */ });
        };
        window.addEventListener('pointerdown', kick, true);
        window.addEventListener('keydown', kick, true);
      }
    }
    return shared;
  },
  on<K extends keyof RippleEvents>(type: K, handler: Handler<RippleEvents[K]>): () => void {
    return this.instance.on(type, handler);
  },
  off<K extends keyof RippleEvents>(type: K, handler: Handler<RippleEvents[K]>): void {
    this.instance.off(type, handler);
  },
  start: () => ripple.instance.start(),
  stop: () => (shared ? shared.stop() : Promise.resolve()),
};
