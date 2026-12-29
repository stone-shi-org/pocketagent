import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { SessionDiffFile, SessionDiffResponse } from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { copyText } from '../agent/clipboard.js';
import {
  formatDiffLineReference,
  parseSessionDiffBranch,
  parseUnifiedDiffSections,
  statusBadgeForFile,
  summarizeSessionDiffTotals,
  type ParsedDiffSection,
} from '../agent/session-diff.js';
import { useHostApi } from '../hosts/HostContext.js';
import { Icon } from './Icon.js';

export interface SessionDiffDialogProps {
  sessionId: string;
  onClose: () => void;
  /** Optional pre-loaded snapshot for static rendering tests. */
  initialData?: SessionDiffResponse | null;
}

function emptySectionReason(file: SessionDiffFile, truncated: boolean): string {
  if (file.status === 'untracked') {
    return 'Untracked file — not included in git diff HEAD.';
  }
  if (file.binary) {
    return 'Binary file — inline diff is not shown.';
  }
  if (truncated) {
    return 'Diff output was truncated before this file.';
  }
  return 'No textual diff hunks for this file.';
}

/**
 * Web counterpart to the native SwiftUI/Compose Git Diff viewer (PA-362).
 *
 * Reads the existing host-scoped `GET [/h/<hostId>]/api/sessions/:id/diff`
 * endpoint through `useHostApi()` so both standalone and Hub sessions work
 * without any new backend route.
 */
