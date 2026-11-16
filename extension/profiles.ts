import type { GestureName, ModeName } from '../src/core';

/**
 * The action layer: what a gesture does on the page in front of you.
 * A profile is chosen from what the page is (video, slides, PDF, recipe, or
 * plain reading); a mode chosen by the user can override it.
 */
export type ActionId =
  | 'none' | 'scroll-down' | 'scroll-up' | 'page-down' | 'page-up' | 'top'
  | 'play-pause' | 'seek-forward' | 'seek-back' | 'mute' | 'volume-up' | 'volume-down'
  | 'next' | 'previous';

export const ACTION_LABELS: Record<ActionId, string> = {
  none: 'Nothing', 'scroll-down': 'Scroll down', 'scroll-up': 'Scroll up', 'page-down': 'Next page', 'page-up': 'Previous page', top: 'Back to top',
  'play-pause': 'Play / pause', 'seek-forward': 'Forward 10 s', 'seek-back': 'Back 10 s', mute: 'Mute / unmute', 'volume-up': 'Volume up', 'volume-down': 'Volume down',
  next: 'Next slide', previous: 'Previous slide',
};

type Bindings = Partial<Record<GestureName, ActionId>>;

export interface Profile {
  id: 'video' | 'slides' | 'pdf' | 'recipe' | 'reading';
  name: string;
  bindings: Bindings;
  /** Pause when the user walks away and resume when they come back. */
  pauseOnLeave?: boolean;
}

export const PROFILES: Record<Profile['id'], Profile> = {
  video: {
    id: 'video', name: 'Video', pauseOnLeave: true,
    bindings: { push: 'play-pause', tap: 'play-pause', 'double-tap': 'mute', 'swipe-right': 'seek-forward', 'swipe-left': 'seek-back', pull: 'none' },
  },
  slides: {
    id: 'slides', name: 'Slides',
    bindings: { push: 'next', tap: 'next', 'swipe-right': 'next', pull: 'previous', 'double-tap': 'previous', 'swipe-left': 'previous' },
  },
  pdf: {
    id: 'pdf', name: 'PDF',
    bindings: { push: 'page-down', tap: 'page-down', 'swipe-right': 'page-down', pull: 'page-up', 'double-tap': 'page-up', 'swipe-left': 'page-up' },
  },
  recipe: {
    id: 'recipe', name: 'Recipe',
    bindings: { push: 'page-down', tap: 'page-down', pull: 'page-up', 'double-tap': 'top' },
  },
  reading: {
    id: 'reading', name: 'Reading',
    bindings: { push: 'scroll-down', pull: 'scroll-up', tap: 'page-down', 'double-tap': 'page-up' },
  },
};

/** Modes that replace the detected profile's bindings outright. */
const MODE_BINDINGS: Partial<Record<ModeName, Bindings>> = {
  // Any wave forward moves on; nothing fiddly.
  cooking: { push: 'page-down', tap: 'page-down', 'swipe-left': 'page-down', 'swipe-right': 'page-down', pull: 'page-up', 'double-tap': 'page-up' },
  'sheet-music': { push: 'page-down', tap: 'page-down', 'swipe-right': 'page-down', pull: 'page-up', 'double-tap': 'page-up', 'swipe-left': 'page-up' },
  presentation: PROFILES.slides.bindings,
};

export function bigVideo(doc: Document): HTMLVideoElement | null {
  let best: HTMLVideoElement | null = null, area = 0;
  for (const v of Array.from(doc.querySelectorAll('video'))) {
    const r = v.getBoundingClientRect();
    if (r.width * r.height > area && r.width >= 200) { area = r.width * r.height; best = v; }
  }
  return best;
}

