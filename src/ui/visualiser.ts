/**
 * Live view of the sound band reacting to a hand: a waterfall with the tone in
 * the middle, energy above the tone (approaching) drawn warm on the right and
 * energy below it (retreating) drawn cool on the left.
 *
 * It only needs the `bins` arrays, so the same code draws frames coming from
 * the engine directly or relayed from the extension's offscreen document.
 */
export interface VisBand { bins: ArrayLike<number>; approachBins: number; retreatBins: number; tone: number }

const TOWARD = [255, 138, 91], AWAY = [91, 184, 255];

export class Visualiser {
  private ctx: CanvasRenderingContext2D;
  private fall: HTMLCanvasElement;
  private fctx: CanvasRenderingContext2D;
  private dpr = 1;
  private readonly rowPx = 1.25;

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
    this.fall = document.createElement('canvas');
    this.fctx = this.fall.getContext('2d')!;
    this.resize();
    new ResizeObserver(() => this.resize()).observe(canvas);
  }

  private resize(): void {
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(50, Math.round(this.canvas.clientWidth * this.dpr));
    const h = Math.max(50, Math.round(this.canvas.clientHeight * this.dpr));
    if (w === this.canvas.width && h === this.canvas.height) return;
    this.canvas.width = w; this.canvas.height = h;
    this.fall.width = w; this.fall.height = h;
  }

  clear(): void {
    this.fctx.clearRect(0, 0, this.fall.width, this.fall.height);
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  draw(bands: VisBand[], learning = false): void {
    const { ctx, fctx, fall, canvas } = this;
    const W = canvas.width, H = canvas.height;
    const top = Math.round(70 * this.dpr); // live curve on top, waterfall below
    const row = Math.max(1, Math.round(this.rowPx * this.dpr));
    const gap = Math.round(10 * this.dpr);
    const n = bands.length;
    const bw = (W - gap * (n - 1)) / n;

    // Scroll the waterfall down one row and paint the newest on top.
    fctx.globalCompositeOperation = 'copy';
    fctx.drawImage(fall, 0, row);
    fctx.globalCompositeOperation = 'source-over';
    fctx.clearRect(0, 0, W, row);

    ctx.clearRect(0, 0, W, H);
    bands.forEach((band, b) => {
      const x0 = b * (bw + gap);
      const bins = band.bins, len = bins.length, half = len / 2;
      const cw = bw / (len + 1);
      const xOf = (i: number) => x0 + (i < half ? i : i + 1) * cw; // leave a slot for the tone itself

      for (let i = 0; i < len; i++) {
        const v = Math.min(1, Math.sqrt(Math.max(0, bins[i])) * 1.6);
        if (v < 0.12) continue;
        const c = i < half ? AWAY : TOWARD;
        fctx.fillStyle = `rgba(${c[0]},${c[1]},${c[2]},${v})`;
        fctx.fillRect(xOf(i), 0, Math.ceil(cw), row);
      }

      // Live curve.
      for (const side of [0, 1]) {
        const c = side ? TOWARD : AWAY;
        ctx.beginPath();
        ctx.moveTo(xOf(side ? half : 0), top);
        for (let i = side ? half : 0; i < (side ? len : half); i++) {
          const v = Math.min(1, Math.sqrt(Math.max(0, bins[i])) * 1.4);
          ctx.lineTo(xOf(i) + cw / 2, top - v * (top - 8 * this.dpr));
        }
        ctx.lineTo(xOf((side ? len : half) - 1) + cw, top);
        ctx.closePath();
        ctx.fillStyle = `rgba(${c[0]},${c[1]},${c[2]},0.55)`;
        ctx.fill();
      }
      // The tone.
      const cx = x0 + half * cw + cw / 2;
      ctx.fillStyle = learning ? '#ffc857' : '#e6eef2';
      ctx.fillRect(cx - this.dpr, 6 * this.dpr, 2 * this.dpr, top - 6 * this.dpr);
      // How far the shift reaches on each side.
      ctx.fillStyle = `rgb(${TOWARD.join(',')})`;
      ctx.fillRect(cx + cw / 2, top + 2 * this.dpr, band.approachBins * cw, 3 * this.dpr);
      ctx.fillStyle = `rgb(${AWAY.join(',')})`;
      ctx.fillRect(cx - cw / 2 - band.retreatBins * cw, top + 2 * this.dpr, band.retreatBins * cw, 3 * this.dpr);

      ctx.fillStyle = '#8ea3ae';
      ctx.font = `${11 * this.dpr}px ui-monospace, Menlo, monospace`;
      ctx.textAlign = 'center';
      ctx.fillText(`${(band.tone / 1000).toFixed(2)} kHz${n > 1 ? (b === 0 ? '  · left' : '  · right') : ''}`, cx, H - 6 * this.dpr);
      ctx.textAlign = 'left'; ctx.fillText('← away', x0 + 6 * this.dpr, 14 * this.dpr);
      ctx.textAlign = 'right'; ctx.fillText('toward →', x0 + bw - 6 * this.dpr, 14 * this.dpr);
    });
    ctx.drawImage(fall, 0, 0, W, H - top - 8 * this.dpr - 16 * this.dpr, 0, top + 8 * this.dpr, W, H - top - 8 * this.dpr - 16 * this.dpr);
  }
}
