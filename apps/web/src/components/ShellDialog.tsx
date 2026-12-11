import { useCallback, useEffect, useState } from 'react';
import {
  isTerminalStatus,
  type AdoptableTarget,
  type HostInfo,
  type SessionInfo,
  type WorkspaceEntry,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import { hostSupportsTmuxAdoption, hostTmuxUnavailableReason } from '../hosts/host-profile.js';

const REFRESH_MS = 4000;

interface Props {
  onClose: () => void;
  onCreated: (sessionId: string) => void;
  onApiError: (error: unknown) => void;
}

export function ShellDialog({ onClose, onCreated, onApiError }: Props): JSX.Element {
  const api = useHostApi();
  const [hostInfo, setHostInfo] = useState<HostInfo | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceEntry[]>([]);
  const [targets, setTargets] = useState<AdoptableTarget[] | null>(null);
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);

  const tmuxAdoptionSupported = hostSupportsTmuxAdoption(hostInfo);

  const load = useCallback(async () => {
    try {
      const [hostsRes, adoptableRes, sessionsRes, workspacesRes] = await Promise.all([
        api.listHosts().catch(() => ({ hosts: [] as HostInfo[] })),
        api.listAdoptable(true),
        api.listSessions(),
        api.listWorkspaces().catch(() => ({ workspaces: [] as WorkspaceEntry[] })),
      ]);
      setHostInfo(hostsRes.hosts[0] ?? null);
      setWorkspaces(workspacesRes.workspaces);
      setTargets(adoptableRes.targets);
      setSessions(sessionsRes.sessions);
      setError(null);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not load tmux sessions.');
      setTargets([]);
    }
  }, [api, onApiError]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const attach = async (target: AdoptableTarget) => {
    setBusyId(target.id);
    try {
      const created = await api.createSession({
        agent: 'shell',
        cwd: target.cwd,
        cols: target.cols,
        rows: target.rows,
        transport: 'terminal',
        adoptTargetId: target.id,
      });
      onCreated(created.id);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not attach to tmux session.');
      setBusyId(null);
    }
  };

  /**
   * Create a brand-new named tmux session, then immediately attach to it —
   * the same two calls `attach()` above makes for a pre-existing target, just
   * with a `POST /api/adoptable` in front to create the target first.
   */
  const createAndAttach = async () => {
    const name = newName.trim();
    if (!name || creating) return;
    setCreating(true);
    setError(null);
    try {
      const target = await api.createAdoptableSession(name);
      const created = await api.createSession({
        agent: 'shell',
        cwd: target.cwd,
        cols: target.cols,
        rows: target.rows,
        transport: 'terminal',
        adoptTargetId: target.id,
      });
      setNewName('');
      onCreated(created.id);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not create tmux session.');
    } finally {
      setCreating(false);
    }
  };

  const detachSession = async (sessionId: string) => {
    setBusyId(sessionId);
    try {
      await api.deleteSession(sessionId);
      await load();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not detach tmux session.');
    } finally {
      setBusyId(null);
    }
  };

  const startDirectShell = async () => {
    const cwd = workspaces[0]?.path;
    if (!cwd || creating) return;
    setCreating(true);
    setError(null);
    try {
      const created = await api.createSession({
        agent: 'shell',
        cwd,
        cols: 80,
        rows: 24,
        transport: 'terminal',
      });
      onCreated(created.id);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not start shell session.');
    } finally {
      setCreating(false);
    }
  };

  if (!tmuxAdoptionSupported) {
    return (
      <div className="dialog-backdrop" role="presentation">
        <div
          className="dialog shell-dialog"
          role="dialog"
          aria-modal="true"
          aria-label="Shell"
        >
          <h2>Shell</h2>
          <p className="transport-hint">{hostTmuxUnavailableReason(hostInfo)}</p>

          {error && (
            <div className="error-box" role="alert">
              {error}
            </div>
          )}

          {workspaces.length > 0 ? (
            <div className="dialog-actions">
              <button
                type="button"
                className="primary"
                onClick={() => void startDirectShell()}
                disabled={creating}
              >
                {creating ? 'Starting…' : 'New direct shell'}
              </button>
              <button type="button" onClick={onClose}>
                Close
              </button>
            </div>
          ) : (
            <>
              <div className="empty">Add a workspace first to start a direct shell session.</div>
              <div className="dialog-actions">
                <button type="button" onClick={onClose}>
                  Close
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="dialog-backdrop" role="presentation">
      <div
        className="dialog shell-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Running Tmux Sessions"
      >
        <h2>Running Tmux Sessions</h2>
        <p className="transport-hint">
          Select any running tmux session on this host to attach to it. Attaching mirrors your
          terminal without stopping your work.
        </p>

        <div className="field">
          <label htmlFor="new-tmux-name">New tmux session</label>
          <div className="row">
            <input
              id="new-tmux-name"
              type="text"
              style={{ flex: 1, minWidth: 0 }}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void createAndAttach();
              }}
              placeholder="Name, e.g. build"
              maxLength={64}
              disabled={creating}
            />
            <button
              type="button"
              className="primary"
              onClick={() => void createAndAttach()}
              disabled={creating || busyId !== null || !newName.trim()}
            >
              {creating ? 'Creating…' : 'Create'}
            </button>
          </div>
        </div>

        {error && (
          <div className="error-box" role="alert">
            {error}
          </div>
        )}

        {targets === null && <div className="spinner">Loading tmux sessions…</div>}

        {targets?.length === 0 && (
          <div className="empty">No running tmux sessions found on this machine.</div>
        )}

        {targets && targets.length > 0 && (
          <div className="pick-list">
            {targets.map((target) => {
              // Matched on the session's own stable id, not a substring of the
              // title: a title match could cross-match a differently-named
              // session (or miss a truncated one), which is what let this
              // dialog think a session was not yet attached when it actually
              // was, and offer "Attach" again instead of "Detach".
              //
              // `isTerminalStatus` (not a hand-rolled exclusion list) is
              // what actually matters here: 'interrupted' — what an adopted
              // session that was running when the server restarted gets
              // marked as, since it's a direct-backend process and can never
              // survive one — was missing from an earlier, narrower check.
              // That stale, already-dead row still matched as "attached",
              // so the dialog kept showing "Detach" for a target nothing was
              // actually attached to, and clicking it was a server-side
              // no-op (terminating an already-finished session does
              // nothing) — "always Detach, no effect" from the outside.
              const attachedSession = sessions?.find(
                (s) => s.adopted && s.adoptTargetId === target.id && !isTerminalStatus(s.status),
              );

              return (
                <div key={target.id} className="hidden-row">
                  <div className="pick-main">
                    <div className="pick-title">
                      <strong>{target.sessionName}</strong>
                      {target.title && (
                        <span style={{ opacity: 0.7, marginLeft: 6 }}>({target.title})</span>
                      )}
                    </div>
                    <div className="pick-detail">
                      {target.command} · {target.workspaceLabel || target.cwd} · {target.cols}×
                      {target.rows}
                      {target.attachedClients > 0 ? ` · ${target.attachedClients} clients` : ''}
                    </div>
                  </div>

                  {attachedSession ? (
                    <button
                      type="button"
                      className="danger"
                      onClick={() => void detachSession(attachedSession.id)}
                      disabled={busyId !== null}
                    >
                      {busyId === attachedSession.id ? 'Detaching…' : 'Detach'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="primary"
                      onClick={() => void attach(target)}
                      disabled={busyId !== null}
                    >
                      {busyId === target.id ? 'Attaching…' : 'Attach'}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <div className="dialog-actions">
          <button type="button" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
