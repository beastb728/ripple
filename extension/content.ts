import type { ModeName } from '../src/core';
import { ACTION_LABELS, ActionId, actionFor, bigVideo, detectProfile, perform } from './profiles';
import type { Msg } from './shared';

// Runs in every page but does nothing until the user turns Ripple on for the tab.
let enabled = false;
let mode: ModeName = 'default';
let badge: { host: HTMLElement; text: HTMLElement } | null = null;
let flashTimer = 0;
let pausedByLeave = false;

function showBadge(on: boolean): void {
  if (!on) { badge?.host.remove(); badge = null; return; }
  if (badge) return;
  const host = document.createElement('div');
  host.style.cssText = 'all:initial;position:fixed;right:14px;bottom:14px;z-index:2147483647;pointer-events:none;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `<style>
    .pill{font:600 12px/1 system-ui,sans-serif;color:#e6eef2;background:rgba(10,16,20,.88);border:1px solid #24343e;border-radius:99px;padding:7px 11px 7px 9px;display:flex;gap:7px;align-items:center;box-shadow:0 4px 14px rgba(0,0,0,.35);transition:background .15s,border-color .15s}
    .dot{width:8px;height:8px;border-radius:50%;background:#ff8a5b;box-shadow:0 0 0 3px rgba(255,138,91,.25)}
    .pill.hit{background:#ff8a5b;border-color:#ff8a5b;color:#1a0d06}.pill.hit .dot{background:#1a0d06;box-shadow:none}
  </style><div class="pill"><span class="dot"></span><span class="t">Ripple on</span></div>`;
  (document.body ?? document.documentElement).appendChild(host);
  badge = { host, text: root.querySelector('.t') as HTMLElement };
}

function flash(label: string): void {
  if (!badge) return;
  const pill = badge.text.parentElement!;
  badge.text.textContent = label;
  pill.classList.add('hit');
  clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => { if (badge) { badge.text.textContent = 'Ripple on'; pill.classList.remove('hit'); } }, 900);
}

function run(action: ActionId, speed: number, label?: string): void {
  if (action === 'none') return;
  if (perform(action, document, speed, mode)) flash(label ?? ACTION_LABELS[action]);
}

chrome.runtime.onMessage.addListener((msg: Msg, _sender, reply) => {
  if (msg.to !== 'tab') return;
  switch (msg.type) {
    case 'enabled':
      enabled = msg.on; mode = msg.mode; showBadge(enabled);
      break;
    case 'gesture':
      if (!enabled) break;
      mode = msg.mode;
      run(actionFor(msg.gesture, detectProfile(location, document), mode), msg.speed);
      break;
    case 'action': // a custom gesture bound to an action
      if (enabled) run(msg.action as ActionId, 0.7, `★ ${msg.label}`);
      break;
    case 'motion':
      // Accessibility mode scrolls continuously with the hand instead of in steps.
      if (enabled && msg.mode === 'accessibility') window.scrollBy(0, msg.velocity * 28);
      break;
    case 'presence': {
      if (!enabled || !detectProfile(location, document).pauseOnLeave) break;
      const video = bigVideo(document);
      if (!video) break;
      if (!msg.present && !video.paused) { video.pause(); pausedByLeave = true; flash('Paused: you left'); }
      else if (msg.present && pausedByLeave) { pausedByLeave = false; void video.play().catch(() => {}); flash('Welcome back'); }
      break;
    }
    case 'profile':
      reply({ profile: detectProfile(location, document).name });
      break;
  }
  return undefined;
});

// A freshly loaded page asks whether its tab is switched on.
chrome.runtime.sendMessage({ to: 'bg', type: 'hello' } satisfies Msg, (res?: { enabled: boolean; mode: ModeName }) => {
  if (chrome.runtime.lastError || !res) return;
  enabled = res.enabled; mode = res.mode; showBadge(enabled);
});
