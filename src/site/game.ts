/**
 * Skim: the demo game. A stone skips across a pond at dusk.
 *
 * Wave toward the screen as the stone nears the water to skip it. A faster
 * wave skips higher. Pull your hand back to drop early. Catch the fireflies.
 * Miss three skips and the stone sinks.
 *
 * The game only knows two inputs, skip(strength) and dive(), so it plays the
 * same from gestures or from the keyboard.
 */
interface Fly { x: number; y: number; got: boolean; phase: number }
interface Ring { x: number; r: number; a: number }

export class SkimGame {
  private ctx: CanvasRenderingContext2D;
  private W = 0; private H = 0; private dpr = 1;
  private raf = 0; private last = 0;

  state: 'idle' | 'playing' | 'over' = 'idle';
  score = 0; best = 0; lives = 3;
  onScore: (score: number, lives: number) => void = () => {};
  onOver: (score: number) => void = () => {};

  // Everything below is in "world" units: 1 = canvas height.
  private y = 0.35;         // stone height above the water
  private vy = 0;
  private speed = 0.55;     // how fast the pond scrolls
  private dist = 0;
  private flies: Fly[] = [];
  private rings: Ring[] = [];
  private armed = 0;        // seconds a skip request stays live
  private armedStrength = 0;
  private spin = 0;
  private message = '';
  private messageT = 0;

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
    try { this.best = Number(localStorage.getItem('ripple:skim-best')) || 0; } catch { /* no storage */ }
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
    this.frame(performance.now());
  }

  private resize(): void {
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.W = this.canvas.width = Math.round(this.canvas.clientWidth * this.dpr);
    this.H = this.canvas.height = Math.round(this.canvas.clientHeight * this.dpr);
  }

  start(): void {
    this.state = 'playing';
    this.score = 0; this.lives = 3; this.y = 0.4; this.vy = 0; this.speed = 0.55; this.dist = 0;
    this.flies = []; this.rings = []; this.armed = 0;
    this.say('wave as it touches down');
    this.onScore(0, 3);
  }

  /** A push. strength 0..1 sets how high the stone skips. */
  skip(strength: number): void {
    if (this.state !== 'playing') { this.start(); return; }
    // The request stays live for a moment, so waving slightly early still counts.
    this.armed = 0.32;
    this.armedStrength = Math.max(0.25, Math.min(1, strength));
    if (this.y < 0.07 && this.vy <= 0.2) this.bounce(true);
  }

  /** A pull: drop toward the water now. */
  dive(): void {
    if (this.state === 'playing' && this.y > 0.08) this.vy = Math.min(this.vy, -1.5);
  }

  private say(text: string): void { this.message = text; this.messageT = 1.6; }

  private bounce(skipped: boolean): void {
    this.rings.push({ x: 0.28, r: 0.01, a: 1 });
    if (skipped) {
      this.vy = 0.95 + 0.85 * this.armedStrength;
      this.armed = 0;
      this.score += 1;
      this.speed = Math.min(1.1, this.speed + 0.012);
    } else {
      this.lives -= 1;
      if (this.lives <= 0) {
        this.state = 'over';
        this.best = Math.max(this.best, this.score);
        try { localStorage.setItem('ripple:skim-best', String(this.best)); } catch { /* no storage */ }
        this.onOver(this.score);
        return;
      }
      this.vy = 0.8; // a tired little hop
      this.say(this.lives === 1 ? 'last chance' : 'missed');
    }
    this.y = 0.001;
    this.onScore(this.score, this.lives);
  }

  private step(dt: number): void {
    this.spin += dt * 9;
    this.messageT -= dt;
    for (const r of this.rings) { r.x -= this.speed * dt; r.r += dt * 0.22; r.a -= dt * 0.9; }
    this.rings = this.rings.filter((r) => r.a > 0);
    if (this.state !== 'playing') return;

    this.dist += this.speed * dt;
    this.armed -= dt;
    this.vy -= 3.1 * dt;
    this.y += this.vy * dt;
    if (this.y <= 0) this.bounce(this.armed > 0);

    // Fireflies drift in from the right at heights that reward gentle and strong skips alike.
    const lastX = this.flies.length ? this.flies[this.flies.length - 1].x : 0;
    if (lastX < 1.6) this.flies.push({ x: lastX + 0.5 + Math.random() * 0.5 + 1.2 * +(lastX === 0), y: 0.12 + Math.random() * 0.5, got: false, phase: Math.random() * 6 });
    for (const f of this.flies) {
      f.x -= this.speed * dt;
      if (!f.got && Math.hypot(f.x - 0.28, f.y + 0.02 * Math.sin(this.spin * 0.3 + f.phase) - this.y) < 0.075) {
        f.got = true; this.score += 3; this.onScore(this.score, this.lives);
      }
    }
    this.flies = this.flies.filter((f) => f.x > -0.2);
  }

  private frame = (now: number): void => {
    const dt = Math.min(0.05, (now - this.last) / 1000 || 0);
    this.last = now;
    this.step(dt);
    this.draw();
    this.raf = requestAnimationFrame(this.frame);
  };

  destroy(): void { cancelAnimationFrame(this.raf); }

  private draw(): void {
    const { ctx, W, H } = this;
    const water = H * 0.78;
    const u = H; // world unit in pixels
    const X = (x: number) => x * u + (W - 1.6 * u) * 0.25;
    const Y = (y: number) => water - y * u * 0.95;

    const sky = ctx.createLinearGradient(0, 0, 0, water);
    sky.addColorStop(0, '#0d1620'); sky.addColorStop(0.7, '#23303f'); sky.addColorStop(1, '#6b4a45');
    ctx.fillStyle = sky; ctx.fillRect(0, 0, W, water);
    // Far shore, scrolling slowly.
    ctx.fillStyle = '#131d26';
    ctx.beginPath(); ctx.moveTo(0, water);
    for (let x = 0; x <= W; x += 8) {
      const wx = (x + this.dist * u * 0.15) / u;
      ctx.lineTo(x, water - (0.05 + 0.03 * Math.sin(wx * 3.1) + 0.02 * Math.sin(wx * 7.7 + 1)) * u);
    }
    ctx.lineTo(W, water); ctx.fill();

    const pond = ctx.createLinearGradient(0, water, 0, H);
    pond.addColorStop(0, '#3b3a45'); pond.addColorStop(0.15, '#16232d'); pond.addColorStop(1, '#0a1014');
    ctx.fillStyle = pond; ctx.fillRect(0, water, W, H - water);

    for (const r of this.rings) {
      ctx.strokeStyle = `rgba(230,238,242,${r.a * 0.7})`; ctx.lineWidth = 1.5 * this.dpr;
      for (const k of [1, 0.6]) { ctx.beginPath(); ctx.ellipse(X(r.x), water + 2, r.r * u * k, r.r * u * 0.22 * k, 0, 0, Math.PI * 2); ctx.stroke(); }
    }

    for (const f of this.flies) {
      if (f.got) continue;
      const fy = Y(f.y + 0.02 * Math.sin(this.spin * 0.3 + f.phase));
      const glow = ctx.createRadialGradient(X(f.x), fy, 0, X(f.x), fy, 0.05 * u);
      glow.addColorStop(0, 'rgba(255,200,87,.9)'); glow.addColorStop(1, 'rgba(255,200,87,0)');
      ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(X(f.x), fy, 0.05 * u, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#fff3cf'; ctx.beginPath(); ctx.arc(X(f.x), fy, 0.008 * u, 0, Math.PI * 2); ctx.fill();
    }

    // The stone, its shadow on the water, and the skip window.
    const sx = X(0.28), sy = Y(this.y);
    if (this.state === 'playing' && this.y < 0.07 && this.vy < 0) {
      ctx.strokeStyle = 'rgba(255,138,91,.8)'; ctx.lineWidth = 2 * this.dpr;
      ctx.beginPath(); ctx.ellipse(sx, water + 2, 0.06 * u, 0.012 * u, 0, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.fillStyle = 'rgba(0,0,0,.35)';
    ctx.beginPath(); ctx.ellipse(sx, water + 3, 0.03 * u * (1 - Math.min(0.7, this.y)), 0.006 * u, 0, 0, Math.PI * 2); ctx.fill();
    if (this.state !== 'over') {
      ctx.save(); ctx.translate(sx, sy - 0.012 * u); ctx.rotate(Math.sin(this.spin) * 0.12 - this.vy * 0.12);
      ctx.fillStyle = '#c9d3d8'; ctx.beginPath(); ctx.ellipse(0, 0, 0.034 * u, 0.012 * u, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,.5)'; ctx.beginPath(); ctx.ellipse(-0.008 * u, -0.004 * u, 0.016 * u, 0.004 * u, 0, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }

    // Words.
    ctx.textAlign = 'center'; ctx.fillStyle = '#e6eef2';
    const font = (px: number, w = 600) => (ctx.font = `${w} ${px * this.dpr}px system-ui, sans-serif`);
    if (this.state === 'idle') {
      font(26, 700); ctx.fillText('Skim', W / 2, H * 0.3);
      font(15, 400); ctx.fillStyle = '#b9c7ce';
      ctx.fillText('Wave toward the screen as the stone touches the water.', W / 2, H * 0.3 + 30 * this.dpr);
      ctx.fillText('Faster wave, higher skip. Pull back to drop early.', W / 2, H * 0.3 + 52 * this.dpr);
    } else if (this.state === 'over') {
      font(26, 700); ctx.fillText(`Sunk at ${this.score}`, W / 2, H * 0.32);
      font(15, 400); ctx.fillStyle = '#b9c7ce';
      ctx.fillText(`Best ${this.best}. Wave, or press Space, to throw another.`, W / 2, H * 0.32 + 30 * this.dpr);
    } else if (this.messageT > 0) {
      font(16, 500); ctx.fillStyle = `rgba(230,238,242,${Math.min(1, this.messageT)})`;
      ctx.fillText(this.message, W / 2, H * 0.2);
    }
  }
}
