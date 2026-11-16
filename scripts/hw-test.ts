/**
 * Real-hardware check from the command line (Linux with PulseAudio tools: paplay / parecord;
 * PipeWire's pulse layer provides the same commands). Set RIPPLE_SOURCE to a source name
 * from `pactl list sources short` to pick a microphone other than the default, and
 * RIPPLE_SINK to a sink name to force the laptop speakers (e.g. when Bluetooth is connected).
 * It plays tones through the speakers, records the microphone, and runs the
 * recording through the same pipeline the browser uses.
 *
 *   npx tsx scripts/hw-test.ts            # sweep 21→18 kHz, then 12 s on the best tone
 *
 * Part 1 answers the go / no-go question for this machine: can it produce and
 * hear each tone? Part 2 holds the best tone and reports what the recogniser
 * does: sit still for a false-trigger check, or wave to see gestures.
 *
 * Caveat: this bypasses the browser, so it says nothing about Chrome's audio path.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CANDIDATE_TONES, DEFAULT_CONFIG, snapTone } from '../src/core/config';
import { SignalProcessor } from '../src/core/dsp';
import { FFT, hann } from '../src/core/fft';
import { Recognizer } from '../src/core/recognizer';

const SR = 48000, N = DEFAULT_CONFIG.fftSize;
const dir = mkdtempSync(join(tmpdir(), 'ripple-hw-'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HOLD = Number(process.argv[2] ?? 12);
const AMP = Number(process.argv[3] ?? 0.5);

function wav(samples: Float32Array, channels = 1): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * channels * 2, 28);
  h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
function readWav(path: string): Float32Array {
  const b = readFileSync(path);
  const at = b.indexOf('data') + 8;
  const out = new Float32Array((b.length - at) >> 1);
  for (let i = 0; i < out.length; i++) out[i] = b.readInt16LE(at + i * 2) / 32768;
  return out;
}
/** Tone with 30 ms fades so it never clicks. */
function tone(freq: number, seconds: number, amp: number): Float32Array {
  const n = Math.round(seconds * SR), fade = 0.03 * SR, out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.min(1, i / fade, (n - i) / fade) * Math.sin((2 * Math.PI * freq * i) / SR);
  return out;
}
/** Play `samples` while recording the microphone; returns the recording. */
async function playAndRecord(samples: Float32Array, name: string): Promise<Float32Array> {
  const out = join(dir, `${name}-out.wav`), rec = join(dir, `${name}-in.wav`);
  writeFileSync(out, wav(samples));
  const device = process.env.RIPPLE_SOURCE ? [`--device=${process.env.RIPPLE_SOURCE}`] : [];
  const r = spawn('parecord', [...device, `--rate=${SR}`, '--channels=1', '--format=s16le', '--file-format=wav', rec], { stdio: 'ignore' });
  await sleep(500);
  await new Promise<void>((res) => spawn('paplay', [...(process.env.RIPPLE_SINK ? [`--device=${process.env.RIPPLE_SINK}`] : []), out], { stdio: 'ignore' }).on('exit', () => res()).on('error', () => res()));
  await sleep(300);
  r.kill('SIGINT');
  await new Promise((res) => r.on('exit', res));
  if (process.env.RIPPLE_KEEP) writeFileSync(join(process.env.RIPPLE_KEEP, `${name}.wav`), readFileSync(rec));
  return readWav(rec);
}
function spectrum(x: Float32Array, from: number): Float64Array {
  const fft = new FFT(N), w = hann(N), mag = new Float64Array(N / 2);
  let frames = 0;
  for (let s = from; s + N <= x.length && frames < 6; s += N / 2, frames++) {
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < N; i++) re[i] = x[s + i] * w[i];
    fft.forward(re, im);
    for (let i = 0; i < N / 2; i++) mag[i] += Math.hypot(re[i], im[i]) * (4 / N);
  }
  for (let i = 0; i < mag.length; i++) mag[i] /= Math.max(1, frames);
  return mag;
}
const db = (r: number) => 20 * Math.log10(Math.max(r, 1e-12));

