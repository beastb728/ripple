import '../ui/style.css';
import {
  BreathingEstimator, CalibrationResult, DataLink, DEFAULT_CONFIG, GestureEvent, GestureName, MODEL_LABELS, ModeName,
  PATCH_BINS, PATCH_CHANNELS, PATCH_FRAMES, PATHS, Ranger, Ripple, RippleConfig, SimRoom,
} from '../core';
import { Visualiser } from '../ui/visualiser';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

let ripple: Ripple | null = null;
let sim: SimRoom | null = null;
const vis = new Visualiser($<HTMLCanvasElement>('vis'));
const tuning: Partial<RippleConfig> = {};

// ---------------------------------------------------------------- tabs
document.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll<HTMLButtonElement>('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b === btn)));
    document.querySelectorAll<HTMLElement>('[data-panel]').forEach((p) => (p.hidden = p.dataset.panel !== btn.dataset.tab));
  };
});

// ---------------------------------------------------------------- start / stop
function showError(msg: string | null): void {
  $('error').hidden = !msg;
  $('error').textContent = msg ?? '';
}

async function start(source: 'mic' | 'sim'): Promise<void> {
  showError(null);
  await ripple?.stop();
  sim = source === 'sim' ? new SimRoom(48000) : null;
  if (sim) sim.hand = { x: 0, d: 0.6 };
  ripple = new Ripple({
    source, sim: sim ?? undefined, stereo: $<HTMLInputElement>('stereo').checked,
    mode: $<HTMLSelectElement>('mode').value as ModeName, ...tuning,
  });
  wire(ripple);
  try {
    await ripple.start();
  } catch (err) {
    const e = err as Error;
    showError(e.name === 'NotAllowedError'
      ? 'Microphone permission was refused. Allow it in the address bar and try again, or use the simulated mode.'
      : `Could not start: ${e.message}`);
    ripple = null;
    return;
  }
  $('simPanel').hidden = !sim;
  $('stop').hidden = false;
  syncSliders();
  renderCustom();
}

$('startMic').onclick = () => start('mic');
$('startSim').onclick = () => start('sim');
$('stop').onclick = async () => {
  await ripple?.stop();
  ripple = null;
  $('stop').hidden = true;
  $('chips').innerHTML = '<span class="chip">not running</span>';
};

// ---------------------------------------------------------------- live wiring
let lastFrameInfo = { snr: 0, level: 0, clip: 0 };
const ICON: Record<string, string> = { push: '↓ push', pull: '↑ pull', tap: '• tap', 'double-tap': '•• double tap', 'swipe-left': '← swipe left', 'swipe-right': '→ swipe right' };

function wire(r: Ripple): void {
  let n = 0;
  r.on('frame', (f) => {
    vis.draw(f.bands, !f.ready);
    breath?.push(f);
    lastFrameInfo.snr = Math.min(...f.bands.map((b) => b.snrDb));
    lastFrameInfo.level = Math.max(lastFrameInfo.level * 0.95, f.level);
    if (f.level >= 0.98) lastFrameInfo.clip = 60;
    else if (lastFrameInfo.clip > 0) lastFrameInfo.clip--;
    if (n++ % 12 === 0) renderChips();
  });
  r.on('state', renderChips);
  r.on('gesture', (g) => { showGesture(ICON[g.type], `${g.speed.toFixed(2)} m/s · ${Math.round(g.latencyMs)} ms after movement · by ${g.by}`); onGestureForTests(g); });
  r.on('custom', (c) => showGesture(`★ ${c.name}`, `custom · similarity ${c.similarity.toFixed(2)}`));
  r.on('leave', () => log('user left', 'presence'));
  r.on('return', () => log('user returned', 'presence'));
  r.on('lost', () => log('tone lost', 'the microphone no longer hears it'));
  r.on('found', () => log('tone back', 'relearning the room'));
  r.on('hop', (h) => log(`hopped ${fmtTones(h.from)} → ${fmtTones(h.to)}`, h.reason));
  r.on('segment', (s) => onSegmentForRecorder(s.patch));
  r.on('error', (e) => showError(e.message));
}

