import { ACTION_LABELS, ActionId } from './profiles';
import { getSettings, Msg, Status } from './shared';

/**
 * The service worker cannot use audio, so the engine lives in an offscreen
 * document. This file decides when that document should exist (only while the
 * tab in front is one the user switched on) and routes gestures to that tab.
 */
const OFFSCREEN_URL = 'offscreen.html';
/** Opt-in counts are posted here. Empty = nothing is ever sent, even when opted in. */
const TELEMETRY_ENDPOINT = '';

interface Session { enabledTabs: number[]; ready: boolean; tones: number[]; signal: 'ok' | 'weak' | 'lost'; error: string | null }
const EMPTY: Session = { enabledTabs: [], ready: false, tones: [], signal: 'ok', error: null };

async function session(): Promise<Session> {
  const { s } = await chrome.storage.session.get('s');
  return { ...EMPTY, ...(s ?? {}) };
}
async function setSession(patch: Partial<Session>): Promise<Session> {
  const next = { ...(await session()), ...patch };
  await chrome.storage.session.set({ s: next });
  return next;
}

async function activeTabId(): Promise<number | null> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab?.id ?? null;
}

async function hasOffscreen(): Promise<boolean> {
  const ctx = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
  return ctx.length > 0;
}

let creating: Promise<void> | null = null;
async function ensureOffscreen(): Promise<void> {
  if (await hasOffscreen()) return;
  creating ??= chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: [chrome.offscreen.Reason.USER_MEDIA, chrome.offscreen.Reason.AUDIO_PLAYBACK],
    justification: 'Plays an inaudible tone and listens to it with the microphone to detect hand gestures.',
  }).finally(() => { creating = null; });
  await creating;
}

const toTab = (tabId: number, msg: Msg) => chrome.tabs.sendMessage(tabId, msg).catch(() => { /* page has no content script (chrome://, store) */ });
const toOffscreen = (msg: Msg) => chrome.runtime.sendMessage(msg).catch(() => {});

/** Bring the engine in line with which tab is in front. */
let syncing: Promise<void> = Promise.resolve();
function sync(): Promise<void> {
  syncing = syncing.then(doSync, doSync);
  return syncing;
}
async function doSync(): Promise<void> {
  const [s, active, settings] = await Promise.all([session(), activeTabId(), getSettings()]);
  const on = active !== null && s.enabledTabs.includes(active);
  if (on) {
    await ensureOffscreen();
    await toOffscreen({ to: 'offscreen', type: 'start', settings });
  } else if (await hasOffscreen()) {
    await toOffscreen({ to: 'offscreen', type: 'stop' });
    await chrome.offscreen.closeDocument().catch(() => {});
    await setSession({ ready: false, tones: [] });
  }
  await chrome.action.setBadgeBackgroundColor({ color: s.error ? '#ff6b6b' : '#ff8a5b' });
  await chrome.action.setBadgeText({ text: s.error || (on && s.signal === 'lost') ? '!' : on ? 'on' : '' });
}

async function countGesture(): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  const { stats = {} } = await chrome.storage.local.get('stats');
  stats[day] = (stats[day] ?? 0) + 1;
  await chrome.storage.local.set({ stats });
}

/** Once a day, if the user opted in and an endpoint is configured, post yesterday's count. Counts only. */
async function reportIfDue(): Promise<void> {
  const settings = await getSettings();
  if (!settings.telemetry || !TELEMETRY_ENDPOINT) return;
  const { stats = {}, reported = '' } = await chrome.storage.local.get(['stats', 'reported']);
  const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  if (reported === yesterday || !stats[yesterday]) return;
  await fetch(TELEMETRY_ENDPOINT, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ day: yesterday, gestures: stats[yesterday], laptop: settings.laptopModel || null }),
  }).then(() => chrome.storage.local.set({ reported: yesterday }), () => {});
}

