import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  startAuthentication,
  WebAuthnAbortService,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { api, ApiError } from '../api/client.js';
import { Icon } from '../components/Icon.js';
import {
  detectPasskeySupport,
  isConditionalPasskeyAutofillAvailable,
  isPasskeyAbortOrCancel,
  type PasskeySupport,
} from '../agent/passkeys.js';

export function LoginPage({
  onAuthenticated,
  hasPasskeys = false,
  hasPasskeysOtherHost = false,
  passkeySupportOverride,
}: {
  onAuthenticated: () => void;
  hasPasskeys?: boolean;
  hasPasskeysOtherHost?: boolean;
  /** Test seam for SSR rendering without jsdom. */
  passkeySupportOverride?: PasskeySupport;
}): JSX.Element {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const explicitAttemptRef = useRef(false);

  const passkeySupport = useMemo(
    () => passkeySupportOverride ?? detectPasskeySupport(),
    [passkeySupportOverride],
  );
  const canUsePasskey = passkeySupport.supported && hasPasskeys;

  // PA-225: start conditional UI (browser passkey autofill) in the background
  // when supported and at least one passkey is registered for this hostname.
  useEffect(() => {
    if (!canUsePasskey) return;
    let cancelled = false;
    explicitAttemptRef.current = false;

    void (async () => {
      const autofillOk = await isConditionalPasskeyAutofillAvailable();
      if (!autofillOk || cancelled || explicitAttemptRef.current) return;
      try {
        const started = await api.startPasskeyLogin({ conditional: true });
        if (cancelled || explicitAttemptRef.current) return;
        const assertion = await startAuthentication({
          optionsJSON: started.options as unknown as PublicKeyCredentialRequestOptionsJSON,
          useBrowserAutofill: true,
        });
        if (cancelled || explicitAttemptRef.current) return;
        setPasskeyBusy(true);
        setError(null);
        await api.verifyPasskeyLogin({
          challengeId: started.challengeId,
          response: {
            ...assertion,
            clientExtensionResults: { ...(assertion.clientExtensionResults as Record<string, unknown>) },
          },
        });
        if (!cancelled) onAuthenticated();
      } catch (err) {
        if (cancelled || explicitAttemptRef.current || isPasskeyAbortOrCancel(err)) return;
        if (err instanceof ApiError) {
          setError(
            err.status === 429
              ? 'Too many attempts. Wait a minute and try again.'
              : err.message,
          );
        }
      } finally {
        if (!cancelled) setPasskeyBusy(false);
      }
    })();

    return () => {
      cancelled = true;
      WebAuthnAbortService.cancelCeremony();
    };
  }, [canUsePasskey, onAuthenticated]);

  async function signInWithPasskey(): Promise<void> {
    if (busy || passkeyBusy || !canUsePasskey) return;
    explicitAttemptRef.current = true;
    setPasskeyBusy(true);
    setError(null);
    setStatusNote(null);
    try {
      const started = await api.startPasskeyLogin({ conditional: false });
      const assertion = await startAuthentication({
        optionsJSON: started.options as unknown as PublicKeyCredentialRequestOptionsJSON,
      });
      await api.verifyPasskeyLogin({
        challengeId: started.challengeId,
        response: {
          ...assertion,
          clientExtensionResults: { ...(assertion.clientExtensionResults as Record<string, unknown>) },
        },
      });
      onAuthenticated();
    } catch (err) {
      if (isPasskeyAbortOrCancel(err)) {
        setStatusNote('Passkey sign-in was cancelled.');
        return;
      }
      setError(
        err instanceof ApiError
          ? err.status === 429
            ? 'Too many attempts. Wait a minute and try again.'
            : err.message
          : 'Could not sign in with passkey.',
      );
    } finally {
      setPasskeyBusy(false);
    }
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy || passkeyBusy || token.length === 0) return;
    setBusy(true);
    setError(null);
    setStatusNote(null);
    try {
      await api.login(token);
      // The token is exchanged for an HttpOnly cookie and then dropped. It is
      // never written to localStorage, sessionStorage, or the URL.
      setToken('');
      onAuthenticated();
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.status === 429
            ? 'Too many attempts. Wait a minute and try again.'
            : err.message
          : 'Could not reach the PocketAgent server.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <form className="login-card" onSubmit={submit}>
        <h1>PocketAgent</h1>
        <p className="sub">Remote terminal for local coding agents</p>

        {error && (
          <div className="error-box" role="alert">
            {error}
          </div>
        )}

        {statusNote && (
          <div className="passkey-note" role="status">
            {statusNote}
          </div>
        )}

        {canUsePasskey && (
          <>
            <button
              type="button"
              className="primary passkey-btn"
              disabled={busy || passkeyBusy}
              onClick={() => void signInWithPasskey()}
            >
              <Icon name="key" size={16} />
              <span>{passkeyBusy ? 'Waiting for passkey…' : 'Sign in with passkey'}</span>
            </button>
            <div className="login-divider" aria-hidden="true">
              <span>or use your access token</span>
            </div>
          </>
        )}

        {!passkeySupport.supported && passkeySupport.reason === 'insecure_context' && (
          <div className="passkey-note" role="note">
            <strong>Passkeys need HTTPS.</strong> Passkeys (Face ID / Touch ID) work over HTTPS or{' '}
            <code>localhost</code>, not plain HTTP on a LAN or Tailscale IP. Over plain HTTP, use
            device approval from an already signed-in browser or sign in with your access token
            below.
          </div>
        )}

        {!passkeySupport.supported && passkeySupport.reason === 'ip_hostname' && (
          <div className="passkey-note" role="note">
            <strong>Passkeys need a hostname.</strong> Passkeys cannot be bound to an IP address (
            <code>{passkeySupport.hostname}</code>). Open PocketAgent over HTTPS on a hostname (or{' '}
            <code>localhost</code>) to use passkeys, or use device approval / your access token
            below.
          </div>
        )}

        {passkeySupport.supported && !hasPasskeys && hasPasskeysOtherHost && (
          <div className="passkey-note" role="note">
            No passkey is registered for <code>{passkeySupport.hostname}</code>. Passkeys are bound
            to the hostname — sign in with your access token below to add one in Settings for this
            address.
          </div>
        )}

        <div className="field">
          <label htmlFor="token">Access token</label>
          <input
            id="token"
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            autoComplete={canUsePasskey ? 'current-password webauthn' : 'current-password'}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="Paste your access token"
            disabled={busy || passkeyBusy}
          />
        </div>

        <button
          type="submit"
          className={canUsePasskey ? 'passkey-token-submit' : 'primary'}
          disabled={busy || passkeyBusy || token.length === 0}
          style={{ width: '100%' }}
        >
          {busy ? 'Signing in…' : 'Sign in'}
        </button>

        {passkeySupport.supported && !hasPasskeys && !hasPasskeysOtherHost && (
          <p className="passkey-hint">
            After signing in with your access token, add a passkey in Settings to sign in with Face
            ID or Touch ID next time.
          </p>
        )}

        <p className="warn-note">
          Anyone with this token can run commands on the host machine as your user. Keep
          PocketAgent behind a VPN such as Tailscale, and serve it over HTTPS.
        </p>
      </form>
    </div>
  );
}
