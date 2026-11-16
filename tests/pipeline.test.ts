import { describe, expect, it } from 'vitest';
import { shiftToSpeed, snapTone } from '../src/core/config';
import { SignalProcessor } from '../src/core/dsp';
import { FFT } from '../src/core/fft';
import { PATHS, SimRoom } from '../src/core/sim';
import { runPath, SR } from './helpers';

const types = (r: { gestures: { type: string }[] }) => r.gestures.map((g) => g.type);

describe('fft', () => {
  it('finds a sine on its bin and inverts cleanly', () => {
    const n = 1024, fft = new FFT(n);
    const re = new Float64Array(n), im = new Float64Array(n);
    for (let i = 0; i < n; i++) re[i] = Math.cos((2 * Math.PI * 100 * i) / n);
    const orig = re.slice();
    fft.forward(re, im);
    expect(Math.hypot(re[100], im[100])).toBeCloseTo(n / 2, 6);
    expect(Math.hypot(re[101], im[101])).toBeLessThan(1e-6);
    fft.inverse(re, im);
    for (let i = 0; i < n; i += 97) expect(re[i]).toBeCloseTo(orig[i], 9);
  });
});

describe('physics', () => {
  it('matches the 117 Hz at 1 m/s figure for a 20 kHz tone', () => {
    expect(shiftToSpeed(116.6, 20000)).toBeCloseTo(1, 2);
  });

  it('measures the speed of a steadily approaching hand', () => {
    const tone = snapTone(20000, SR, 4096);
    const room = new SimRoom(SR);
    room.setTones([{ freq: tone, pan: 0 }], 0.5);
    room.hand = { x: 0, d: 0.6 };
    const proc = new SignalProcessor(SR, [tone]);
    for (let i = 0; i < 70; i++) proc.push(room.render(1024));
    room.setScript((t) => ({ x: 0, d: 0.6 - 0.5 * t })); // 0.5 m/s toward the screen
    let best = 0;
    for (let i = 0; i < 30; i++) {
      const b = proc.push(room.render(1024)).bands[0];
      best = Math.max(best, b.velocity);
      expect(b.retreatBins).toBe(0);
    }
    expect(best).toBeGreaterThan(0.4);
    expect(best).toBeLessThan(0.75);
  });
});

describe('rule recogniser on simulated gestures', () => {
  it('stays silent when nothing moves', () => {
    expect(types(runPath(PATHS.rest(), { seconds: 6 }))).toEqual([]);
  });
  it('push', () => expect(types(runPath(PATHS.push()))).toEqual(['push']));
  it('pull', () => expect(types(runPath(PATHS.pull()))).toEqual(['pull']));
  it('tap', () => expect(types(runPath(PATHS.tap()))).toEqual(['tap']));
  it('double tap', () => expect(types(runPath(PATHS.doubleTap()))).toEqual(['double-tap']));
  it('slow and fast pushes both register, with speed', () => {
    const slow = runPath(PATHS.push(700)), fast = runPath(PATHS.push(200));
    expect(types(slow)).toEqual(['push']);
    expect(types(fast)).toEqual(['push']);
    expect(fast.gestures[0].speed).toBeGreaterThan(slow.gestures[0].speed * 1.5);
  });
  it('ignores the hand returning after a push', () => {
    const there = PATHS.push(300), back = PATHS.pull(300, 0.15, 0.45, 600);
    const r = runPath((t) => (t < 0.6 ? there(t) : back(t)), { seconds: 3 });
    expect(types(r)).toEqual(['push']);
  });
  it('swipe right and left in stereo', () => {
    expect(types(runPath(PATHS.swipe(1), { stereo: true }))).toEqual(['swipe-right']);
    expect(types(runPath(PATHS.swipe(-1), { stereo: true }))).toEqual(['swipe-left']);
  });
  it('push and pull still work in stereo', () => {
    expect(types(runPath(PATHS.push(), { stereo: true }))).toEqual(['push']);
    expect(types(runPath(PATHS.pull(), { stereo: true }))).toEqual(['pull']);
  });
  it('rejects a person walking far away', () => {
    const walk = PATHS.move({ x: -1, d: 2.5 }, { x: 1, d: 2.2 }, 2000);
    expect(types(runPath(walk, { seconds: 4 }))).toEqual([]);
  });
  it('rejects a broadband burst (clap / key click)', () => {
    const r = runPath(PATHS.rest(), { seconds: 0.2, room: () => {} });
    expect(types(r)).toEqual([]);
    const tone = snapTone(20000, SR, 4096);
    const room = new SimRoom(SR);
    room.setTones([{ freq: tone, pan: 0 }], 0.5);
    const proc = new SignalProcessor(SR, [tone]);
    for (let i = 0; i < 70; i++) proc.push(room.render(1024));
    room.burst = 0.3;
    const f = proc.push(room.render(1024));
    expect(f.bands[0].active).toBe(false);
  });
  it('decides within 150 ms of the movement ending', () => {
    const g = runPath(PATHS.push()).gestures[0];
    expect((g.t - g.endT) * 1000).toBeLessThan(150);
  });
});
