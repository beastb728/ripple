import type { GestureName, ModeName } from '../src/core';

export interface Settings {
  mode: ModeName;
  stereo: boolean;
  /** Set once the onboarding page has been granted the microphone. */
  micGranted: boolean;
  /** Custom gesture name → action. */
  customBindings: Record<string, string>;
  /** Opt-in anonymous counts. Off by default. */
  telemetry: boolean;
  laptopModel: string;
}

export const DEFAULT_SETTINGS: Settings = {
  mode: 'default', stereo: false, micGranted: false, customBindings: {}, telemetry: false, laptopModel: '',
};

export async function getSettings(): Promise<Settings> {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings ?? {}) };
}
export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}

export interface VisFrame { ready: boolean; bands: { bins: number[]; approachBins: number; retreatBins: number; tone: number }[] }

/** Messages between the extension's parts. `to` says who should act on it. */
export type Msg =
  | { to: 'bg'; type: 'toggle-tab'; tabId: number }
  | { to: 'bg'; type: 'hello' }
  | { to: 'bg'; type: 'status'; tabId?: number }
  | { to: 'bg'; type: 'settings-changed' }
  | { to: 'bg'; type: 'gesture'; gesture: GestureName; speed: number }
  | { to: 'bg'; type: 'custom'; name: string }
  | { to: 'bg'; type: 'motion'; velocity: number }
  | { to: 'bg'; type: 'presence'; present: boolean }
  | { to: 'bg'; type: 'engine-state'; ready: boolean; tones: number[]; signal: 'ok' | 'weak' | 'lost' }
  | { to: 'bg'; type: 'engine-error'; message: string }
  | { to: 'offscreen'; type: 'start'; settings: Settings }
  | { to: 'offscreen'; type: 'stop' }
  | { to: 'tab'; type: 'enabled'; on: boolean; mode: ModeName }
  | { to: 'tab'; type: 'gesture'; gesture: GestureName; speed: number; mode: ModeName }
  | { to: 'tab'; type: 'action'; action: string; label: string }
  | { to: 'tab'; type: 'motion'; velocity: number; mode: ModeName }
  | { to: 'tab'; type: 'presence'; present: boolean }
  | { to: 'tab'; type: 'profile' };

export interface Status {
  enabled: boolean;
  running: boolean;
  ready: boolean;
  tones: number[];
  signal: 'ok' | 'weak' | 'lost';
  error: string | null;
  today: number;
  settings: Settings;
}
