// End-to-end plumbing check for the built extension, in headless Chrome with a
// fake microphone. It proves: the manifest loads, a tab can be switched on, the
// offscreen document starts the audio engine (worklet + getUserMedia), and a
// gesture message reaches the page and scrolls it.
//
// It does NOT prove gesture recognition on real hardware: the fake microphone
// cannot hear the tone.
//
//   npm run build:ext && node scripts/e2e-extension.mjs http://localhost:5173/
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pageUrl = process.argv[2] ?? 'http://localhost:5173/';
const ext = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/extension');
const profile = mkdtempSync(join(tmpdir(), 'ripple-e2e-'));
const port = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(process.env.CHROME ?? 'google-chrome', [
  '--headless=new', '--no-first-run', `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
  `--disable-extensions-except=${ext}`, `--load-extension=${ext}`,
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
  'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); if (!ok) failed = true; };

try {
  let version;
  for (let i = 0; i < 40 && !version; i++) { await sleep(250); version = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json()).catch(() => null); }
  if (!version) throw new Error('Chrome did not start');
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const cdp = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const n = ++id;
    pending.set(n, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result)));
    ws.send(JSON.stringify({ id: n, method, params, sessionId }));
  });
  const attach = async (targetId) => (await cdp('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  const evaluate = async (sessionId, expression) => {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };

  await sleep(1500);
  const targets = (await cdp('Target.getTargets')).targetInfos;
  const sw = targets.find((t) => t.type === 'service_worker' && t.url.endsWith('/background.js'));
  check('extension service worker is running', !!sw);
  if (!sw) throw new Error('extension did not load (this Chrome build may ignore --load-extension)');
  const origin = sw.url.slice(0, sw.url.lastIndexOf('/')); // URL().origin is "null" for chrome-extension:
  const swSession = await attach(sw.targetId);
  const name = await evaluate(swSession, 'chrome.runtime.getManifest().name');
  check('manifest loaded', String(name).startsWith('Ripple'), String(name));

  // The page under test, and an extension page to send messages from (as the popup would).
  const page = await cdp('Target.createTarget', { url: pageUrl });
  await sleep(2500);
  const pageSession = await attach(page.targetId);
  // On install the extension opens its own settings page; use that tab as the sender.
  let controlTarget = (await cdp('Target.getTargets')).targetInfos.find((t) => t.type === 'page' && t.url.startsWith(`${origin}/settings.html`));
  check('settings page opened on install', !!controlTarget);
  if (!controlTarget) {
    const made = await cdp('Target.createTarget', { url: 'about:blank', background: true });
    const sess = await attach(made.targetId);
    await cdp('Page.navigate', { url: `${origin}/settings.html` }, sess);
    await sleep(1500);
    controlTarget = { targetId: made.targetId };
  }
  const controlSession = await attach(controlTarget.targetId);
  await cdp('Target.activateTarget', { targetId: page.targetId });
  await evaluate(pageSession, 'document.body.style.minHeight = "5000px"; window.scrollTo(0, 0); 1');
  const tabId = await evaluate(swSession, `chrome.tabs.query({}).then(ts => ts.find(t => t.url && t.url.startsWith(${JSON.stringify(pageUrl)}))?.id ?? (ts.find(t => t.active)?.id))`);
  check('page tab found', typeof tabId === 'number', `tab ${tabId}`);

  const status = await evaluate(controlSession, `chrome.runtime.sendMessage({ to: 'bg', type: 'toggle-tab', tabId: ${tabId} })`);
  check('tab switched on', status?.enabled === true);
  await sleep(3500);
  const after = await evaluate(controlSession, `chrome.runtime.sendMessage({ to: 'bg', type: 'status', tabId: ${tabId} })`);
  check('offscreen audio document is running', after.running === true);
  check('engine started without error', after.error === null, after.error ?? '');
  check('engine reported its tone', after.tones.length > 0, `${after.tones.map((t) => (t / 1000).toFixed(2)).join(', ')} kHz`);

  await evaluate(controlSession, `chrome.runtime.sendMessage({ to: 'bg', type: 'gesture', gesture: 'push', speed: 1 })`);
  await sleep(1200);
  const scrolled = await evaluate(pageSession, 'window.scrollY');
  check('a push gesture scrolled the page', scrolled > 50, `scrollY ${Math.round(scrolled)}`);

  await evaluate(controlSession, `chrome.runtime.sendMessage({ to: 'bg', type: 'toggle-tab', tabId: ${tabId} })`);
  await sleep(1000);
  const off = await evaluate(controlSession, `chrome.runtime.sendMessage({ to: 'bg', type: 'status', tabId: ${tabId} })`);
  check('switching off closes the audio document', off.running === false && off.enabled === false);
  ws.close();
} catch (err) {
  console.log(`ERROR ${err.message}`);
  failed = true;
} finally {
  chrome.kill();
  await sleep(300);
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* still locked */ }
}
process.exit(failed ? 1 : 0);
