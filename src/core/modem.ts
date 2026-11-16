import type { AudioEngine } from './audio';
import { goertzel } from './fft';

/**
 * Data over sound (stretch feature): send a short text, such as a link, to a
 * nearby laptop with no pairing.
 *
 * 16 tones between 18.0 and 19.9 kHz, one tone per 40 ms symbol, 4 bits a
 * symbol: 100 bits a second, so a 40-character link takes about four seconds.
 * Frame: preamble, sync, length, payload, CRC-16.
 *
 * Proven here only against the simulator. Real rooms add echo and real
 * speakers add distortion; expect to tune symbol length on hardware.
 */
export const MODEM = {
  baseHz: 18000,
  stepHz: 125,
  tones: 16,
  symbolMs: 40,
  preamble: [0, 15, 0, 15, 5, 10, 3, 12],
  maxBytes: 200,
};

const toneHz = (sym: number) => MODEM.baseHz + sym * MODEM.stepHz;

export function crc16(bytes: ArrayLike<number>): number {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 8;
    for (let b = 0; b < 8; b++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

/** Text → audio samples. */
export function encodeMessage(text: string, sampleRate: number, amplitude = 0.5): Float32Array {
  const payload = new TextEncoder().encode(text);
  if (payload.length > MODEM.maxBytes) throw new Error(`Message too long (${payload.length} bytes, limit ${MODEM.maxBytes}).`);
  const bytes = [payload.length, ...payload];
  const crc = crc16(bytes);
  bytes.push(crc >> 8, crc & 0xff);
  const symbols = [...MODEM.preamble];
  for (const b of bytes) symbols.push(b >> 4, b & 15);

  const symLen = Math.round((MODEM.symbolMs / 1000) * sampleRate);
  const ramp = Math.round(0.003 * sampleRate);
  const lead = Math.round(0.05 * sampleRate);
  const out = new Float32Array(lead * 2 + symbols.length * symLen);
  symbols.forEach((sym, s) => {
    const w = (2 * Math.PI * toneHz(sym)) / sampleRate;
    for (let i = 0; i < symLen; i++) {
      // Short fades stop each symbol from clicking audibly.
      const env = i < ramp ? 0.5 - 0.5 * Math.cos((Math.PI * i) / ramp) : i >= symLen - ramp ? 0.5 - 0.5 * Math.cos((Math.PI * (symLen - i)) / ramp) : 1;
      out[lead + s * symLen + i] = amplitude * env * Math.sin(w * i);
    }
  });
  return out;
}

/** Streaming decoder: feed it microphone blocks of any size. */
export class Decoder {
  onMessage: (text: string) => void = () => {};
  private readonly symLen: number;
  private readonly step: number;
  private buf: Float32Array;
  private fill = 0;
  /** One symbol stream per quarter-symbol timing offset; whichever lines up decodes. */
  private phases: number[][] = [[], [], [], []];
  private hopCount = 0;
  private lastText = '';
  private lastAt = -1e9;
  private clock = 0;

  constructor(private sampleRate: number) {
    this.symLen = Math.round((MODEM.symbolMs / 1000) * sampleRate);
    this.step = this.symLen / 4;
    this.buf = new Float32Array(this.symLen);
  }

  push(block: Float32Array): void {
    let i = 0;
    while (i < block.length) {
      const n = Math.min(block.length - i, this.symLen - this.fill);
      this.buf.set(block.subarray(i, i + n), this.fill);
      this.fill += n; i += n;
      if (this.fill === this.symLen) {
        this.symbol();
        this.buf.copyWithin(0, this.step);
        this.fill = this.symLen - this.step;
        this.clock += this.step / this.sampleRate;
      }
    }
  }

  private symbol(): void {
    let best = 0, bestP = -1, total = 0;
    for (let s = 0; s < MODEM.tones; s++) {
      const p = goertzel(this.buf, 0, this.symLen, toneHz(s), this.sampleRate);
      total += p;
      if (p > bestP) { bestP = p; best = s; }
    }
    // A real symbol puts most of the energy in one tone; noise spreads it around.
    const clear = total > 0 && bestP / total > 0.5;
    const stream = this.phases[this.hopCount++ % 4];
    stream.push(clear ? best : -1);
    if (stream.length > 600) stream.splice(0, stream.length - 600);
    this.tryDecode(stream);
  }

  private tryDecode(stream: number[]): void {
    const pre = MODEM.preamble;
    // Look for a frame that ends exactly at the newest symbol.
    for (let start = stream.length - pre.length - 6; start >= 0; start--) {
      let ok = true;
      for (let i = 0; i < pre.length; i++) if (stream[start + i] !== pre[i]) { ok = false; break; }
      if (!ok) continue;
      const body = stream.slice(start + pre.length);
      if (body.length < 2 || body[0] < 0 || body[1] < 0) continue;
      const len = (body[0] << 4) | body[1];
      const need = (1 + len + 2) * 2;
      if (len === 0 || len > MODEM.maxBytes || body.length !== need) continue;
      if (body.some((s) => s < 0)) continue;
      const bytes: number[] = [];
      for (let i = 0; i < need; i += 2) bytes.push((body[i] << 4) | body[i + 1]);
      const crc = (bytes[bytes.length - 2] << 8) | bytes[bytes.length - 1];
      if (crc16(bytes.slice(0, -2)) !== crc) continue;
      const text = new TextDecoder().decode(new Uint8Array(bytes.slice(1, -2)));
      if (text === this.lastText && this.clock - this.lastAt < 2) return; // another phase already got it
      this.lastText = text; this.lastAt = this.clock;
      this.onMessage(text);
      return;
    }
  }
}

/** Send and receive on a running AudioEngine. Silence the gesture tone first (ripple.pause()). */
export class DataLink {
  private decoder: Decoder | null = null;
  private off: (() => void) | null = null;
  constructor(private engine: AudioEngine) {}

  /** Play a message. Resolves when it has finished playing. */
  send(text: string, gain = 0.5): Promise<void> {
    const samples = encodeMessage(text, this.engine.sampleRate, gain);
    this.engine.playBuffer(samples);
    return new Promise((r) => setTimeout(r, (samples.length / this.engine.sampleRate) * 1000 + 100));
  }

  listen(onMessage: (text: string) => void): void {
    this.stop();
    this.decoder = new Decoder(this.engine.sampleRate);
    this.decoder.onMessage = onMessage;
    this.off = this.engine.onBlock((b) => this.decoder!.push(b));
  }

  stop(): void { this.off?.(); this.off = null; this.decoder = null; }
}
