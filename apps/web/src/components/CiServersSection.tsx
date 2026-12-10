import { useCallback, useEffect, useState } from 'react';
import type {
  CiConnectionKind,
  CiConnectionSummary,
  TestCiConnectionResponse,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Icon } from './Icon.js';
import { formatRelative } from './StatusBadge.js';

interface Props {
  onApiError: (error: unknown) => void;
}

interface FormState {
  kind: CiConnectionKind;
  label: string;
  baseUrl: string;
  sshHost: string;
  token: string;
}

function blankForm(): FormState {
  return {
    kind: 'bamboo',
    label: '',
    baseUrl: '',
    sshHost: '',
    token: '',
  };
}

function formFor(conn: CiConnectionSummary): FormState {
  return {
    kind: conn.kind,
    label: conn.label,
    baseUrl: conn.baseUrl,
    sshHost: conn.sshHost ?? '',
    // Always empty on edit: tokens are write-only and never revealed; blank
    // keeps the stored token.
    token: '',
  };
}

function kindLabel(kind: CiConnectionKind): string {
  return kind === 'forgejo' ? 'Forgejo' : 'Bamboo';
}

/**
 * PA-259 / PA-260: Settings → CI servers section.
 *
 * Manages encrypted CI server connections (`ci_connections`) for Bamboo and
 * Forgejo Actions with write-only access tokens (blank keeps the stored token;
 * no reveal route) and an inline Test button calling
 * `POST /api/ci/connections/:id/test`. Follows the PA-28 `encryptionAvailable`
 * pattern when `POCKETAGENT_SETTINGS_ENC_KEY` is unset.
 */
