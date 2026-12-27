import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';

/**
 * Shared privacy-preserving push payload sanitization, classification, and
 * SSRF validation helpers used by both iOS APNs (`apns.ts`) and Android push
 * (`android-push.ts`).
 */

export type NativePushPlatformType = 'ios' | 'android';
export type ApnsPlatform = 'ios';
export type ApnsEnvironment = 'sandbox' | 'production';
export type ApnsDeliveryMode = 'disabled' | 'direct' | 'relay';
export type ApnsPushKind =
  | 'approval'
  | 'turn-complete'
  | 'idle'
  | 'build-failed'
  | 'build-passed'
  | 'browser-help'
  | 'info';

export interface NativePushDeviceRecord {
  readonly platform: NativePushPlatformType;
  readonly deviceToken: string;
  readonly environment: ApnsEnvironment;
  readonly bundleId: string;
  readonly relayUrl: string | null;
  readonly sessionPublicId: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface NativePushRegisterInput {
  readonly platform: NativePushPlatformType;
  readonly deviceToken: string;
  readonly environment: ApnsEnvironment;
  readonly bundleId: string;
  readonly relayUrl?: string | undefined;
}

export interface NativePushEventInput {
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly tag?: string | undefined;
  readonly kind?: ApnsPushKind | undefined;
  readonly approvalId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly hostId?: string | undefined;
  readonly watchId?: string | undefined;
}

export interface NativePushSendContext {
  readonly hostId?: string | undefined;
  readonly serverId?: string | undefined;
}

export interface ApnsDnsLookupRecord {
  readonly address: string;
  readonly family: number;
}

export type ApnsDnsLookup = (
  hostname: string,
  options: { all: true; verbatim?: boolean },
) => Promise<readonly ApnsDnsLookupRecord[]>;

export const defaultPushDnsLookup: ApnsDnsLookup = (hostname, options) =>
  dns.lookup(hostname, options);

export const IOS_DEVICE_TOKEN_RE = /^[0-9a-fA-F]{32,512}$/;
export const ANDROID_DEVICE_TOKEN_RE = /^[A-Za-z0-9_.:-]{16,512}$/;
export const BUNDLE_ID_RE = /^[A-Za-z0-9.-]{1,255}$/;
export const OPAQUE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const SAFE_COLLAPSE_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
export const SAFE_URL_RE =
  /^\/(?:#\/(?:(?:h\/[A-Za-z0-9._~%-]+)(?:\/(?:(?:s|planner|browser)\/[A-Za-z0-9._~%-]+|agents|hub\/agents))?\/?|(?:s|planner|browser)\/[A-Za-z0-9._~%-]+|agents|hub\/agents)?)?$/;

export const GENERIC_PUSH_ALERTS: Record<ApnsPushKind, { readonly title: string; readonly body: string }> = {
  approval: {
    title: 'Approval needed',
    body: 'Open PocketAgent to allow or deny.',
  },
  'turn-complete': {
    title: 'Turn complete',
    body: 'Your agent is ready for the next prompt.',
  },
  idle: {
    title: 'Session idle',
    body: 'A session is waiting for your input.',
  },
  'build-failed': {
    title: 'Build failed',
    body: 'A watched CI build failed.',
  },
  'build-passed': {
    title: 'Build passed',
    body: 'A watched CI build passed.',
  },
  'browser-help': {
    title: 'Browser help needed',
    body: 'A session needs your help in its browser.',
  },
  info: {
    title: 'PocketAgent',
    body: 'You have a new notification.',
  },
};

export function normalizeDeviceToken(
  raw: string,
  platform: NativePushPlatformType = 'ios',
): string {
  const trimmed = raw.trim();
  // APNs hex tokens are case-insensitive; Android FCM registration tokens are case-sensitive.
  return platform === 'ios' ? trimmed.toLowerCase() : trimmed;
}

export function isValidPlatformDeviceToken(
  platform: NativePushPlatformType,
  token: string,
): boolean {
  if (platform === 'ios') {
    return IOS_DEVICE_TOKEN_RE.test(token);
  }
  return token !== '.' && token !== '..' && ANDROID_DEVICE_TOKEN_RE.test(token);
}

export function deviceTokenPrefix(
  raw: string,
  platform: NativePushPlatformType = 'ios',
): string {
  return normalizeDeviceToken(raw, platform).slice(0, 8);
}

function hasTagPrefix(tag: string | undefined, prefix: string): boolean {
  if (!tag) return false;
  return tag.startsWith(prefix) || tag.includes(`-${prefix}`);
}

/**
 * Classifies a push event into a closed `ApnsPushKind`. Reads `tag` and `title`
 * strictly to pick a closed enum label — never copies characters into output.
 */
export function classifyApnsPushKind(input: NativePushEventInput): ApnsPushKind {
  if (input.kind && Object.prototype.hasOwnProperty.call(GENERIC_PUSH_ALERTS, input.kind)) {
    return input.kind;
  }
  const tag = input.tag;
  const lowerTitle = input.title.toLowerCase();

  if (hasTagPrefix(tag, 'approval-')) return 'approval';
  if (hasTagPrefix(tag, 'browser-help-')) return 'browser-help';
  if (hasTagPrefix(tag, 'turn-complete-')) return 'turn-complete';
  if (hasTagPrefix(tag, 'idle-')) return 'idle';
  if (hasTagPrefix(tag, 'ci-')) {
    return lowerTitle.includes('passed') ? 'build-passed' : 'build-failed';
  }

  if (lowerTitle.includes('approval')) return 'approval';
  if (lowerTitle.includes('browser')) return 'browser-help';
  if (lowerTitle.includes('turn complete')) return 'turn-complete';
  if (lowerTitle.includes('session idle') || lowerTitle.includes('idle')) return 'idle';
  if (lowerTitle.includes('build failed')) return 'build-failed';
  if (lowerTitle.includes('build passed')) return 'build-passed';
  return 'info';
}

/**
 * Restricts push `url` metadata to known opaque PocketAgent hash route shapes
 * (no schemes, no query strings, no traversal, no file/note paths).
 */
export function sanitizeApnsUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return '/';
  const normalized = trimmed.startsWith('#/') ? `/${trimmed}` : trimmed;
  if (!SAFE_URL_RE.test(normalized)) return '/';
  const lower = normalized.toLowerCase();
  if (lower.includes('%2e') || lower.includes('%2f') || lower.includes('%5c')) return '/';
  const segments = normalized.split('/');
  if (segments.some((s) => s === '..' || s === '.')) return '/';
  return normalized;
}

export function sanitizeOpaquePushId(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!OPAQUE_ID_RE.test(trimmed)) return undefined;
  if (trimmed === '.' || trimmed === '..') return undefined;
  return trimmed;
}

