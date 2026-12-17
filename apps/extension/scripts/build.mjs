import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Pass 1: HTML entrypoints (popup, offscreen, mic-permission), ES-module service worker, and public/ assets.
await build({
  configFile: resolve(root, 'vite.config.ts'),
});

async function buildClassicScript(entry, outFile, globalName) {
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
        entry: resolve(root, entry),
        name: globalName,
        formats: ['iife'],
        fileName: () => outFile,
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  });
}

// Pass 2: MAIN-world CoderPad Monaco/Explorer fiber probe (classic IIFE).
await buildClassicScript('src/coderpad-probe.ts', 'coderpad-probe.js', 'PocketAgentCoderPadProbe');

// Pass 3: ISOLATED-world CoderPad extractor & sync content script (classic IIFE).
await buildClassicScript(
  'src/coderpad-content.ts',
  'coderpad-content.js',
  'PocketAgentCoderPadContent',
);
