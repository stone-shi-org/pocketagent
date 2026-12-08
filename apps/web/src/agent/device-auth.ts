/**
 * PA-224: Pure browser helpers for device approval ("sign in with another
 * device") and active login sessions. Kept DOM-free so they can be tested
 * directly in Vitest's node environment.
 */

const CODE_CHARS = /[^A-Z0-9]/g;

/**
 * Format user-typed input into canonical `XXXX-XXXX` shape (max 8 alphanumerics)
 * while accepting lowercase, spaces, or pasted dashes cleanly.
 */
export function formatDeviceCodeInput(raw: string): string {
  const cleaned = raw.toUpperCase().replace(CODE_CHARS, '').slice(0, 8);
  if (cleaned.length <= 4) return cleaned;
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

/** True when the input contains all 8 code characters. */
export function isCompleteDeviceCode(raw: string): boolean {
  return raw.toUpperCase().replace(CODE_CHARS, '').length === 8;
}

/**
 * Format remaining TTL until `expiresAt` as `M:SS`, or `Expired` once reached.
 */
export function formatRemainingTime(expiresAt: number, now = Date.now()): string {
  const diffMs = expiresAt - now;
  if (diffMs <= 0) return 'Expired';
  const totalSec = Math.ceil(diffMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/**
 * Compact, human-readable browser + OS label derived from a `User-Agent`
 * header. Always paired with the raw User-Agent in the review card / session
 * row so nothing is hidden from an operator verifying a sign-in request.
 */
export function formatUserAgentSummary(userAgent: string | null): string {
  if (!userAgent || userAgent.trim().length === 0) return 'Unknown browser';

  const browser = /Edg\//.test(userAgent)
    ? 'Edge'
    : /OPR\/|Opera/.test(userAgent)
      ? 'Opera'
      : /Firefox\//.test(userAgent)
        ? 'Firefox'
        : /CriOS\/|Chrome\//.test(userAgent)
          ? 'Chrome'
          : /Safari\//.test(userAgent)
            ? 'Safari'
            : /curl\//i.test(userAgent)
              ? 'curl'
              : 'Browser';

  const platform = /iPhone/.test(userAgent)
    ? 'iPhone'
    : /iPad/.test(userAgent)
      ? 'iPad'
      : /Android/.test(userAgent)
        ? 'Android'
        : /Macintosh|Mac OS X/.test(userAgent)
          ? 'macOS'
          : /Windows/.test(userAgent)
            ? 'Windows'
            : /Linux/.test(userAgent)
              ? 'Linux'
              : null;

  return platform ? `${browser} on ${platform}` : browser;
}
