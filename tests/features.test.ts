import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/core/worklet.js?raw', () => ({ default: '' }));

import { calibrate } from '../src/core/calibration';
import { AudioEngine } from '../src/core/audio';
import { BreathingEstimator } from '../src/core/breathing';
import { snapTone } from '../src/core/config';
import { SignalProcessor } from '../src/core/dsp';
import { CustomGestures, PatchBuffer, simpleEmbedding } from '../src/core/ml';
import { Decoder, encodeMessage } from '../src/core/modem';
import { RangeProcessor } from '../src/core/ranging';
import { Ripple } from '../src/core/ripple';
import { PATHS, SimRoom } from '../src/core/sim';
import { SR } from './helpers';

/** Drive a sim-backed Ripple faster than real time by feeding blocks directly. */
function offline(opts: ConstructorParameters<typeof Ripple>[0] = {}) {
  const room = new SimRoom(SR);
  const rip = new Ripple({ source: 'sim', sim: room, customStorageKey: null, ...opts });
  const run = (seconds: number) => {
    const blocks = Math.ceil((seconds * SR) / 1024);
    for (let i = 0; i < blocks; i++) (rip as any).onBlock(room.render(1024));
  };
  const begin = async () => {
    vi.useFakeTimers();
    await rip.start();
    vi.useRealTimers();
    clearInterval((rip.engine as any).timer);
  };
  return { room, rip, run, begin };
}

describe('Ripple (simulated room)', () => {
  it('emits typed gesture events with speed and latency', async () => {
    const { room, rip, run, begin } = offline();
    await begin();
    const seen: string[] = [];
    rip.on('gesture', (g) => seen.push(`${g.type}:${g.by}`));
    let latency = 0;
    rip.on('push', (g) => (latency = g.latencyMs));
    room.hand = { x: 0, d: 0.45 };
    run(1.5);
    room.setScript(PATHS.push());
    run(1.5);
    expect(seen).toEqual(['push:rules']);
    expect(latency).toBeLessThan(150);
  });

  it('notices the user leaving and coming back', async () => {
    const { room, rip, run, begin } = offline({ awayMs: 3000 });
    await begin();
    const log: string[] = [];
    rip.on('leave', () => log.push('leave'));
    rip.on('return', () => log.push('return'));
    room.hand = { x: 0, d: 3 };
    run(5);
    expect(log).toEqual(['leave']);
    room.setScript(PATHS.push(400, 0.5, 0.2));
    run(1.5);
    expect(log).toEqual(['leave', 'return']);
  });

  it('hops to another tone when a second source beats against ours', async () => {
    const { room, rip, run, begin } = offline();
    await begin();
    const hops: any[] = [];
    rip.on('hop', (h) => hops.push(h));
    room.hand = { x: 0, d: 2 };
    run(2);
    expect(hops).toEqual([]);
    const tone = snapTone(20000, SR, 4096);
    room.interferer = { freq: tone + 1.3, amp: 0.1 };
    run(12);
    expect(hops.length).toBe(1);
    expect(hops[0].to[0]).not.toBe(tone);
    // And gestures work again on the new tone.
    const seen: string[] = [];
    rip.on('gesture', (g) => seen.push(g.type));
    room.hand = { x: 0, d: 0.45 };
    run(2);
    room.setScript(PATHS.push());
    run(1.5);
    expect(seen).toEqual(['push']);
  });

  it('says so when the tone stops arriving (Bluetooth took the sound) instead of hopping', async () => {
    const { room, rip, run, begin } = offline();
    await begin();
    const log: string[] = [];
    rip.on('lost', () => log.push('lost'));
    rip.on('found', () => log.push('found'));
    rip.on('hop', () => log.push('hop'));
    rip.on('gesture', (g) => log.push(g.type));
    room.hand = { x: 0, d: 0.45 };
    run(3);
    room.response = () => 0; // speakers go silent
    run(4);
    expect(log).toEqual(['lost']);
    expect(rip.signal).toBe('lost');
    room.response = () => 1;
    run(3.5);
    expect(log).toEqual(['lost', 'found']);
    room.setScript(PATHS.push());
    run(1.5);
    expect(log).toEqual(['lost', 'found', 'push']);
  });

  it('recognises nothing while the tone is too weak to trust', async () => {
    const { room, rip, run, begin } = offline();
    room.noise = 0.02; room.directGain = 0.02; // tone only ~20 dB above the noise
    await begin();
    const seen: string[] = [];
    rip.on('gesture', (g) => seen.push(g.type));
    room.hand = { x: 0, d: 0.45 };
    run(4);
    room.setScript(PATHS.push());
    run(2);
    expect(seen).toEqual([]);
    expect(rip.signal).not.toBe('ok');
  });

  it('learns a custom gesture from examples and tells it from others', async () => {
    const { room, rip, run, begin } = offline({ stereo: true });
    await begin();
    const custom: string[] = [], builtin: string[] = [];
    rip.on('custom', (c) => custom.push(c.name));
    rip.on('gesture', (g) => builtin.push(g.type));
    room.hand = { x: 0, d: 0.5 };
    run(1.5);
    // "Circle": a slow sideways arc that comes back, unlike any built-in.
    const circle = (jitter: number) => (t: number) => {
      const u = Math.min(1, t / (0.8 + jitter));
      return { x: 0.2 * Math.sin(2 * Math.PI * u), d: 0.3 - 0.12 * Math.sin(Math.PI * u) };
    };
    let done = 0;
    const recording = rip.recordCustom('circle', 6, (n) => (done = n));
    for (let i = 0; i < 6; i++) { room.setScript(circle(i * 0.02)); run(1.6); }
    await recording;
    expect(done).toBe(6);
    expect(builtin).toEqual([]); // examples are not commands

    room.setScript(circle(0.05)); run(1.6);
    expect(custom).toEqual(['circle']);
    room.setScript(null); room.hand = { x: 0, d: 0.45 }; run(1);
    room.setScript(PATHS.push()); run(1.5);
    expect(custom).toEqual(['circle']);
    expect(builtin).toEqual(['push']);
  });
});

