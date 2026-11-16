import { DEFAULT_CONFIG } from './config';
import { SimRoom } from './sim';
import workletSource from './worklet.js?raw';

export interface Tone { freq: number; pan: number }

export interface AudioEngineOptions {
  /** 'mic' uses the real speaker and microphone. 'sim' uses a simulated room (no hardware, no sound). */
  source?: 'mic' | 'sim';
  /** URL of the capture worklet. Needed where blob: scripts are blocked (browser extensions). */
  workletUrl?: string;
  sampleRate?: number;
  hop?: number;
  /** Provide your own simulated room, e.g. to script the hand. */
  sim?: SimRoom;
}

type BlockListener = (block: Float32Array) => void;

/**
 * Generates the tone and captures the microphone.
 * In 'sim' mode it produces the same block stream from a simulated room instead.
 */
export class AudioEngine {
  readonly source: 'mic' | 'sim';
  readonly hop: number;
  sampleRate: number;
  sim: SimRoom | null = null;
  running = false;

  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: AudioWorkletNode | null = null;
  private master: GainNode | null = null;
  private oscs: { osc: OscillatorNode; pan: StereoPannerNode }[] = [];
  private bufferNode: AudioBufferSourceNode | null = null;
  private listeners = new Set<BlockListener>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private opts: AudioEngineOptions;
  private tones: Tone[] = [];
  private gain = 0;

  constructor(opts: AudioEngineOptions = {}) {
    this.opts = opts;
    this.source = opts.source ?? 'mic';
    this.hop = opts.hop ?? DEFAULT_CONFIG.hop;
    this.sampleRate = opts.sampleRate ?? DEFAULT_CONFIG.sampleRate;
  }

  /** Subscribe to hop-sized microphone blocks. Returns an unsubscribe function. */
  onBlock(fn: BlockListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private dispatch(block: Float32Array): void {
    for (const fn of this.listeners) fn(block);
  }

  /** Must be called from a user gesture (click / key) so the browser allows audio and the mic prompt. */
  async start(): Promise<void> {
    if (this.running) return;
    if (this.source === 'sim') {
      this.sim = this.opts.sim ?? new SimRoom(this.sampleRate);
      this.sampleRate = this.sim.sampleRate;
      this.sim.setTones(this.tones, this.tones.length ? this.gain / this.tones.length : 0);
      const blockMs = (this.hop / this.sampleRate) * 1000;
      let due = performance.now();
      this.timer = setInterval(() => {
        const now = performance.now();
        if (now - due > 500) due = now - 500; // tab was asleep: do not replay minutes of audio
        while (due <= now) { this.dispatch(this.sim!.render(this.hop)); due += blockMs; }
      }, 10);
      this.running = true;
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser has no microphone access (needs HTTPS or localhost).');
    // The browser's voice processing would strip the tone straight out, so all of it is off.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      video: false,
    });
    const ctx = new AudioContext({ sampleRate: this.opts.sampleRate ?? DEFAULT_CONFIG.sampleRate, latencyHint: 'interactive' });
    this.ctx = ctx;
    this.sampleRate = ctx.sampleRate;
    if (ctx.state === 'suspended') await ctx.resume();

    let url = this.opts.workletUrl;
    let revoke = false;
    if (!url) { url = URL.createObjectURL(new Blob([workletSource], { type: 'application/javascript' })); revoke = true; }
    await ctx.audioWorklet.addModule(url);
    if (revoke) URL.revokeObjectURL(url);

    this.node = new AudioWorkletNode(ctx, 'ripple-capture', { numberOfInputs: 1, numberOfOutputs: 0, processorOptions: { hop: this.hop } });
    this.node.port.onmessage = (e) => this.dispatch(e.data as Float32Array);
    ctx.createMediaStreamSource(this.stream).connect(this.node);

    this.master = ctx.createGain();
    this.master.gain.value = 0;
    this.master.connect(ctx.destination);
    this.running = true;
    this.applyTones();
  }

  /** Set the steady tones. pan −1 = left speaker, +1 = right, 0 = both. gain 0 silences. */
  setTones(tones: Tone[], gain: number): void {
    this.tones = tones.slice();
    this.gain = gain;
    if (this.sim) this.sim.setTones(this.tones, tones.length ? gain / tones.length : 0);
    if (this.ctx) this.applyTones();
  }

  get currentTones(): Tone[] { return this.tones.slice(); }
  get currentGain(): number { return this.gain; }

  private applyTones(): void {
    const ctx = this.ctx!, master = this.master!;
    const now = ctx.currentTime;
    // Reuse oscillators where possible; gain always ramps so there is never an audible click.
    while (this.oscs.length > this.tones.length) {
      const o = this.oscs.pop()!;
      o.osc.stop(now + 0.05);
      setTimeout(() => { o.osc.disconnect(); o.pan.disconnect(); }, 100);
    }
    this.tones.forEach((t, i) => {
      let o = this.oscs[i];
      if (!o) {
        const osc = ctx.createOscillator();
        const pan = ctx.createStereoPanner();
        osc.type = 'sine';
        osc.connect(pan).connect(master);
        osc.start();
        o = this.oscs[i] = { osc, pan };
      }
      o.osc.frequency.setValueAtTime(t.freq, now);
      o.pan.pan.setValueAtTime(t.pan, now);
    });
    const per = this.tones.length ? this.gain / this.tones.length : 0;
    master.gain.cancelScheduledValues(now);
    master.gain.setTargetAtTime(per, now, 0.015);
  }

  /** Play raw samples (chirps for ranging, data bursts). Tones are untouched; silence them first if needed. */
  playBuffer(samples: Float32Array, opts: { loop?: boolean; gain?: number } = {}): void {
    this.stopBuffer();
    const g = opts.gain ?? 1;
    const scaled = g === 1 ? samples : samples.map((v) => v * g);
    if (this.sim) { this.sim.setBuffer(scaled, !!opts.loop); return; }
    const ctx = this.ctx;
    if (!ctx) return;
    const buf = ctx.createBuffer(1, scaled.length, ctx.sampleRate);
    buf.copyToChannel(scaled as Float32Array<ArrayBuffer>, 0);
    const node = ctx.createBufferSource();
    node.buffer = buf;
    node.loop = !!opts.loop;
    node.connect(ctx.destination);
    node.start();
    this.bufferNode = node;
  }

  stopBuffer(): void {
    if (this.sim) this.sim.setBuffer(null);
    if (this.bufferNode) { try { this.bufferNode.stop(); } catch { /* already ended */ } this.bufferNode.disconnect(); this.bufferNode = null; }
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.stopBuffer();
    this.node?.port.postMessage('stop');
    this.node?.disconnect(); this.node = null;
    this.stream?.getTracks().forEach((t) => t.stop()); this.stream = null;
    for (const o of this.oscs) { try { o.osc.stop(); } catch { /* not started */ } }
    this.oscs = [];
    if (this.ctx) { await this.ctx.close().catch(() => {}); this.ctx = null; }
    this.master = null;
    this.sim = null;
  }
}
