import type { IncomingHttpHeaders } from 'node:http';
import {
  HOP_BY_HOP_HEADERS,
  bodyFramingFor,
  type BodyFraming,
} from '@pocketagent/node-kit';

export { bodyFramingFor, type BodyFraming };

const HOP_BY_HOP = HOP_BY_HOP_HEADERS;

/**
 * Headers the Hub strips on the way *up*, beyond the hop-by-hop set.
 *
 * `cookie` — the Hub's session cookie means nothing to a backend and must not
 * travel; a credential should only ever go where it can be used.
 *
 * `origin` — the one that is counter-intuitive and the likeliest way to get
 * this whole feature subtly wrong. The backend's `isOriginAllowed` falls back
 * to comparing the Origin's host against the `Host` the request was routed to,
 * which for a proxied request is the *backend's*. Forwarding the browser's
 * Origin therefore 403s every non-GET while every read keeps working — a
 * failure that presents as a permissions bug, not a proxy bug. Stripping it
 * puts the request in the "no Origin, i.e. not a browser" branch the backend
 * already documents as the Hub's case. The CSRF check does not disappear; it
 * moves to the Hub, which is where the ambient cookie actually is.
 *
 * `authorization` — replaced wholesale with the host's credential, so a client
 * can never smuggle its own bearer through.
 */
const STRIP_UPSTREAM = new Set(['cookie', 'origin', 'authorization', 'host', 'content-length']);

/** Headers the Hub strips on the way *down*. */
const STRIP_DOWNSTREAM = new Set([
  // A backend has no business setting a cookie on the Hub's origin, and with
  // `/api/auth/*` denied it has no reason to try. Stripping is belt and
  // braces: a stray Set-Cookie reaching the browser could overwrite the Hub's
  // own session cookie.
  'set-cookie',
]);

export interface UpstreamHeaderOptions {
  /** Authority to present to the backend, e.g. `dev01.tail:8787`. */
  readonly host: string;
  /** The `pah_` credential for this host, decrypted. */
  readonly credential: string;
  /** The browser's address as the Hub itself observed it. */
  readonly clientIp: string | undefined;
  /** `https` when the browser reached the Hub over TLS. */
  readonly clientProto: string;
  /**
   * How to delimit the body upstream. Omitted by the WebSocket path, which
   * has no body — an upgrade request with one is not something to relay.
   */
  readonly framing?: BodyFraming;
}

/**
 * Build the header set to send upstream.
 *
 * Returns a flat record because both callers need one: `http.request` takes it
 * directly, and the WebSocket upgrade serialises it into a raw request head.
 * One function so the two transports cannot end up with different hygiene —
 * which is the whole reason the upgrade path does not hand-roll its own.
 */
export function upstreamHeaders(
  incoming: IncomingHttpHeaders,
  options: UpstreamHeaderOptions,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || STRIP_UPSTREAM.has(lower)) continue;
    // Never relay a forwarding claim the client made about itself. The Hub is
    // the first hop that actually observed the peer, so it is the only one
    // entitled to assert this; anything the client sent is a claim.
    if (lower.startsWith('x-forwarded-')) continue;
    out[name] = value;
  }
  out.host = options.host;
  out.authorization = `Bearer ${options.credential}`;
  // Explicit, always. See `BodyFraming` for what happens when this is left to
  // Node to infer.
  const framing = options.framing ?? { kind: 'none' as const };
  if (framing.kind === 'length') out['content-length'] = framing.value;
  else if (framing.kind === 'chunked') out['transfer-encoding'] = 'chunked';
  if (options.clientIp !== undefined) out['x-forwarded-for'] = options.clientIp;
  out['x-forwarded-proto'] = options.clientProto;
  return out;
}

/**
 * Filter a backend's response headers before they reach the browser.
 *
 * `basePath` is the prefix this host is mounted under (`/h/<id>`, or `''` for
 * the default host at the bare root), used to rewrite `Location`. A backend
 * that redirects has no idea it is behind a gateway, so an absolute
 * `Location` names its *own* origin — which on the Hub's origin is both an
 * open redirect and a disclosure of the internal address. Rewriting it to the
 * equivalent path under this host is what a redirect through a proxy is
 * supposed to mean; a `Location` pointing anywhere else is left alone, since
 * it is a genuine off-site redirect and not ours to rewrite.
 */
export function downstreamHeaders(
  incoming: IncomingHttpHeaders,
  options: { readonly baseUrl: string; readonly basePath: string; readonly codeServer?: boolean },
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || STRIP_DOWNSTREAM.has(lower)) continue;
    if (lower === 'location') {
      const raw = Array.isArray(value) ? (value[0] ?? '') : value;
      out[name] = options.codeServer
        ? rewriteCodeServerProxyLocation(raw, options)
        : rewriteLocation(raw, options);
      continue;
    }
    out[name] = value;
  }
  return out;
}

function rewriteLocation(
  location: string,
  options: { readonly baseUrl: string; readonly basePath: string },
): string {
  // A relative redirect is already relative to the path the browser asked
  // for, which is the prefixed one, so it needs no help.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(location)) return location;
  try {
    const target = new URL(location);
    const backend = new URL(options.baseUrl);
    if (target.origin !== backend.origin) return location;
    return `${options.basePath}${target.pathname}${target.search}${target.hash}`;
  } catch {
    return location;
  }
}

/**
 * PA-238: keep redirects emitted by a backend's `/code/*` proxy (or by
 * code-server behind it) inside `/h/<hostId>/code/` without disturbing relative
 * paths (`./...`), already-prefixed `/h/<hostId>/code...` paths, protocol-
 * relative URLs (`//...`), or genuine off-site redirects (`https://...`).
 */
export function rewriteCodeServerProxyLocation(
  location: string,
  options: { readonly baseUrl: string; readonly basePath: string },
): string {
  // Protocol-relative (`//example.com/...`) is off-site; leave untouched.
  if (location.startsWith('//')) return location;

  const codeMount = `${options.basePath}/code`;

  if (location.startsWith('/')) {
    if (
      location === codeMount ||
      location.startsWith(`${codeMount}/`) ||
      location.startsWith(`${codeMount}?`)
    ) {
      return location;
    }
    if (
      location === '/code' ||
      location.startsWith('/code/') ||
      location.startsWith('/code?')
    ) {
      return `${options.basePath}${location}`;
    }
    return `${codeMount}${location}`;
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(location)) {
    try {
      const target = new URL(location);
      const backend = new URL(options.baseUrl);
      // Match by host for http(s) rather than strict origin: when the Hub sits
      // behind HTTPS and reaches the backend over HTTP, code-server may observe
      // `X-Forwarded-Proto: https` and emit `https://<backend-host>/...`.
      if (
        (target.protocol !== 'http:' && target.protocol !== 'https:') ||
        target.host !== backend.host
      ) {
        return location;
      }
      if (
        target.pathname === codeMount ||
        target.pathname.startsWith(`${codeMount}/`)
      ) {
        return `${target.pathname}${target.search}${target.hash}`;
      }
      if (target.pathname === '/code' || target.pathname.startsWith('/code/')) {
        return `${options.basePath}${target.pathname}${target.search}${target.hash}`;
      }
      return `${codeMount}${target.pathname}${target.search}${target.hash}`;
    } catch {
      return location;
    }
  }

  return location;
}