const fmtTones = (t: number[]) => t.map((f) => (f / 1000).toFixed(2)).join(' / ') + ' kHz';

function renderChips(): void {
  const r = ripple;
  if (!r || !r.running) return;
  const ready = !!r.processor?.ready;
  const snr = lastFrameInfo.snr;
  const chips = [
    r.signal === 'lost' ? '<span class="chip bad">tone lost: is sound going to headphones or Bluetooth?</span>'
      : r.signal === 'weak' ? '<span class="chip warn">signal too weak: gestures paused</span>'
      : `<span class="chip ${ready ? 'ok' : 'warn'}">${ready ? 'listening' : 'learning the room…'}</span>`,
    `<span class="chip">${r.engine.source === 'sim' ? 'simulated' : 'microphone'} · <b>${r.sampleRate / 1000} kHz</b></span>`,
    `<span class="chip">tone <b>${fmtTones(r.processor?.tones ?? [])}</b></span>`,
    `<span class="chip ${snr > 30 ? 'ok' : snr > 18 ? 'warn' : 'bad'}">signal <b>${snr.toFixed(0)} dB</b></span>`,
    `<span class="chip ${lastFrameInfo.clip ? 'bad' : ''}">mic level <b>${(lastFrameInfo.level * 100).toFixed(0)}%</b>${lastFrameInfo.clip ? ' clipping' : ''}</span>`,
    `<span class="chip">${r.present ? 'present' : 'away'}</span>`,
    `<span class="chip">${r.model ? 'network' : 'rules'}</span>`,
  ];
  $('chips').innerHTML = chips.join('');
}

function showGesture(title: string, meta: string): void {
  const el = $('last');
  el.textContent = title;
  el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
  $('lastMeta').textContent = meta;
  log(title, meta);
}

function log(what: string, meta: string): void {
  const li = document.createElement('li');
  li.innerHTML = `<span>${esc(what)}</span><span class="muted">${esc(meta)}</span>`;
  $('log').prepend(li);
  while ($('log').children.length > 60) $('log').lastElementChild!.remove();
}

// ---------------------------------------------------------------- tuning
const SLIDERS: (keyof RippleConfig)[] = ['shiftThreshold', 'minEnergy', 'minWidthBins', 'tapMaxMs'];
function syncSliders(): void {
  const cfg = ripple?.cfg ?? DEFAULT_CONFIG;
  for (const k of SLIDERS) {
    $<HTMLInputElement>(`t_${k}`).value = String(cfg[k]);
    document.querySelector(`[data-out=${k}]`)!.textContent = String(cfg[k]);
  }
}
for (const k of SLIDERS) {
  $<HTMLInputElement>(`t_${k}`).oninput = (e) => {
    const v = Number((e.target as HTMLInputElement).value);
    (tuning as any)[k] = v;
    ripple?.configure({ [k]: v });
    document.querySelector(`[data-out=${k}]`)!.textContent = String(v);
  };
}
syncSliders();
$<HTMLSelectElement>('mode').onchange = (e) => {
  for (const k of SLIDERS) delete (tuning as any)[k];
  if (ripple) { for (const k of SLIDERS) (ripple as any).opts[k] = undefined; ripple.setMode((e.target as HTMLSelectElement).value as ModeName); }
  syncSliders();
};
$<HTMLInputElement>('stereo').onchange = (e) => ripple?.setStereo((e.target as HTMLInputElement).checked);
$('relearn').onclick = () => ripple?.relearn();