export function CiServersSection({ onApiError }: Props): JSX.Element {
  const api = useHostApi();
  const [connections, setConnections] = useState<CiConnectionSummary[] | null>(null);
  const [encryptionAvailable, setEncryptionAvailable] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** `null` = closed, `'new'` = create, otherwise the connection id being edited. */
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(blankForm);
  const [confirmingDelete, setConfirmingDelete] = useState<CiConnectionSummary | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, TestCiConnectionResponse | 'testing'>
  >({});

  const load = useCallback(async () => {
    try {
      const res = await api.listCiConnections();
      setConnections(res.connections);
      setEncryptionAvailable(res.encryptionAvailable);
      setError(null);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not load CI servers.');
    }
  }, [api, onApiError]);

  useEffect(() => {
    void load();
  }, [load]);

  function patch(next: Partial<FormState>): void {
    setForm((prev) => ({ ...prev, ...next }));
  }

  function openCreate(): void {
    setForm(blankForm());
    setEditing('new');
    setError(null);
  }

  function openEdit(conn: CiConnectionSummary): void {
    setForm(formFor(conn));
    setEditing(conn.id);
    setError(null);
  }

  const problem = ((): string | null => {
    if (form.label.trim().length === 0) return 'A label is required.';
    if (form.baseUrl.trim().length === 0) return 'A base URL is required.';
    if (editing === 'new' && form.token.trim().length === 0) {
      return 'An access token is required.';
    }
    return null;
  })();

  async function save(): Promise<void> {
    if (problem !== null || editing === null) return;
    setBusy(true);
    setError(null);
    try {
      if (editing === 'new') {
        await api.createCiConnection({
          kind: form.kind,
          label: form.label.trim(),
          baseUrl: form.baseUrl.trim(),
          ...(form.kind === 'forgejo' && form.sshHost.trim()
            ? { sshHost: form.sshHost.trim() }
            : {}),
          token: form.token.trim(),
        });
      } else {
        const trimmedToken = form.token.trim();
        await api.updateCiConnection(editing, {
          label: form.label.trim(),
          baseUrl: form.baseUrl.trim(),
          ...(form.kind === 'forgejo' ? { sshHost: form.sshHost.trim() || null } : {}),
          ...(trimmedToken ? { token: trimmedToken } : {}),
        });
      }
      setEditing(null);
      setForm(blankForm());
      await load();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not save CI server.');
    } finally {
      setBusy(false);
    }
  }

  async function testSaved(id: string): Promise<void> {
    setTestResults((prev) => ({ ...prev, [id]: 'testing' }));
    try {
      const res = await api.testCiConnection(id);
      setTestResults((prev) => ({ ...prev, [id]: res }));
      await load();
    } catch (err) {
      onApiError(err);
      setTestResults((prev) => ({
        ...prev,
        [id]: {
          ok: false,
          message: err instanceof ApiError ? err.message : 'Test failed.',
          testedAt: Date.now(),
        },
      }));
    }
  }

  async function removeConfirmed(): Promise<void> {
    if (!confirmingDelete) return;
    const target = confirmingDelete;
    setBusy(true);
    setError(null);
    try {
      await api.deleteCiConnection(target.id);
      setConfirmingDelete(null);
      if (editing === target.id) setEditing(null);
      await load();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not remove CI server.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ci-servers-section">
      {!encryptionAvailable && (
        <div className="warn-callout" role="status">
          <p className="confirm-body">
            Set <code>POCKETAGENT_SETTINGS_ENC_KEY</code> in this server&rsquo;s environment and restart to add or re-key CI server tokens.
          </p>
        </div>
      )}

      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      {connections === null ? (
        <p className="transport-hint">Loading CI servers…</p>
      ) : connections.length === 0 ? (
        <p className="transport-hint">
          No CI servers configured yet. Add a Bamboo or Forgejo server to watch builds for commits agents push.
        </p>
      ) : (
        <ul className="provider-list" aria-label="Configured CI servers">
          {connections.map((conn) => {
            const testState = testResults[conn.id];
            return (
              <li key={conn.id} className="provider-row">
                <div className="provider-row-main">
                  <div className="provider-row-info">
                    <div className="provider-row-head">
                      <span className="provider-row-name">{conn.label}</span>
                      <span className="settings-badge">{kindLabel(conn.kind)}</span>
                      {!conn.decryptable && (
                        <span className="settings-badge ci-server-warn-badge">
                          Token unreadable
                        </span>
                      )}
                    </div>
                    <div className="provider-row-meta mono">{conn.baseUrl}</div>
                    {conn.sshHost && (
                      <div className="provider-row-meta">
                        SSH host: <code className="mono">{conn.sshHost}</code>
                      </div>
                    )}
                    <div className="provider-row-meta">
                      {conn.lastTestedAt !== null ? (
                        conn.lastError ? (
                          <span className="ci-server-status is-error">
                            Last test failed ({formatRelative(conn.lastTestedAt)}): {conn.lastError}
                          </span>
                        ) : (
                          <span className="ci-server-status is-ok">
                            Tested {formatRelative(conn.lastTestedAt)}
                          </span>
                        )
                      ) : (
                        <span>Not yet tested</span>
                      )}
                    </div>
                    {testState && testState !== 'testing' && (
                      <div
                        className={`ci-server-test-result ${testState.ok ? 'is-ok' : 'is-error'}`}
                        role="status"
                      >
                        {testState.message}
                      </div>
                    )}
                  </div>
                  <div className="provider-row-actions">
                    <button
                      type="button"
                      className="secondary-btn"
                      onClick={() => void testSaved(conn.id)}
                      disabled={busy || testState === 'testing' || !conn.decryptable}
                    >
                      {testState === 'testing' ? 'Testing…' : 'Test'}
                    </button>
                    <button
                      type="button"
                      className="secondary-btn"
                      onClick={() => openEdit(conn)}
                      disabled={busy}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="secondary-btn danger-text"
                      onClick={() => setConfirmingDelete(conn)}
                      disabled={busy}
                      aria-label={`Delete ${conn.label}`}
                    >
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {editing !== null ? (
        <form
          className="provider-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="settings-row settings-row-stacked">
            <label className="settings-row-label" htmlFor="ci-server-kind">
              Server type
            </label>
            <select
              id="ci-server-kind"
              className="settings-select"
              value={form.kind}
              disabled={busy || editing !== 'new'}
              onChange={(e) => patch({ kind: e.target.value as CiConnectionKind })}
            >
              <option value="bamboo">Bamboo</option>
              <option value="forgejo">Forgejo</option>
            </select>
            {form.kind === 'forgejo' && (
              <p className="transport-hint">
                Watches Forgejo Actions runs for agent pushes whose Git remote matches the base URL host (or optional SSH host). Requires a PAT with <code>read:repository</code> scope.
              </p>
            )}
          </div>

          <div className="settings-row settings-row-stacked">
            <label className="settings-row-label" htmlFor="ci-server-label">
              Label
            </label>
            <input
              id="ci-server-label"
              type="text"
              className="settings-input"
              value={form.label}
              placeholder={form.kind === 'forgejo' ? 'Forgejo' : 'Bamboo'}
              disabled={busy}
              onChange={(e) => patch({ label: e.target.value })}
            />
          </div>

          <div className="settings-row settings-row-stacked">
            <label className="settings-row-label" htmlFor="ci-server-url">
              Base URL
            </label>
            <input
              id="ci-server-url"
              type="url"
              className="settings-input mono"
              value={form.baseUrl}
              placeholder={
                form.kind === 'forgejo'
                  ? 'https://git.example.com'
                  : 'https://bamboo.example.com'
              }
              spellCheck={false}
              disabled={busy}
              onChange={(e) => patch({ baseUrl: e.target.value })}
            />
          </div>

          {form.kind === 'forgejo' && (
            <div className="settings-row settings-row-stacked">
              <label className="settings-row-label" htmlFor="ci-server-ssh-host">
                SSH host (optional)
              </label>
              <input
                id="ci-server-ssh-host"
                type="text"
                className="settings-input mono"
                value={form.sshHost}
                placeholder="git-ssh.example.com"
                spellCheck={false}
                disabled={busy}
                onChange={(e) => patch({ sshHost: e.target.value })}
              />
              <p className="transport-hint">
                Set if your Git SSH remotes use a different hostname than the HTTPS base URL above.
              </p>
            </div>
          )}

          <div className="settings-row settings-row-stacked">
            <label className="settings-row-label" htmlFor="ci-server-token">
              Access token
            </label>
            <input
              id="ci-server-token"
              type="password"
              className="settings-input mono"
              value={form.token}
              placeholder={
                editing === 'new'
                  ? form.kind === 'forgejo'
                    ? 'Forgejo PAT (read:repository)'
                    : 'Bamboo personal access token'
                  : 'Leave blank to keep stored token'
              }
              autoComplete="new-password"
              spellCheck={false}
              disabled={busy || (!encryptionAvailable && editing === 'new')}
              onChange={(e) => patch({ token: e.target.value })}
            />
            <p className="transport-hint">
              Stored encrypted on this server and never shown again. Leave blank when editing to keep the current token.
            </p>
          </div>

          <div className="dialog-actions">
            <button
              type="button"
              onClick={() => {
                setEditing(null);
                setForm(blankForm());
              }}
              disabled={busy}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="primary"
              disabled={
                busy ||
                problem !== null ||
                (!encryptionAvailable && (editing === 'new' || form.token.trim().length > 0))
              }
            >
              {busy ? 'Saving…' : editing === 'new' ? 'Add CI server' : 'Save changes'}
            </button>
          </div>
        </form>
      ) : (
        <div className="settings-section-footer">
          <button
            type="button"
            className="secondary-btn"
            onClick={openCreate}
            disabled={!encryptionAvailable}
          >
            <Icon name="plus" size={14} />
            Add CI server
          </button>
        </div>
      )}

      {confirmingDelete && (
        <ConfirmDialog
          title={`Remove "${confirmingDelete.label}"?`}
          body="Existing build watch history stays for up to 24 hours, and new pushes will stop polling this CI server."
          confirmLabel="Remove"
          danger
          busy={busy}
          onCancel={() => setConfirmingDelete(null)}
          onConfirm={() => void removeConfirmed()}
        />
      )}
    </div>
  );
}