// ---- Part 1: sweep
const SEG = 0.8, LEAD = 0.6;
const tones = CANDIDATE_TONES.map((f) => snapTone(f, SR, N));
const sweep = new Float32Array(Math.round((LEAD + tones.length * SEG + 0.3) * SR));
tones.forEach((f, i) => sweep.set(tone(f, SEG - 0.1, AMP), Math.round((LEAD + i * SEG) * SR)));
console.log(`Playing ${tones.length} tones at amplitude ${AMP} (system volume is not changed)…`);
const heard = await playAndRecord(sweep, 'sweep');

// Recording started ~0.5 s before playback, with unknown extra latency: find where sound begins.
const binHz = SR / N, half = Math.floor(DEFAULT_CONFIG.bandHz / binHz);
let onset = 0, bestE = 0;
const first = Math.round(tones[0] / binHz);
for (let s = 0; s + N < Math.min(heard.length, 3 * SR); s += 1024) {
  const m = spectrum(heard.subarray(s, s + N), 0);
  if (m[first] > bestE * 4 && m[first] > 1e-5) { bestE = m[first]; onset = s; if (bestE > 1e-4) break; }
}
const start = onset - Math.round(0.02 * SR);
const ambient = spectrum(heard, Math.max(0, start - N - 2000));
let peakLevel = 0;
for (const v of heard) peakLevel = Math.max(peakLevel, Math.abs(v));
console.log(`\n  tone        signal   level     room noise there`);
const rows = tones.map((f, i) => {
  const m = spectrum(heard, start + Math.round((i * SEG + 0.15) * SR));
  const k = Math.round(f / binHz);
  let peak = 0;
  for (let j = k - 2; j <= k + 2; j++) peak = Math.max(peak, m[j]);
  const around: number[] = [];
  for (let j = k - half; j <= k + half; j++) if (Math.abs(j - k) > 3) around.push(m[j]);
  around.sort((a, b) => a - b);
  const snr = db(peak / around[around.length >> 1]);
  console.log(`  ${(f / 1000).toFixed(2)} kHz  ${snr.toFixed(0).padStart(4)} dB  ${db(peak).toFixed(0).padStart(4)} dBFS  ${db(ambient[k]).toFixed(0).padStart(5)} dBFS  ${snr >= 30 ? 'usable' : 'too weak'}`);
  return { f, snr };
});
console.log(`  loudest sample in the recording: ${(peakLevel * 100).toFixed(1)}% of full scale${peakLevel > 0.98 ? '  (CLIPPING)' : ''}`);
const usable = rows.filter((r) => r.snr >= 30);
if (usable.length === 0) {
  console.log('\nNO-GO at this volume: no tone was heard cleanly. Raise the system volume and run again.');
  rmSync(dir, { recursive: true, force: true });
  process.exit(1);
}
const best = process.argv[4] ? snapTone(Number(process.argv[4]), SR, N) : usable[0].f;
console.log(`\nGO: highest usable tone is ${(best / 1000).toFixed(2)} kHz (${usable.length} of ${tones.length} usable).`);

