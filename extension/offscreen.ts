import { ModeName, Ripple } from '../src/core';
import type { Msg, Settings, VisFrame } from './shared';

// The hidden page that owns the tone, the microphone and the recogniser.
// It can only talk through chrome.runtime, so everything goes out as messages.
let ripple: Ripple | null = null;
let current: { mode: ModeName; stereo: boolean } | null = null;
const viewers = new Set<chrome.runtime.Port>();
const send = (msg: Msg) => chrome.runtime.sendMessage(msg).catch(() => {});

async function start(settings: Settings): Promise<void> {
  if (ripple && current) {
    if (current.mode !== settings.mode) ripple.setMode(settings.mode);
    if (current.stereo !== settings.stereo) ripple.setStereo(settings.stereo);
    current = { mode: settings.mode, stereo: settings.stereo };
    return;
  }
  // Calibration and custom gestures were saved by the settings page into this
  // extension's localStorage, which this page shares; Ripple picks them up itself.
  const r = new Ripple({ mode: settings.mode, stereo: settings.stereo, workletUrl: chrome.runtime.getURL('ripple-worklet.js') });
  ripple = r;
  current = { mode: settings.mode, stereo: settings.stereo };
  r.on('gesture', (g) => send({ to: 'bg', type: 'gesture', gesture: g.type, speed: g.speed }));
  r.on('custom', (c) => send({ to: 'bg', type: 'custom', name: c.name }));
  r.on('motion', (m) => send({ to: 'bg', type: 'motion', velocity: m.velocity }));
  r.on('leave', () => send({ to: 'bg', type: 'presence', present: false }));
  r.on('return', () => send({ to: 'bg', type: 'presence', present: true }));
  r.on('state', (s) => send({ to: 'bg', type: 'engine-state', ready: s.ready, tones: s.tones, signal: s.signal }));
  r.on('frame', (f) => {
    if (viewers.size === 0) return;
    const frame: VisFrame = { ready: f.ready, bands: f.bands.map((b) => ({ bins: Array.from(b.bins), approachBins: b.approachBins, retreatBins: b.retreatBins, tone: b.tone })) };
    for (const p of viewers) p.postMessage(frame);
  });
  try {
    await r.start();
  } catch (err) {
    ripple = null; current = null;
    const e = err as Error;
    void send({ to: 'bg', type: 'engine-error', message: e.name === 'NotAllowedError' ? 'Microphone access has not been granted. Open Ripple settings to allow it.' : `Audio could not start: ${e.message}` });
  }
}

chrome.runtime.onMessage.addListener((msg: Msg) => {
  if (msg.to !== 'offscreen') return;
  if (msg.type === 'start') void start(msg.settings);
  if (msg.type === 'stop') { void ripple?.stop(); ripple = null; current = null; }
});

// The popup connects while it is open to draw the live band.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'vis') return;
  viewers.add(port);
  port.onDisconnect.addListener(() => viewers.delete(port));
});
