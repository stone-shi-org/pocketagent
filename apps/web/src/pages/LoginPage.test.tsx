import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { LoginPage } from './LoginPage.js';
import { detectPasskeySupport, isIpHostname, suggestPasskeyLabel } from '../agent/passkeys.js';

describe('passkey capability detection (PA-225)', () => {
  it('detects secure HTTPS / localhost vs plain HTTP and IP addresses', () => {
    expect(
      detectPasskeySupport({
        isSecureContext: true,
        hostname: 'agents.local.shifamily.com',
        hasWebAuthn: true,
      }),
    ).toEqual({ supported: true, hostname: 'agents.local.shifamily.com' });

    expect(
      detectPasskeySupport({
        isSecureContext: true,
        hostname: 'localhost',
        hasWebAuthn: true,
      }),
    ).toEqual({ supported: true, hostname: 'localhost' });

    expect(
      detectPasskeySupport({
        isSecureContext: false,
        hostname: '100.64.0.12',
        hasWebAuthn: true,
      }),
    ).toEqual({ supported: false, reason: 'insecure_context', hostname: '100.64.0.12' });

    expect(
      detectPasskeySupport({
        isSecureContext: true,
        hostname: '127.0.0.1',
        hasWebAuthn: true,
      }),
    ).toEqual({ supported: false, reason: 'ip_hostname', hostname: '127.0.0.1' });

    expect(isIpHostname('192.168.1.5')).toBe(true);
    expect(isIpHostname('[::1]')).toBe(true);
    expect(isIpHostname('localhost')).toBe(false);
    expect(suggestPasskeyLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)')).toBe('iPhone');
    expect(suggestPasskeyLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')).toBe('Mac');
  });
});

describe('LoginPage passkey rendering (PA-225)', () => {
  it('shows the "needs HTTPS" explanation (not a broken button or error alert) on plain HTTP', () => {
    const html = renderToStaticMarkup(
      <LoginPage
        onAuthenticated={() => {}}
        hasPasskeys={true}
        passkeySupportOverride={{
          supported: false,
          reason: 'insecure_context',
          hostname: '100.64.0.12',
        }}
      />,
    );
    expect(html).toContain('Passkeys need HTTPS');
    expect(html).toContain('device approval');
    expect(html).not.toContain('Sign in with passkey');
    expect(html).not.toContain('role="alert"');
    expect(html).toContain('Access token');
  });

  it('shows the hostname explanation when accessed by raw IP address (e.g. 127.0.0.1)', () => {
    const html = renderToStaticMarkup(
      <LoginPage
        onAuthenticated={() => {}}
        hasPasskeys={true}
        passkeySupportOverride={{
          supported: false,
          reason: 'ip_hostname',
          hostname: '127.0.0.1',
        }}
      />,
    );
    expect(html).toContain('Passkeys need a hostname');
    expect(html).toContain('127.0.0.1');
    expect(html).not.toContain('Sign in with passkey');
    expect(html).not.toContain('role="alert"');
  });

  it('renders Sign in with passkey and webauthn autofill autocomplete when supported and passkeys exist', () => {
    const html = renderToStaticMarkup(
      <LoginPage
        onAuthenticated={() => {}}
        hasPasskeys={true}
        passkeySupportOverride={{ supported: true, hostname: 'agents.local.shifamily.com' }}
      />,
    );
    expect(html).toContain('Sign in with passkey');
    expect(html).toContain('autoComplete="current-password webauthn"');
    expect(html).toContain('Access token');
  });

  it('explains hostname binding when passkeys exist only for a different hostname', () => {
    const html = renderToStaticMarkup(
      <LoginPage
        onAuthenticated={() => {}}
        hasPasskeys={false}
        hasPasskeysOtherHost={true}
        passkeySupportOverride={{ supported: true, hostname: 'alt.local.shifamily.com' }}
      />,
    );
    expect(html).toContain('No passkey is registered for');
    expect(html).toContain('alt.local.shifamily.com');
    expect(html).toContain('bound to the hostname');
    expect(html).not.toContain('Sign in with passkey');
  });

  it('offers Sign in with another device and links to it from plain-HTTP passkey notices (PA-224)', () => {
    const plainHttpHtml = renderToStaticMarkup(
      <LoginPage
        onAuthenticated={() => {}}
        hasPasskeys={true}
        passkeySupportOverride={{
          supported: false,
          reason: 'insecure_context',
          hostname: '100.64.0.12',
        }}
      />,
    );
    expect(plainHttpHtml).toContain('Passkeys need HTTPS');
    expect(plainHttpHtml).toContain('Sign in with another device');
    expect(plainHttpHtml).toContain('inline-link-btn');

    const codeViewHtml = renderToStaticMarkup(
      <LoginPage
        onAuthenticated={() => {}}
        deviceStateOverride={{
          userCode: 'K7M2-P9QW',
          expiresAt: Date.now() + 240_000,
          status: 'waiting',
        }}
      />,
    );
    expect(codeViewHtml).toContain('K7M2-P9QW');
    expect(codeViewHtml).toContain('Waiting for approval');
    expect(codeViewHtml).toContain('Approve a device');

    const expiredHtml = renderToStaticMarkup(
      <LoginPage
        onAuthenticated={() => {}}
        deviceStateOverride={{
          userCode: 'K7M2-P9QW',
          expiresAt: Date.now() - 1_000,
          status: 'expired',
        }}
      />,
    );
    expect(expiredHtml).toContain('Code expired. No session was granted.');
    expect(expiredHtml).toContain('Generate new code');
  });
});
