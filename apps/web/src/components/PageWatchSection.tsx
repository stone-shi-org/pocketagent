import { useCallback, useEffect, useState } from 'react';
import type {
  BrowserContextStatusResponse,
  PageWatchTokenSummary,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { CopyButton } from './CopyButton.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';

interface Props {
  onApiError: (error: unknown) => void;
}

function formatAgeShort(ts: number): string {
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 5) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  return `${hr}h ago`;
}

/**
 * Browser Context & Audio Bridge (Chrome extension) pairing (`pax_` tokens)
 * and live in-memory CoderPad / audio transcript status.
 *
 * Pairing uses a short-lived one-time code minted exclusively by a browser
 * cookie session (`POST /api/auth/page-watch/pair-code`). The pinned Chrome
 * extension exchanges it once for a `pax_` token accepted only on
 * `/api/page-watch/*`. Captured CoderPad code and speech transcripts stay
 * strictly in memory on the server and are never written to SQLite.
 */
export function PageWatchSection({ onApiError }: Props): JSX.Element {
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const [tokens, setTokens] = useState<PageWatchTokenSummary[] | null>(null);
  const [extensionId, setExtensionId] = useState<string | null>(null);
  const [contextStatus, setContextStatus] = useState<BrowserContextStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [label, setLabel] = useState('');
  const [pairing, setPairing] = useState<{ code: string; label: string; expiresAt: number } | null>(null);
  const [confirming, setConfirming] = useState<PageWatchTokenSummary | null>(null);

  const remoteHost = endpoint.basePath !== '';

  const load = useCallback(async () => {
    try {
      const [tokRes, statusRes] = await Promise.all([
        api.listPageWatchTokens(),
        api.getBrowserContextStatus().catch(() => null),
      ]);
      setTokens(tokRes.tokens);
      setExtensionId(tokRes.extensionId);
      setContextStatus(statusRes);
      setError(null);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not load Browser Context settings.');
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

  async function clearCachedContext(): Promise<void> {
    setClearing(true);
    try {
      await api.clearBrowserContext();
      await load();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not clear cached browser context.');
    } finally {
      setClearing(false);
    }
  }

  const coderpad = contextStatus?.coderpad ?? null;
  const tabs = contextStatus?.tabs ?? null;
  const audio = contextStatus?.audio ?? null;
  const questionCount = contextStatus?.questions.length ?? 0;
  const hasCachedContext = Boolean(
    coderpad?.connected ||
      (tabs && tabs.totalCount > 0) ||
      (audio && audio.utteranceCount > 0) ||
      questionCount > 0,
  );

  return (
    <>
      <p className="transport-hint" style={{ marginBottom: 10 }}>
        Pair the PocketAgent Chrome extension to let Pocket Agent and MCP coding agents read open
        Chrome tabs on demand, inspect live CoderPad.io workspaces, and access optional tab/mic
        audio transcripts. Extension tokens (<code>pax_…</code>) work only on{' '}
        <code>/api/page-watch/*</code> from the pinned extension ID, and captured context is kept in
        memory only.
      </p>

      {extensionId ? (
        <p className="planner-row-meta" style={{ marginBottom: 10 }}>
          Pinned extension ID: <code>{extensionId}</code>
        </p>
      ) : (
        <p className="warn-callout" role="status" style={{ marginBottom: 10 }}>
          <code>POCKETAGENT_EXTENSION_ID</code> is not set. Set it to your unpacked Chrome extension
          ID and restart before pairing.
        </p>
      )}

      {remoteHost && (
        <p className="transport-hint" style={{ marginBottom: 10 }}>
          This host is reached through a Hub. The Chrome extension connects directly to the backend, so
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
              Enter this one-time code in the Chrome extension popup before{' '}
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

      <div className="browser-context-status-card" data-testid="browser-context-status-card">
        <div className="browser-context-status-header">
          <div>
            <strong className="settings-row-label">Live Browser Context (in-memory)</strong>
            <p className="transport-hint">
              Available to Pocket Agent chats and MCP clients via{' '}
              <code>list_open_browser_tabs</code>, <code>read_open_browser_tab</code>,{' '}
              <code>get_coderpad_snapshot</code>, and <code>get_live_audio_transcript</code>.
            </p>
          </div>
          <div className="browser-context-status-actions">
            <button
              type="button"
              className="planner-btn"
              disabled={clearing}
              onClick={() => void load()}
            >
              Refresh
            </button>
            <button
              type="button"
              className="planner-btn"
              data-testid="browser-context-clear-btn"
              disabled={clearing || !hasCachedContext}
              onClick={() => void clearCachedContext()}
            >
              {clearing ? 'Clearing…' : 'Clear cached context'}
            </button>
          </div>
        </div>

        <div className="browser-context-status-grid">
          <div className="browser-context-status-item">
            <span className="browser-context-status-key">CoderPad.io</span>
            {coderpad?.connected ? (
              <span className="browser-context-status-val is-live">
                Connected · {coderpad.activeFile ?? 'pad'} ({coderpad.filesCount}{' '}
                {coderpad.filesCount === 1 ? 'file' : 'files'}
                {coderpad.hasProgramOutput ? ' · output' : ''}
                {' · '}
                {formatAgeShort(coderpad.updatedAt)})
              </span>
            ) : (
              <span className="browser-context-status-val">Not connected</span>
            )}
          </div>
          <div className="browser-context-status-item">
            <span className="browser-context-status-key">Open Chrome tabs</span>
            {tabs && tabs.totalCount > 0 ? (
              <span
                className={`browser-context-status-val${tabs.commandBridgeOnline ? ' is-live' : ''}`}
              >
                {tabs.totalCount} synced · {tabs.readableCount} readable ·{' '}
                {tabs.commandBridgeOnline ? 'reader online' : 'reader offline'}
                {tabs.updatedAt ? ` · ${formatAgeShort(tabs.updatedAt)}` : ''}
              </span>
            ) : (
              <span className="browser-context-status-val">
                {tabs?.commandBridgeOnline ? 'Reader online (no external tabs)' : 'Not synced'}
              </span>
            )}
          </div>
          <div className="browser-context-status-item">
            <span className="browser-context-status-key">Audio transcript</span>
            <span className="browser-context-status-val">
              {audio
                ? audio.utteranceCount > 0
                  ? `${audio.utteranceCount} ${audio.utteranceCount === 1 ? 'utterance' : 'utterances'}${
                      audio.lastUtteranceAt ? ` · ${formatAgeShort(audio.lastUtteranceAt)}` : ''
                    }`
                  : audio.voiceEnabled
                    ? 'Ready (no utterances yet)'
                    : 'Voice STT not configured'
                : '—'}
            </span>
          </div>
          <div className="browser-context-status-item">
            <span className="browser-context-status-key">Detected questions</span>
            <span className="browser-context-status-val">
              {questionCount > 0 ? `${questionCount} active` : 'None'}
            </span>
          </div>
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
