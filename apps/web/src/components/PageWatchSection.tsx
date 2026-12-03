import { useCallback, useEffect, useState } from 'react';
import type { PageWatchTokenSummary } from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { CopyButton } from './CopyButton.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';

interface Props {
  onApiError: (error: unknown) => void;
}

/**
 * PA-215: Page Watch Chrome extension pairing and `pax_` token management.
 *
 * Pairing uses a short-lived one-time code minted exclusively by a browser
 * cookie session (`POST /api/auth/page-watch/pair-code`). The pinned Chrome
 * extension exchanges it once for a `pax_` token accepted only on
 * `/api/page-watch/*`. Only a sha256 digest and clear prefix are stored, so
 * tokens cannot be revealed later and revocation takes effect on the next
 * request.
 */
export function PageWatchSection({ onApiError }: Props): JSX.Element {
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const [tokens, setTokens] = useState<PageWatchTokenSummary[] | null>(null);
  const [extensionId, setExtensionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [label, setLabel] = useState('');
  const [pairing, setPairing] = useState<{ code: string; label: string; expiresAt: number } | null>(null);
  const [confirming, setConfirming] = useState<PageWatchTokenSummary | null>(null);

  const remoteHost = endpoint.basePath !== '';

  const load = useCallback(async () => {
    try {
      const res = await api.listPageWatchTokens();
      setTokens(res.tokens);
      setExtensionId(res.extensionId);
      setError(null);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not load Page Watch extensions.');
    }
  }, [api, onApiError]);

  useEffect(() => {
    void load();
  }, [load]);

  async function generateCode(): Promise<void> {
    setBusy(true);
    try {
      const res = await api.createPageWatchPairingCode({ label: label.trim() || 'Chrome Extension' });
      setPairing(res);
      setLabel('');
      setError(null);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not create pairing code.');
    } finally {
      setBusy(false);
    }
  }

  async function revoke(token: PageWatchTokenSummary): Promise<void> {
    setBusy(true);
    try {
      await api.revokePageWatchToken(token.id);
      setConfirming(null);
      await load();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not revoke that extension token.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <p className="transport-hint" style={{ marginBottom: 10 }}>
        Pair the PocketAgent Page Watch Chrome extension to stream watched-tab DOM changes into a
        read-only Pocket Agent chat. Extension tokens (<code>pax_…</code>) work only on{' '}
        <code>/api/page-watch/*</code> from the pinned extension ID.
      </p>

      {extensionId ? (
        <p className="planner-row-meta" style={{ marginBottom: 10 }}>
          Pinned extension ID: <code>{extensionId}</code>
        </p>
      ) : (
        <p className="warn-callout" role="status" style={{ marginBottom: 10 }}>
          <code>POCKETAGENT_EXTENSION_ID</code> is not set. Set it to your unpacked Chrome extension
          ID and restart before pairing or opening the side panel.
        </p>
      )}

      {remoteHost && (
        <p className="transport-hint" style={{ marginBottom: 10 }}>
          This host is reached through a Hub. Page Watch v1 connects directly to the backend, so
          open this backend directly in your browser to mint a pairing code.
        </p>
      )}

      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      {pairing && (
        <div className="settings-row settings-row-stacked" role="status" data-testid="page-watch-pairing-code">
          <div className="settings-row-info">
            <label className="settings-row-label">Pairing code for {pairing.label}</label>
            <p className="transport-hint">
              Enter this one-time code in the Page Watch Chrome extension before{' '}
              {new Date(pairing.expiresAt).toLocaleTimeString()}. Once exchanged, the extension
              token is never shown again.
            </p>
          </div>
          <div className="settings-row-control">
            <div className="endpoint-url">
              <code data-testid="page-watch-code-value">{pairing.code}</code>
              <CopyButton text={pairing.code} label="Copy code" />
            </div>
          </div>
          <button
            type="button"
            className="planner-btn"
            onClick={() => {
              setPairing(null);
              void load();
            }}
          >
            Done
          </button>
        </div>
      )}

      {tokens === null ? (
        <div className="spinner">Loading…</div>
      ) : tokens.length === 0 ? (
        <p className="planner-row-meta">No paired Chrome extensions.</p>
      ) : (
        tokens.map((tok) => (
          <div key={tok.id} className="planner-model-row">
            <span>
              <strong>{tok.label}</strong>
              <br />
              <span className="planner-row-meta">
                <code>{tok.tokenPrefix}…</code> · Paired {new Date(tok.createdAt).toLocaleString()}
              </span>
              <br />
              <span className="planner-row-meta">
                {tok.lastSeenAt === null
                  ? 'Never used'
                  : `Last seen ${new Date(tok.lastSeenAt).toLocaleString()}${
                      tok.lastSeenIp === null ? '' : ` from ${tok.lastSeenIp}`
                    }`}
              </span>
            </span>
            <button type="button" className="planner-btn" disabled={busy} onClick={() => setConfirming(tok)}>
              Revoke
            </button>
          </div>
        ))
      )}

      <div className="settings-row settings-row-stacked">
        <div className="settings-row-info">
          <label className="settings-row-label" htmlFor="page-watch-label">
            Pair a Chrome extension
          </label>
        </div>
        <div className="settings-row-control">
          <input
            id="page-watch-label"
            type="text"
            className="settings-input"
            placeholder="Name, e.g. Work Chrome"
            value={label}
            maxLength={80}
            onChange={(e) => setLabel(e.target.value)}
          />
          <button
            type="button"
            className="planner-btn"
            style={{ marginTop: 8 }}
            disabled={busy || remoteHost || label.trim() === ''}
            onClick={() => void generateCode()}
          >
            Generate pairing code
          </button>
        </div>
      </div>

      {confirming && (
        <ConfirmDialog
          title={`Revoke ${confirming.label}?`}
          body="That Chrome extension stops reaching /api/page-watch/* on its very next request. Existing chats stay in your Pocket Agent history."
          confirmLabel="Revoke"
          busy={busy}
          onConfirm={() => void revoke(confirming)}
          onCancel={() => setConfirming(null)}
        />
      )}
    </>
  );
}