describe('calibration', () => {
  it('picks the highest tone the hardware can manage and a quiet gain', async () => {
    const room = new SimRoom(SR);
    room.response = (f) => (f > 20200 ? 0.0005 : 1); // speakers die above ~20 kHz
    const engine = new AudioEngine({ source: 'sim', sim: room });
    await engine.start();
    const result = await calibrate(engine);
    await engine.stop();
    expect(result.ok).toBe(true);
    expect(Math.round(result.tone / 100)).toBe(200);
    expect(result.usable.every((f) => f < 20200)).toBe(true);
    expect(result.stereo).not.toBeNull();
    expect(result.gain).toBeLessThan(0.3);
  }, 20000);

  it('fails clearly when the microphone hears nothing', async () => {
    const room = new SimRoom(SR);
    room.response = () => 0;
    const engine = new AudioEngine({ source: 'sim', sim: room });
    await engine.start();
    const result = await calibrate(engine);
    await engine.stop();
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/could not hear/);
  }, 20000);
});

describe('custom gesture store', () => {
  it('matches near examples and rejects far ones', () => {
    const store = new CustomGestures(null);
    const mk = (seed: number, col: number) => {
      const buf = new PatchBuffer();
      for (let t = 0; t < 32; t++) {
        const bins = new Float32Array(50);
        bins[col + (t >> 3)] = 1; bins[(seed * 7 + t) % 50] += 0.05;
        buf.push({ index: t, t, ready: true, level: 0, bands: [{ bins } as any] });
      }
      return simpleEmbedding(buf.snapshot());
    };
    store.add('a', [1, 2, 3, 4, 5].map((s) => mk(s, 30)), 'simple');
    expect(store.match(mk(9, 30), 'simple')?.name).toBe('a');
    expect(store.match(mk(9, 5), 'simple')).toBeNull();
  });
});

describe('data over sound', () => {
  it('round-trips a link through noise, attenuation and an arbitrary start offset', () => {
    const text = 'https://example.com/recipes/42?step=3';
    const tx = encodeMessage(text, SR, 0.5);
    for (const offset of [0, 137, 911, 1500]) {
      const rx = new Float32Array(tx.length + 9000);
      for (let i = 0; i < rx.length; i++) rx[i] = (Math.random() - 0.5) * 0.02;
      for (let i = 0; i < tx.length; i++) rx[3000 + offset + i] += tx[i] * 0.1 + (i > 300 ? tx[i - 300] * 0.03 : 0);
      const dec = new Decoder(SR);
      const got: string[] = [];
      dec.onMessage = (m) => got.push(m);
      for (let i = 0; i < rx.length; i += 1024) dec.push(rx.subarray(i, i + 1024));
      expect(got).toEqual([text]);
    }
  });
  it('stays silent on noise alone', () => {
    const dec = new Decoder(SR);
    let got = 0;
    dec.onMessage = () => got++;
    for (let b = 0; b < 400; b++) dec.push(Float32Array.from({ length: 1024 }, () => Math.random() - 0.5));
    expect(got).toBe(0);
  });
});

describe('distance sensing', () => {
  it('measures a hovering hand to within the 4.3 cm resolution', () => {
    for (const d of [0.12, 0.25, 0.4, 0.6]) {
      const room = new SimRoom(SR);
      const proc = new RangeProcessor(SR);
      room.setBuffer(proc.emission, true);
      room.hand = { x: 0, d: 3 };
      let last: number | null = null, readySeen = false;
      proc.onReading = (r) => { last = r.distance; readySeen ||= r.ready; };
      for (let i = 0; i < 60; i++) proc.push(room.render(1024));
      expect(readySeen).toBe(true);
      expect(last).toBeNull(); // nothing in range yet
      room.hand = { x: 0, d };
      for (let i = 0; i < 30; i++) proc.push(room.render(1024));
      expect(last).not.toBeNull();
      expect(Math.abs(last! - d)).toBeLessThan(0.043);
    }
  });
});

describe('breathing (experimental)', () => {
  it('recovers a simulated breathing rate', () => {
    const tone = snapTone(20000, SR, 4096);
    for (const bpm of [10, 15, 22]) {
      const room = new SimRoom(SR);
      room.setTones([{ freq: tone, pan: 0 }], 0.5);
      room.setScript(PATHS.breathing(bpm));
      const proc = new SignalProcessor(SR, [tone]);
      const est = new BreathingEstimator(SR / 1024, 30);
      for (let i = 0; i < 47 * 34; i++) est.push(proc.push(room.render(1024)));
      const r = est.estimate();
      expect(r).not.toBeNull();
      expect(Math.abs(r!.bpm - bpm)).toBeLessThan(1.5);
    }
  });
});
