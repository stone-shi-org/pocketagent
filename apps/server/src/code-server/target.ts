import os from 'node:os';
import path from 'node:path';

/**
 * PA-228: PocketAgent's auth-gated reverse-proxy mount for code-server.
 *
 * `CODE_SERVER_MOUNT_PATH` (`/code`) and `CODE_SERVER_MOUNT_PREFIX` (`/code/`)
 * are matched explicitly by the single `onRequest` gate in `app.ts` and by the
 * raw `upgrade` dispatcher on `app.server`. Anything outside those exact
 * boundaries (`/codex`, `/codefoo`) stays on the public SPA shell.
 */
export const CODE_SERVER_MOUNT_PATH = '/code';
export const CODE_SERVER_MOUNT_PREFIX = '/code/';

/**
 * Validated local upstream target for code-server (PA-228).
 *
 * Strictly restricted to a local Unix domain socket (preferred) or an HTTP
 * loopback origin (`127.0.0.1`, `localhost`, or `[::1]`). Configured only via
 * boot-time environment (`POCKETAGENT_CODE_SERVER_SOCKET`), never editable over
 * HTTP settings or MCP, so a Hub or MCP compromise cannot repoint `/code/` at
 * an arbitrary local socket or network service.
 */
export type CodeServerTarget =
  | { readonly kind: 'unix'; readonly socketPath: string }
  | {
      readonly kind: 'http';
      readonly origin: string;
      readonly host: string;
      /** Unbracketed hostname for `http.request({ hostname })` (e.g. `127.0.0.1`, `localhost`, `::1`). */
      readonly hostname: string;
      readonly port: number;
    };

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

function expandTilde(raw: string): string {
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

function hasParentTraversal(rawPath: string): boolean {
  return rawPath.split('/').some((seg) => seg === '..');
}

/**
 * Parse and strictly validate `POCKETAGENT_CODE_SERVER_SOCKET`.
 *
 * Accepts:
 *   - Absolute Unix socket path: `/run/user/1000/code-server.sock` or `~/...`
 *   - `unix://` URL with absolute path: `unix:///run/user/1000/code-server.sock`
 *   - Loopback HTTP URL: `http://127.0.0.1:8080`, `http://localhost:8080`, `http://[::1]:8080`
 *
 * Returns `null` when unset/blank, or throws a plain `Error` (wrapped as
 * `ConfigError` by `loadConfig`) for any non-loopback host, non-`http:` scheme,
 * relative path, credentials, subpath, or control characters.
 */
export function parseCodeServerTarget(raw: string | undefined): CodeServerTarget | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error(
      'POCKETAGENT_CODE_SERVER_SOCKET contains invalid control characters.',
    );
  }

  // `unix:///abs/path.sock`
  if (/^unix:/i.test(trimmed)) {
    if (!trimmed.toLowerCase().startsWith('unix:///')) {
      throw new Error(
        `POCKETAGENT_CODE_SERVER_SOCKET must use an absolute unix socket path (unix:///path/to/socket), got ${JSON.stringify(trimmed)}.`,
      );
    }
    const rawPath = trimmed.slice('unix://'.length);
    if (rawPath.includes('?') || rawPath.includes('#') || rawPath.includes('\\')) {
      throw new Error(
        `POCKETAGENT_CODE_SERVER_SOCKET unix path must not contain query, fragment, or backslash characters: ${JSON.stringify(trimmed)}.`,
      );
    }
    return validateUnixSocketPath(rawPath);
  }

  // Bare absolute or `~/` Unix socket path
  if (trimmed.startsWith('/') || trimmed.startsWith('~/')) {
    if (trimmed.includes('\\')) {
      throw new Error(
        `POCKETAGENT_CODE_SERVER_SOCKET unix path must not contain backslashes: ${JSON.stringify(trimmed)}.`,
      );
    }
    return validateUnixSocketPath(expandTilde(trimmed));
  }

  // Loopback HTTP URL
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error(
        `POCKETAGENT_CODE_SERVER_SOCKET is not a valid loopback URL or absolute unix socket path: ${JSON.stringify(trimmed)}.`,
      );
    }
    if (url.protocol !== 'http:') {
      throw new Error(
        `POCKETAGENT_CODE_SERVER_SOCKET only permits plain http:// loopback URLs or unix sockets (got scheme ${JSON.stringify(url.protocol)}).`,
      );
    }
    if (url.username !== '' || url.password !== '') {
      throw new Error(
        'POCKETAGENT_CODE_SERVER_SOCKET must not contain URL credentials.',
      );
    }
    if (!LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase())) {
      throw new Error(
        `POCKETAGENT_CODE_SERVER_SOCKET refuses non-loopback host ${JSON.stringify(url.hostname)}. ` +
          'code-server must listen only on a unix socket or loopback (127.0.0.1, localhost, [::1]) so it is reachable solely through PocketAgent.',
      );
    }
    if (url.pathname !== '' && url.pathname !== '/') {
      throw new Error(
        `POCKETAGENT_CODE_SERVER_SOCKET must not include a URL path (got ${JSON.stringify(url.pathname)}); code-server is mounted at /code/ automatically.`,
      );
    }
    if (url.search !== '' || url.hash !== '') {
      throw new Error(
        'POCKETAGENT_CODE_SERVER_SOCKET must not include a query string or fragment.',
      );
    }
    const port = url.port === '' ? 80 : Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(
        `POCKETAGENT_CODE_SERVER_SOCKET has an invalid port: ${JSON.stringify(url.port)}.`,
      );
    }
    const unbracketed =
      url.hostname.startsWith('[') && url.hostname.endsWith(']')
        ? url.hostname.slice(1, -1)
        : url.hostname.toLowerCase();
    return {
      kind: 'http',
      origin: url.origin,
      host: url.host,
      hostname: unbracketed,
      port,
    };
  }

  throw new Error(
    `POCKETAGENT_CODE_SERVER_SOCKET must be an absolute unix socket path (e.g. /run/user/1000/code-server.sock) ` +
      `or a loopback HTTP URL (http://127.0.0.1:8080, http://localhost:8080, http://[::1]:8080), got ${JSON.stringify(trimmed)}.`,
  );
}

