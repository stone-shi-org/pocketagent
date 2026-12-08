import { useCallback, useEffect, useState } from 'react';
import type { AuthSessionSummary } from '@pocketagent/protocol';
import { api, ApiError } from '../api/client.js';
import { formatUserAgentSummary } from '../agent/device-auth.js';
import { ConfirmDialog } from './ConfirmDialog.js';

interface Props {
  onApiError: (error: unknown) => void;
  /** Whether this bundle is served by a Hub or directly by a backend. */
  scope?: 'server' | 'hub';
  /** Incrementing this triggers a reload (e.g. shortly after approving a new device). */
  refreshTrigger?: number;
  /** Test seam for SSR rendering without jsdom. */
  sessionsOverride?: AuthSessionSummary[] | null;
}

/**
 * PA-224: Lists active browser login sessions for this origin (standalone
 * backend or Hub) and lets the operator sign out any individual device.
 *
 * Uses the origin-level `api` singleton (like `PasskeysSection` and
 * `ApproveDevicePanel`): behind a Hub, browser sessions live on the Hub origin
 * (`hub_sessions`) and `/h/<id>/api/auth/sessions*` is refused by the proxy.
 */
export function AuthSessionsSection({
  onApiError,
  scope = 'server',
  refreshTrigger = 0,
  sessionsOverride,
}: Props): JSX.Element {
  const [sessions, setSessions] = useState<AuthSessionSummary[] | null>(
    sessionsOverride === undefined ? null : sessionsOverride,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<AuthSessionSummary | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.listAuthSessions();
      setSessions(res.sessions);
      setError(null);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not load active sessions.');
    }
  }, [onApiError]);

  useEffect(() => {
    if (sessionsOverride !== undefined) return;
    void load();
  }, [load, refreshTrigger, sessionsOverride]);

  async function revoke(session: AuthSessionSummary): Promise<void> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.revokeAuthSession(session.id);
      setConfirming(null);
      if (res.revokedCurrent) {
        // Trigger the app's existing 401 handler so this browser immediately
        // drops back to LoginPage without threading a separate logout callback.
        onApiError(new ApiError('Signed out.', 401, 'unauthorized'));
        return;
      }
      setNotice(`Signed out ${formatUserAgentSummary(session.userAgent)} (${session.idPrefix}…).`);
      await load();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not sign out that session.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="auth-sessions-head">
        <p className="transport-hint" style={{ margin: 0 }}>
          {scope === 'hub'
            ? 'Browsers currently signed into this Hub origin. Signing a device out revokes its session immediately.'
            : 'Browsers currently signed into this server. Signing a device out revokes its session immediately.'}
        </p>
        <button
          type="button"
          className="planner-btn"
          disabled={busy}
          onClick={() => void load()}
        >
          Refresh
        </button>
      </div>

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

      {sessions === null ? (
        <div className="spinner">Loading…</div>
      ) : sessions.length === 0 ? (
        <p className="planner-row-meta">No active browser sessions.</p>
      ) : (
        sessions.map((s) => (
          <div key={s.id} className="planner-model-row">
            <span className="auth-session-info">
              <strong>{formatUserAgentSummary(s.userAgent)}</strong>
              {s.current && <span className="settings-badge">This device</span>}
              <br />
              <span className="planner-row-meta">
                <code>{s.idPrefix}…</code> · signed in {new Date(s.createdAt).toLocaleString()} ·
                last seen {new Date(s.lastSeenAt).toLocaleString()}
              </span>
              {s.userAgent && (
                <>
                  <br />
                  <span className="planner-row-meta auth-session-ua">{s.userAgent}</span>
                </>
              )}
            </span>
            <div className="passkey-row-actions">
              <button
                type="button"
                className="planner-btn"
                disabled={busy}
                onClick={() => setConfirming(s)}
              >
                Sign out
              </button>
            </div>
          </div>
        ))
      )}

      {confirming && (
        <ConfirmDialog
          title={
            confirming.current
              ? 'Sign out this device?'
              : `Sign out ${formatUserAgentSummary(confirming.userAgent)}?`
          }
          body={
            confirming.current
              ? 'This will end your current browser session and return you to the login screen.'
              : 'That browser will be signed out immediately and receive 401 on its next request.'
          }
          confirmLabel="Sign out"
          busy={busy}
          onConfirm={() => void revoke(confirming)}
          onCancel={() => setConfirming(null)}
        />
      )}
    </>
  );
}