// ---------------------------------------------------------------- simulated hand
const pad = $('pad'), handEl = $('hand');
function placeHand(): void {
  if (sim) {
    const w = pad.clientWidth, h = pad.clientHeight;
    handEl.style.left = `${(0.5 + sim.hand.x / 0.9) * w}px`;
    handEl.style.top = `${h - 16 - Math.min(1, sim.hand.d / 0.8) * (h - 30)}px`;
  }
  requestAnimationFrame(placeHand);
}
placeHand();
pad.onpointermove = (e) => {
  if (!sim) return;
  const r = pad.getBoundingClientRect();
  sim.setScript(null);
  sim.target = { x: ((e.clientX - r.left) / r.width - 0.5) * 0.9, d: Math.max(0.05, ((r.bottom - 16 - e.clientY) / (r.height - 30)) * 0.8) };
};
document.querySelectorAll<HTMLButtonElement>('[data-sim]').forEach((btn) => {
  btn.onclick = () => {
    if (!sim) return;
    const kind = btn.dataset.sim!;
    sim.target = null;
    if (kind === 'clap') { sim.burst = 0.3; return; }
    if (kind === 'jam') {
      const tone = ripple!.processor!.tones[0];
      sim.interferer = sim.interferer ? null : { freq: tone + 1.3, amp: 0.1 };
      btn.classList.toggle('on', !!sim.interferer);
      btn.textContent = sim.interferer ? 'Stop jamming' : 'Jam the tone';
      return;
    }
    const path = { push: PATHS.push(), pull: PATHS.pull(), tap: PATHS.tap(), double: PATHS.doubleTap(), left: PATHS.swipe(-1), right: PATHS.swipe(1) }[kind]!;
    // Move to the start of the path "invisibly" (reflection faded out), so that
    // getting into position is not itself read as a gesture.
    const room = sim, from = { ...room.hand }, to = path(0), full = 0.9;
    room.setScript((t) => {
      room.handReflect = full * (t < 0.3 ? 1 - t / 0.3 : t < 0.6 ? (t - 0.3) / 0.3 : 1);
      return t < 0.3 ? from : t < 1.1 ? to : path(t - 1.1);
    });
  };
});

