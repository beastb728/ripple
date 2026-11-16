/**
 * Generates a synthetic training set by waving a simulated hand in a simulated
 * room and running the real signal pipeline over it. Output is the same JSON
 * format the Lab's recorder downloads, so real and synthetic data mix freely.
 *
 *   npm run synth -- --count 6000 --out training/data/synth.json
 *
 * Synthetic data proves the training pipeline and gives the network a head
 * start. It is no substitute for recordings from real laptops.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_CONFIG, snapTone } from '../src/core/config';
import { SignalProcessor } from '../src/core/dsp';
import { MODEL_LABELS, ModelLabel, PATCH_BINS, PATCH_CHANNELS, PATCH_FRAMES, PatchBuffer } from '../src/core/ml';
import { Recognizer } from '../src/core/recognizer';
import { HandPos, PATHS, SimRoom } from '../src/core/sim';

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const COUNT = Number(arg('count', '6000'));
const OUT = arg('out', 'training/data/synth.json');
const SR = 48000;

const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const pick = <T>(xs: T[]): T => xs[Math.floor(Math.random() * xs.length)];
const TONES = [18000, 18500, 19000, 19500, 20000, 20500, 21000];

type Path = (t: number) => HandPos;
/** A labelled movement with everything about it randomised. */
function makeMove(label: ModelLabel, stereo: boolean): { path: Path; seconds: number } {
  const x = rnd(-0.06, 0.06);
  const shift = (p: Path): Path => (t) => { const h = p(t); return { x: h.x + x, d: h.d }; };
  switch (label) {
    case 'push': { const ms = rnd(180, 700); return { path: shift(PATHS.push(ms, rnd(0.32, 0.6), rnd(0.08, 0.22))), seconds: ms / 1000 + 0.5 }; }
    case 'pull': { const ms = rnd(180, 700); return { path: shift(PATHS.pull(ms, rnd(0.08, 0.22), rnd(0.32, 0.6))), seconds: ms / 1000 + 0.5 }; }
    case 'tap': { const ms = rnd(220, 520); return { path: shift(PATHS.tap(ms, rnd(0.28, 0.45), rnd(0.08, 0.2))), seconds: ms / 1000 + 0.5 }; }
    case 'swipe-left':
    case 'swipe-right': {
      const ms = rnd(220, 600);
      return { path: PATHS.swipe(label === 'swipe-right' ? 1 : -1, ms, rnd(0.22, 0.4), rnd(0.1, 0.28)), seconds: ms / 1000 + 0.5 };
    }
    default: {
      // Things that move but are not commands.
      const kind = pick(['walk', 'reach', 'sway', 'fidget', 'burst', ...(stereo ? [] : ['sideways'])]);
      if (kind === 'walk') { const d = rnd(0.9, 2); return { path: PATHS.move({ x: rnd(-1, -0.4), d }, { x: rnd(0.4, 1), d: d + rnd(-0.3, 0.3) }, rnd(800, 1800)), seconds: 2.2 }; }
      if (kind === 'reach') { const side = pick([-1, 1]); return { path: PATHS.move({ x: side * rnd(0.35, 0.6), d: rnd(0.3, 0.6) }, { x: side * rnd(0.5, 0.8), d: rnd(0.05, 0.3) }, rnd(400, 900)), seconds: 1.5 }; }
      if (kind === 'sway') { const d = rnd(0.5, 0.8), amp = rnd(0.04, 0.12), hz = rnd(0.5, 1.4); return { path: (t) => ({ x, d: d + amp * Math.sin(2 * Math.PI * hz * t) }), seconds: 2 }; }
      if (kind === 'sideways') { const ms = rnd(250, 600); return { path: PATHS.swipe(pick([1, -1]), ms, rnd(0.25, 0.4), rnd(0.12, 0.28)), seconds: ms / 1000 + 0.5 }; }
      if (kind === 'burst') { const d = rnd(0.3, 0.8); return { path: () => ({ x, d }), seconds: 0.8 }; }
      const d = rnd(0.2, 0.5), f1 = rnd(2, 5), f2 = rnd(3, 7), a = rnd(0.01, 0.04);
      return { path: (t) => ({ x: x + a * Math.sin(f1 * t * 6.28), d: d + a * Math.sin(f2 * t * 6.28) * Math.min(1, t * 3) }), seconds: 1.4 };
    }
  }
}

