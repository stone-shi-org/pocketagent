import { resolve } from 'node:path';
import { defineConfig } from 'vite';

/**
 * Primary Vite build for MV3 extension pages (`sidepanel.html`, `offscreen.html`)
 * and the ES-module service worker (`background.ts`).
 *
 * `content.ts` is bundled separately as a classic IIFE by `scripts/build.mjs`
 * because MV3 `chrome.scripting.executeScript` / `content_scripts` evaluate
 * content scripts as classic scripts where top-level ES `import` statements fail.
 */
export default defineConfig({
  root: __dirname,
  base: './',
  publicDir: 'public',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
    rollupOptions: {
      input: {
        sidepanel: resolve(__dirname, 'sidepanel.html'),
        offscreen: resolve(__dirname, 'offscreen.html'),
        micPermission: resolve(__dirname, 'mic-permission.html'),
        background: resolve(__dirname, 'src/background.ts'),
      },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});
