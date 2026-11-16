import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// Landing site (with the demo game) and the lab / test page.
export default defineConfig({
  base: './',
  // Pre-bundling moves ONNX Runtime away from its .wasm file; leave it where it is.
  optimizeDeps: { exclude: ['onnxruntime-web'] },
  build: {
    outDir: 'dist/site',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: resolve(__dirname, 'index.html'),
        lab: resolve(__dirname, 'lab.html'),
      },
    },
  },
  test: { environment: 'node', include: ['tests/**/*.test.ts'] },
} as any);