// ---------------------------------------------------------------- calibration
let lastCal: CalibrationResult | null = null;
$('calibrate').onclick = async () => {
  if (!ripple) { $('calNote').textContent = 'Start the microphone (or the simulation) first.'; return; }
  const bar = $<HTMLProgressElement>('calProgress');
  bar.hidden = false;
  $<HTMLButtonElement>('calibrate').disabled = true;
  const cal = await ripple.calibrate({ onProgress: (f, note) => { bar.value = f; $('calNote').textContent = note; } });
  $<HTMLButtonElement>('calibrate').disabled = false;
  bar.hidden = true;
  lastCal = cal;
  $<HTMLButtonElement>('copyCompat').disabled = false;
  const rows = cal.tones.map((t) => `<tr><td class="mono">${(t.freq / 1000).toFixed(2)} kHz</td><td class="num">${t.snrDb.toFixed(0)} dB</td><td class="num">${t.ambientDb.toFixed(0)} dB</td><td>${t.ok ? '<span class="chip ok">usable</span>' : '<span class="chip bad">too weak</span>'}</td></tr>`).join('');
  $('calResult').innerHTML = `
    <p>${cal.ok
      ? `<span class="chip ok">passed</span> Using <b>${(cal.tone / 1000).toFixed(2)} kHz</b> at gain <b>${cal.gain.toFixed(2)}</b> (${cal.snrDb.toFixed(0)} dB). ${cal.stereo ? `Stereo pair ${fmtTones(cal.stereo)}.` : 'No clean stereo pair: swipes are off.'}`
      : `<span class="chip bad">failed</span> ${esc(cal.reason ?? '')}`}
      ${cal.clipping ? ' <span class="chip warn">microphone clipped: lower the system volume</span>' : ''}</p>
    <div class="table-scroll"><table><thead><tr><th>Tone</th><th class="num">Signal</th><th class="num">Room noise vs tone</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
};
$('copyCompat').onclick = async () => {
  if (!lastCal) return;
  const entry = {
    model: $<HTMLInputElement>('model').value.trim() || 'unknown', ok: lastCal.ok, tone: Math.round(lastCal.tone),
    stereo: !!lastCal.stereo, snrDb: Math.round(lastCal.snrDb), highestUsable: Math.round(Math.max(0, ...lastCal.usable)),
    sampleRate: lastCal.sampleRate, browser: navigator.userAgent.match(/(Chrome|Firefox|Safari|Edg)\/[\d.]+/)?.[0] ?? 'unknown', date: lastCal.at.slice(0, 10),
  };
  await navigator.clipboard.writeText(JSON.stringify(entry, null, 2));
  $('copyCompat').textContent = 'Copied';
};

// ---------------------------------------------------------------- measurement
let idleStart = 0, idleCount = 0, idleTimer = 0;
$('idleToggle').onclick = () => {
  if (idleStart) {
    clearInterval(idleTimer); idleStart = 0;
    $('idleToggle').textContent = 'Start idle test';
    return;
  }
  idleStart = performance.now(); idleCount = 0;
  $('idleToggle').textContent = 'Stop idle test';
  idleTimer = window.setInterval(() => {
    const hours = (performance.now() - idleStart) / 3.6e6;
    $('idleOut').textContent = `${idleCount} in ${(hours * 60).toFixed(1)} min = ${(idleCount / hours).toFixed(1)} per hour`;
  }, 500);
};

const TRIAL_SET: GestureName[] = ['push', 'pull', 'tap', 'double-tap'];
const trial = { running: false, want: null as GestureName | null, left: 0, stats: new Map<GestureName, { asked: number; hit: number; delays: number[] }>() };
function nextPrompt(): void {
  if (trial.left-- <= 0) { trial.running = false; trial.want = null; $('prompt').textContent = 'done'; $('trialToggle').textContent = 'Start 20 prompts'; return; }
  $('prompt').textContent = 'get ready…';
  setTimeout(() => {
    if (!trial.running) return;
    const set = ripple?.stereo ? [...TRIAL_SET, 'swipe-left', 'swipe-right'] as GestureName[] : TRIAL_SET;
    const want = set[Math.floor(Math.random() * set.length)];
    trial.want = want;
    const s = trial.stats.get(want) ?? { asked: 0, hit: 0, delays: [] };
    s.asked++; trial.stats.set(want, s);
    $('prompt').textContent = ICON[want];
    renderTrials();
    setTimeout(() => { if (trial.want === want) { trial.want = null; nextPrompt(); } }, 3500);
  }, 1500);
}
function renderTrials(): void {
  $('trialTable').querySelector('tbody')!.innerHTML = [...trial.stats].map(([g, s]) => {
    const d = [...s.delays].sort((a, b) => a - b);
    return `<tr><td>${ICON[g]}</td><td class="num">${s.asked}</td><td class="num">${s.hit}</td><td class="num">${((100 * s.hit) / s.asked).toFixed(0)}%</td><td class="num">${d.length ? Math.round(d[d.length >> 1]) + ' ms' : '–'}</td></tr>`;
  }).join('');
}
$('trialToggle').onclick = () => {
  if (trial.running) { trial.running = false; trial.want = null; $('prompt').textContent = ''; $('trialToggle').textContent = 'Start 20 prompts'; return; }
  if (!ripple) return;
  trial.running = true; trial.left = 20; trial.stats.clear();
  $('trialToggle').textContent = 'Stop';
  nextPrompt();
};
function onGestureForTests(g: GestureEvent): void {
  if (idleStart) idleCount++;
  if (trial.running && trial.want) {
    const s = trial.stats.get(trial.want)!;
    if (g.type === trial.want) { s.hit++; s.delays.push(g.latencyMs); }
    trial.want = null;
    renderTrials();
    nextPrompt();
  }
}

// ---------------------------------------------------------------- recorder
interface Sample { label: string; data: string; meta: Record<string, unknown> }
const samples: Sample[] = [];
let armed = false;
$<HTMLSelectElement>('recLabel').innerHTML = MODEL_LABELS.map((l) => `<option>${l}</option>`).join('');
function toBase64(f: Float32Array): string {
  const bytes = new Uint8Array(f.buffer, f.byteOffset, f.byteLength);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function renderCounts(): void {
  const counts = new Map<string, number>();
  for (const s of samples) counts.set(s.label, (counts.get(s.label) ?? 0) + 1);
  $('recCounts').innerHTML = MODEL_LABELS.map((l) => `<span class="chip">${l} <b>${counts.get(l) ?? 0}</b></span>`).join('');
  $<HTMLButtonElement>('recDownload').disabled = samples.length === 0;
}
renderCounts();
function onSegmentForRecorder(patch: Float32Array): void {
  if (!armed || !ripple) return;
  samples.push({ label: $<HTMLSelectElement>('recLabel').value, data: toBase64(patch), meta: { tones: ripple.processor?.tones, source: ripple.engine.source, stereo: ripple.stereo, at: Date.now() } });
  renderCounts();
}
$('recArm').onclick = () => {
  armed = !armed;
  $('recArm').classList.toggle('on', armed);
  $('recArm').textContent = armed ? 'Recording: disarm' : 'Arm recorder';
};
$('recClear').onclick = () => { samples.length = 0; renderCounts(); };
$('recDownload').onclick = () => {
  const blob = new Blob([JSON.stringify({ version: 1, shape: [PATCH_CHANNELS, PATCH_FRAMES, PATCH_BINS], labels: MODEL_LABELS, sampleRate: ripple?.sampleRate ?? 48000, samples })], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `ripple-data-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
};

