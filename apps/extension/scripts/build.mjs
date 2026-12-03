import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Pass 1: HTML entrypoints (sidepanel, offscreen), ES-module service worker, and public/ assets.
await build({
  configFile: resolve(root, 'vite.config.ts'),
});

// Pass 2: Classic IIFE content script so chrome.scripting.executeScript can inject
// a single self-contained file with zero ES module imports.
await build({
  configFile: false,
  root,
  publicDir: false,
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    sourcemap: false,
    target: 'es2022',
    lib: {
      entry: resolve(root, 'src/content.ts'),
      name: 'PocketAgentPageWatchContent',
      formats: ['iife'],
      fileName: () => 'content.js',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
