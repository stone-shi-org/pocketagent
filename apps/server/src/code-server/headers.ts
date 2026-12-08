import type { IncomingHttpHeaders } from 'node:http';
import {
  HOP_BY_HOP_HEADERS,
  resolveClientIp,
  resolveClientProto,
  type BodyFraming,
} from '@pocketagent/node-kit';
import {
  CODE_SERVER_MOUNT_PATH,
  CODE_SERVER_MOUNT_PREFIX,
  type CodeServerTarget,
} from './target.js';

export { resolveClientIp, resolveClientProto };

/**
 * Headers stripped before forwarding to code-server (beyond `HOP_BY_HOP_HEADERS`).
 *
 * - `cookie` — PocketAgent's session cookie (`pocketagent_sid`) must never leave
 *   PocketAgent's boundary. Because `code-server` runs with `--auth none` and
 *   we also drop `Set-Cookie` on responses, code-server never needs or sets
 *   cookies on PocketAgent's origin.
 * - `authorization` — no PocketAgent bearer token or client Authorization
 *   header is ever forwarded to code-server.
 * - `content-length` — stripped and re-emitted explicitly from `BodyFraming`
 *   so framing is never inferred by Node's `ClientRequest`.
 * - `host` — re-emitted explicitly below.
 *
 * Unlike `apps/hub/src/proxy/headers.ts`, `origin` and the browser's `host`
 * ARE preserved: code-server runs its own Origin-vs-Host check on WebSocket
 * upgrades to block CSWSH, and PocketAgent has already enforced
 * `isOriginAllowed` before reaching the proxy.
 */
const STRIP_UPSTREAM = new Set(['cookie', 'authorization', 'content-length', 'host']);

/**
 * Headers stripped on the way back from code-server.
 *
 * code-server must never set or overwrite cookies on PocketAgent's origin
 * (including `pocketagent_sid`). Any sliding-session refresh cookie is
 * attached separately by PocketAgent itself after downstream filtering.
 */
const STRIP_DOWNSTREAM = new Set(['set-cookie']);

export interface CodeServerUpstreamHeaderOptions {
  /** Browser's `Host` header (or fallback `'localhost'`). */
  readonly host: string;
  /** Client IP observed by PocketAgent (honoring `trustProxy`). */
  readonly clientIp: string | undefined;
  /** `'https'` or `'http'` as observed by PocketAgent (honoring `trustProxy`). */
  readonly clientProto: string;
  /** Explicit HTTP body framing; omitted on WebSocket upgrades (no body). */
  readonly framing?: BodyFraming;
}

/**
 * Build the outbound header map sent to local code-server.
 *
 * Shared by both HTTP (`http.ts`) and WebSocket (`ws.ts`) paths so header
 * hygiene, cookie stripping, and forwarding headers stay identical across
 * both transports.
 */
export function codeServerUpstreamHeaders(
  incoming: IncomingHttpHeaders,
  options: CodeServerUpstreamHeaderOptions,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || STRIP_UPSTREAM.has(lower)) continue;
    // Discard client-supplied forwarding claims; PocketAgent asserts its own
    // observed client IP, scheme, and Host below.
    if (lower.startsWith('x-forwarded-')) continue;
    out[name] = value;
  }

  out.host = options.host;

  // Explicit body framing on every HTTP request prevents smuggling an unframed
  // body as a second request on a pooled keep-alive socket.
  const framing = options.framing ?? { kind: 'none' as const };
  if (framing.kind === 'length') out['content-length'] = framing.value;
  else if (framing.kind === 'chunked') out['transfer-encoding'] = 'chunked';

  if (options.clientIp !== undefined) out['x-forwarded-for'] = options.clientIp;
  out['x-forwarded-proto'] = options.clientProto;
  out['x-forwarded-host'] = options.host;
  return out;
}

const HUB_CODE_LOCATION_RE = /^\/h\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/code(?:\/|\?|$)/;

/**
 * Filter code-server's response headers before returning them to the browser.
 *
 * Drops hop-by-hop headers and `Set-Cookie`, and rewrites `Location` redirects
 * targeting code-server's root or loopback origin so they stay under `/code/`.
 */
export function codeServerDownstreamHeaders(
  incoming: IncomingHttpHeaders,
  options: { readonly target: CodeServerTarget; readonly viaHub?: boolean },
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || STRIP_DOWNSTREAM.has(lower)) continue;
    if (lower === 'location') {
      const raw = Array.isArray(value) ? (value[0] ?? '') : value;
      out[name] = rewriteCodeServerLocation(raw, options.target, {
        viaHub: options.viaHub === true,
      });
      continue;
    }
    out[name] = value;
  }
  return out;
}

/**
 * Keep redirects emitted by code-server inside `/code/` without disturbing
 * relative paths (`./...`), already-prefixed paths (`/code/...`), or genuine
 * off-site redirects (`https://...`).
 *
 * PA-238: when proxied via a bound Hub (`viaHub: true`), also preserve paths
 * already carrying a Hub `/h/<hostId>/code...` prefix (for operators running
 * code-server with `--abs-proxy-base-path /h/<hostId>/code`) so the Hub can
 * validate and forward them without double-prefixing `/code/h/...`.
 */
export function rewriteCodeServerLocation(
  location: string,
  target: CodeServerTarget,
  options: { readonly viaHub?: boolean } = {},
): string {
  // Protocol-relative (`//example.com/...`) is off-site; leave untouched.
  if (location.startsWith('//')) return location;

  // Root-relative path (`/foo` or `/?folder=...`): prefix with `/code` unless
  // code-server already emitted `/code...` (or `/h/<hostId>/code...` via Hub).
  if (location.startsWith('/')) {
    if (
      location === CODE_SERVER_MOUNT_PATH ||
      location.startsWith(CODE_SERVER_MOUNT_PREFIX) ||
      location.startsWith(`${CODE_SERVER_MOUNT_PATH}?`)
    ) {
      return location;
    }
    if (options.viaHub && HUB_CODE_LOCATION_RE.test(location)) {
      return location;
    }
    return `${CODE_SERVER_MOUNT_PATH}${location}`;
  }

  // Absolute URL targeting a loopback HTTP code-server origin: rewrite to the
  // same-origin `/code/...` path so internal loopback addresses never leak.
  if (target.kind === 'http' && /^[a-z][a-z0-9+.-]*:\/\//i.test(location)) {
    try {
      const parsed = new URL(location);
      if (parsed.origin !== target.origin) return location;
      const pathname =
        parsed.pathname === CODE_SERVER_MOUNT_PATH ||
        parsed.pathname.startsWith(CODE_SERVER_MOUNT_PREFIX) ||
        (options.viaHub && HUB_CODE_LOCATION_RE.test(parsed.pathname))
          ? parsed.pathname
          : `${CODE_SERVER_MOUNT_PATH}${parsed.pathname}`;
      return `${pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return location;
    }
  }

  return location;
}
