import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const require = createRequire(import.meta.url);

/**
 * PA-209: Self-hosts `@excalidraw/excalidraw`'s font assets at
 * `/excalidraw-assets/fonts/...` in both dev and production builds so Excalidraw
 * never reaches out to external CDNs (blocked by `APP_CSP` `font-src 'self' data:`).
 */
function excalidrawAssetsPlugin(): Plugin {
  let fontsSrcDir: string | null = null;
  try {
    const entryPath = require.resolve('@excalidraw/excalidraw');
    const candidate = path.join(path.dirname(entryPath), 'fonts');
    if (fs.existsSync(candidate)) fontsSrcDir = candidate;
  } catch {
    fontsSrcDir = null;
  }

  let rootDir = process.cwd();
  let outDir = 'dist';
  let isBuild = false;
  return {
    name: 'pocketagent-excalidraw-assets',
    configResolved(cfg) {
      rootDir = cfg.root;
      outDir = cfg.build.outDir;
      // Vitest runs plugins in serve/test mode with a placeholder outDir
      // (`dummy-non-existing-folder`); only copy bundle assets during real builds.
      isBuild = cfg.command === 'build' && cfg.mode !== 'test' && !process.env.VITEST;
    },
    configureServer(server) {
      if (!fontsSrcDir) return;
      const srcDir = fontsSrcDir;
      server.middlewares.use('/excalidraw-assets/fonts', (req, res, next) => {
        const reqPath = (req.url ?? '').split('?')[0] ?? '';
        const rel = decodeURIComponent(reqPath).replace(/^\/+/, '');
        if (!rel || rel.includes('..') || rel.includes('\0')) return next();
        const abs = path.resolve(srcDir, rel);
        if (!abs.startsWith(srcDir + path.sep)) return next();
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return next();
        const ext = path.extname(abs).toLowerCase();
        const mime =
          ext === '.woff2'
            ? 'font/woff2'
            : ext === '.woff'
              ? 'font/woff'
              : ext === '.ttf'
                ? 'font/ttf'
                : ext === '.css'
                  ? 'text/css; charset=utf-8'
                  : 'application/octet-stream';
        res.setHeader('Content-Type', mime);
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        fs.createReadStream(abs).pipe(res);
      });
    },
    closeBundle() {
      if (!isBuild || !fontsSrcDir) return;
      const destDir = path.resolve(rootDir, outDir, 'excalidraw-assets', 'fonts');
      fs.mkdirSync(destDir, { recursive: true });
      fs.cpSync(fontsSrcDir, destDir, { recursive: true, force: true });
    },
  };
}

/**
 * Self-hosts `@iconify-json/*` icon packs as raw static JSON files under
 * `/icon-packs/<kind>.json` instead of importing them as JS modules.
 *
 * Importing the 4 JSON files (~11 MB total) via `import()` forces Rollup to
 * wrap them in JS chunks (`JSON.parse('...')`) on every build and triggers
 * Vite's >500 kB chunk warnings even though they are purely static data fetched
 * on demand.
 */
function iconPacksPlugin(): Plugin {
  const packs: ReadonlyArray<{ kind: string; pkg: string }> = [
    { kind: 'lucide', pkg: '@iconify-json/lucide' },
    { kind: 'phosphor', pkg: '@iconify-json/ph' },
    { kind: 'remix', pkg: '@iconify-json/ri' },
    { kind: 'simple', pkg: '@iconify-json/simple-icons' },
  ];

  const resolved = new Map<string, string>();
  for (const { kind, pkg } of packs) {
    try {
      const jsonPath = require.resolve(`${pkg}/icons.json`);
      if (fs.existsSync(jsonPath)) resolved.set(`${kind}.json`, jsonPath);
    } catch {
      // Optional in environments where the package is absent.
    }
  }

  let rootDir = process.cwd();
  let outDir = 'dist';
  let isBuild = false;
  return {
    name: 'pocketagent-icon-packs',
    configResolved(cfg) {
      rootDir = cfg.root;
      outDir = cfg.build.outDir;
      isBuild = cfg.command === 'build' && cfg.mode !== 'test' && !process.env.VITEST;
    },
    configureServer(server) {
      server.middlewares.use('/icon-packs', (req, res, next) => {
        const reqPath = (req.url ?? '').split('?')[0] ?? '';
        const name = decodeURIComponent(reqPath).replace(/^\/+/, '');
        const abs = resolved.get(name);
        if (!abs) return next();
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        fs.createReadStream(abs).pipe(res);
      });
    },
    closeBundle() {
      if (!isBuild || resolved.size === 0) return;
      const destDir = path.resolve(rootDir, outDir, 'icon-packs');
      fs.mkdirSync(destDir, { recursive: true });
      for (const [filename, srcPath] of resolved) {
        fs.copyFileSync(srcPath, path.join(destDir, filename));
      }
    },
  };
}

