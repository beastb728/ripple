import { DEFAULT_CONFIG, RippleConfig, snapTone } from '../src/core/config';
import { Frame, SignalProcessor } from '../src/core/dsp';
import { Gesture, Recognizer } from '../src/core/recognizer';
import { HandPos, SimRoom } from '../src/core/sim';

export const SR = 48000;

export interface RunResult { gestures: Gesture[]; frames: Frame[] }

/** Play a scripted hand path through the simulated room and the real pipeline. */
export function runPath(
  path: (t: number) => HandPos,
  opts: { seconds?: number; stereo?: boolean; cfg?: Partial<RippleConfig>; room?: (r: SimRoom) => void; startD?: number } = {},
): RunResult {
  const cfg = { ...DEFAULT_CONFIG, ...opts.cfg };
  const room = new SimRoom(SR);
  const freqs = opts.stereo ? [18500, 20000] : [20000];
  const tones = freqs.map((f) => snapTone(f, SR, cfg.fftSize));
  room.setTones(opts.stereo ? [{ freq: tones[0], pan: -1 }, { freq: tones[1], pan: 1 }] : [{ freq: tones[0], pan: 0 }], 0.5);
  opts.room?.(room);
  const proc = new SignalProcessor(SR, tones, cfg);
  const rec = new Recognizer(cfg);
  const gestures: Gesture[] = [];
  const frames: Frame[] = [];
  rec.onGesture = (g) => gestures.push(g);

  const feed = (seconds: number) => {
    const blocks = Math.ceil((seconds * SR) / cfg.hop);
    for (let i = 0; i < blocks; i++) {
      const f = proc.push(room.render(cfg.hop));
      frames.push(f);
      rec.feed(f);
    }
  };
  // Stillness first so the resting spectrum is learned, as it is live.
  room.hand = path(0);
  feed(1.5);
  room.setScript(path);
  feed(opts.seconds ?? 2.5);
  return { gestures, frames };
}
