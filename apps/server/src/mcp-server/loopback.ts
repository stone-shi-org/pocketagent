import net from 'node:net';

/**
 * PA-277 / PA-278: strict direct-loopback guard for local-only MCP endpoints
 * (`/mcp/browser` and `/mcp/desktop`).
 *
 * Why NOT `request.ip`:
 * When `POCKETAGENT_TRUST_PROXY=true`, Fastify derives `request.ip` from the
 * client-supplied `X-Forwarded-For` header, so a remote caller could forge
 * `X-Forwarded-For: 127.0.0.1` and bypass a `request.ip` loopback check.
 * Likewise, a same-machine reverse proxy terminates remote traffic on a
 * loopback TCP socket while attaching forwarding headers.
 *
 * This helper enforces two independent conditions:
 * 1. The underlying TCP peer address (`request.socket.remoteAddress`) must be
 *    a real loopback address (`127.0.0.0/8`, `::1`, or IPv4-mapped `::ffff:127.x`).
 * 2. The request must carry NONE of the standard proxy forwarding headers
 *    (`X-Forwarded-For`, `X-Forwarded-Host`, `X-Real-IP`, `Forwarded`).
 */

export const PROXY_FORWARDING_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-real-ip',
  'forwarded',
] as const;

const PROXY_FORWARDING_HEADER_SET = new Set<string>(PROXY_FORWARDING_HEADERS);

export interface DirectLoopbackRequestLike {
  socket?: { remoteAddress?: string | undefined } | null;
  raw?: { socket?: { remoteAddress?: string | undefined } | null } | null;
  headers?: Record<string, string | string[] | undefined>;
}

const IPV4_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;

function isLoopbackIpv4(addr: string): boolean {
  const parts = addr.split('.');
  if (parts.length !== 4) return false;
  const nums: number[] = [];
  for (const part of parts) {
    if (!IPV4_OCTET_RE.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
    nums.push(n);
  }
  return nums[0] === 127;
}

/** Expand a valid IPv6 address (without IPv4 dotted suffix) into 8 16-bit groups. */
function expandIpv6Groups(addr: string): number[] | null {
  if (!net.isIPv6(addr) || addr.includes('.')) return null;
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(Number.parseInt(token, 16));
    }
    return out;
  };
  const left = parseSide(halves[0] ?? '');
  const right = halves.length === 2 ? parseSide(halves[1] ?? '') : [];
  if (!left || !right) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * True iff `address` is a genuine TCP loopback address:
 * - IPv4 `127.0.0.0/8`
 * - IPv6 `::1` (including expanded zero forms)
 * - IPv4-mapped IPv6 `::ffff:127.0.0.0/104` (dotted or hex form)
 */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (typeof address !== 'string' || address.length === 0 || address !== address.trim()) {
    return false;
  }
  const lower = address.toLowerCase();
  if (isLoopbackIpv4(lower)) return true;
  if (lower === '::1') return true;

  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice('::ffff:'.length);
    if (isLoopbackIpv4(mapped)) return true;
  }

  // Handle full/expanded IPv6 forms (e.g. `0:0:0:0:0:0:0:1`, `0:0:0:0:0:ffff:127.0.0.1`, `::ffff:7f00:1`).
  const lastColon = lower.lastIndexOf(':');
  if (lastColon !== -1 && lower.includes('.')) {
    const ipv4Tail = lower.slice(lastColon + 1);
    if (!isLoopbackIpv4(ipv4Tail)) return false;
    const prefix = lower.slice(0, lastColon);
    const groups = expandIpv6Groups(`${prefix}:0:0`);
    if (!groups) return false;
    return (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff
    );
  }

  const groups = expandIpv6Groups(lower);
  if (!groups) return false;
  const isIpv6Loopback =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1;
  if (isIpv6Loopback) return true;

  const isMappedHexLoopback =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff &&
    ((groups[6]! >> 8) & 0xff) === 127;
  return isMappedHexLoopback;
}

/** True when any reverse-proxy forwarding header is present on the request. */
export function hasProxyForwardingHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
): boolean {
  if (!headers) return false;
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && PROXY_FORWARDING_HEADER_SET.has(name.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * True iff the request arrived directly on a loopback TCP socket with no
 * reverse-proxy forwarding headers (`X-Forwarded-For`, `X-Forwarded-Host`,
 * `X-Real-IP`, `Forwarded`). Never consults `request.ip`.
 */
export function isDirectLoopbackRequest(request: DirectLoopbackRequestLike): boolean {
  const remoteAddress = request.socket?.remoteAddress ?? request.raw?.socket?.remoteAddress;
  if (!isLoopbackAddress(remoteAddress)) return false;
  if (hasProxyForwardingHeader(request.headers)) return false;
  return true;
}
