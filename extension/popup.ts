import '../src/ui/style.css';
import type { ModeName } from '../src/core';
import { Visualiser } from '../src/ui/visualiser';
import { Msg, saveSettings, Status, VisFrame } from './shared';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const ask = <T>(msg: Msg) => chrome.runtime.sendMessage(msg) as Promise<T>;
let tabId: number | undefined;
let port: chrome.runtime.Port | null = null;

function render(s: Status): void {
  $('toggle').textContent = s.enabled ? 'Turn off for this tab' : 'Turn on for this tab';
  $('toggle').className = s.enabled ? '' : 'primary';
  const state = $('state');
  state.textContent = s.error ? 'problem' : !s.enabled ? 'off' : s.signal === 'lost' ? 'tone lost' : s.signal === 'weak' ? 'signal weak' : s.ready ? `listening · ${(s.tones[0] / 1000).toFixed(1)} kHz` : 'starting…';
  const lost = s.enabled && s.signal === 'lost';
  state.className = `chip ${s.error || lost ? 'bad' : s.enabled && s.signal === 'weak' ? 'warn' : s.enabled && s.ready ? 'ok' : ''}`;
  $('error').hidden = !s.error && !lost && s.settings.micGranted;
  $('error').textContent = s.error ?? (lost ? 'The microphone cannot hear the tone. Sound may be going to headphones or Bluetooth: Ripple needs the laptop speakers.' : 'Ripple needs the microphone once. Open settings to allow it.');
  $('today').textContent = String(s.today);
  $<HTMLSelectElement>('mode').value = s.settings.mode;
  $('vis').hidden = !s.enabled;
  if (s.enabled && !port) {
    const vis = new Visualiser($<HTMLCanvasElement>('vis'));
    port = chrome.runtime.connect({ name: 'vis' });
    port.onMessage.addListener((f: VisFrame) => vis.draw(f.bands, !f.ready));
    port.onDisconnect.addListener(() => { port = null; });
  }
}

async function refresh(): Promise<void> {
  render(await ask<Status>({ to: 'bg', type: 'status', tabId }));
}

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id;
  await refresh();
  if (tabId !== undefined) {
    chrome.tabs.sendMessage(tabId, { to: 'tab', type: 'profile' } satisfies Msg)
      .then((r?: { profile: string }) => { $('profile').textContent = r?.profile ?? '–'; })
      .catch(() => { $('profile').textContent = 'not available on this page'; $<HTMLButtonElement>('toggle').disabled = true; });
  }
  setInterval(refresh, 1000);
})();

$('toggle').onclick = async () => {
  if (tabId === undefined) return;
  render(await ask<Status>({ to: 'bg', type: 'toggle-tab', tabId }));
  if (port && !(await ask<Status>({ to: 'bg', type: 'status', tabId })).enabled) { port.disconnect(); port = null; }
};
$<HTMLSelectElement>('mode').onchange = async (e) => {
  await saveSettings({ mode: (e.target as HTMLSelectElement).value as ModeName });
  await ask({ to: 'bg', type: 'settings-changed' });
};
$('settings').onclick = (e) => { e.preventDefault(); void chrome.runtime.openOptionsPage(); };
