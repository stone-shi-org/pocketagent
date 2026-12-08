import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';

/**
 * Headers that describe *this* connection rather than the message, and so must
 * never be relayed onto the next one (RFC 9110 §7.6.1).
 *
 * Shared between `apps/hub` (backend proxy) and `apps/server` (PA-228
 * code-server proxy) so both proxies enforce identical hop-by-hop hygiene.
 */
export const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/**
 * How an outbound proxied HTTP request's body will be delimited.
 *
 * This exists because getting it wrong is a request-smuggling hole, and the
 * obvious implementation has one. Stripping the client's `content-length` and
 * `transfer-encoding` (both are per-hop, so stripping is right) and then
 * piping the body leaves the framing to Node — and Node's `ClientRequest`
 * sets chunked encoding by default only for methods it expects to have a
 * body. For `GET`, `HEAD`, `DELETE`, `OPTIONS` and `TRACE` it does not, so the
 * request goes out with **no framing at all**: the body bytes are simply
 * appended after the blank line, on a `Connection: keep-alive` socket from
 * Node's pooled global agent. The upstream then reads them as the start of the
 * *next* request on that connection.
 *
 * So the framing is decided here and stated explicitly on every proxied
 * request, rather than inferred. `request.raw` is already de-chunked by Node's
 * server, so a `content-length` the client sent describes exactly the bytes
 * about to be piped and can be forwarded verbatim; a chunked request has no
 * known length and is re-chunked; and a request with neither header has no
 * body at all, so nothing is piped.
 */
export type BodyFraming =
  | { readonly kind: 'none' }
  | { readonly kind: 'length'; readonly value: string }
  | { readonly kind: 'chunked' };

export function bodyFramingFor(incoming: IncomingHttpHeaders): BodyFraming {
  const transferEncoding = incoming['transfer-encoding'];
  const encoding = Array.isArray(transferEncoding)
    ? transferEncoding.join(',')
    : (transferEncoding ?? '');
  // Chunked wins: per RFC 9112 a message with both is to be treated as
  // chunked, and Node's own server rejects the combination before we see it.
  if (/(^|,)\s*chunked\s*($|,)/i.test(encoding)) return { kind: 'chunked' };

  const contentLength = incoming['content-length'];
  const length = Array.isArray(contentLength) ? contentLength[0] : contentLength;
  // Anything but a plain non-negative integer is refused rather than
  // forwarded or guessed at — Node's server has already validated it, so a
  // surprise here means an assumption broke.
  if (length !== undefined && /^\d+$/.test(length.trim())) {
    return { kind: 'length', value: length.trim() };
  }
  return { kind: 'none' };
}

function firstForwardedValue(header: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return undefined;
  const first = raw.split(',')[0]?.trim();
  return first ? first : undefined;
}

/**
 * Determine client protocol (`'http'` or `'https'`) for raw Node requests /
 * upgrades (where Fastify's `request.protocol` is unavailable or `trustProxy`
 * is decided per-request, e.g. for an authenticated Hub hop).
 */
export function resolveClientProto(request: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = firstForwardedValue(request.headers['x-forwarded-proto'])?.toLowerCase();
    if (forwarded === 'https' || forwarded === 'http') return forwarded;
  }
  const encrypted = (request.socket as { encrypted?: boolean } | undefined)?.encrypted === true;
  return encrypted ? 'https' : 'http';
}

/**
 * Determine client IP for raw Node requests / upgrades, honoring `trustProxy`
 * identically to Fastify.
 */
export function resolveClientIp(request: IncomingMessage, trustProxy: boolean): string | undefined {
  if (trustProxy) {
    const forwarded = firstForwardedValue(request.headers['x-forwarded-for']);
    if (forwarded) return forwarded;
  }
  return request.socket?.remoteAddress;
}

/**
 * PA-228 / PA-238: distinguish a top-level browser navigation (which redirects
 * `302` to `/` so the operator sees PocketAgent's login screen) from
 * subresource, XHR/fetch, WebSocket, or bearer-API requests (which must get
 * `401`).
 *
 * Uses `Sec-Fetch-Mode` / `Sec-Fetch-Dest` when present (modern browsers on
 * HTTPS and loopback), and falls back to `Accept: text/html` when Fetch
 * Metadata headers are omitted (e.g. plain HTTP over a LAN IP). Any request
 * presenting an `Authorization` header is never treated as a top-level browser
 * navigation so bearer clients always receive `401`.
 */
export function isTopLevelNavigation(request: {
  readonly method?: string;
  readonly headers: IncomingHttpHeaders;
}): boolean {
  if (request.method !== 'GET') return false;
  if (request.headers.upgrade?.toLowerCase() === 'websocket') return false;
  if (request.headers.authorization !== undefined) return false;
  const fetchMode = request.headers['sec-fetch-mode'];
  if (typeof fetchMode === 'string') {
    const fetchDest = request.headers['sec-fetch-dest'];
    return fetchMode === 'navigate' && (fetchDest === undefined || fetchDest === 'document');
  }
  const accept = request.headers.accept ?? '';
  return accept.includes('text/html');
}

/**
 * Extract a stable error code (e.g. `ENOENT`, `ECONNREFUSED`, `ECONNRESET`)
 * rather than `err.message`, which on Unix domain sockets embeds the local
 * socket filesystem path and on HTTP errors can carry upstream URLs.
 */
export function errorCodeOf(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  if (typeof code === 'string' && code.length > 0) return code;
  if (err instanceof Error && err.name) return err.name;
  return 'UNKNOWN';
}