interface Sample { label: string; data: string; meta: Record<string, unknown> }
const samples: Sample[] = [];
const counts: Record<string, number> = {};
const perClass = Math.ceil(COUNT / MODEL_LABELS.length);
const toB64 = (f: Float32Array) => Buffer.from(f.buffer, f.byteOffset, f.byteLength).toString('base64');

// Each session is one laptop in one room: its own tones, loudness, noise and reflectivity.
while (samples.length < COUNT) {
  const stereo = Math.random() < 0.6;
  const cfg = { ...DEFAULT_CONFIG, minEnergy: 0.12, shiftThreshold: rnd(0.06, 0.1) };
  const room = new SimRoom(SR);
  room.noise = rnd(0.0005, 0.006);
  room.directGain = rnd(0.15, 0.6);
  const reflect = rnd(0.45, 1.2);
  room.handReflect = reflect;
  room.handFalloff = rnd(0.2, 0.4);
  room.speakerSep = rnd(0.18, 0.3);
  const lo = snapTone(pick(TONES.slice(0, 4)), SR, cfg.fftSize);
  const hi = snapTone(pick(TONES.filter((t) => t >= lo + 1000)), SR, cfg.fftSize);
  const tones = stereo ? [lo, hi] : [snapTone(pick(TONES), SR, cfg.fftSize)];
  room.setTones(stereo ? [{ freq: tones[0], pan: -1 }, { freq: tones[1], pan: 1 }] : [{ freq: tones[0], pan: 0 }], rnd(0.2, 0.6));

  const proc = new SignalProcessor(SR, tones, cfg);
  const rec = new Recognizer(cfg);
  const patches = new PatchBuffer();
  let captured: Float32Array[] = [];
  rec.onSegment = () => captured.push(patches.snapshot());
  const run = (seconds: number) => {
    for (let i = 0, n = Math.ceil((seconds * SR) / cfg.hop); i < n; i++) {
      const f = proc.push(room.render(cfg.hop));
      patches.push(f);
      rec.feed(f);
    }
  };

  room.hand = { x: 0, d: 0.6 };
  run(1.5);
  for (let g = 0; g < 24 && samples.length < COUNT; g++) {
    const pool = MODEL_LABELS.filter((l) => (counts[l] ?? 0) < perClass && (stereo || !l.startsWith('swipe')));
    if (pool.length === 0) break;
    const label = pick(pool);
    const move = makeMove(label, stereo);
    // Get into position with the hand "invisible", then let the room settle.
    room.handReflect = 0; room.setScript(null); room.hand = move.path(0); run(0.15);
    room.handReflect = reflect; run(0.45);
    captured = [];
    room.setScript(move.path);
    if (label === 'none' && Math.random() < 0.25) room.burst = rnd(0.05, 0.4);
    run(move.seconds + 0.25);
    room.setScript(null);
    // Exactly one clean segment per commanded gesture; anything at all for "none".
    if (captured.length === 0 || (label !== 'none' && captured.length !== 1)) continue;
    samples.push({ label, data: toB64(captured[captured.length - 1]), meta: { source: 'synthetic', stereo, tones } });
    counts[label] = (counts[label] ?? 0) + 1;
  }
  if (samples.length % 500 < 20) process.stdout.write(`\r${samples.length} / ${COUNT}`);
}

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify({ version: 1, shape: [PATCH_CHANNELS, PATCH_FRAMES, PATCH_BINS], labels: MODEL_LABELS, sampleRate: SR, samples }));
console.log(`\nwrote ${samples.length} samples to ${OUT}`, counts);
