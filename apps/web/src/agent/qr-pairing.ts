/**
 * PA-357: Pure, DOM-free zero-secret QR pairing URI builder & validator.
 *
 * Strict zero-secret QR invariant:
 * - Encodes ONLY `pocketagent://pair?url=<encoded_origin>&name=<optional_label>`.
 * - NEVER includes master tokens, bearer credentials, device secrets, or
 *   session cookies (`pocketagent_sid` / `pocketagent_hub_sid`) in the QR URI.
 * - Rejects embedded userinfo (`user:pass@`), non-http(s) schemes, and
 *   secret-like strings in labels.
 */

export const MAX_QR_PAIRING_LABEL_CODEPOINTS = 64;

const CREDENTIAL_PREFIXES = [
  'pah_',
  'pam_',
  'pan_',
  'phm_',
  'pax_',
  'pab_',
  'pad_',
] as const;

const FORBIDDEN_QUERY_PARAM_NAMES: ReadonlySet<string> = new Set([
  'token',
  'secret',
  'auth',
  'authorization',
  'cookie',
  'cookies',
  'session',
  'sessionid',
  'session_id',
  'sid',
  'pocketagent_sid',
  'pocketagent_hub_sid',
  'password',
  'passwd',
  'pwd',
  'pass',
  'key',
  'apikey',
  'api_key',
  'access_token',
  'refresh_token',
  'bearer',
  'credential',
  'credentials',
  'devicesecret',
  'device_secret',
  'usercode',
  'user_code',
  'mastertoken',
  'master_token',
]);

export interface QrPairingUriOptions {
  readonly origin: string;
  readonly name?: string | null;
}

export interface ParsedQrPairingUri {
  readonly origin: string;
  readonly name: string | null;
}

function truncateSafeCodePoints(value: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return '';
  let out = '';
  let count = 0;
  for (let i = 0; i < value.length && count < maxCodePoints; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i++;
        count++;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += value[i]!;
      count++;
    }
  }
  return out;
}

/**
 * Detects credential prefixes, session cookie fragments, PEM blocks, or bearer
 * prefixes so no secret can ever slip into a QR pairing URI or label.
 */
export function containsQrSecretPattern(text: string): boolean {
  const lower = text.toLowerCase();
  if (
    lower.includes('-----begin ') ||
    lower.includes('bearer ') ||
    lower.includes('pocketagent_sid=') ||
    lower.includes('pocketagent_hub_sid=') ||
    lower.includes('set-cookie') ||
    lower.includes('cookie:')
  ) {
    return true;
  }
  const tokens = text.split(/[\s=:"'()?&;/#]+/);
  for (const token of tokens) {
    if (!token) continue;
    const tLower = token.toLowerCase();
    for (const prefix of CREDENTIAL_PREFIXES) {
      if (tLower.startsWith(prefix) && token.length >= 12) return true;
    }
    if (
      (tLower.startsWith('sk-') || tLower.startsWith('ghp_') || tLower.startsWith('xoxb-')) &&
      token.length >= 20
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Normalizes a candidate server origin strictly to `http(s)://host[:port]`
 * (rejecting credentials, non-http(s) schemes, or malformed inputs).
 */
export function normalizePairingOrigin(rawOrigin: string): string | null {
  const trimmed = rawOrigin.trim();
  if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (!parsed.hostname) return null;
  return parsed.origin;
}

/**
 * Sanitizes an optional human-readable display label for the QR payload.
 * Returns `null` if blank or if it looks like a token/cookie/secret.
 */
export function sanitizePairingLabel(rawLabel: string | null | undefined): string | null {
  if (typeof rawLabel !== 'string') return null;
  if (containsQrSecretPattern(rawLabel)) return null;
  const collapsed = rawLabel.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
  if (!collapsed) return null;
  const truncated = truncateSafeCodePoints(collapsed, MAX_QR_PAIRING_LABEL_CODEPOINTS).trim();
  if (!truncated || containsQrSecretPattern(truncated)) return null;
  return truncated;
}

/**
 * Builds a strictly zero-secret `pocketagent://pair?url=<encoded_origin>&name=<optional_label>`
 * pairing URI for `DeviceAuthSection` QR rendering.
 *
 * Returns `null` when `origin` is not a valid `http://` or `https://` origin.
 */
export function buildQrPairingUri(options: QrPairingUriOptions): string | null {
  const normalizedOrigin = normalizePairingOrigin(options.origin);
  if (!normalizedOrigin) return null;

  const safeName = sanitizePairingLabel(options.name);
  const encodedOrigin = encodeURIComponent(normalizedOrigin);
  if (safeName) {
    return `pocketagent://pair?url=${encodedOrigin}&name=${encodeURIComponent(safeName)}`;
  }
  return `pocketagent://pair?url=${encodedOrigin}`;
}

/**
 * Validates and parses a `pocketagent://pair` URI, asserting zero forbidden
 * query parameters, zero credentials, and a valid `http(s)` origin.
 */
export function parseQrPairingUri(uri: string): ParsedQrPairingUri | null {
  const trimmed = uri.trim();
  if (!trimmed || !trimmed.toLowerCase().startsWith('pocketagent://pair?')) return null;
  if (trimmed.includes('#')) return null;

  const queryString = trimmed.slice('pocketagent://pair?'.length);
  if (!queryString) return null;

  const params = new URLSearchParams(queryString);
  const seen = new Set<string>();
  let rawUrl: string | null = null;
  let rawName: string | null = null;

  for (const [key, value] of params.entries()) {
    const lowerKey = key.toLowerCase();
    if (FORBIDDEN_QUERY_PARAM_NAMES.has(lowerKey)) return null;
    if (lowerKey !== 'url' && lowerKey !== 'name') return null;
    if (seen.has(lowerKey)) return null;
    seen.add(lowerKey);
    if (lowerKey === 'url') rawUrl = value;
    else if (lowerKey === 'name') rawName = value;
  }

  if (!rawUrl || containsQrSecretPattern(rawUrl)) return null;
  const origin = normalizePairingOrigin(rawUrl);
  if (!origin) return null;
  // Require rawUrl (without trailing slash) to match the exact origin (no path/query).
  const strippedUrl = rawUrl.trim().replace(/\/+$/, '');
  if (strippedUrl.toLowerCase() !== origin.toLowerCase()) return null;

  if (rawName !== null && containsQrSecretPattern(rawName)) return null;
  const name = rawName !== null ? sanitizePairingLabel(rawName) : null;
  return { origin, name };
}

/**
 * Default display label suggestion derived from a server origin hostname.
 */
export function defaultPairingLabelForOrigin(origin: string, scope: 'server' | 'hub'): string {
  try {
    const parsed = new URL(origin);
    if (parsed.hostname) {
      return scope === 'hub' ? `${parsed.hostname} Hub` : parsed.hostname;
    }
  } catch {
    /* ignore */
  }
  return scope === 'hub' ? 'PocketAgent Hub' : 'PocketAgent';
}