export function detectProfile(loc: Location, doc: Document): Profile {
  const host = loc.hostname, path = loc.pathname.toLowerCase();
  if ((host === 'docs.google.com' && path.startsWith('/presentation')) || /(^|\.)(slides\.com|pitch\.com|canva\.com|speakerdeck\.com)$/.test(host) || doc.querySelector('.reveal .slides, .remark-slides-area, .bespoke-parent')) return PROFILES.slides;
  if (doc.contentType === 'application/pdf' || path.endsWith('.pdf') || doc.querySelector('#viewerContainer .pdfViewer, embed[type="application/pdf"]')) return PROFILES.pdf;
  if (bigVideo(doc) && (/(youtube|vimeo|netflix|twitch|dailymotion)\./.test(host) || !doc.querySelector('article'))) return PROFILES.video;
  const ld = Array.from(doc.querySelectorAll('script[type="application/ld+json"]')).some((s) => /"@type"\s*:\s*(\[[^\]]*)?"Recipe"/.test(s.textContent ?? ''));
  if (ld || doc.querySelector('[itemtype*="schema.org/Recipe"]')) return PROFILES.recipe;
  return PROFILES.reading;
}

export function actionFor(gesture: GestureName, profile: Profile, mode: ModeName): ActionId {
  return (MODE_BINDINGS[mode] ?? profile.bindings)[gesture] ?? 'none';
}

/** The element that actually scrolls: PDF.js has its own container; otherwise the page. */
function scroller(doc: Document): { by: (dy: number, smooth: boolean) => void; to: (y: number) => void; page: number } {
  const el = doc.querySelector<HTMLElement>('#viewerContainer');
  if (el && el.scrollHeight > el.clientHeight) {
    return { by: (dy, smooth) => el.scrollBy({ top: dy, behavior: smooth ? 'smooth' : 'auto' }), to: (y) => el.scrollTo({ top: y, behavior: 'smooth' }), page: el.clientHeight };
  }
  return { by: (dy, smooth) => window.scrollBy({ top: dy, behavior: smooth ? 'smooth' : 'auto' }), to: (y) => window.scrollTo({ top: y, behavior: 'smooth' }), page: window.innerHeight };
}

function pressKey(doc: Document, key: string, code: string, keyCode: number): void {
  // Google Slides takes its keys inside a hidden iframe; everything else on the focused element.
  const frame = doc.querySelector<HTMLIFrameElement>('iframe.docs-texteventtarget-iframe');
  let target: EventTarget = doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : doc.body ?? doc;
  try { if (frame?.contentDocument) target = frame.contentDocument.activeElement ?? frame.contentDocument; } catch { /* cross-origin */ }
  for (const type of ['keydown', 'keyup']) {
    target.dispatchEvent(new KeyboardEvent(type, { key, code, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true } as KeyboardEventInit));
  }
}

/**
 * Carry out an action. `speed` (m/s) scales scrolling: faster hand, further scroll.
 * Returns false when there was nothing to act on (e.g. no video on the page).
 */
export function perform(action: ActionId, doc: Document, speed: number, mode: ModeName): boolean {
  const s = scroller(doc);
  const scale = Math.min(2.5, Math.max(0.6, speed / 0.7));
  // A musician needs the new page instantly, not gliding past mid-bar.
  const smooth = mode !== 'sheet-music';
  const video = bigVideo(doc);
  switch (action) {
    case 'scroll-down': s.by(260 * scale, smooth); return true;
    case 'scroll-up': s.by(-260 * scale, smooth); return true;
    case 'page-down': s.by(s.page * 0.85, smooth); return true;
    case 'page-up': s.by(-s.page * 0.85, smooth); return true;
    case 'top': s.to(0); return true;
    case 'play-pause': if (!video) return false; if (video.paused) void video.play().catch(() => {}); else video.pause(); return true;
    case 'seek-forward': if (!video) return false; video.currentTime = Math.min(video.duration || Infinity, video.currentTime + 10); return true;
    case 'seek-back': if (!video) return false; video.currentTime = Math.max(0, video.currentTime - 10); return true;
    case 'mute': if (!video) return false; video.muted = !video.muted; return true;
    case 'volume-up': if (!video) return false; video.volume = Math.min(1, video.volume + 0.1); return true;
    case 'volume-down': if (!video) return false; video.volume = Math.max(0, video.volume - 0.1); return true;
    case 'next': pressKey(doc, 'ArrowRight', 'ArrowRight', 39); return true;
    case 'previous': pressKey(doc, 'ArrowLeft', 'ArrowLeft', 37); return true;
    default: return false;
  }
}
