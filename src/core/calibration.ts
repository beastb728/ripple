import { CANDIDATE_TONES, DEFAULT_CONFIG, snapTone } from './config';
import type { AudioEngine } from './audio';
import { FFT, hann } from './fft';

export interface ToneReport {
  freq: number;
  /** Tone peak against the noise around it, dB. */
  snrDb: number;
  /** What was already in the room at that frequency before we played anything, relative to our tone, dB. */
  ambientDb: number;
  ok: boolean;
}

export interface CalibrationResult {
  ok: boolean;
  /** Best single tone: the highest frequency this laptop can play and hear cleanly. */
  tone: number;
  /** Left / right tones for swipes, or null if two clean tones were not found. */
  stereo: [number, number] | null;
  /** Lowest output gain that still gives a solid signal. */
  gain: number;
  snrDb: number;
  sampleRate: number;
  /** Every tone that passed, best first. Interference hopping moves down this list. */
  usable: number[];
  tones: ToneReport[];
  clipping: boolean;
  /** Plain-language explanation when ok is false. */
  reason?: string;
  at: string;
}

export interface CalibrationOptions {
  candidates?: number[];
  /** A tone must clear this to count as usable. */
  minSnrDb?: number;
  maxGain?: number;
  stereo?: boolean;
  onProgress?: (fraction: number, note: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Listen for `ms` and return the averaged magnitude spectrum plus the loudest sample seen. */
async function listen(engine: AudioEngine, ms: number, fftSize: number): Promise<{ mag: Float64Array; level: number }> {
  const fft = new FFT(fftSize);
  const win = hann(fftSize);
  const ring = new Float32Array(fftSize);
  const mag = new Float64Array(fftSize / 2);
  const re = new Float64Array(fftSize), im = new Float64Array(fftSize);
  let got = 0, frames = 0, level = 0;
  const off = engine.onBlock((block) => {
    for (let i = 0; i < block.length; i++) level = Math.max(level, Math.abs(block[i]));
    ring.copyWithin(0, block.length);
    ring.set(block, fftSize - block.length);
    got += block.length;
    if (got < fftSize) return;
    for (let i = 0; i < fftSize; i++) { re[i] = ring[i] * win[i]; im[i] = 0; }
    fft.forward(re, im);
    for (let i = 0; i < fftSize / 2; i++) mag[i] += Math.hypot(re[i], im[i]) * (4 / fftSize);
    frames++;
  });
  await sleep(ms + (fftSize / engine.sampleRate) * 1000);
  off();
  if (frames) for (let i = 0; i < mag.length; i++) mag[i] /= frames;
  return { mag, level };
}

function peakAndFloor(mag: Float64Array, bin: number, half: number): { peak: number; floor: number } {
  let peak = 0;
  for (let k = bin - 2; k <= bin + 2; k++) peak = Math.max(peak, mag[k]);
  const around: number[] = [];
  for (let k = bin - half; k <= bin + half; k++) if (Math.abs(k - bin) > 3) around.push(mag[k]);
  around.sort((a, b) => a - b);
  return { peak, floor: Math.max(around[around.length >> 1], 1e-9) };
}

const db = (ratio: number) => 20 * Math.log10(Math.max(ratio, 1e-9));

/**
 * Find the best tone and volume for this laptop.
 * Plays each candidate briefly, highest first, and measures how cleanly the
 * microphone hears it. Keep hands still and the room reasonably quiet. ~6 s.
 */
export async function calibrate(engine: AudioEngine, opts: CalibrationOptions = {}): Promise<CalibrationResult> {
  const fftSize = DEFAULT_CONFIG.fftSize;
  const sr = engine.sampleRate;
  const binHz = sr / fftSize;
  const half = Math.floor(DEFAULT_CONFIG.bandHz / binHz);
  const minSnr = opts.minSnrDb ?? 30;
  const maxGain = opts.maxGain ?? DEFAULT_CONFIG.maxGain;
  const progress = opts.onProgress ?? (() => {});
  const candidates = (opts.candidates ?? CANDIDATE_TONES)
    .filter((f) => f + DEFAULT_CONFIG.bandHz < sr / 2)
    .map((f) => snapTone(f, sr, fftSize));
  const before = { tones: engine.currentTones, gain: engine.currentGain };
  const steps = candidates.length + 6;
  let step = 0;

  engine.setTones([], 0);
  progress(0, 'Listening to the room');
  await sleep(200);
  const ambient = await listen(engine, 350, fftSize);

  const reports: ToneReport[] = [];
  let clipping = false;
  for (const freq of candidates) {
    progress(++step / steps, `Trying ${(freq / 1000).toFixed(1)} kHz`);
    engine.setTones([{ freq, pan: 0 }], maxGain);
    await sleep(160);
    const heard = await listen(engine, 220, fftSize);
    const bin = Math.round(freq / binHz);
    const { peak, floor } = peakAndFloor(heard.mag, bin, half);
    const amb = peakAndFloor(ambient.mag, bin, half);
    if (heard.level >= 0.98) clipping = true;
    const snrDb = db(peak / floor);
    const ambientDb = db(amb.peak / Math.max(peak, 1e-9));
    reports.push({ freq, snrDb, ambientDb, ok: snrDb >= minSnr && ambientDb < -20 });
  }

  const usable = reports.filter((r) => r.ok).map((r) => r.freq);
  const finish = (r: Partial<CalibrationResult>): CalibrationResult => {
    engine.setTones(before.tones, before.gain);
    progress(1, r.ok ? 'Done' : 'Could not calibrate');
    return {
      ok: false, tone: candidates[candidates.length - 1] ?? 20000, stereo: null, gain: maxGain, snrDb: 0,
      sampleRate: sr, usable, tones: reports, clipping, at: new Date().toISOString(), ...r,
    };
  };
  if (usable.length === 0) {
    const best = reports.reduce((a, b) => (b.snrDb > a.snrDb ? b : a), reports[0]);
    const reason = !best || best.snrDb < 6
      ? 'The microphone could not hear the tone at all. Check that sound is going to the laptop speakers (not headphones or Bluetooth), the volume is up, and the microphone is not muted.'
      : 'The tone is too weak at every frequency tried. These speakers or this microphone fade out above 18 kHz. Turning the system volume up may help.';
    return finish({ reason });
  }
  const tone = usable[0];

  // Lowest volume that still leaves headroom.
  let gain = maxGain, snrDb = reports.find((r) => r.freq === tone)!.snrDb;
  for (const frac of [0.08, 0.15, 0.25, 0.4, 0.6, 0.8]) {
    progress(++step / steps, 'Finding the quietest volume that works');
    engine.setTones([{ freq: tone, pan: 0 }], maxGain * frac);
    await sleep(140);
    const heard = await listen(engine, 180, fftSize);
    const { peak, floor } = peakAndFloor(heard.mag, Math.round(tone / binHz), half);
    if (db(peak / floor) >= minSnr + 8) { gain = maxGain * frac; snrDb = db(peak / floor); break; }
  }

  // Two tones at least 1 kHz apart, one per speaker, each checked through its own speaker.
  let stereo: [number, number] | null = null;
  if (opts.stereo !== false) {
    const second = usable.find((f) => Math.abs(f - tone) >= 1000);
    if (second !== undefined) {
      const left = Math.min(tone, second), right = Math.max(tone, second);
      progress((steps - 1) / steps, 'Checking left and right speakers');
      engine.setTones([{ freq: left, pan: -1 }, { freq: right, pan: 1 }], Math.min(maxGain, gain * 2));
      await sleep(160);
      const heard = await listen(engine, 220, fftSize);
      const l = peakAndFloor(heard.mag, Math.round(left / binHz), half);
      const r = peakAndFloor(heard.mag, Math.round(right / binHz), half);
      if (db(l.peak / l.floor) >= minSnr && db(r.peak / r.floor) >= minSnr) stereo = [left, right];
    }
  }
  return finish({ ok: true, tone, stereo, gain, snrDb });
}

const KEY = 'ripple:calibration';
export function saveCalibration(c: CalibrationResult): void {
  try { localStorage.setItem(KEY, JSON.stringify(c)); } catch { /* storage unavailable */ }
}
export function loadCalibration(): CalibrationResult | null {
  try { const s = localStorage.getItem(KEY); return s ? (JSON.parse(s) as CalibrationResult) : null; } catch { return null; }
}
