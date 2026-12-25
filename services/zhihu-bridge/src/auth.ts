import crypto from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

export const ADMIN_SESSION_COOKIE_NAME = 'zhihu_bridge_admin_sid';

/**
 * Constant-time token comparison over fixed-length SHA-256 digests so timing
 * never leaks token length or prefix matches.
 */
export function safeTokenEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) return null;
  const match = authorizationHeader.match(/^\s*Bearer\s+(\S+)\s*$/i);
  return match?.[1] ?? null;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function buildAdminSessionCookie(
  token: string,
  opts: { secure: boolean; maxAgeSeconds: number },
): string {
  const parts = [
    `${ADMIN_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/auth',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(opts.maxAgeSeconds))}`,
  ];
  if (opts.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function buildClearAdminSessionCookie(secure: boolean): string {
  const parts = [
    `${ADMIN_SESSION_COOKIE_NAME}=`,
    'Path=/auth',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

/**
 * Resolves the origin strictly from the incoming HTTP request (ignoring
 * `ZHIHU_BRIDGE_PUBLIC_URL`). Used for machine feed pagination (`feed_url` and
 * `next_url`) so container-to-container callers like PocketAgent
 * (`http://zhihu-bridge:8090`) always receive same-origin pagination URLs and
 * never drop their Bearer token across origins even when `ZHIHU_BRIDGE_PUBLIC_URL`
 * is set for human `/auth` access behind a reverse proxy.
 */
export function resolveFeedRequestOrigin(
  headers: IncomingHttpHeaders,
  opts: { trustProxy: boolean; defaultPort: number },
): string {
  let proto = 'http';
  if (opts.trustProxy) {
    const xfProto = firstHeaderValue(headers['x-forwarded-proto'])?.split(',')[0]?.trim().toLowerCase();
    if (xfProto === 'http' || xfProto === 'https') {
      proto = xfProto;
    }
  }
  let host = '';
  if (opts.trustProxy) {
    const xfHost = firstHeaderValue(headers['x-forwarded-host'])?.split(',')[0]?.trim();
    if (xfHost && !/[\s/@\\]/.test(xfHost)) {
      host = xfHost;
    }
  }
  if (!host) {
    const rawHost = firstHeaderValue(headers.host)?.trim();
    if (rawHost && !/[\s/@\\]/.test(rawHost)) {
      host = rawHost;
    }
  }
  if (!host) {
    host = `127.0.0.1:${opts.defaultPort}`;
  }
  return `${proto}://${host}`;
}

/**
 * Resolves the human-facing `/auth` origin (honoring `ZHIHU_BRIDGE_PUBLIC_URL`
 * when configured for reverse-proxy deployments).
 */
export function resolveRequestOrigin(
  headers: IncomingHttpHeaders,
  opts: { trustProxy: boolean; defaultPort: number; configuredPublicUrl: string | null },
): string {
  if (opts.configuredPublicUrl) {
    return opts.configuredPublicUrl;
  }
  return resolveFeedRequestOrigin(headers, opts);
}

export function resolveClientIp(
  headers: IncomingHttpHeaders,
  remoteAddress: string | undefined,
  trustProxy: boolean,
): string {
  if (trustProxy) {
    const xff = firstHeaderValue(headers['x-forwarded-for']);
    const first = xff?.split(',')[0]?.trim();
    if (first) return first;
  }
  return remoteAddress || 'unknown';
}

export function isAllowedAdminOrigin(
  headers: IncomingHttpHeaders,
  expectedOrigin: string,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  const originHeader = firstHeaderValue(headers.origin)?.trim();
  const refererHeader = firstHeaderValue(headers.referer)?.trim();
  const candidate = originHeader || refererHeader;
  if (!candidate) {
    // Same-origin non-browser or header-stripped client: require explicit Origin/Referer on cookie CSRF checks
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return false;
  }
  if (parsed.origin === expectedOrigin) return true;
  return allowedOrigins.has(parsed.origin);
}
