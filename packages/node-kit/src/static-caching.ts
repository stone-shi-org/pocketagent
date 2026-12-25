import path from 'node:path';

/**
 * Shared HTTP static-asset caching and compression policy for `apps/server`
 * and `apps/hub` (PA-346).
 *
 * Lives in `@pocketagent/node-kit` so standalone backends and Hubs enforce
 * identical Cache-Control lifetimes and compression bypass rules without drift.
 */

/** Vite content-hashed chunks under `/assets/*` (safe to cache for 1 year). */
export const STATIC_CACHE_IMMUTABLE = 'public, max-age=31536000, immutable';

/** Self-hosted vendor/font assets (`/fonts/*`, `/excalidraw-assets/*`, `/pdfjs-assets/*`, `/icon-packs/*`). */
export const STATIC_CACHE_VENDOR = 'public, max-age=604800';

/** Dynamic documents, service worker, API, Hub proxy, and code-server responses. */
export const CACHE_CONTROL_NO_STORE = 'no-store';

/** Minimum uncompressed payload size (bytes) before applying Brotli or Gzip. */
export const HTTP_COMPRESS_THRESHOLD_BYTES = 1024;

/** Preferred compression encodings offered by server and Hub. */
export const HTTP_COMPRESS_ENCODINGS: readonly ('br' | 'gzip')[] = ['br', 'gzip'];

const VENDOR_PREFIXES = [
  'fonts/',
  'excalidraw-assets/',
  'pdfjs-assets/',
  'icon-packs/',
] as const;

/**
 * Resolves the `Cache-Control` header for a file served by `@fastify/static`
 * from `webDistRoot`.
 *
 * - `/assets/*` (Vite content-hashed JS/CSS) -> `public, max-age=31536000, immutable`
 * - `/fonts/*`, `/excalidraw-assets/*`, `/pdfjs-assets/*`, `/icon-packs/*` -> `public, max-age=604800`
 * - Everything else (`/index.html`, `/sw.js`, unhashed root files) -> `no-store`
 */
export function staticAssetCacheControl(webDistRoot: string, filePath: string): string {
  const resolvedRoot = path.resolve(webDistRoot);
  const resolvedFile = path.resolve(filePath);
  const rel = path.relative(resolvedRoot, resolvedFile).split(path.sep).join('/');

  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return CACHE_CONTROL_NO_STORE;
  }
  if (rel.startsWith('assets/')) {
    return STATIC_CACHE_IMMUTABLE;
  }
  for (const prefix of VENDOR_PREFIXES) {
    if (rel.startsWith(prefix)) {
      return STATIC_CACHE_VENDOR;
    }
  }
  return CACHE_CONTROL_NO_STORE;
}

/**
 * Paths that must default to `Cache-Control: no-store` whenever a route does
 * not emit an explicit `Cache-Control` header.
 */
export function shouldDefaultNoStorePath(url: string): boolean {
  const pathname = url.split('?', 1)[0] ?? '';
  return (
    pathname === '/' ||
    pathname === '/index.html' ||
    pathname === '/sw.js' ||
    pathname === '/health' ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/h/') ||
    pathname === '/code' ||
    pathname.startsWith('/code/')
  );
}

/**
 * Explicit route-level compression bypass for streaming, proxy, and WebSocket
 * routes. Applied in an `onRoute` hook before `@fastify/compress` attaches so
 * those routes never buffer or transform payloads.
 */
export function shouldBypassCompressionForRoute(
  url: string,
  routeOptions?: { readonly websocket?: unknown },
): boolean {
  if (routeOptions?.websocket) return true;
  const pathname = url.split('?', 1)[0] ?? '';

  // SSE streams (explicit bypass alongside `reply.hijack()` in `openSseStream`).
  if (
    pathname === '/api/push/events' ||
    pathname === '/api/page-watch/commands' ||
    (pathname.startsWith('/api/') && (pathname.endsWith('/events') || pathname.includes('/events/')))
  ) {
    return true;
  }

  // WebSocket endpoints.
  if (pathname === '/api/ws') {
    return true;
  }

  // `/code` and `/code/*` reverse-proxy pipes.
  if (pathname === '/code' || pathname.startsWith('/code/')) {
    return true;
  }

  // Hub reverse-proxy pipes (`/h/*` and bare-root `/api/*` wildcard proxy).
  if (pathname === '/h' || pathname.startsWith('/h/') || pathname === '/api/*') {
    return true;
  }

  // MCP Streamable HTTP endpoints (SSE-capable).
  if (
    pathname === '/mcp' ||
    pathname === '/api/mcp' ||
    pathname === '/mcp/browser' ||
    pathname === '/mcp/desktop'
  ) {
    return true;
  }

  return false;
}

const NON_COMPRESSIBLE_MIME_TYPES = new Set([
  'text/event-stream',
  'application/octet-stream',
  'application/pdf',
  'font/woff',
  'font/woff2',
  'application/font-woff',
  'application/font-woff2',
  'application/zip',
  'application/gzip',
  'application/x-gzip',
  'application/x-brotli',
  'application/zstd',
]);

/**
 * Content-Type predicate passed to `@fastify/compress`'s `customTypes`.
 *
 * Explicitly excludes `text/event-stream` and already-compressed binaries
 * (raster images, PDFs, `.woff2`, archives, audio/video) while allowing text,
 * JSON, JS, CSS, HTML, SVG, XML, and WebAssembly payloads.
 */
export function isCompressibleContentType(contentType: string): boolean {
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!mime) return false;
  if (NON_COMPRESSIBLE_MIME_TYPES.has(mime)) return false;
  if (mime.startsWith('audio/') || mime.startsWith('video/')) return false;
  if (mime.startsWith('image/')) {
    return mime === 'image/svg+xml';
  }
  if (mime.startsWith('text/')) return true;
  if (mime === 'application/json' || mime.endsWith('+json')) return true;
  if (
    mime === 'application/javascript' ||
    mime === 'application/x-javascript' ||
    mime === 'application/ecmascript'
  ) {
    return true;
  }
  if (mime === 'application/xml' || mime.endsWith('+xml')) return true;
  if (mime === 'application/wasm') return true;
  if (mime === 'font/ttf' || mime === 'font/otf') return true;
  return false;
}