const API_TARGET = process.env.POCKETAGENT_API ?? 'http://127.0.0.1:8787';

/**
 * Set when this dev server is reached through a TLS-terminating reverse proxy
 * under a hostname other than localhost (e.g. a Traefik domain so a phone or
 * another machine can reach it) — never set for a plain `pnpm dev` on one box.
 * Two things break without it: Vite's own host-header allowlist 403s a
 * `Host` it doesn't recognize, and the HMR client — which otherwise assumes
 * it can reconnect on the same host/port it loaded from — needs to be told
 * the public host/port/scheme explicitly, or live-reload silently stops
 * working the moment the page loads through the proxy's TLS hop.
 */
const PUBLIC_HOST = process.env.VITE_PUBLIC_HOST;

// Computed once per `vite build` (or dev server start), not per request, so
// it reflects the checkout that produced this bundle rather than drifting
// while the dev server stays up. Falls back to 'unknown' outside a git
// checkout (e.g. an extracted release tarball) instead of failing the build.
//
// `POCKETAGENT_BUILD_VERSION` wins when set, for two reasons (PA-64). A
// container build has no `.git` — `.dockerignore` excludes it, correctly, so
// the git probe below would report `unknown` for every published image. And
// the server reads the same variable for `/health` and `HostInfo.version`
// (PA-61's `apps/server/src/version.ts`), so honouring it here is what keeps
// the bundle's stamp and the host's reported version one string instead of two
// unrelated ones that a version-drift check then has to reconcile.
function appVersion(): string {
  const stamped = process.env.POCKETAGENT_BUILD_VERSION?.trim();
  if (stamped) return stamped;
  try {
    const sha = execSync('git rev-parse HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim()
      .slice(0, 8);
    const dirty =
      execSync('git status --porcelain', { stdio: ['ignore', 'pipe', 'ignore'] }).toString()
        .trim().length > 0;
    return dirty ? `${sha}-dev` : sha;
  } catch {
    return 'unknown';
  }
}

/**
 * PA-296: Self-hosts `pdfjs-dist`'s legacy worker, CMaps, and standard fonts at
 * `/pdfjs-assets/...` in both dev and production builds so pdf.js runs strictly
 * from `'self'` under `APP_CSP` with zero external CDN requests or blob workers.
 */
function pdfjsAssetsPlugin(): Plugin {
  let pdfjsRoot: string | null = null;
  try {
    const pkgPath = require.resolve('pdfjs-dist/package.json');
    pdfjsRoot = path.dirname(pkgPath);
  } catch {
    pdfjsRoot = null;
  }

  const pdfLibFile = pdfjsRoot ? path.join(pdfjsRoot, 'legacy', 'build', 'pdf.min.mjs') : null;
  const workerFile = pdfjsRoot ? path.join(pdfjsRoot, 'legacy', 'build', 'pdf.worker.min.mjs') : null;
  const cmapsDir = pdfjsRoot ? path.join(pdfjsRoot, 'cmaps') : null;
  const stdFontsDir = pdfjsRoot ? path.join(pdfjsRoot, 'standard_fonts') : null;

  let rootDir = process.cwd();
  let outDir = 'dist';
  let isBuild = false;
  return {
    name: 'pocketagent-pdfjs-assets',
    configResolved(cfg) {
      rootDir = cfg.root;
      outDir = cfg.build.outDir;
      isBuild = cfg.command === 'build' && cfg.mode !== 'test' && !process.env.VITEST;
    },
    configureServer(server) {
      if (!pdfjsRoot) return;
      server.middlewares.use('/pdfjs-assets', (req, res, next) => {
        const reqPath = (req.url ?? '').split('?')[0] ?? '';
        const rel = decodeURIComponent(reqPath).replace(/^\/+/, '');
        if (!rel || rel.includes('..') || rel.includes('\0')) return next();

        let abs: string | null = null;
        if (rel === 'pdf.min.mjs' && pdfLibFile && fs.existsSync(pdfLibFile)) {
          abs = pdfLibFile;
        } else if (rel === 'pdf.worker.min.mjs' && workerFile && fs.existsSync(workerFile)) {
          abs = workerFile;
        } else if (rel.startsWith('cmaps/') && cmapsDir) {
          const candidate = path.resolve(cmapsDir, rel.slice('cmaps/'.length));
          if (candidate.startsWith(cmapsDir + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            abs = candidate;
          }
        } else if (rel.startsWith('standard_fonts/') && stdFontsDir) {
          const candidate = path.resolve(stdFontsDir, rel.slice('standard_fonts/'.length));
          if (candidate.startsWith(stdFontsDir + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            abs = candidate;
          }
        }
        if (!abs) return next();

        const ext = path.extname(abs).toLowerCase();
        const mime =
          ext === '.mjs' || ext === '.js'
            ? 'text/javascript; charset=utf-8'
            : ext === '.bcmap'
              ? 'application/octet-stream'
              : ext === '.pfb' || ext === '.ttf'
                ? 'application/octet-stream'
                : 'application/octet-stream';
        res.setHeader('Content-Type', mime);
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        fs.createReadStream(abs).pipe(res);
      });
    },
    closeBundle() {
      if (!isBuild || !pdfjsRoot) return;
      const destBase = path.resolve(rootDir, outDir, 'pdfjs-assets');
      fs.mkdirSync(destBase, { recursive: true });
      if (pdfLibFile && fs.existsSync(pdfLibFile)) {
        fs.copyFileSync(pdfLibFile, path.join(destBase, 'pdf.min.mjs'));
      }
      if (workerFile && fs.existsSync(workerFile)) {
        fs.copyFileSync(workerFile, path.join(destBase, 'pdf.worker.min.mjs'));
      }
      if (cmapsDir && fs.existsSync(cmapsDir)) {
        fs.cpSync(cmapsDir, path.join(destBase, 'cmaps'), { recursive: true, force: true });
      }
      if (stdFontsDir && fs.existsSync(stdFontsDir)) {
        fs.cpSync(stdFontsDir, path.join(destBase, 'standard_fonts'), { recursive: true, force: true });
      }
    },
  };
}

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(appVersion()),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
  },
  plugins: [react(), excalidrawAssetsPlugin(), iconPacksPlugin(), pdfjsAssetsPlugin()],
  server: {
    host: process.env.VITE_HOST ?? '127.0.0.1',
    port: 5173,
    ...(PUBLIC_HOST ? { allowedHosts: [PUBLIC_HOST] } : {}),
    ...(PUBLIC_HOST ? { hmr: { host: PUBLIC_HOST, protocol: 'wss', clientPort: 443 } } : {}),
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: false, ws: true },
      '/health': { target: API_TARGET, changeOrigin: false },
      // PA-66. Only reached when POCKETAGENT_API points at a Hub rather than
      // a backend; against a plain backend nothing ever requests `/h/...`, so
      // this entry costs a single-host developer nothing. `ws: true` because
      // a host-prefixed terminal is the whole point of the prefix.
      '/h': { target: API_TARGET, changeOrigin: false, ws: true },
      // PA-228: proxy `/code` and `/code/*` (and WebSockets under it) to the
      // backend's auth-gated code-server proxy, without capturing `/codex` or
      // `/codefoo`.
      '^/code(?:/|$)': { target: API_TARGET, changeOrigin: false, ws: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    // Excalidraw and Mermaid are lazy-loaded upstream bundles whose internal
    // chunks exceed Rollup's default 500 kB threshold (~1.8 MB and ~690 kB).
    // Startup entry-chunk size is guarded directly in `bundle-budget.test.ts`.
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      output: {
        manualChunks(id: string): string | undefined {
          const norm = id.replace(/\\/g, '/');
          // Keep CSS imports (e.g. `xterm.css`, `katex.min.css` in `main.tsx`)
          // in the main stylesheet rather than pulling lazy JS vendor chunks
          // into `<link rel="modulepreload">` on initial page load.
          if (/\.css($|\?)/.test(norm)) return undefined;
          if (norm.includes('/node_modules/')) {
            if (
              /\/node_modules\/(react|react-dom|scheduler)\//.test(norm)
            ) {
              return 'vendor';
            }
            if (/\/node_modules\/(marked|dompurify)\//.test(norm)) {
              return 'markdown';
            }
            if (/\/node_modules\/katex\//.test(norm)) {
              return 'katex';
            }
            if (/\/node_modules\/@xterm\//.test(norm)) {
              return 'xterm';
            }
            if (/\/node_modules\/(@codemirror|@lezer)\//.test(norm)) {
              return 'codemirror';
            }
            if (/\/node_modules\/zod\//.test(norm)) {
              return 'protocol';
            }
          }
          if (norm.includes('/packages/protocol/dist/')) {
            return 'protocol';
          }
          return undefined;
        },
      },
    },
  },
});