// ---------------------------------------------------------------- model
async function loadModel(data: ArrayBuffer | string): Promise<void> {
  if (!ripple) { $('modelState').textContent = 'start first'; return; }
  $('modelState').textContent = 'loading…';
  try {
    const ort = await import('onnxruntime-web/wasm');
    ort.env.wasm.numThreads = 1;
    await ripple.useModel(typeof data === 'string' ? data : new Uint8Array(data), ort);
    $('modelState').textContent = 'network loaded'; $('modelState').className = 'chip ok';
    $<HTMLButtonElement>('dropModel').disabled = false;
  } catch (err) {
    $('modelState').textContent = `failed: ${(err as Error).message}`; $('modelState').className = 'chip bad';
  }
}
$('loadBundled').onclick = async () => {
  const res = await fetch('./models/ripple-synth.onnx');
  if (!res.ok) { $('modelState').textContent = 'no bundled model found'; return; }
  await loadModel(await res.arrayBuffer());
};
$<HTMLInputElement>('modelFile').onchange = async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (file) await loadModel(await file.arrayBuffer());
};
$('dropModel').onclick = () => { ripple?.dropModel(); $('modelState').textContent = 'rules'; $('modelState').className = 'chip'; $<HTMLButtonElement>('dropModel').disabled = true; };

// ---------------------------------------------------------------- custom gestures
function renderCustom(): void {
  const list = ripple?.custom.gestures ?? [];
  $('customTable').querySelector('tbody')!.innerHTML = list.length
    ? list.map((g) => `<tr><td>★ ${esc(g.name)}</td><td class="num">${g.examples.length}</td><td class="num">${g.threshold.toFixed(2)}</td><td><button data-del="${esc(g.name)}">Delete</button></td></tr>`).join('')
    : '<tr><td colspan="4" class="muted">None yet.</td></tr>';
  document.querySelectorAll<HTMLButtonElement>('[data-del]').forEach((b) => (b.onclick = () => { ripple?.custom.remove(b.dataset.del!); renderCustom(); }));
}
renderCustom();
$('customRecord').onclick = async () => {
  const name = $<HTMLInputElement>('customName').value.trim();
  const chip = $('customProgress');
  chip.hidden = false;
  if (!ripple || !name) { chip.textContent = !ripple ? 'start first' : 'give it a name'; return; }
  chip.textContent = '0 / 10: make the movement';
  await ripple.recordCustom(name, 10, (n) => (chip.textContent = `${n} / 10`));
  chip.textContent = 'saved';
  renderCustom();
};

