import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  publicDir: false,
  build: {
    outDir: 'dist/lib',
    emptyOutDir: true,
    lib: {
      entry: resolve(__dirname, 'src/core/index.ts'),
      name: 'Ripple',
      fileName: 'ripple',
      formats: ['es', 'umd'],
    },
    rollupOptions: { external: ['onnxruntime-web'], output: { globals: { 'onnxruntime-web': 'ort' } } },
  },
});
