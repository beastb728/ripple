import type { Frame } from './dsp';
import type { GestureName } from './recognizer';

/** Network input: 2 channels (left/right band) × 32 frames (~0.7 s) × 50 bins. */
export const PATCH_CHANNELS = 2;
export const PATCH_FRAMES = 32;
export const PATCH_BINS = 50;
export const PATCH_SIZE = PATCH_CHANNELS * PATCH_FRAMES * PATCH_BINS;

/** Classes the network is trained on. Double tap is two taps, handled by timing. */
export const MODEL_LABELS = ['none', 'push', 'pull', 'tap', 'swipe-left', 'swipe-right'] as const;
export type ModelLabel = (typeof MODEL_LABELS)[number];

/** Rolling window of the most recent band pictures, ready to hand to the network. */
export class PatchBuffer {
  private rows: Float32Array[] = [];

  push(frame: Frame): void {
    const row = new Float32Array(PATCH_CHANNELS * PATCH_BINS);
    for (let c = 0; c < PATCH_CHANNELS; c++) {
      // Mono runs copy the single band into both channels.
      const bins = frame.bands[Math.min(c, frame.bands.length - 1)].bins;
      const half = bins.length / 2;
      const want = PATCH_BINS / 2;
      for (let i = 0; i < PATCH_BINS; i++) {
        const src = half - want + i; // centre crop (or zero pad) to 25 bins a side
        row[c * PATCH_BINS + i] = src >= 0 && src < bins.length ? bins[src] : 0;
      }
    }
    this.rows.push(row);
    if (this.rows.length > PATCH_FRAMES) this.rows.shift();
  }

  /** Snapshot laid out [channel][frame][bin], oldest frame first, zero padded at the start. */
  snapshot(): Float32Array {
    const out = new Float32Array(PATCH_SIZE);
    const pad = PATCH_FRAMES - this.rows.length;
    this.rows.forEach((row, r) => {
      for (let c = 0; c < PATCH_CHANNELS; c++) {
        out.set(row.subarray(c * PATCH_BINS, (c + 1) * PATCH_BINS), c * PATCH_FRAMES * PATCH_BINS + (pad + r) * PATCH_BINS);
      }
    });
    return out;
  }
}