// ---------------------------------------------------------------- stretch: distance
let ranger: Ranger | null = null;
const profile = $<HTMLCanvasElement>('profile');
$('rangeToggle').onclick = () => {
  if (!ripple) return;
  if (ranger) { ranger.stop(); ranger = null; ripple.resume(); $('rangeToggle').textContent = 'Start'; $('rangeOut').textContent = '–'; return; }
  ripple.pause();
  ranger = new Ranger(ripple.engine, { baselineM: sim ? sim.speakerSep / 2 : 0.12 });
  $('rangeToggle').textContent = 'Stop';
  ranger.start((r) => {
    $('rangeOut').textContent = !r.ready ? 'learning the empty room…' : r.distance === null ? 'nothing in range' : `${(r.distance * 100).toFixed(0)} cm`;
    const c = profile.getContext('2d')!;
    profile.width = profile.clientWidth; profile.height = profile.clientHeight;
    const max = Math.max(1e-9, ...r.profile);
    c.strokeStyle = '#ff8a5b'; c.lineWidth = 2; c.beginPath();
    r.profile.forEach((v, i) => { const x = (i / (r.profile.length - 1)) * profile.width, y = profile.height - 4 - (v / max) * (profile.height - 10); i ? c.lineTo(x, y) : c.moveTo(x, y); });
    c.stroke();
  });
};

// ---------------------------------------------------------------- stretch: data over sound
let link: DataLink | null = null;
const dataLog = (s: string) => { const li = document.createElement('li'); li.textContent = s; $('dataLog').prepend(li); };
$('dataSend').onclick = async () => {
  if (!ripple) return;
  const listening = !!link;
  ripple.pause();
  const tx = link ?? new DataLink(ripple.engine);
  const text = $<HTMLInputElement>('dataText').value;
  dataLog(`sending: ${text}`);
  try { await tx.send(text); dataLog('sent'); } catch (e) { dataLog((e as Error).message); }
  if (!listening) ripple.resume();
};
$('dataListen').onclick = () => {
  if (!ripple) return;
  if (link) { link.stop(); link = null; ripple.resume(); $('dataListen').textContent = 'Listen'; $('dataListen').classList.remove('on'); return; }
  ripple.pause();
  link = new DataLink(ripple.engine);
  link.listen((text) => dataLog(`received: ${text}`));
  $('dataListen').textContent = 'Listening: stop'; $('dataListen').classList.add('on');
};

// ---------------------------------------------------------------- stretch: breathing
let breath: BreathingEstimator | null = null;
let breathTimer = 0;
$('breathToggle').onclick = () => {
  if (!ripple) return;
  if (breath) { breath = null; clearInterval(breathTimer); $('breathToggle').textContent = 'Start'; $('breathOut').textContent = '–'; return; }
  breath = new BreathingEstimator(ripple.sampleRate / ripple.cfg.hop, 30);
  $('breathToggle').textContent = 'Stop';
  if (sim) { sim.target = null; sim.setScript(PATHS.breathing(14)); }
  breathTimer = window.setInterval(() => {
    const est = breath?.estimate();
    $('breathOut').textContent = est ? `${est.bpm.toFixed(0)} / min  (confidence ${(est.confidence * 100).toFixed(0)}%)` : `collecting… ${Math.round((breath?.progress ?? 0) * 100)}%`;
  }, 1000);
};
