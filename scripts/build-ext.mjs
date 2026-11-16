// Builds the Chrome extension into dist/extension.
// Pages and the service worker are ES modules; the content script must be one
// self-contained classic script, so it gets its own build.
import { build } from 'vite';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ext = resolve(root, 'extension');
const out = resolve(root, 'dist/extension');

await build({
  configFile: false, root: ext, base: '', publicDir: resolve(ext, 'public'), logLevel: 'warn',
  build: {
    outDir: out, emptyOutDir: true, target: 'chrome116', modulePreload: false,
    rollupOptions: {
      input: { popup: resolve(ext, 'popup.html'), settings: resolve(ext, 'settings.html'), offscreen: resolve(ext, 'offscreen.html'), background: resolve(ext, 'background.ts') },
      output: { entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js', assetFileNames: 'assets/[name]-[hash][extname]' },
    },
  },
});
await build({
  configFile: false, root: ext, publicDir: false, logLevel: 'warn',
  build: {
    outDir: out, emptyOutDir: false, target: 'chrome116',
    lib: { entry: resolve(ext, 'content.ts'), formats: ['iife'], name: 'RippleContent', fileName: () => 'content.js' },
  },
});

// The capture worklet is loaded by URL: extension pages may not run blob: scripts.
copyFileSync(resolve(root, 'src/core/worklet.js'), resolve(out, 'ripple-worklet.js'));

// Icons: three rings on a dark tile, drawn here so the repo carries no binary assets.
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body)); return Buffer.concat([len, body, sum]); };
function icon(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const c = (size - 1) / 2, R = size / 2;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const d = Math.hypot(x - c, y - c) / R;
    const corner = Math.max(Math.abs(x - c), Math.abs(y - c)) / R;
    const ring = (at, w, a) => Math.max(0, 1 - Math.abs(d - at) / w) * a;
    const glow = Math.min(1, (d < 0.16 ? 1 : 0) + ring(0.46, 0.07, 0.85) + ring(0.8, 0.07, 0.45));
    const o = y * (size * 4 + 1) + 1 + x * 4;
    raw[o] = Math.round(10 + (255 - 10) * glow); raw[o + 1] = Math.round(16 + (138 - 16) * glow); raw[o + 2] = Math.round(20 + (91 - 20) * glow);
    raw[o + 3] = corner > 0.98 && d > 1.25 ? 0 : 255;
  }
  const head = Buffer.alloc(13); head.writeUInt32BE(size, 0); head.writeUInt32BE(size, 4); head[8] = 8; head[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
mkdirSync(resolve(out, 'icons'), { recursive: true });
for (const size of [16, 48, 128]) writeFileSync(resolve(out, `icons/${size}.png`), icon(size));
console.log('extension built → dist/extension (load it at chrome://extensions with Developer mode on)');