function l2(v: Float32Array): Float32Array {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

/**
 * Embedding used when no network is loaded: the patch averaged down to
 * 2 × 8 × 10 and normalised. Crude, but enough to tell deliberate movements apart.
 */
export function simpleEmbedding(patch: Float32Array): Float32Array {
  const T = 8, F = 10, ft = PATCH_FRAMES / T, ff = PATCH_BINS / F;
  const out = new Float32Array(PATCH_CHANNELS * T * F);
  for (let c = 0; c < PATCH_CHANNELS; c++)
    for (let t = 0; t < PATCH_FRAMES; t++)
      for (let f = 0; f < PATCH_BINS; f++)
        out[c * T * F + Math.floor(t / ft) * F + Math.floor(f / ff)] += patch[(c * PATCH_FRAMES + t) * PATCH_BINS + f];
  return l2(out);
}

export interface Prediction {
  label: ModelLabel;
  confidence: number;
  probs: number[];
  embedding: Float32Array;
}

/**
 * The stage-two classifier: a small convolutional network run with ONNX Runtime Web.
 * `ort` is the onnxruntime-web module; pass it in, or it is imported on demand.
 */
export class NeuralClassifier {
  private constructor(private ort: any, private session: any) {}

  static async load(model: string | ArrayBuffer | Uint8Array, ort?: any): Promise<NeuralClassifier> {
    // The specifier is built at runtime so bundlers leave this optional dependency alone.
    const name = 'onnxruntime-web';
    const rt = ort ?? (await import(/* @vite-ignore */ name));
    const session = await rt.InferenceSession.create(model as any, { executionProviders: ['wasm'] });
    return new NeuralClassifier(rt, session);
  }

  async predict(patch: Float32Array): Promise<Prediction> {
    const input = new this.ort.Tensor('float32', patch, [1, PATCH_CHANNELS, PATCH_FRAMES, PATCH_BINS]);
    const out = await this.session.run({ patch: input });
    const logits = Array.from(out.logits.data as Float32Array);
    const max = Math.max(...logits);
    const exps = logits.map((v) => Math.exp(v - max));
    const sum = exps.reduce((a, b) => a + b, 0);
    const probs = exps.map((v) => v / sum);
    const best = probs.indexOf(Math.max(...probs));
    return { label: MODEL_LABELS[best], confidence: probs[best], probs, embedding: l2(Float32Array.from(out.embedding.data as Float32Array)) };
  }
}

/** Combine what the network and the rules each said about a segment. */
export function mergeVerdicts(pred: Prediction, rules: GestureName | null, minConfidence = 0.5): GestureName | null {
  if (pred.confidence < minConfidence) return rules;
  if (pred.label === 'none') return null;
  if (pred.label === 'tap' && rules === 'double-tap') return 'double-tap';
  return pred.label;
}

export interface CustomGesture {
  name: string;
  /** Which embedding the examples were made with; the two kinds are not comparable. */
  kind: 'simple' | 'model';
  examples: number[][];
  threshold: number;
}

const cosine = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

/**
 * User-recorded gestures. A new movement is compared to every stored example
 * and matched to the nearest gesture, so nothing needs retraining.
 */
export class CustomGestures {
  gestures: CustomGesture[] = [];
  constructor(private storageKey: string | null = 'ripple:custom') {
    if (!storageKey) return;
    try { const s = localStorage.getItem(storageKey); if (s) this.gestures = JSON.parse(s); } catch { /* no storage */ }
  }

  private save(): void {
    if (!this.storageKey) return;
    try { localStorage.setItem(this.storageKey, JSON.stringify(this.gestures)); } catch { /* no storage */ }
  }

  /** Store a gesture from its example embeddings (ten is a good number). */
  add(name: string, examples: Float32Array[], kind: 'simple' | 'model'): CustomGesture {
    // How alike are the examples to each other? A match must be about that close.
    const sims: number[] = [];
    for (let i = 0; i < examples.length; i++) {
      const others = examples.filter((_, j) => j !== i).map((e) => cosine(e, examples[i])).sort((a, b) => b - a);
      if (others.length) sims.push(others.slice(0, 3).reduce((a, b) => a + b, 0) / Math.min(3, others.length));
    }
    const mean = sims.reduce((a, b) => a + b, 0) / (sims.length || 1);
    const sd = Math.sqrt(sims.reduce((a, b) => a + (b - mean) ** 2, 0) / (sims.length || 1));
    const threshold = Math.min(0.95, Math.max(0.6, mean - 2 * sd - 0.03));
    const g: CustomGesture = { name, kind, examples: examples.map((e) => Array.from(e)), threshold };
    this.gestures = this.gestures.filter((x) => x.name !== name).concat(g);
    this.save();
    return g;
  }

  remove(name: string): void { this.gestures = this.gestures.filter((g) => g.name !== name); this.save(); }
  load(gestures: CustomGesture[]): void { this.gestures = gestures; this.save(); }

  match(embedding: Float32Array, kind: 'simple' | 'model'): { name: string; similarity: number } | null {
    let best: { name: string; similarity: number } | null = null;
    for (const g of this.gestures) {
      if (g.kind !== kind || g.examples.length === 0) continue;
      const top = g.examples.map((e) => cosine(e, embedding)).sort((a, b) => b - a).slice(0, 3);
      const sim = top.reduce((a, b) => a + b, 0) / top.length;
      if (sim >= g.threshold && (!best || sim > best.similarity)) best = { name: g.name, similarity: sim };
    }
    return best;
  }
}
