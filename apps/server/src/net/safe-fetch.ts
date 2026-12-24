import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Transform } from 'node:stream';
import zlib from 'node:zlib';

/**
 * PA-330 (Notes Knowledge Studio, Phase 4): Shared SSRF-safe HTTP client.
 *
 * Reused by the URL & arXiv clipper (`notes/clipper.ts`) and Phase 5 Feed Scout.
 *
 * Security invariants:
 * - Allows `http:` and `https:` schemes only.
 * - Resolves DNS (`dns.lookup(..., { all: true, verbatim: true })`) before
 *   connecting and rejects the request if ANY resolved IPv4 or IPv6 address is
 *   private, loopback, CGNAT, link-local, ULA, IPv4-mapped IPv6, unspecified,
 *   multicast, documentation, tunneling, or otherwise non-global.
 * - Pins the validated IP address on the socket (`lookup` override + `agent: false`
 *   + `autoSelectFamily: false`) while preserving TLS SNI (`servername`) and
 *   `Host` header for the original hostname, preventing DNS rebinding.
 * - Follows redirects manually (default max 5 hops), re-validating scheme, DNS,
 *   and every resolved IP on every hop.
 * - Enforces a total connect+read deadline (default 15 s) and streaming byte
 *   caps on BOTH wire bytes and decompressed bytes (stopping zip bombs) before
 *   buffering.
 */

export const DEFAULT_SAFE_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_SAFE_FETCH_MAX_REDIRECTS = 5;
export const DEFAULT_SAFE_FETCH_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB HTML/XML/text
export const SAFE_FETCH_PDF_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB PDF
export const DEFAULT_SAFE_FETCH_USER_AGENT = 'PocketAgent/1.0 (+https://github.com/pocketagent)';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;

export type SafeFetchErrorCode =
  | 'invalid_url'
  | 'blocked_scheme'
  | 'dns_failed'
  | 'blocked_ip'
  | 'too_many_redirects'
  | 'invalid_redirect'
  | 'response_too_large'
  | 'timeout'
  | 'aborted'
  | 'network_error';

