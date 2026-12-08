import {
  browserSupportsWebAuthn,
  browserSupportsWebAuthnAutofill,
  WebAuthnError,
} from '@simplewebauthn/browser';

/**
 * PA-225: Browser WebAuthn capability & UX helpers.
 *
 * Pure helpers take optional environment overrides so web tests (which run in
 * Node without jsdom) can exercise every plain-HTTP, IP-hostname, and HTTPS
 * state directly via `renderToStaticMarkup`.
 */

export type PasskeySupport =
  | { supported: true; hostname: string }
  | {
      supported: false;
      reason: 'insecure_context' | 'ip_hostname' | 'unsupported_browser';
      hostname: string;
    };

export interface PasskeyEnvSnapshot {
  isSecureContext: boolean;
  hostname: string;
  hasWebAuthn: boolean;
}

/**
 * True when `hostname` is an IPv4 or IPv6 literal.
 *
 * Chrome marks `http://127.0.0.1` as a secure context, yet WebAuthn forbids IP
 * addresses as RP IDs (`SecurityError: This is an invalid domain`). Checking
 * this up front lets the UI explain why passkeys need a hostname (HTTPS domain
 * or `localhost`) instead of displaying a broken button.
 */
export function isIpHostname(hostname: string): boolean {
  if (!hostname) return true;
  if (hostname.startsWith('[') || hostname.includes(':')) return true;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

export function detectPasskeySupport(env?: PasskeyEnvSnapshot): PasskeySupport {
  const snapshot: PasskeyEnvSnapshot =
    env ??
    (typeof window === 'undefined'
      ? { isSecureContext: false, hostname: '', hasWebAuthn: false }
      : {
          isSecureContext: window.isSecureContext === true,
          hostname: window.location.hostname,
          hasWebAuthn: browserSupportsWebAuthn(),
        });

  if (!snapshot.isSecureContext) {
    return { supported: false, reason: 'insecure_context', hostname: snapshot.hostname };
  }
  if (isIpHostname(snapshot.hostname)) {
    return { supported: false, reason: 'ip_hostname', hostname: snapshot.hostname };
  }
  if (!snapshot.hasWebAuthn) {
    return { supported: false, reason: 'unsupported_browser', hostname: snapshot.hostname };
  }
  return { supported: true, hostname: snapshot.hostname };
}

export async function isConditionalPasskeyAutofillAvailable(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  try {
    return await browserSupportsWebAuthnAutofill();
  } catch {
    return false;
  }
}

/** True when the user dismissed or aborted the browser passkey prompt. */
export function isPasskeyAbortOrCancel(err: unknown): boolean {
  if (err instanceof WebAuthnError) {
    return (
      err.code === 'ERROR_CEREMONY_ABORTED' ||
      err.name === 'AbortError' ||
      err.name === 'NotAllowedError'
    );
  }
  if (err instanceof Error) {
    return err.name === 'AbortError' || err.name === 'NotAllowedError';
  }
  return false;
}

/** Suggest a friendly default label from the browser's user-agent string. */
export function suggestPasskeyLabel(
  userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent,
): string {
  if (/iPhone/i.test(userAgent)) return 'iPhone';
  if (/iPad/i.test(userAgent)) return 'iPad';
  if (/Macintosh|Mac OS X/i.test(userAgent)) return 'Mac';
  if (/Android/i.test(userAgent)) return 'Android';
  if (/Windows/i.test(userAgent)) return 'Windows PC';
  if (/Linux/i.test(userAgent)) return 'Linux';
  return 'This device';
}
