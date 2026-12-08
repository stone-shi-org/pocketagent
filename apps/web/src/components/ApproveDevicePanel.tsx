import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { DeviceAuthPendingInfo } from '@pocketagent/protocol';
import { api, ApiError } from '../api/client.js';
import {
  formatDeviceCodeInput,
  formatRemainingTime,
  formatUserAgentSummary,
} from '../agent/device-auth.js';
import { Icon } from './Icon.js';

interface Props {
  onApiError: (error: unknown) => void;
  /** Whether this bundle is served by a Hub or directly by a backend. */
  scope?: 'server' | 'hub';
  /** Called after a device sign-in request is approved so sibling session lists can refresh. */
  onApproved?: () => void;
  /** Focus the code input on mount (used inside the overflow-menu modal). */
  autoFocus?: boolean;
  /** Test seam for SSR rendering without jsdom. */
  pendingOverride?: DeviceAuthPendingInfo | null;
}

/**
 * PA-224: Two-step device approval form ("Approve a device").
 *
 * Uses the origin-level `api` singleton (like `LoginPage` and
 * `PasskeysSection`) rather than `useHostApi()`: behind a Hub, browsers sign in
 * to the Hub origin, and `/h/<id>/api/auth/device/*` is refused by the proxy.
 *
 * Step 1 looks up the code via `POST /api/auth/device/lookup` (code in body,
 * never in URL) so the operator sees the requesting device's User-Agent, IP,
 * and request time before confirming Step 2 (`POST /api/auth/device/approve`
 * or `POST /api/auth/device/deny`).
 */
export function ApproveDevicePanel({
  onApiError,
  scope = 'server',
  onApproved,
  autoFocus = false,
  pendingOverride = null,
}: Props): JSX.Element {
  const [code, setCode] = useState('');
  const [pending, setPending] = useState<DeviceAuthPendingInfo | null>(pendingOverride);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (autoFocus && pending === null) {
      inputRef.current?.focus();
    }
  }, [autoFocus, pending]);

  useEffect(() => {
    if (!pending) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [pending]);

  async function lookupCode(event: FormEvent): Promise<void> {
    event.preventDefault();
    const cleaned = code.replace(/[^A-Za-z0-9]/g, '');
    if (busy || cleaned.length === 0) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.lookupDeviceLogin({ userCode: code });
      setPending(res.request);
      setNow(Date.now());
    } catch (err) {
      onApiError(err);
      setError(
        err instanceof ApiError
          ? err.status === 429
            ? 'Too many attempts. Wait a minute and try again.'
            : err.message
          : 'Could not look up that code.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function approve(): Promise<void> {
    if (busy || !pending) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.approveDeviceLogin({ userCode: pending.userCode });
      const label = formatUserAgentSummary(res.userAgent);
      setPending(null);
      setCode('');
      setNotice(
        `Approved ${label} (${res.ip}). The other browser will finish signing in automatically.`,
      );
      onApproved?.();
    } catch (err) {
      onApiError(err);
      setError(
        err instanceof ApiError
          ? err.status === 429
            ? 'Too many attempts. Wait a minute and try again.'
            : err.message
          : 'Could not approve that device.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function deny(): Promise<void> {
    if (busy || !pending) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.denyDeviceLogin({ userCode: pending.userCode });
      setPending(null);
      setCode('');
      setNotice('Device sign-in request denied.');
    } catch (err) {
      onApiError(err);
      setError(
        err instanceof ApiError
          ? err.status === 429
            ? 'Too many attempts. Wait a minute and try again.'
            : err.message
          : 'Could not deny that request.',
      );
    } finally {
      setBusy(false);
    }
  }

  const remaining = pending ? formatRemainingTime(pending.expiresAt, now) : null;
  const expired = pending !== null && pending.expiresAt <= now;

  return (
    <div className="device-approve-panel">
      <p className="transport-hint" style={{ marginBottom: 10 }}>
        {scope === 'hub'
          ? 'Sign in another browser to this Hub without typing the Hub access token. Works over plain HTTP (LAN or Tailscale) as well as HTTPS.'
          : 'Sign in another browser to this server without typing your access token. Works over plain HTTP (LAN or Tailscale) as well as HTTPS.'}{' '}
        On the new device, choose <strong>Sign in with another device</strong> and enter the
        8-character code shown there.
      </p>

      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      {notice && (
        <div className="passkey-note" role="status">
          {notice}
        </div>
      )}

      {pending ? (
        <div className="device-review-card" role="region" aria-label="Device sign-in details">
          <div className="device-review-head">
            <Icon name="laptop" size={18} />
            <strong>{formatUserAgentSummary(pending.userAgent)}</strong>
            <span className="settings-badge">
              {expired ? 'Expired' : `Expires in ${remaining}`}
            </span>
          </div>
          <dl className="device-review-meta">
            <div>
              <dt>Code</dt>
              <dd>
                <code>{pending.userCode}</code>
              </dd>
            </div>
            <div>
              <dt>IP address</dt>
              <dd>
                <code>{pending.ip}</code>
              </dd>
            </div>
            <div>
              <dt>Requested</dt>
              <dd>{new Date(pending.createdAt).toLocaleString()}</dd>
            </div>
            <div>
              <dt>User-Agent</dt>
              <dd className="device-review-ua">{pending.userAgent ?? 'Not reported'}</dd>
            </div>
          </dl>
          <p className="transport-hint" style={{ margin: '10px 0 12px' }}>
            Only approve if you started this sign-in yourself. Approving grants a full login
            session on this {scope === 'hub' ? 'Hub' : 'server'}.
          </p>
          <div className="device-review-actions">
            <button
              type="button"
              className="primary"
              disabled={busy || expired}
              onClick={() => void approve()}
            >
              <Icon name="check" size={15} />
              <span>{busy ? 'Approving…' : 'Approve device'}</span>
            </button>
            <button
              type="button"
              className="danger"
              disabled={busy || expired}
              onClick={() => void deny()}
            >
              Deny
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setPending(null);
                setError(null);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <form className="device-approve-form" onSubmit={(e) => void lookupCode(e)}>
          <input
            ref={inputRef}
            type="text"
            className="settings-input device-code-input"
            value={code}
            maxLength={9}
            autoCapitalize="characters"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="XXXX-XXXX"
            aria-label="Device sign-in code"
            disabled={busy}
            onChange={(e) => setCode(formatDeviceCodeInput(e.target.value))}
          />
          <button
            type="submit"
            className="primary"
            disabled={busy || code.replace(/[^A-Za-z0-9]/g, '').length < 4}
          >
            {busy ? 'Checking…' : 'Review device'}
          </button>
        </form>
      )}
    </div>
  );
}