export function extractPushRouteIds(sanitizedUrl: string): { hostId?: string; sessionId?: string } {
  const match =
    /^\/#\/(?:h\/([^/]+)\/)?(?:(s|planner)\/([^/]+))?/.exec(sanitizedUrl);
  if (!match) return {};
  const rawHost = match[1];
  const rawSession = match[3];
  const decode = (v: string | undefined): string | undefined => {
    if (!v) return undefined;
    try {
      return sanitizeOpaquePushId(decodeURIComponent(v));
    } catch {
      return undefined;
    }
  };
  const hostId = decode(rawHost);
  const sessionId = decode(rawSession);
  return {
    ...(hostId ? { hostId } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

export function sanitizePushCollapseId(tag: string | undefined): string | undefined {
  if (!tag) return undefined;
  if (SAFE_COLLAPSE_ID_RE.test(tag)) return tag;
  return crypto.createHash('sha256').update(tag).digest('hex').slice(0, 32);
}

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

function parseIpv6Groups(ip: string): number[] | null {
  if (ip.includes('%')) return null;
  let working = ip.toLowerCase();
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(working.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = working.split('::');
  if (halves.length > 2) return null;
  const parseHalf = (half: string): number[] | null => {
    if (!half) return [];
    const out: number[] = [];
    for (const seg of half.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      out.push(Number.parseInt(seg, 16));
    }
    return out;
  };
  if (halves.length === 1) {
    const groups = parseHalf(halves[0]!);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseHalf(halves[0]!);
  const right = parseHalf(halves[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Returns true only for globally routable public IPv4 or IPv6 addresses.
 * Rejects loopback, RFC1918, CGNAT, link-local, ULA, IPv4-mapped/translated IPv6,
 * NAT64, unspecified, multicast, documentation, and tunneling blocks.
 */
export function isGloballyRoutableApnsIp(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, '').trim();
  const family = net.isIP(ip);
  if (family === 4) {
    const octets = parseIpv4Octets(ip);
    if (!octets) return false;
    const [a, b, c] = octets;
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 192 && b === 88 && c === 99) return false;
    if (a === 192 && b === 168) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    if (a >= 224) return false;
    return true;
  }
  if (family === 6) {
    const groups = parseIpv6Groups(ip);
    if (!groups) return false;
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
    if (prefixZero6 && g6 === 0 && (g7 === 0 || g7 === 1)) return false;
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return false;
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return false;
    if (prefixZero6) return false;
    if (g0 === 0x0064 && g1 === 0xff9b) return false;
    if ((g0 & 0xfe00) === 0xfc00) return false;
    if ((g0 & 0xffc0) === 0xfe80) return false;
    if ((g0 & 0xffc0) === 0xfec0) return false;
    if ((g0 & 0xff00) === 0xff00) return false;
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return false;
    if (g0 === 0x2001 && g1 === 0x0db8) return false;
    if (g0 === 0x2001 && g1 === 0x0000) return false;
    if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) return false;
    if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) return false;
    if (g0 === 0x2002) return false;
    return (g0 & 0xe000) === 0x2000;
  }
  return false;
}

/**
 * Send-time SSRF validation for client-supplied relay URLs (not applied to
 * operator-configured `*_RELAY_URL` env vars).
 *
 * Strips trailing FQDN dot(s), rejects local/private hostnames and embedded
 * credentials, resolves DNS via `dnsLookup`, and requires every resolved IP to
 * be globally routable.
 */
export async function validateClientRelayUrlAtSendTime(
  rawUrl: string,
  dnsLookup: ApnsDnsLookup,
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid client-supplied push relay URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Client-supplied push relay URL must use https://.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('Client-supplied push relay URL must not embed credentials.');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa') ||
    (!host.includes('.') && !host.includes(':'))
  ) {
    throw new Error('Client-supplied push relay host is private or local.');
  }
  if (net.isIP(host) !== 0) {
    if (!isGloballyRoutableApnsIp(host)) {
      throw new Error('Client-supplied push relay IP is not globally routable.');
    }
    return;
  }
  const records = await dnsLookup(host, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new Error('Client-supplied push relay host resolved to no addresses.');
  }
  for (const record of records) {
    if (!isGloballyRoutableApnsIp(record.address)) {
      throw new Error('Client-supplied push relay host resolved to a non-public IP address.');
    }
  }
}