// ---- Part 2: hold the best tone and run the real pipeline over what the microphone hears
if (HOLD > 0) {
  console.log(`\nHolding ${(best / 1000).toFixed(2)} kHz for ${HOLD} s through the real pipeline…`);
  // Optional audible cue (RIPPLE_CUE=1) on the default output: "start waving" and "stop".
  if (process.env.RIPPLE_CUE) {
    const cue = join(dir, 'cue.wav');
    writeFileSync(cue, wav(tone(880, 0.25, 0.3)));
    setTimeout(() => spawn('paplay', [cue], { stdio: 'ignore' }), 2600);
    setTimeout(() => spawn('paplay', [cue], { stdio: 'ignore' }), (HOLD - 0.2) * 1000);
  }
  const rec = await playAndRecord(tone(best, HOLD, AMP), 'hold');
  const proc = new SignalProcessor(SR, [best]);
  const recog = new Recognizer();
  const gestures: string[] = [];
  recog.onGesture = (g) => gestures.push(`${g.type}@${g.endT.toFixed(1)}s (${g.speed.toFixed(2)} m/s)`);
  // Skip to where the tone is established; stop before it fades.
  let begin = 0;
  const k = Math.round(best / binHz);
  const levels: number[] = [];
  for (let s = 0; s + N < rec.length; s += N) levels.push(spectrum(rec.subarray(s, s + N), 0)[k]);
  const top = Math.max(...levels);
  begin = Math.max(0, levels.findIndex((v) => v > 0.3 * top)) * N + Math.round(0.1 * SR);
  const end = Math.min(rec.length, begin + Math.round((HOLD - 0.3) * SR));
  let frames = 0, stirred = 0, active = 0, snrSum = 0, maxResid = 0, line = '';
  const peaks: number[] = [];
  const faint: number[] = [];
  for (let s = begin; s + 1024 <= end; s += 1024) {
    const f = proc.push(rec.subarray(s, s + 1024));
    recog.feed(f);
    if (!f.ready) continue;
    const b = f.bands[0];
    frames++; snrSum += b.snrDb; peaks.push(b.peak);
    line += b.weak ? '?' : !b.active ? '.' : b.approachBins && b.retreatBins ? '*' : b.approachBins ? '+' : '-';
    if (b.stirred) stirred++;
    if (b.active) active++;
    for (const v of b.bins) maxResid = Math.max(maxResid, v);
    // Strongest residual at least 3 bins (0.3 m/s) from the tone: movement too faint to count.
    let far = 0;
    for (let i = 0; i < b.bins.length; i++) if (Math.abs(i - b.bins.length / 2 + 0.5) >= 3) far = Math.max(far, b.bins[i]);
    faint.push(far);
  }
  const perSec: string[] = [];
  for (let i = 0; i + 47 <= peaks.length; i += 47) perSec.push(db(peaks.slice(i, i + 47).reduce((a, b) => a + b, 0) / 47).toFixed(1));
  console.log(`  tone level each second (dBFS): ${perSec.join(' ')}`);
  const mean = peaks.reduce((a, b) => a + b, 0) / peaks.length;
  const sd = Math.sqrt(peaks.reduce((a, b) => a + (b - mean) ** 2, 0) / peaks.length);
  console.log(`  analysed ${(frames / (SR / 1024)).toFixed(1)} s after learning the room`);
  console.log(`  signal ${(snrSum / frames).toFixed(0)} dB, tone level steady to ±${((100 * sd) / mean).toFixed(1)}%`);
  console.log(`  frames with any band disturbance: ${((100 * stirred) / frames).toFixed(1)}%   with gesture-strength movement: ${((100 * active) / frames).toFixed(1)}%`);
  console.log(`  largest residual seen: ${(maxResid * 100).toFixed(1)}% of the tone (gesture threshold is ${DEFAULT_CONFIG.shiftThreshold * 100}%)`);
  const perSecFaint: string[] = [];
  for (let i = 0; i + 47 <= faint.length; i += 47) perSecFaint.push((100 * Math.max(...faint.slice(i, i + 47))).toFixed(1));
  console.log(`  strongest shifted energy each second, % of tone (threshold ${DEFAULT_CONFIG.shiftThreshold * 100}): ${perSecFaint.join(' ')}`);
  console.log('  timeline, one character per frame (+ toward, - away, * both, ? signal too weak):');
  for (let i = 0; i < line.length; i += 94) console.log(`    ${(i / 47).toFixed(0).padStart(2)}s ${line.slice(i, i + 94)}`);
  console.log(`  gestures recognised: ${gestures.length ? gestures.join(', ') : 'none'}`);
}
rmSync(dir, { recursive: true, force: true });
