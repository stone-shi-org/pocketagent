import type { IncomingHttpHeaders } from 'node:http';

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