export function SessionDiffDialog({
  sessionId,
  onClose,
  initialData = null,
}: SessionDiffDialogProps): JSX.Element {
  const api = useHostApi();
  const [data, setData] = useState<SessionDiffResponse | null>(initialData);
  const [loading, setLoading] = useState<boolean>(initialData === null);
  const [error, setError] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  const loadDiff = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.getSessionDiff(sessionId);
      if (requestSeqRef.current !== seq) return;
      setData(res);
      setSelectedPath((prev) =>
        prev && res.files.some((f) => f.path === prev) ? prev : null,
      );
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setError(err instanceof ApiError ? err.message : 'Could not load working-tree diff.');
    } finally {
      if (requestSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [api, sessionId]);

  useEffect(() => {
    if (initialData !== null) {
      setData(initialData);
      setLoading(false);
      setError(null);
      return;
    }
    void loadDiff();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [initialData, loadDiff]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const flashCopied = useCallback((key: string, text: string) => {
    void copyText(text).then((ok) => {
      if (!ok) return;
      setCopiedKey(key);
      if (copyTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(copyTimerRef.current);
      }
      if (typeof window !== 'undefined') {
        copyTimerRef.current = window.setTimeout(() => setCopiedKey(null), 1600);
      }
    });
  }, []);

  const branch = useMemo(() => (data ? parseSessionDiffBranch(data.status) : null), [data]);
  const totals = useMemo(() => (data ? summarizeSessionDiffTotals(data.files) : null), [data]);
  const sections = useMemo(() => (data ? parseUnifiedDiffSections(data.diff) : []), [data]);

  const sectionByPath = useMemo(() => {
    const map = new Map<string, ParsedDiffSection>();
    for (const sec of sections) {
      map.set(sec.path, sec);
      if (sec.newPath) map.set(sec.newPath, sec);
      if (sec.oldPath && !map.has(sec.oldPath)) map.set(sec.oldPath, sec);
    }
    return map;
  }, [sections]);

  const fileByPath = useMemo(() => {
    const map = new Map<string, SessionDiffFile>();
    if (data) {
      for (const f of data.files) map.set(f.path, f);
    }
    return map;
  }, [data]);

  const visibleEntries = useMemo(() => {
    if (!data) return [];
    if (selectedPath) {
      const file = fileByPath.get(selectedPath) ?? null;
      const section = sectionByPath.get(selectedPath) ?? null;
      return [{ path: selectedPath, file, section }];
    }
    const seen = new Set<string>();
    const out: { path: string; file: SessionDiffFile | null; section: ParsedDiffSection | null }[] = [];
    for (const sec of sections) {
      seen.add(sec.path);
      out.push({ path: sec.path, file: fileByPath.get(sec.path) ?? null, section: sec });
    }
    for (const file of data.files) {
      if (seen.has(file.path)) continue;
      out.push({ path: file.path, file, section: null });
    }
    return out;
  }, [data, fileByPath, sectionByPath, sections, selectedPath]);

  const isClean = data !== null && data.files.length === 0 && !data.diff.trim();

  const dialog = (
    <div
      className="dialog-backdrop session-diff-backdrop"
      role="presentation"
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="dialog session-diff-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Working tree Git diff"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="session-diff-header">
          <div className="session-diff-title-wrap">
            <div className="session-diff-title-row">
              <h2>Git Diff</h2>
              {branch && (
                <span className="session-diff-branch" title={branch}>
                  <Icon name="branch" size={12} />
                  <span>{branch}</span>
                </span>
              )}
              {totals && totals.fileCount > 0 && (
                <span className="diff-stat">
                  <span className="add">+{totals.additions}</span>
                  <span className="del">-{totals.deletions}</span>
                </span>
              )}
            </div>
            {data?.cwd && (
              <div className="session-diff-cwd" title={data.cwd}>
                {data.cwd}
              </div>
            )}
          </div>
          <div className="session-diff-actions">
            {data && data.diff.trim().length > 0 && (
              <button
                type="button"
                className="notes-btn small"
                onClick={() => flashCopied('all', data.diff)}
                title="Copy raw unified diff"
              >
                <Icon name={copiedKey === 'all' ? 'check' : 'copy'} size={13} />
                <span>{copiedKey === 'all' ? 'Copied' : 'Copy diff'}</span>
              </button>
            )}
            <button
              type="button"
              className="notes-btn small"
              disabled={loading}
              onClick={() => void loadDiff()}
              title="Refresh Git diff"
            >
              <Icon name="rotate" size={13} />
              <span>{loading ? 'Loading…' : 'Refresh'}</span>
            </button>
            <button
              type="button"
              className="round-btn plain"
              onClick={onClose}
              aria-label="Close Git diff"
              title="Close Git diff"
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        </header>

        <div className="session-diff-body">
          {error && (
            <div className="session-diff-banner">
              <div className="notice inline error" role="alert">
                {error}
              </div>
            </div>
          )}

          {data?.truncated && (
            <div className="session-diff-banner">
              <div className="notice inline warn" role="status">
                Diff output was truncated at the server size limit. Only the first portion is shown.
              </div>
            </div>
          )}

          {loading && !data && !error && (
            <div className="session-diff-state">Loading working-tree diff…</div>
          )}

          {isClean && (
            <div className="session-diff-state">
              Working tree is clean — no uncommitted changes.
            </div>
          )}

          {data && !isClean && (
            <div className="session-diff-content">
              {data.files.length > 0 && (
                <div className="session-diff-files" role="list" aria-label="Changed files">
                  {selectedPath && (
                    <button
                      type="button"
                      className="session-diff-file-row"
                      onClick={() => setSelectedPath(null)}
                    >
                      <span className="session-diff-file-path">
                        Show all files ({data.files.length})
                      </span>
                    </button>
                  )}
                  {data.files.map((file) => {
                    const badge = statusBadgeForFile(file);
                    const isSelected = selectedPath === file.path;
                    const displayPath = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
                    return (
                      <button
                        key={file.path}
                        type="button"
                        role="listitem"
                        className={`session-diff-file-row${isSelected ? ' active' : ''}`}
                        onClick={() => setSelectedPath(isSelected ? null : file.path)}
                        title={displayPath}
                      >
                        <span className={`notes-wt-status ${badge.className}`} title={badge.title}>
                          {badge.label}
                        </span>
                        <span className="session-diff-file-path">{displayPath}</span>
                        {file.staged && file.unstaged ? (
                          <span className="session-diff-file-tag">staged + unstaged</span>
                        ) : file.staged ? (
                          <span className="session-diff-file-tag">staged</span>
                        ) : null}
                        {file.binary ? (
                          <span className="session-diff-file-tag">binary</span>
                        ) : typeof file.additions === 'number' || typeof file.deletions === 'number' ? (
                          <span className="diff-stat">
                            <span className="add">+{file.additions ?? 0}</span>
                            <span className="del">-{file.deletions ?? 0}</span>
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="session-diff-patches">
                {visibleEntries.map(({ path, file, section }) => {
                  const displayPath =
                    file?.oldPath
                      ? `${file.oldPath} → ${file.path}`
                      : section && section.oldPath && section.newPath && section.oldPath !== section.newPath
                        ? `${section.oldPath} → ${section.newPath}`
                        : path;
                  const copyId = `path:${path}`;
                  return (
                    <section key={path} className="session-diff-block">
                      <div className="session-diff-block-head">
                        <span className="session-diff-block-path" title={displayPath}>
                          {displayPath}
                        </span>
                        <span className="session-diff-block-meta">
                          {file && !file.binary && (typeof file.additions === 'number' || typeof file.deletions === 'number') && (
                            <span className="diff-stat">
                              <span className="add">+{file.additions ?? 0}</span>
                              <span className="del">-{file.deletions ?? 0}</span>
                            </span>
                          )}
                          <button
                            type="button"
                            className="notes-btn small"
                            onClick={() => flashCopied(copyId, formatDiffLineReference(path, null))}
                            title={`Copy path ${path}`}
                          >
                            <Icon name={copiedKey === copyId ? 'check' : 'copy'} size={12} />
                            <span>{copiedKey === copyId ? 'Copied' : 'Copy path'}</span>
                          </button>
                        </span>
                      </div>
                      {section && section.lines.length > 0 && !section.isBinary ? (
                        <div className="diff session-diff-code">
                          {section.lines.map((line, idx) => {
                            const marker =
                              line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' ';
                            return (
                              <div key={idx} className={`diff-line ${line.kind}`}>
                                <span className="session-diff-lineno" aria-hidden="true">
                                  {line.oldLine ?? ''}
                                </span>
                                <span className="session-diff-lineno" aria-hidden="true">
                                  {line.newLine ?? ''}
                                </span>
                                <span className="gutter" aria-hidden="true">
                                  {marker}
                                </span>
                                <span className="code">{line.text || ' '}</span>
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="session-diff-block-empty">
                          {file
                            ? emptySectionReason(file, data.truncated)
                            : section?.isBinary
                              ? 'Binary file — inline diff is not shown.'
                              : 'No textual diff hunks for this file.'}
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' && document.body
    ? createPortal(dialog, document.body)
    : dialog;
}