chrome.runtime.onMessage.addListener((msg: Msg, sender, reply) => {
  if (msg.to !== 'bg') return;
  (async () => {
    switch (msg.type) {
      case 'toggle-tab': {
        const s = await session();
        const on = !s.enabledTabs.includes(msg.tabId);
        const enabledTabs = on ? [...s.enabledTabs, msg.tabId] : s.enabledTabs.filter((t) => t !== msg.tabId);
        await setSession({ enabledTabs, error: null });
        await toTab(msg.tabId, { to: 'tab', type: 'enabled', on, mode: (await getSettings()).mode });
        await sync();
        reply(await status(msg.tabId));
        break;
      }
      case 'hello': {
        const s = await session();
        reply({ enabled: sender.tab?.id !== undefined && s.enabledTabs.includes(sender.tab.id), mode: (await getSettings()).mode });
        break;
      }
      case 'status': reply(await status(msg.tabId)); break;
      case 'settings-changed': {
        const [s, settings] = await Promise.all([session(), getSettings()]);
        for (const t of s.enabledTabs) void toTab(t, { to: 'tab', type: 'enabled', on: true, mode: settings.mode });
        await sync();
        reply(true);
        break;
      }
      case 'engine-state': await setSession({ ready: msg.ready, tones: msg.tones, signal: msg.signal, error: null }); await sync(); break;
      case 'engine-error': await setSession({ error: msg.message }); await sync(); break;
      case 'gesture': {
        const [tab, settings] = await Promise.all([activeTabId(), getSettings()]);
        if (tab !== null && (await session()).enabledTabs.includes(tab)) {
          await toTab(tab, { to: 'tab', type: 'gesture', gesture: msg.gesture, speed: msg.speed, mode: settings.mode });
          await countGesture();
          void reportIfDue();
        }
        break;
      }
      case 'custom': {
        const [tab, settings] = await Promise.all([activeTabId(), getSettings()]);
        const action = settings.customBindings[msg.name] as ActionId | undefined;
        if (tab !== null && action && ACTION_LABELS[action]) { await toTab(tab, { to: 'tab', type: 'action', action, label: msg.name }); await countGesture(); }
        break;
      }
      case 'motion': {
        const settings = await getSettings();
        if (settings.mode !== 'accessibility') break;
        const tab = await activeTabId();
        if (tab !== null) await toTab(tab, { to: 'tab', type: 'motion', velocity: msg.velocity, mode: settings.mode });
        break;
      }
      case 'presence': {
        const tab = await activeTabId();
        if (tab !== null) await toTab(tab, { to: 'tab', type: 'presence', present: msg.present });
        break;
      }
    }
  })().catch((err) => console.error('[ripple]', err)).finally(() => {
    // Always answer, so no sender is left holding an open message channel.
    try { reply(undefined); } catch { /* already answered */ }
  });
  return true; // replies are asynchronous
});

async function status(tabId?: number): Promise<Status> {
  const [s, settings, running, stats] = await Promise.all([session(), getSettings(), hasOffscreen(), chrome.storage.local.get('stats')]);
  const day = new Date().toISOString().slice(0, 10);
  return {
    enabled: tabId !== undefined && s.enabledTabs.includes(tabId), running, ready: s.ready, tones: s.tones, signal: s.signal, error: s.error,
    today: stats.stats?.[day] ?? 0, settings,
  };
}

chrome.tabs.onActivated.addListener(() => void sync());
chrome.windows.onFocusChanged.addListener((id) => { if (id !== chrome.windows.WINDOW_ID_NONE) void sync(); });
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const s = await session();
  if (s.enabledTabs.includes(tabId)) { await setSession({ enabledTabs: s.enabledTabs.filter((t) => t !== tabId) }); await sync(); }
});
chrome.runtime.onInstalled.addListener((d) => {
  if (d.reason === 'install') void chrome.tabs.create({ url: chrome.runtime.getURL('settings.html') });
});
chrome.runtime.onStartup.addListener(() => void sync());
