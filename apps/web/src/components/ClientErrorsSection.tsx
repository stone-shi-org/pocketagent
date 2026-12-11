import { useCallback, useEffect, useState } from 'react';
import type { ClientErrorDevice, ClientErrorRecord } from '@pocketagent/protocol';
import { api, ApiError } from '../api/client.js';
import { formatUserAgentSummary } from '../agent/device-auth.js';
import { ConfirmDialog } from './ConfirmDialog.js';

interface Props {
  onApiError: (error: unknown) => void;
  scope?: 'server' | 'hub';
}

const KIND_LABELS: Record<ClientErrorRecord['kind'], string> = {
  react_error: 'React render crash',
  window_error: 'Uncaught error',
  unhandled_rejection: 'Unhandled rejection',
  chunk_load_error: 'Stale bundle / chunk error',
};

/**
 * Origin-scoped viewer for frontend crash & unhandled error logs collected by
 * `apps/server` or `apps/hub` (`GET /api/client-errors`, `DELETE /api/client-errors`).
 */
export function ClientErrorsSection({ onApiError, scope = 'server' }: Props): JSX.Element {
  const [errors, setErrors] = useState<ClientErrorRecord[] | null>(null);
  const [total, setTotal] = useState(0);
  const [deviceFilter, setDeviceFilter] = useState<'all' | ClientErrorDevice>('all');
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await api.listClientErrors({
        limit: 100,
        ...(deviceFilter !== 'all' ? { device: deviceFilter } : {}),
      });
      setErrors(res.errors);
      setTotal(res.total);
      setLoadError(null);
    } catch (err) {
      onApiError(err);
      setLoadError(err instanceof ApiError ? err.message : 'Could not load frontend crash logs.');
    }
  }, [deviceFilter, onApiError]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleClear(): Promise<void> {
    setBusy(true);
    setLoadError(null);
    setNotice(null);
    try {
      const res = await api.clearClientErrors();
      setConfirmClear(false);
      setNotice(`Cleared ${res.deleted} recorded crash log${res.deleted === 1 ? '' : 's'}.`);
      await load();
    } catch (err) {
      onApiError(err);
      setLoadError(err instanceof ApiError ? err.message : 'Could not clear crash logs.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="auth-sessions-head" style={{ flexWrap: 'wrap', gap: '8px' }}>
        <p className="transport-hint" style={{ margin: 0 }}>
          {scope === 'hub'
            ? 'Browser crashes, unhandled rejections, and stale-chunk errors captured across desktop and mobile clients signed into this Hub.'
            : 'Browser crashes, unhandled rejections, and stale-chunk errors captured across desktop and mobile clients signed into this server.'}
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
          <select
            className="settings-select"
            aria-label="Filter crash logs by device"
            value={deviceFilter}
            onChange={(e) => setDeviceFilter(e.target.value as 'all' | ClientErrorDevice)}
            disabled={busy}
          >
            <option value="all">All devices</option>
            <option value="desktop">Desktop</option>
            <option value="mobile">Mobile / iPhone</option>
          </select>
          <button
            type="button"
            className="planner-btn"
            disabled={busy}
            onClick={() => void load()}
          >
            Refresh
          </button>
          <a
            className="planner-btn"
            href="/api/client-errors?format=jsonl&limit=500"
            download="client-errors.jsonl"
            style={{ textDecoration: 'none' }}
          >
            Export JSONL
          </a>
          <button
            type="button"
            className="planner-btn danger"
            disabled={busy || total === 0}
            onClick={() => setConfirmClear(true)}
          >
            Clear
          </button>
        </div>
      </div>

      {loadError && (
        <div className="error-box" role="alert">
          {loadError}
        </div>
      )}

      {notice && (
        <div className="passkey-note" role="status">
          {notice}
        </div>
      )}

      {errors === null ? (
        <div className="spinner">Loading…</div>
      ) : errors.length === 0 ? (
        <p className="planner-row-meta">
          No frontend crash logs recorded{deviceFilter !== 'all' ? ` for ${deviceFilter}` : ''}.
        </p>
      ) : (
        <>
          <p className="planner-row-meta" style={{ marginTop: '6px' }}>
            Showing {errors.length} of {total} recorded event{total === 1 ? '' : 's'} (newest first).
          </p>
          {errors.map((item) => (
            <div
              key={item.id}
              className="planner-model-row"
              style={{ flexDirection: 'column', alignItems: 'stretch', gap: '6px' }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'baseline',
                  flexWrap: 'wrap',
                  gap: '6px',
                }}
              >
                <div>
                  <strong>{KIND_LABELS[item.kind]}</strong>{' '}
                  <span className="settings-badge">{item.device}</span>{' '}
                  {item.boundary && <span className="settings-badge">{item.boundary}</span>}
                </div>
                <span className="planner-row-meta">
                  {new Date(item.ts).toLocaleString()}
                </span>
              </div>

              <div
                style={{
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                  fontSize: '12px',
                  wordBreak: 'break-word',
                }}
              >
                {item.name ? `${item.name}: ` : ''}
                {item.message}
              </div>

              <div className="planner-row-meta">
                {formatUserAgentSummary(item.userAgent)}
                {item.viewport ? ` · ${item.viewport}` : ''}
                {item.route ? ` · route ${item.route}` : ''}
                {item.appVersion ? ` · build ${item.appVersion}` : ''}
                {item.sessionPrefix ? ` · session ${item.sessionPrefix}…` : ''}
              </div>

              {(item.stack || item.componentStack || item.source || item.userAgent || item.extra) && (
                <details>
                  <summary className="planner-row-meta" style={{ cursor: 'pointer' }}>
                    Stack &amp; details
                  </summary>
                  <pre
                    style={{
                      marginTop: '6px',
                      padding: '8px 10px',
                      maxHeight: '220px',
                      overflow: 'auto',
                      borderRadius: '6px',
                      background: 'var(--bg)',
                      border: '1px solid var(--border)',
                      fontSize: '11px',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {[
                      item.source ? `Source: ${item.source}` : null,
                      item.userAgent ? `User-Agent: ${item.userAgent}` : null,
                      item.extra ? `Extra: ${JSON.stringify(item.extra)}` : null,
                      item.stack ? `\nStack:\n${item.stack}` : null,
                      item.componentStack ? `\nComponent stack:${item.componentStack}` : null,
                    ]
                      .filter(Boolean)
                      .join('\n')}
                  </pre>
                </details>
              )}
            </div>
          ))}
        </>
      )}

      {confirmClear && (
        <ConfirmDialog
          title="Clear frontend crash logs?"
          body={`This permanently removes all ${total} recorded browser crash logs from the database.`}
          confirmLabel="Clear logs"
          busy={busy}
          onConfirm={() => void handleClear()}
          onCancel={() => setConfirmClear(false)}
        />
      )}
    </>
  );
}