export class SafeFetchError extends Error {
  override readonly name = 'SafeFetchError';
  constructor(
    readonly code: SafeFetchErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface DnsLookupRecord {
  address: string;
  family: number;
}

export type SafeFetchDnsLookup = (
  hostname: string,
  options: { all: true; verbatim?: boolean },
) => Promise<DnsLookupRecord[]>;

export interface SafeFetchRequestContext {
  url: URL;
  pinned: { address: string; family: 4 | 6 };
  method: 'GET' | 'HEAD';
  headers: Record<string, string>;
  timeoutMs: number;
}

/**
 * Low-level request factory seam for deterministic unit tests (allows tests to
 * route a validated public-IP request to an ephemeral local test server without
 * weakening or bypassing any SSRF check).
 */
export type SafeFetchRequestFactory = (
  ctx: SafeFetchRequestContext,
  onResponse: (res: http.IncomingMessage) => void,
) => http.ClientRequest;

export interface SafeFetchOptions {
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  /** Total deadline in ms covering DNS, redirects, connect, and body read (default 15_000). */
  timeoutMs?: number;
  /** Maximum redirect hops to follow manually (default 5). */
  maxRedirects?: number;
  /** Streaming response size cap in bytes (default 2 MiB). */
  maxBytes?: number;
  /** Optional dynamic size cap selector based on normalized response `Content-Type`. */
  maxBytesForContentType?: (contentType: string) => number;
  /**
   * PA-340: Optional operator-configured exact `scheme://host[:port]` origin
   * allowlist (e.g. `http://zhihu-bridge:8090`). When — and ONLY when — the
   * current hop's exact `url.origin` is present in this set, private/loopback
   * IP blocking is relaxed for that hop while keeping DNS pinning, scheme
   * validation, link-local metadata blocking, redirect re-validation on every
   * hop, timeout, and byte caps intact.
   */
  trustedOrigins?: ReadonlySet<string>;
  signal?: AbortSignal;
  dnsLookup?: SafeFetchDnsLookup;
  requestFactory?: SafeFetchRequestFactory;
}

export interface SafeFetchResponse {
  url: string;
  finalUrl: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  contentType: string;
  body: Buffer;
  pinnedAddress: string;
}

export type IpValidationResult =
  | { ok: true; family: 4 | 6; address: string }
  | { ok: false; reason: string };

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function classifyIpv4(octets: [number, number, number, number], raw: string): IpValidationResult {
  const [a, b, c] = octets;
  if (a === 0) return { ok: false, reason: 'unspecified IPv4 address (0.0.0.0/8)' };
  if (a === 10) return { ok: false, reason: 'RFC1918 private IPv4 address (10.0.0.0/8)' };
  if (a === 100 && b >= 64 && b <= 127) {
    return { ok: false, reason: 'CGNAT shared IPv4 address (100.64.0.0/10)' };
  }
  if (a === 127) return { ok: false, reason: 'loopback IPv4 address (127.0.0.0/8)' };
  if (a === 169 && b === 254) {
    return { ok: false, reason: 'link-local / metadata IPv4 address (169.254.0.0/16)' };
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return { ok: false, reason: 'RFC1918 private IPv4 address (172.16.0.0/12)' };
  }
  if (a === 192 && b === 0 && c === 0) {
    return { ok: false, reason: 'IETF protocol assignment IPv4 address (192.0.0.0/24)' };
  }
  if (a === 192 && b === 0 && c === 2) {
    return { ok: false, reason: 'documentation IPv4 address (192.0.2.0/24)' };
  }
  if (a === 192 && b === 88 && c === 99) {
    return { ok: false, reason: '6to4 relay anycast IPv4 address (192.88.99.0/24)' };
  }
  if (a === 192 && b === 168) {
    return { ok: false, reason: 'RFC1918 private IPv4 address (192.168.0.0/16)' };
  }
  if (a === 198 && (b === 18 || b === 19)) {
    return { ok: false, reason: 'benchmarking IPv4 address (198.18.0.0/15)' };
  }
  if (a === 198 && b === 51 && c === 100) {
    return { ok: false, reason: 'documentation IPv4 address (198.51.100.0/24)' };
  }
  if (a === 203 && b === 0 && c === 113) {
    return { ok: false, reason: 'documentation IPv4 address (203.0.113.0/24)' };
  }
  if (a >= 224 && a <= 239) {
    return { ok: false, reason: 'multicast IPv4 address (224.0.0.0/4)' };
  }
  if (a >= 240) {
    return { ok: false, reason: 'reserved/broadcast IPv4 address (240.0.0.0/4)' };
  }
  return { ok: true, family: 4, address: raw };
}

function parseIpv6Groups(ip: string): number[] | null {
  if (ip.includes('%')) return null;
  let working = ip.toLowerCase();

  // Convert trailing embedded IPv4 dotted-quad (e.g. `::ffff:169.254.169.254`)
  // into two 16-bit hex groups before expanding `::`.
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4Part = working.slice(lastColon + 1);
    const octets = parseIpv4Octets(v4Part);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseHalf = (half: string): number[] | null => {
    if (!half) return [];
    const segs = half.split(':');
    const out: number[] = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      out.push(parseInt(seg, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseHalf(doubleColonParts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseHalf(doubleColonParts[0]!);
  const right = parseHalf(doubleColonParts[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function classifyIpv6(groups: number[], raw: string): IpValidationResult {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const prefixZero6 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  if (prefixZero6 && g6 === 0 && g7 === 0) {
    return { ok: false, reason: 'unspecified IPv6 address (::/128)' };
  }
  if (prefixZero6 && g6 === 0 && g7 === 1) {
    return { ok: false, reason: 'loopback IPv6 address (::1/128)' };
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return { ok: false, reason: 'IPv4-mapped IPv6 address (::ffff:0:0/96)' };
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return { ok: false, reason: 'IPv4-translated IPv6 address (::ffff:0:0:0/96)' };
  }
  if (prefixZero6) {
    return { ok: false, reason: 'IPv4-compatible IPv6 address (::/96)' };
  }
  if (g0 === 0x0064 && g1 === 0xff9b) {
    return { ok: false, reason: 'NAT64 IPv6 address (64:ff9b::/96)' };
  }
  if ((g0 & 0xfe00) === 0xfc00) {
    return { ok: false, reason: 'unique local IPv6 address (fc00::/7)' };
  }
  if ((g0 & 0xffc0) === 0xfe80) {
    return { ok: false, reason: 'link-local IPv6 address (fe80::/10)' };
  }
  if ((g0 & 0xffc0) === 0xfec0) {
    return { ok: false, reason: 'deprecated site-local IPv6 address (fec0::/10)' };
  }
  if ((g0 & 0xff00) === 0xff00) {
    return { ok: false, reason: 'multicast IPv6 address (ff00::/8)' };
  }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return { ok: false, reason: 'discard-only IPv6 address (100::/64)' };
  }
  if (g0 === 0x2001 && g1 === 0x0db8) {
    return { ok: false, reason: 'documentation IPv6 address (2001:db8::/32)' };
  }
  if (g0 === 0x2001 && g1 === 0x0000) {
    return { ok: false, reason: 'Teredo tunneling IPv6 address (2001::/32)' };
  }
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) {
    return { ok: false, reason: 'ORCHID IPv6 address (2001:10::/28)' };
  }
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) {
    return { ok: false, reason: 'ORCHIDv2 IPv6 address (2001:20::/28)' };
  }
  if (g0 === 0x2002) {
    return { ok: false, reason: '6to4 tunneling IPv6 address (2002::/16)' };
  }
  // Only 2000::/3 is globally routable unicast IPv6; reject every other block.
  if ((g0 & 0xe000) !== 0x2000) {
    return { ok: false, reason: 'non-global/reserved IPv6 address' };
  }
  return { ok: true, family: 6, address: raw };
}

/**
 * Validates that an IP string is a globally routable public IPv4 or IPv6 address.
 * Refuses private, loopback, CGNAT, link-local, ULA, IPv4-mapped IPv6,
 * unspecified, multicast, documentation, tunneling, and reserved ranges.
 */
export function validatePublicIp(rawIp: string): IpValidationResult {
  const trimmed = rawIp.trim();
  if (!trimmed || trimmed.includes('%')) {
    return { ok: false, reason: 'invalid or zone-scoped IP address' };
  }
  const unwrapped =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;

  const ipVersion = net.isIP(unwrapped);
  if (ipVersion === 4) {
    const octets = parseIpv4Octets(unwrapped);
    if (!octets) return { ok: false, reason: 'malformed IPv4 address' };
    return classifyIpv4(octets, unwrapped);
  }
  if (ipVersion === 6) {
    const groups = parseIpv6Groups(unwrapped);
    if (!groups) return { ok: false, reason: 'malformed IPv6 address' };
    return classifyIpv6(groups, unwrapped);
  }
  return { ok: false, reason: 'not a valid IP address' };
}

function classifyIpv4ForTrustedOrigin(
  octets: [number, number, number, number],
  raw: string,
): IpValidationResult {
  const [a, b] = octets;
  if (a === 0) return { ok: false, reason: 'unspecified IPv4 address (0.0.0.0/8)' };
  if (a === 169 && b === 254) {
    return { ok: false, reason: 'link-local / metadata IPv4 address (169.254.0.0/16)' };
  }
  if (a >= 224 && a <= 239) {
    return { ok: false, reason: 'multicast IPv4 address (224.0.0.0/4)' };
  }
  if (a >= 240) {
    return { ok: false, reason: 'reserved/broadcast IPv4 address (240.0.0.0/4)' };
  }
  return { ok: true, family: 4, address: raw };
}

function classifyIpv6ForTrustedOrigin(groups: number[], raw: string): IpValidationResult {
  const [g0, , , , g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const prefixZero6 =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    g4 === 0 &&
    g5 === 0;
  if (prefixZero6 && g6 === 0 && g7 === 0) {
    return { ok: false, reason: 'unspecified IPv6 address (::/128)' };
  }
  if (prefixZero6 && g6 === 0 && g7 === 1) {
    return { ok: true, family: 6, address: raw };
  }
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    g4 === 0 &&
    g5 === 0xffff
  ) {
    const mappedOctets: [number, number, number, number] = [
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    ];
    const v4Check = classifyIpv4ForTrustedOrigin(mappedOctets, raw);
    return v4Check.ok ? { ok: true, family: 6, address: raw } : v4Check;
  }
  if ((g0 & 0xfe00) === 0xfc00) {
    return { ok: true, family: 6, address: raw };
  }
  if ((g0 & 0xffc0) === 0xfe80) {
    return { ok: false, reason: 'link-local IPv6 address (fe80::/10)' };
  }
  if ((g0 & 0xffc0) === 0xfec0) {
    return { ok: false, reason: 'deprecated site-local IPv6 address (fec0::/10)' };
  }
  if ((g0 & 0xff00) === 0xff00) {
    return { ok: false, reason: 'multicast IPv6 address (ff00::/8)' };
  }
  if ((g0 & 0xe000) === 0x2000) {
    return classifyIpv6(groups, raw);
  }
  return { ok: false, reason: 'non-global/reserved IPv6 address' };
}

/**
 * Validates an IP resolved for an explicitly trusted feed origin: permits
 * loopback (`127/8`, `::1`), RFC1918 private, CGNAT (`100.64/10`), ULA
 * (`fc00::/7`), and public IPs, while still blocking unspecified, link-local /
 * cloud metadata (`169.254/16`, `fe80::/10`), multicast, broadcast, and
 * zone-scoped addresses.
 */
function validateTrustedOriginIp(rawIp: string): IpValidationResult {
  const trimmed = rawIp.trim();
  if (!trimmed || trimmed.includes('%')) {
    return { ok: false, reason: 'invalid or zone-scoped IP address' };
  }
  const unwrapped =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;

  const ipVersion = net.isIP(unwrapped);
  if (ipVersion === 4) {
    const octets = parseIpv4Octets(unwrapped);
    if (!octets) return { ok: false, reason: 'malformed IPv4 address' };
    return classifyIpv4ForTrustedOrigin(octets, unwrapped);
  }
  if (ipVersion === 6) {
    const groups = parseIpv6Groups(unwrapped);
    if (!groups) return { ok: false, reason: 'malformed IPv6 address' };
    return classifyIpv6ForTrustedOrigin(groups, unwrapped);
  }
  return { ok: false, reason: 'not a valid IP address' };
}

/**
 * PA-340: Validates and canonicalizes a single exact `scheme://host[:port]`
 * origin for `POCKETAGENT_TRUSTED_FEED_ORIGINS`.
 *
 * Rejects wildcards (`*`), paths (including trailing `/`), query strings,
 * fragments, embedded credentials, non-`http(s)` schemes, empty ports, and
 * zone-scoped IPv6 literals.
 */
export function normalizeTrustedOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed) || /\s/.test(trimmed)) {
    throw new Error(`Invalid trusted feed origin ${JSON.stringify(raw)}: must be a non-empty origin without whitespace.`);
  }
  if (trimmed.includes('*')) {
    throw new Error(`Invalid trusted feed origin ${JSON.stringify(raw)}: wildcards are not allowed.`);
  }
  const lower = trimmed.toLowerCase();
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
    throw new Error(
      `Invalid trusted feed origin ${JSON.stringify(raw)}: only http:// and https:// origins are allowed.`,
    );
  }
  const schemeLen = lower.startsWith('https://') ? 8 : 7;
  const authority = trimmed.slice(schemeLen);
  if (!authority) {
    throw new Error(`Invalid trusted feed origin ${JSON.stringify(raw)}: missing hostname.`);
  }
  if (authority.includes('@')) {
    throw new Error(
      `Invalid trusted feed origin ${JSON.stringify(raw)}: embedded credentials are not allowed.`,
    );
  }
  if (authority.includes('/') || authority.includes('?') || authority.includes('#')) {
    throw new Error(
      `Invalid trusted feed origin ${JSON.stringify(raw)}: paths, query strings, and fragments are not allowed (specify exact scheme://host[:port] only).`,
    );
  }
  if (authority.includes('%')) {
    throw new Error(
      `Invalid trusted feed origin ${JSON.stringify(raw)}: percent-encoded or zone-scoped hosts are not allowed.`,
    );
  }
  if (authority.endsWith(':')) {
    throw new Error(`Invalid trusted feed origin ${JSON.stringify(raw)}: empty port is not allowed.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid trusted feed origin ${JSON.stringify(raw)}: malformed URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid trusted feed origin ${JSON.stringify(raw)}: only http:// and https:// origins are allowed.`,
    );
  }
  if (!parsed.hostname || parsed.origin === 'null') {
    throw new Error(`Invalid trusted feed origin ${JSON.stringify(raw)}: missing valid hostname.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      `Invalid trusted feed origin ${JSON.stringify(raw)}: embedded credentials are not allowed.`,
    );
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error(
      `Invalid trusted feed origin ${JSON.stringify(raw)}: paths, query strings, and fragments are not allowed.`,
    );
  }
  return parsed.origin;
}

/**
 * PA-340: Parses a comma-separated `POCKETAGENT_TRUSTED_FEED_ORIGINS` value
 * into a deduplicated array of canonical `scheme://host[:port]` origins.
 * Throws on any invalid entry so misconfigurations fail fast at boot.
 */
export function parseTrustedFeedOrigins(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const normalized = normalizeTrustedOrigin(trimmed);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function isBlockedIp(rawIp: string): boolean {
  return !validatePublicIp(rawIp).ok;
}

function unbracketHost(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

function parseHttpUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) {
    throw new SafeFetchError('invalid_url', 'URL is empty or contains invalid characters.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SafeFetchError('invalid_url', 'Invalid URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SafeFetchError(
      'blocked_scheme',
      `Blocked URL scheme "${parsed.protocol}"; only http: and https: are allowed.`,
    );
  }
  if (!parsed.hostname) {
    throw new SafeFetchError('invalid_url', 'URL must include a hostname.');
  }
  if (parsed.username || parsed.password) {
    throw new SafeFetchError('invalid_url', 'URLs with embedded credentials are not allowed.');
  }
  return parsed;
}

const defaultDnsLookup: SafeFetchDnsLookup = async (hostname, opts) => {
  const records = await dns.promises.lookup(hostname, {
    all: true,
    verbatim: opts.verbatim ?? true,
  });
  return records.map((r) => ({ address: r.address, family: r.family }));
};

/**
 * Resolves `parsedUrl.hostname` (or inspects an IP literal directly), verifies
 * that EVERY returned address is allowed (strictly globally routable by
 * default; private/loopback permitted ONLY when `parsed.origin` is in the
 * opt-in `trustedOrigins` set), and returns the pinned address to connect to.
 *
 * Exported so callers that delegate to an external scraper (e.g. Firecrawl)
 * can still enforce the exact same SSRF DNS+IP gate before forwarding a URL.
 */
export async function resolveAndValidateUrl(
  rawUrl: string,
  opts?: { dnsLookup?: SafeFetchDnsLookup; trustedOrigins?: ReadonlySet<string> },
): Promise<{ url: URL; pinned: { address: string; family: 4 | 6 } }> {
  const parsed = parseHttpUrl(rawUrl);
  const host = unbracketHost(parsed.hostname);
  const isTrustedOrigin =
    opts?.trustedOrigins !== undefined &&
    opts.trustedOrigins.size > 0 &&
    opts.trustedOrigins.has(parsed.origin);
  const validateIp = isTrustedOrigin ? validateTrustedOriginIp : validatePublicIp;

  // Literal IP (IPv4 or IPv6 — WHATWG URL already normalizes octal/decimal/hex IPv4).
  if (host.includes('%')) {
    throw new SafeFetchError('blocked_ip', 'Refusing zone-scoped IP address.');
  }
  const literalVersion = net.isIP(host);
  if (literalVersion === 4 || literalVersion === 6) {
    const check = validateIp(host);
    if (!check.ok) {
      throw new SafeFetchError('blocked_ip', `Blocked destination IP: ${check.reason}.`);
    }
    return { url: parsed, pinned: { address: check.address, family: check.family } };
  }

  const lookupImpl = opts?.dnsLookup ?? defaultDnsLookup;
  let records: DnsLookupRecord[];
  try {
    records = await lookupImpl(host, { all: true, verbatim: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'DNS lookup failed';
    throw new SafeFetchError('dns_failed', `Could not resolve hostname "${host}": ${msg}.`);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new SafeFetchError('dns_failed', `Hostname "${host}" resolved to no IP addresses.`);
  }

  const validated: Array<{ address: string; family: 4 | 6 }> = [];
  for (const rec of records) {
    const check = validateIp(rec.address);
    if (!check.ok) {
      throw new SafeFetchError(
        'blocked_ip',
        `Refusing destination "${host}": resolved to ${check.reason}.`,
      );
    }
    validated.push({ address: check.address, family: check.family });
  }

  // Prefer IPv4 when both valid IPv4 and IPv6 exist (many container hosts lack
  // IPv6 egress), after verifying EVERY returned record is allowed.
  const pinned = validated.find((v) => v.family === 4) ?? validated[0]!;
  return { url: parsed, pinned };
}

function defaultRequestFactory(
  ctx: SafeFetchRequestContext,
  onResponse: (res: http.IncomingMessage) => void,
): http.ClientRequest {
  const isHttps = ctx.url.protocol === 'https:';
  const hostname = unbracketHost(ctx.url.hostname);
  const port = ctx.url.port ? Number(ctx.url.port) : isHttps ? 443 : 80;
  const reqPath = `${ctx.url.pathname || '/'}${ctx.url.search}`;

  // Pin the pre-validated IP directly on the socket lookup callback and disable
  // connection pooling (`agent: false`) + Happy Eyeballs (`autoSelectFamily: false`)
  // so Node never re-resolves DNS or reuses a socket to a different IP.
  const pinnedLookup = (
    _host: string,
    lookupOpts: unknown,
    callback?: (...args: unknown[]) => void,
  ): void => {
    const cb = typeof lookupOpts === 'function' ? (lookupOpts as (...args: unknown[]) => void) : callback;
    if (!cb) return;
    if (
      lookupOpts &&
      typeof lookupOpts === 'object' &&
      (lookupOpts as { all?: boolean }).all === true
    ) {
      cb(null, [{ address: ctx.pinned.address, family: ctx.pinned.family }]);
      return;
    }
    cb(null, ctx.pinned.address, ctx.pinned.family);
  };

  const baseOptions: http.RequestOptions & { autoSelectFamily?: boolean } = {
    protocol: ctx.url.protocol,
    hostname,
    port,
    path: reqPath,
    method: ctx.method,
    headers: ctx.headers,
    agent: false,
    timeout: ctx.timeoutMs,
    autoSelectFamily: false,
    lookup: pinnedLookup as http.RequestOptions['lookup'],
  };

  if (isHttps) {
    const httpsOptions: https.RequestOptions = {
      ...baseOptions,
      rejectUnauthorized: true,
      ...(net.isIP(hostname) === 0 ? { servername: hostname } : {}),
    };
    return https.request(httpsOptions, onResponse);
  }
  return http.request(baseOptions, onResponse);
}

function normalizeHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  }
  return out;
}

function buildHopHeaders(
  url: URL,
  baseHeaders: Record<string, string>,
  sameOrigin: boolean,
): Record<string, string> {
  const merged: Record<string, string> = {
    'user-agent': DEFAULT_SAFE_FETCH_USER_AGENT,
    accept: '*/*',
    'accept-encoding': 'gzip, deflate, br',
    connection: 'close',
  };
  for (const [k, v] of Object.entries(baseHeaders)) {
    const lower = k.toLowerCase();
    if (
      !sameOrigin &&
      (lower === 'authorization' || lower === 'cookie' || lower === 'proxy-authorization')
    ) {
      continue;
    }
    if (lower === 'host' || lower === 'connection') continue;
    merged[lower] = v;
  }
  merged.host = url.host;
  return merged;
}

function parseContentLength(headerVal: string | undefined): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

interface SingleHopResult {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: Buffer;
}

function executeSingleHop(
  ctx: SafeFetchRequestContext,
  opts: {
    maxBytes: number;
    maxBytesForContentType?: (contentType: string) => number;
    signal?: AbortSignal;
    requestFactory: SafeFetchRequestFactory;
  },
): Promise<SingleHopResult> {
  return new Promise<SingleHopResult>((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new SafeFetchError('aborted', 'Request was aborted.'));
      return;
    }

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let req: http.ClientRequest | null = null;
    let activeRes: http.IncomingMessage | null = null;
    let activeDecoder: Transform | null = null;

    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err: SafeFetchError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        activeDecoder?.destroy();
      } catch {
        // ignore
      }
      try {
        activeRes?.destroy();
      } catch {
        // ignore
      }
      try {
        req?.destroy();
      } catch {
        // ignore
      }
      reject(err);
    };

    const succeed = (result: SingleHopResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onAbort = (): void => {
      fail(new SafeFetchError('aborted', 'Request was aborted.'));
    };

    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      fail(new SafeFetchError('timeout', `Request timed out after ${ctx.timeoutMs} ms.`));
    }, Math.max(1, ctx.timeoutMs));

    try {
      req = opts.requestFactory(ctx, (res) => {
        activeRes = res;
        if (settled) {
          res.destroy();
          return;
        }

        const status = res.statusCode ?? 0;
        const statusText = res.statusMessage ?? '';
        const headers = normalizeHeaders(res.headers);

        // Redirects carry no body we need — drop immediately so the outer loop
        // can validate the redirect target before connecting anywhere else.
        if (REDIRECT_STATUSES.has(status) || ctx.method === 'HEAD') {
          res.resume();
          res.destroy();
          succeed({ status, statusText, headers, body: Buffer.alloc(0) });
          return;
        }

        const contentType = (headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
        const effectiveMaxBytes = Math.max(
          1,
          opts.maxBytesForContentType ? opts.maxBytesForContentType(contentType) : opts.maxBytes,
        );

        const declaredLength = parseContentLength(headers['content-length']);
        if (declaredLength !== null && declaredLength > effectiveMaxBytes) {
          fail(
            new SafeFetchError(
              'response_too_large',
              `Response size (${declaredLength} bytes) exceeds limit of ${effectiveMaxBytes} bytes.`,
              { limitBytes: effectiveMaxBytes, declaredBytes: declaredLength },
            ),
          );
          return;
        }

        const encoding = (headers['content-encoding'] ?? '').trim().toLowerCase();
        let rawBytes = 0;
        let decodedBytes = 0;
        const chunks: Buffer[] = [];

        const enforceWireLimit = (chunk: Buffer): boolean => {
          rawBytes += chunk.length;
          if (rawBytes > effectiveMaxBytes) {
            fail(
              new SafeFetchError(
                'response_too_large',
                `Response exceeded maximum size of ${effectiveMaxBytes} bytes.`,
                { limitBytes: effectiveMaxBytes },
              ),
            );
            return false;
          }
          return true;
        };

        const pushDecoded = (chunk: Buffer): void => {
          if (settled) return;
          decodedBytes += chunk.length;
          if (decodedBytes > effectiveMaxBytes) {
            fail(
              new SafeFetchError(
                'response_too_large',
                `Decompressed response exceeded maximum size of ${effectiveMaxBytes} bytes.`,
                { limitBytes: effectiveMaxBytes },
              ),
            );
            return;
          }
          chunks.push(chunk);
        };

        res.on('error', (err) => {
          fail(new SafeFetchError('network_error', `Response stream error: ${err.message}`));
        });

        res.on('close', () => {
          if (!settled && !res.complete) {
            fail(new SafeFetchError('network_error', 'Connection closed before response completed.'));
          }
        });

        let decoder: Transform | null = null;
        if (encoding === 'gzip' || encoding === 'x-gzip') {
          decoder = zlib.createGunzip();
        } else if (encoding === 'deflate') {
          decoder = zlib.createInflate();
        } else if (encoding === 'br') {
          decoder = zlib.createBrotliDecompress();
        }

        if (decoder) {
          activeDecoder = decoder;
          decoder.on('data', (chunk: Buffer) => {
            pushDecoded(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          decoder.on('error', (err: Error) => {
            fail(new SafeFetchError('network_error', `Decompression error: ${err.message}`));
          });
          decoder.on('end', () => {
            if (!settled) {
              succeed({ status, statusText, headers, body: Buffer.concat(chunks, decodedBytes) });
            }
          });
          res.on('data', (chunk: Buffer) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (!enforceWireLimit(buf)) return;
            decoder!.write(buf);
          });
          res.on('end', () => {
            if (!settled) decoder!.end();
          });
        } else {
          res.on('data', (chunk: Buffer) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (!enforceWireLimit(buf)) return;
            pushDecoded(buf);
          });
          res.on('end', () => {
            if (!settled) {
              succeed({ status, statusText, headers, body: Buffer.concat(chunks, decodedBytes) });
            }
          });
        }
      });
    } catch (err) {
      fail(
        err instanceof SafeFetchError
          ? err
          : new SafeFetchError('network_error', err instanceof Error ? err.message : 'Request failed'),
      );
      return;
    }

    req.on('timeout', () => {
      fail(new SafeFetchError('timeout', `Request timed out after ${ctx.timeoutMs} ms.`));
    });

    req.on('error', (err) => {
      if (err instanceof SafeFetchError) {
        fail(err);
        return;
      }
      fail(new SafeFetchError('network_error', `Network request failed: ${err.message}`));
    });

    req.end();
  });
}

/**
 * Performs an SSRF-safe HTTP/HTTPS GET or HEAD request with:
 * - Scheme allowlist (`http:` / `https:`)
 * - DNS pre-resolution + strict public-IP validation of every returned record
 * - Socket IP pinning (anti-DNS-rebinding)
 * - Manual redirect chasing with full re-validation on every hop
 * - Bounded total deadline & streaming byte caps before buffering
 */
export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SAFE_FETCH_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_SAFE_FETCH_MAX_REDIRECTS;
  const maxBytes = options.maxBytes ?? DEFAULT_SAFE_FETCH_MAX_BYTES;
  const baseHeaders = options.headers ?? {};
  const requestFactory = options.requestFactory ?? defaultRequestFactory;

  const deadline = Date.now() + timeoutMs;
  let currentUrlStr = rawUrl;
  let initialOrigin: string | null = null;
  let method: 'GET' | 'HEAD' = options.method ?? 'GET';

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (options.signal?.aborted) {
      throw new SafeFetchError('aborted', 'Request was aborted.');
    }

    const { url, pinned } = await resolveAndValidateUrl(currentUrlStr, {
      dnsLookup: options.dnsLookup,
      trustedOrigins: options.trustedOrigins,
    });
    if (initialOrigin === null) {
      initialOrigin = url.origin;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new SafeFetchError('timeout', `Request timed out after ${timeoutMs} ms.`);
    }

    const hopHeaders = buildHopHeaders(url, baseHeaders, url.origin === initialOrigin);
    const hopRes = await executeSingleHop(
      {
        url,
        pinned,
        method,
        headers: hopHeaders,
        timeoutMs: remainingMs,
      },
      {
        maxBytes,
        maxBytesForContentType: options.maxBytesForContentType,
        signal: options.signal,
        requestFactory,
      },
    );

    if (REDIRECT_STATUSES.has(hopRes.status)) {
      if (hop >= maxRedirects) {
        throw new SafeFetchError(
          'too_many_redirects',
          `Exceeded maximum of ${maxRedirects} redirects.`,
          { maxRedirects },
        );
      }
      const location = hopRes.headers.location?.trim();
      if (!location) {
        throw new SafeFetchError(
          'invalid_redirect',
          `Redirect response (${hopRes.status}) missing Location header.`,
        );
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, url);
      } catch {
        throw new SafeFetchError('invalid_redirect', 'Redirect Location header is not a valid URL.');
      }
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new SafeFetchError(
          'blocked_scheme',
          `Blocked redirect scheme "${nextUrl.protocol}"; only http: and https: are allowed.`,
        );
      }
      if (hopRes.status === 303) {
        method = 'GET';
      }
      currentUrlStr = nextUrl.toString();
      continue;
    }

    const contentType = (hopRes.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    return {
      url: rawUrl,
      finalUrl: url.toString(),
      status: hopRes.status,
      statusText: hopRes.statusText,
      headers: hopRes.headers,
      contentType,
      body: hopRes.body,
      pinnedAddress: pinned.address,
    };
  }

  throw new SafeFetchError(
    'too_many_redirects',
    `Exceeded maximum of ${maxRedirects} redirects.`,
    { maxRedirects },
  );
}
