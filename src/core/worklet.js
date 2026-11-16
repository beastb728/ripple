// Runs on the audio thread. Collects microphone samples into hop-sized blocks
// and hands them to the main thread. Nothing else happens here, and nothing is stored.
class RippleCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.hop = (options.processorOptions && options.processorOptions.hop) || 1024;
    this.buf = new Float32Array(this.hop);
    this.fill = 0;
    this.alive = true;
    this.port.onmessage = (e) => { if (e.data === 'stop') this.alive = false; };
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      let i = 0;
      while (i < ch.length) {
        const n = Math.min(ch.length - i, this.hop - this.fill);
        this.buf.set(ch.subarray(i, i + n), this.fill);
        this.fill += n; i += n;
        if (this.fill === this.hop) {
          const out = this.buf;
          this.port.postMessage(out, [out.buffer]);
          this.buf = new Float32Array(this.hop);
          this.fill = 0;
        }
      }
    }
    return this.alive;
  }
}
registerProcessor('ripple-capture', RippleCapture);