function validateUnixSocketPath(socketPath: string): CodeServerTarget {
  if (!path.isAbsolute(socketPath)) {
    throw new Error(
      `POCKETAGENT_CODE_SERVER_SOCKET unix path must be absolute, got ${JSON.stringify(socketPath)}.`,
    );
  }
  if (hasParentTraversal(socketPath)) {
    throw new Error(
      `POCKETAGENT_CODE_SERVER_SOCKET unix path must not contain ".." segments: ${JSON.stringify(socketPath)}.`,
    );
  }
  const normalized = path.posix.normalize(socketPath);
  if (normalized === '/' || normalized.endsWith('/')) {
    throw new Error(
      `POCKETAGENT_CODE_SERVER_SOCKET must name a socket file, not a directory: ${JSON.stringify(socketPath)}.`,
    );
  }
  return { kind: 'unix', socketPath: normalized };
}

function matchesCodeBoundary(pathname: string): boolean {
  return pathname === CODE_SERVER_MOUNT_PATH || pathname.startsWith(CODE_SERVER_MOUNT_PREFIX);
}

/**
 * True when `rawUrl` targets PocketAgent's `/code` / `/code/*` proxy surface.
 *
 * Checks both the raw pathname and a single percent-decoded layer so an
 * encoded prefix such as `/%63ode/` still enters the authentication gate
 * rather than bypassing `onRequest` and reaching Fastify's router. Sibling
 * SPA routes (`/codex`, `/codefoo`, `/code-server`) return `false`.
 */
export function isCodeServerPath(rawUrl: string): boolean {
  const queryAt = rawUrl.indexOf('?');
  const pathname = queryAt === -1 ? rawUrl : rawUrl.slice(0, queryAt);
  if (matchesCodeBoundary(pathname)) return true;
  try {
    const decoded = decodeURIComponent(pathname);
    if (matchesCodeBoundary(decoded)) return true;
  } catch {
    // Malformed percent-encoding cannot decode into `/code`; leave it for
    // normal routing (which will never match `/code/*`).
  }
  return false;
}

function hasDotSegment(pathname: string): boolean {
  return pathname.split('/').some((seg) => seg === '.' || seg === '..');
}

/**
 * Strip the `/code` mount prefix before forwarding to code-server (which runs
 * with `--abs-proxy-base-path /code`).
 *
 * Returns `null` if the raw pathname is not literally `/code` or `/code/...`,
 * contains malformed percent-encoding, backslashes, or dot segments (`.` / `..`).
 * The query string (`?folder=%2F...`) is preserved verbatim without lossy
 * decoding/re-encoding.
 */
export function stripCodeServerPrefix(rawUrl: string): string | null {
  const queryAt = rawUrl.indexOf('?');
  const pathname = queryAt === -1 ? rawUrl : rawUrl.slice(0, queryAt);
  const query = queryAt === -1 ? '' : rawUrl.slice(queryAt);

  if (pathname !== CODE_SERVER_MOUNT_PATH && !pathname.startsWith(CODE_SERVER_MOUNT_PREFIX)) {
    return null;
  }
  if (pathname.includes('\\') || hasDotSegment(pathname)) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\\') || hasDotSegment(decoded)) {
    return null;
  }
  if (decoded.split('/').length !== pathname.split('/').length) {
    // Reject encoded path separators (`%2F`) in the pathname so the raw and
    // decoded segment boundaries can never disagree.
    return null;
  }

  const remainder = pathname === CODE_SERVER_MOUNT_PATH ? '/' : pathname.slice(CODE_SERVER_MOUNT_PATH.length);
  return `${remainder}${query}`;
}
