import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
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
import { formatRemainingTime } from '../agent/device-auth.js';

interface DeviceSignInState {
  userCode: string;
  /** Held strictly in memory — never written to storage, URL, or DOM. */
  deviceSecret: string;
  expiresAt: number;
  pollIntervalMs: number;
  status: 'waiting' | 'expired' | 'denied';
}

export function LoginPage({
  onAuthenticated,
  hasPasskeys = false,
  hasPasskeysOtherHost = false,
  passkeySupportOverride,
  deviceStateOverride,
}: {
  onAuthenticated: () => void;
  hasPasskeys?: boolean;
  hasPasskeysOtherHost?: boolean;
  /** Test seam for SSR rendering without jsdom. */
  passkeySupportOverride?: PasskeySupport;
  /** Test seam for SSR rendering of the device-approval code screen. */
  deviceStateOverride?: {
    userCode: string;
    expiresAt: number;
    status: 'waiting' | 'expired' | 'denied';
  };
}): JSX.Element {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [deviceBusy, setDeviceBusy] = useState(false);
  const [deviceState, setDeviceState] = useState<DeviceSignInState | null>(() =>
    deviceStateOverride
      ? {
          userCode: deviceStateOverride.userCode,
          deviceSecret: '',
          expiresAt: deviceStateOverride.expiresAt,
          pollIntervalMs: 2000,
          status: deviceStateOverride.status,
        }
      : null,
  );
  const [now, setNow] = useState(() => Date.now());
  const explicitAttemptRef = useRef(false);

  const passkeySupport = useMemo(
    () => passkeySupportOverride ?? detectPasskeySupport(),
    [passkeySupportOverride],
  );
  const canUsePasskey = passkeySupport.supported && hasPasskeys;

  // PA-225: start conditional UI (browser passkey autofill) in the background
  // when supported and at least one passkey is registered for this hostname.
  useEffect(() => {
    if (!canUsePasskey || deviceState !== null) return;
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
  }, [canUsePasskey, deviceState, onAuthenticated]);

  // PA-224: live countdown & polling while waiting for another browser to approve.
  const waitingSecret =
    deviceState && deviceState.status === 'waiting' && deviceState.deviceSecret.length > 0
      ? deviceState.deviceSecret
      : null;
  const waitingIntervalMs = deviceState?.pollIntervalMs ?? 2000;

  useEffect(() => {
    if (!deviceState || deviceState.status !== 'waiting') return;
    const tick = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= deviceState.expiresAt) {
        setDeviceState((prev) =>
          prev && prev.status === 'waiting' ? { ...prev, deviceSecret: '', status: 'expired' } : prev,
        );
      }
    }, 1000);
    return () => window.clearInterval(tick);
  }, [deviceState]);

  useEffect(() => {
    if (!waitingSecret) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const pollOnce = async (): Promise<void> => {
      try {
        const res = await api.pollDeviceLogin({ deviceSecret: waitingSecret });
        if (cancelled) return;
        if (res.status === 'approved') {
          setDeviceState(null);
          onAuthenticated();
          return;
        }
        if (res.status === 'expired' || res.status === 'denied') {
          setDeviceState((prev) =>
            prev ? { ...prev, deviceSecret: '', status: res.status } : null,
          );
          return;
        }
        timer = setTimeout(() => void pollOnce(), waitingIntervalMs);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 429) {
          setError('Too many attempts. Wait a minute and try again.');
          timer = setTimeout(() => void pollOnce(), Math.max(waitingIntervalMs * 2, 5000));
          return;
        }
        timer = setTimeout(() => void pollOnce(), waitingIntervalMs);
      }
    };

    timer = setTimeout(() => void pollOnce(), waitingIntervalMs);
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [waitingSecret, waitingIntervalMs, onAuthenticated]);

  const startDeviceSignIn = useCallback(async (): Promise<void> => {
    if (busy || passkeyBusy || deviceBusy) return;
    explicitAttemptRef.current = true;
    WebAuthnAbortService.cancelCeremony();
    setDeviceBusy(true);
    setError(null);
    setStatusNote(null);
    try {
      const started = await api.startDeviceLogin();
      setNow(Date.now());
      setDeviceState({
        userCode: started.userCode,
        deviceSecret: started.deviceSecret,
        expiresAt: started.expiresAt,
        pollIntervalMs: started.pollIntervalMs,
        status: 'waiting',
      });
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.status === 429
            ? err.message || 'Too many attempts. Wait a minute and try again.'
            : err.message
          : 'Could not start device sign-in.',
      );
    } finally {
      setDeviceBusy(false);
    }
  }, [busy, passkeyBusy, deviceBusy]);

  async function signInWithPasskey(): Promise<void> {
    if (busy || passkeyBusy || deviceBusy || !canUsePasskey) return;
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
    if (busy || passkeyBusy || deviceBusy || token.length === 0) return;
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

  if (deviceState !== null) {
    const remaining = formatRemainingTime(deviceState.expiresAt, now);
    return (
      <div className="login-wrap">
        <div className="login-card">
          <h1>PocketAgent</h1>
          <p className="sub">Sign in with another device</p>

          {error && (
            <div className="error-box" role="alert">
              {error}
            </div>
          )}

          <div className="device-code-box">
            <div className="device-code-label">Approval code</div>
            <div className="device-code-display" data-testid="device-user-code">
              {deviceState.userCode}
            </div>
            <div className="device-code-status" role="status">
              {deviceState.status === 'waiting' && (
                <>Waiting for approval… · Expires in {remaining}</>
              )}
              {deviceState.status === 'expired' && (
                <>Code expired. No session was granted.</>
              )}
              {deviceState.status === 'denied' && (
                <>Sign-in request was denied on the other device.</>
              )}
            </div>
          </div>

          <p className="passkey-hint" style={{ marginTop: 12, marginBottom: 16 }}>
            On a device that is already signed in, open <strong>More → Approve a device…</strong>{' '}
            (or <strong>Settings → Approve a device</strong>), enter this code, verify this
            browser&apos;s details, and confirm.
          </p>

          <div className="device-login-actions">
            {deviceState.status !== 'waiting' && (
              <button
                type="button"
                className="primary"
                disabled={deviceBusy}
                onClick={() => void startDeviceSignIn()}
                style={{ width: '100%' }}
              >
                {deviceBusy ? 'Generating…' : 'Generate new code'}
              </button>
            )}
            <button
              type="button"
              className="passkey-token-submit"
              disabled={deviceBusy}
              onClick={() => {
                setDeviceState(null);
                setError(null);
                setStatusNote(null);
              }}
              style={{ width: '100%' }}
            >
              Back to access token
            </button>
          </div>
        </div>
      </div>
    );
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
              disabled={busy || passkeyBusy || deviceBusy}
              onClick={() => void signInWithPasskey()}
            >
              <Icon name="key" size={16} />
              <span>{passkeyBusy ? 'Waiting for passkey…' : 'Sign in with passkey'}</span>
            </button>
            <button
              type="button"
              className="passkey-token-submit device-auth-btn"
              disabled={busy || passkeyBusy || deviceBusy}
              onClick={() => void startDeviceSignIn()}
            >
              <Icon name="laptop" size={16} />
              <span>{deviceBusy ? 'Starting…' : 'Sign in with another device'}</span>
            </button>
            <div className="login-divider" aria-hidden="true">
              <span>or use your access token</span>
            </div>
          </>
        )}

        {!passkeySupport.supported && passkeySupport.reason === 'insecure_context' && (
          <div className="passkey-note" role="note">
            <strong>Passkeys need HTTPS.</strong> Passkeys (Face ID / Touch ID) work over HTTPS or{' '}
            <code>localhost</code>, not plain HTTP on a LAN or Tailscale IP. Over plain HTTP, use{' '}
            <button
              type="button"
              className="inline-link-btn"
              disabled={busy || passkeyBusy || deviceBusy}
              onClick={() => void startDeviceSignIn()}
            >
              device approval
            </button>{' '}
            from an already signed-in browser, or sign in with your access token below.
          </div>
        )}

        {!passkeySupport.supported && passkeySupport.reason === 'ip_hostname' && (
          <div className="passkey-note" role="note">
            <strong>Passkeys need a hostname.</strong> Passkeys cannot be bound to an IP address (
            <code>{passkeySupport.hostname}</code>). Open PocketAgent over HTTPS on a hostname (or{' '}
            <code>localhost</code>) to use passkeys, or use{' '}
            <button
              type="button"
              className="inline-link-btn"
              disabled={busy || passkeyBusy || deviceBusy}
              onClick={() => void startDeviceSignIn()}
            >
              device approval
            </button>{' '}
            or your access token below.
          </div>
        )}

        {passkeySupport.supported && !hasPasskeys && hasPasskeysOtherHost && (
          <div className="passkey-note" role="note">
            No passkey is registered for <code>{passkeySupport.hostname}</code>. Passkeys are bound
            to the hostname — sign in with another device or your access token below to add one in
            Settings for this address.
          </div>
        )}

        {!canUsePasskey && (
          <>
            <button
              type="button"
              className="passkey-token-submit device-auth-btn"
              style={{ marginTop: 0 }}
              disabled={busy || passkeyBusy || deviceBusy}
              onClick={() => void startDeviceSignIn()}
            >
              <Icon name="laptop" size={16} />
              <span>{deviceBusy ? 'Starting…' : 'Sign in with another device'}</span>
            </button>
            <div className="login-divider" aria-hidden="true">
              <span>or use your access token</span>
            </div>
          </>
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
            disabled={busy || passkeyBusy || deviceBusy}
          />
        </div>

        <button
          type="submit"
          className={canUsePasskey ? 'passkey-token-submit' : 'primary'}
          disabled={busy || passkeyBusy || deviceBusy || token.length === 0}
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
