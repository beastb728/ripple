import '../src/ui/style.css';
import { GESTURES, Ripple } from '../src/core';
import { Visualiser } from '../src/ui/visualiser';
import { ACTION_LABELS, ActionId, PROFILES } from './profiles';
import { getSettings, Msg, saveSettings } from './shared';

// Onboarding and options. This is an ordinary visible page, so it may show the
// microphone prompt (the offscreen document cannot) and run its own engine for
// calibration and for recording custom gestures. Results land in localStorage,
// which the offscreen document shares.
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const changed = () => chrome.runtime.sendMessage({ to: 'bg', type: 'settings-changed' } satisfies Msg).catch(() => {});
let ripple: Ripple | null = null;

async function engine(): Promise<Ripple> {
  if (ripple?.running) return ripple;
  const s = await getSettings();
  ripple = new Ripple({ stereo: s.stereo, workletUrl: chrome.runtime.getURL('ripple-worklet.js') });
  await ripple.start();
  await saveSettings({ micGranted: true });
  showMic(true);
  return ripple;
}
// Do not leave a tone playing from a settings tab nobody is looking at.
document.addEventListener('visibilitychange', () => { if (document.hidden) { void ripple?.stop(); $('try').textContent = 'Start a test'; $('vis').hidden = true; } });

function showMic(ok: boolean): void {
  $('micState').textContent = ok ? 'allowed' : 'not allowed yet';
  $('micState').className = `chip ${ok ? 'ok' : ''}`;
}

$('grant').onclick = async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    await saveSettings({ micGranted: true });
    showMic(true);
    await changed();
  } catch {
    $('micState').textContent = 'refused: allow it from the address bar icon and try again';
    $('micState').className = 'chip bad';
  }
};

$('calibrate').onclick = async () => {
  const bar = $<HTMLProgressElement>('calProgress');
  try {
    const r = await engine();
    bar.hidden = false;
    const cal = await r.calibrate({ onProgress: (f, note) => { bar.value = f; $('calNote').textContent = note; } });
    $('calResult').innerHTML = cal.ok
      ? `<span class="chip ok">passed</span> Using ${(cal.tone / 1000).toFixed(1)} kHz at gain ${cal.gain.toFixed(2)}. ${cal.stereo ? 'Left/right swipes are available.' : 'No clean stereo pair, so swipes are unavailable on this laptop.'}`
      : `<span class="chip bad">failed</span> ${esc(cal.reason ?? '')}`;
    await changed();
  } catch (err) {
    $('calResult').textContent = `Could not start audio: ${(err as Error).message}`;
  }
  bar.hidden = true;
};

$('try').onclick = async () => {
  if (ripple?.running) { await ripple.stop(); $('try').textContent = 'Start a test'; $('vis').hidden = true; return; }
  try {
    const r = await engine();
    $('vis').hidden = false;
    const vis = new Visualiser($<HTMLCanvasElement>('vis'));
    r.on('frame', (f) => vis.draw(f.bands, !f.ready));
    r.on('gesture', (g) => { $('last').textContent = g.type; });
    r.on('custom', (c) => { $('last').textContent = `★ ${c.name}`; });
    $('try').textContent = 'Stop the test';
  } catch (err) {
    $('last').textContent = (err as Error).message;
  }
};

// ---- options
(async () => {
  const s = await getSettings();
  showMic(s.micGranted);
  $<HTMLInputElement>('stereo').checked = s.stereo;
  $<HTMLInputElement>('telemetry').checked = s.telemetry;
  $<HTMLInputElement>('laptop').value = s.laptopModel;
  renderCustom();
})();
$<HTMLInputElement>('stereo').onchange = async (e) => { await saveSettings({ stereo: (e.target as HTMLInputElement).checked }); ripple?.setStereo((e.target as HTMLInputElement).checked); await changed(); };
$<HTMLInputElement>('telemetry').onchange = (e) => saveSettings({ telemetry: (e.target as HTMLInputElement).checked });
$<HTMLInputElement>('laptop').onchange = (e) => saveSettings({ laptopModel: (e.target as HTMLInputElement).value.trim() });

// ---- custom gestures
const actions = (Object.keys(ACTION_LABELS) as ActionId[]).filter((a) => a !== 'none');
$<HTMLSelectElement>('customAction').innerHTML = actions.map((a) => `<option value="${a}">${ACTION_LABELS[a]}</option>`).join('');

async function renderCustom(): Promise<void> {
  const s = await getSettings();
  const stored = JSON.parse(localStorage.getItem('ripple:custom') ?? '[]') as { name: string }[];
  $('customTable').querySelector('tbody')!.innerHTML = stored.length
    ? stored.map((g) => `<tr><td>★ ${esc(g.name)}</td><td>${ACTION_LABELS[s.customBindings[g.name] as ActionId] ?? '–'}</td><td><button data-del="${esc(g.name)}">Delete</button></td></tr>`).join('')
    : '<tr><td colspan="3" class="muted">None yet.</td></tr>';
  document.querySelectorAll<HTMLButtonElement>('[data-del]').forEach((b) => (b.onclick = async () => {
    const name = b.dataset.del!;
    const r = ripple ?? new Ripple();
    r.custom.remove(name);
    const cur = await getSettings();
    delete cur.customBindings[name];
    await saveSettings({ customBindings: cur.customBindings });
    await changed();
    void renderCustom();
  }));
}

$('customRecord').onclick = async () => {
  const name = $<HTMLInputElement>('customName').value.trim();
  const chip = $('customProgress');
  chip.hidden = false;
  if (!name) { chip.textContent = 'give it a name'; return; }
  try {
    const r = await engine();
    chip.textContent = '0 / 10: make the movement';
    await r.recordCustom(name, 10, (n) => (chip.textContent = `${n} / 10`));
    const s = await getSettings();
    await saveSettings({ customBindings: { ...s.customBindings, [name]: $<HTMLSelectElement>('customAction').value } });
    chip.textContent = 'saved';
    await changed();
    void renderCustom();
  } catch (err) {
    chip.textContent = (err as Error).message;
  }
};

// ---- profile table
$('profiles').innerHTML = `<thead><tr><th>Gesture</th>${Object.values(PROFILES).map((p) => `<th>${p.name}</th>`).join('')}</tr></thead><tbody>${
  GESTURES.map((g) => `<tr><td class="mono">${g}</td>${Object.values(PROFILES).map((p) => `<td>${ACTION_LABELS[p.bindings[g] ?? 'none']}</td>`).join('')}</tr>`).join('')
}</tbody>`;
