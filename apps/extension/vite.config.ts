import { resolve } from 'node:path';
import { defineConfig } from 'vite';

/**
 * Primary Vite build for MV3 extension pages (`popup.html`, `offscreen.html`,
 * `mic-permission.html`) and the ES-module service worker (`background.ts`).
 *
 * `coderpad-probe.ts` (MAIN world) and `coderpad-content.ts` (ISOLATED world)
 * are bundled separately as classic IIFEs by `scripts/build.mjs` because MV3
 * `content_scripts` evaluate as classic scripts where top-level ES `import`
 * statements fail.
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
        popup: resolve(__dirname, 'popup.html'),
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
