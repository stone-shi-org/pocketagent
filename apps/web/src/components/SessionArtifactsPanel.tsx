import { useEffect, useMemo, useState } from 'react';
import type { SessionArtifact } from '@pocketagent/protocol';
import { formatFileSize } from '../agent/file-attachment.js';
import {
  describeQuickLookError,
  inferQuickLookMimeType,
  quickLookResultToFile,
  supportsQuickLookMarkup,
} from '../agent/quick-look.js';
import { nativeBridge } from '../native-bridge.js';
import { Icon, type IconName } from './Icon.js';
import { Markdown } from './Transcript.js';
import { SessionImageHrefContext } from './FileChips.js';

/** Max artifact size fetched inline for Markdown/text preview; larger files open in a tab. */
const MAX_INLINE_TEXT_BYTES = 512 * 1024;

export interface SessionArtifactsPanelProps {
  artifacts: readonly SessionArtifact[];
  loading: boolean;
  error: string | null;
  selectedName: string | null;
  onSelect: (name: string | null) => void;
  onRefresh: () => void;
  onClose: () => void;
  artifactUrlFor: (name: string, download?: boolean) => string;
  readArtifactText: (name: string, signal?: AbortSignal) => Promise<string>;
  sessionImageHref: (filePath: string) => string | null;
  onQuickLookAnnotatedFile?: (file: File) => void;
}

function formatArtifactDate(ms: number): string {
  try {
    return new Date(ms).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function basename(name: string): string {
  const idx = name.lastIndexOf('/');
  return idx === -1 ? name : name.slice(idx + 1);
}

function iconForArtifact(artifact: SessionArtifact): IconName {
  switch (artifact.kind) {
    case 'markdown':
      return 'book';
    case 'image':
      return 'eye';
    case 'text':
      return 'code';
    default:
      return 'file';
  }
}

/**
 * Right-hand side panel (desktop) / slide-over drawer (mobile) showing a coding
 * session's agent-owned artifacts (e.g. `agy` plans, walkthroughs, rendered
 * images, and scratch files) with inline Markdown/image/text preview.
 *
 * Reuses PocketAgent's `.planner-artifacts-*` panel chrome so coding sessions
 * and Pocket Agent chats share one visual language.
 */
export function SessionArtifactsPanel({
  artifacts,
  loading,
  error,
  selectedName,
  onSelect,
  onRefresh,
  onClose,
  artifactUrlFor,
  readArtifactText,
  sessionImageHref,
  onQuickLookAnnotatedFile,
}: SessionArtifactsPanelProps): JSX.Element {
  const [scratchExpanded, setScratchExpanded] = useState(false);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const canQuickLook = nativeBridge.capabilities.quickLook;

  const selected = useMemo(
    () => (selectedName ? artifacts.find((a) => a.name === selectedName) ?? null : null),
    [artifacts, selectedName],
  );

  const primaryArtifacts = useMemo(() => artifacts.filter((a) => !a.scratch), [artifacts]);
  const scratchArtifacts = useMemo(() => artifacts.filter((a) => Boolean(a.scratch)), [artifacts]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      if (selected) {
        onSelect(null);
      } else {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [selected, onSelect, onClose]);

  useEffect(() => {
    if (!selected || (selected.kind !== 'markdown' && selected.kind !== 'text')) {
      setPreviewText(null);
      setPreviewLoading(false);
      setPreviewError(null);
      return;
    }
    if (selected.size > MAX_INLINE_TEXT_BYTES) {
      setPreviewText(null);
      setPreviewLoading(false);
      setPreviewError(null);
      return;
    }
    const controller = new AbortController();
    setPreviewLoading(true);
    setPreviewError(null);
    setPreviewText(null);
    void readArtifactText(selected.name, controller.signal)
      .then((text) => {
        if (!controller.signal.aborted) {
          setPreviewText(text);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setPreviewError(err instanceof Error ? err.message : 'Could not load artifact.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setPreviewLoading(false);
        }
      });
    return () => controller.abort();
  }, [selected, readArtifactText]);

  const openInTab = (name: string): void => {
    window.open(artifactUrlFor(name, false), '_blank', 'noopener,noreferrer');
  };

  const downloadFile = (name: string): void => {
    const a = document.createElement('a');
    a.href = artifactUrlFor(name, true);
    a.download = basename(name);
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const openInQuickLook = (name: string): void => {
    if (!canQuickLook) return;
    const mimeType = inferQuickLookMimeType(name);
    if (!mimeType) return;
    setPreviewError(null);
    void nativeBridge
      .openQuickLook({
        url: artifactUrlFor(name, false),
        filename: basename(name),
        mimeType,
        allowMarkup: Boolean(onQuickLookAnnotatedFile) && supportsQuickLookMarkup(mimeType),
      })
      .then((result) => {
        if (result.status === 'done') {
          const annotated = quickLookResultToFile(result);
          if (annotated && onQuickLookAnnotatedFile) {
            onQuickLookAnnotatedFile(annotated);
            onClose();
          }
        } else {
          const msg = describeQuickLookError(result);
          if (msg) setPreviewError(msg);
        }
      });
  };

  const renderItem = (artifact: SessionArtifact): JSX.Element => (
    <li key={artifact.name} className="planner-artifact-item session-artifact-item">
      <button
        type="button"
        className="planner-artifact-main"
        onClick={() => onSelect(artifact.name)}
        title={`Preview ${artifact.name}`}
      >
        <span className="planner-artifact-icon">
          <Icon name={iconForArtifact(artifact)} size={15} />
        </span>
        <span className="planner-artifact-info">
          <span className="planner-artifact-name">{artifact.name}</span>
          {artifact.summary && (
            <span className="session-artifact-summary">{artifact.summary}</span>
          )}
          <span className="planner-artifact-meta">
            {formatFileSize(artifact.size)} · {formatArtifactDate(artifact.modifiedAt)}
          </span>
        </span>
      </button>
      <div className="planner-artifact-item-actions">
        {canQuickLook && inferQuickLookMimeType(artifact.name) && (
          <button
            type="button"
            className="planner-artifact-btn"
            onClick={() => openInQuickLook(artifact.name)}
            aria-label={`Open ${artifact.name} in Quick Look`}
            title="Open in Quick Look"
          >
            <Icon name="eye" size={14} />
          </button>
        )}
        <button
          type="button"
          className="planner-artifact-btn"
          onClick={() => openInTab(artifact.name)}
          aria-label={`Open ${artifact.name} in new tab`}
          title="Open in new tab"
        >
          <Icon name="expand" size={13} />
        </button>
        <button
          type="button"
          className="planner-artifact-btn"
          onClick={() => downloadFile(artifact.name)}
          aria-label={`Download ${artifact.name}`}
          title="Download file"
        >
          <Icon name="download" size={14} />
        </button>
      </div>
    </li>
  );

  return (
    <>
      <div
        className="planner-artifacts-backdrop"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        className={`planner-artifacts-panel session-artifacts-panel${selected ? ' session-artifacts-panel--preview' : ''}`}
        aria-label="Session artifacts side panel"
      >
        <div className="planner-artifacts-header">
          <div className="planner-artifacts-title session-artifacts-title">
            {selected ? (
              <>
                <button
                  type="button"
                  className="planner-artifact-btn"
                  onClick={() => onSelect(null)}
                  aria-label="Back to artifacts list"
                  title="Back to list"
                >
                  <Icon name="chevron-left" size={15} />
                </button>
                <span className="session-artifact-preview-title" title={selected.name}>
                  {basename(selected.name)}
                </span>
              </>
            ) : (
              <>
                <Icon name="file" size={15} />
                <span>Artifacts</span>
                <span className="planner-artifacts-badge">{primaryArtifacts.length}</span>
              </>
            )}
          </div>
          <div className="planner-artifacts-actions">
            {selected ? (
              <>
                {canQuickLook && inferQuickLookMimeType(selected.name) && (
                  <button
                    type="button"
                    className="planner-artifact-btn"
                    onClick={() => openInQuickLook(selected.name)}
                    aria-label={`Open ${selected.name} in Quick Look`}
                    title="Open in Quick Look"
                  >
                    <Icon name="eye" size={14} />
                  </button>
                )}
                <button
                  type="button"
                  className="planner-artifact-btn"
                  onClick={() => openInTab(selected.name)}
                  aria-label={`Open ${selected.name} in new tab`}
                  title="Open in new tab"
                >
                  <Icon name="expand" size={14} />
                </button>
                <button
                  type="button"
                  className="planner-artifact-btn"
                  onClick={() => downloadFile(selected.name)}
                  aria-label={`Download ${selected.name}`}
                  title="Download"
                >
                  <Icon name="download" size={14} />
                </button>
              </>
            ) : (
              <button
                type="button"
                className="planner-artifact-btn"
                onClick={onRefresh}
                disabled={loading}
                aria-label="Refresh artifacts list"
                title="Refresh artifacts"
              >
                <Icon name="rotate" size={14} />
              </button>
            )}
            <button
              type="button"
              className="planner-artifact-btn"
              onClick={onClose}
              aria-label="Close artifacts panel"
              title="Close panel"
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>

        {error && (
          <div className="planner-artifacts-error" role="alert">
            {error}
          </div>
        )}

        {selected ? (
          <div className="session-artifact-preview">
            {selected.summary && (
              <p className="session-artifact-preview-summary">{selected.summary}</p>
            )}
            {selected.kind === 'image' ? (
              <a
                className="session-artifact-preview-img-link"
                href={artifactUrlFor(selected.name, false)}
                target="_blank"
                rel="noopener noreferrer"
                title="Open full resolution in new tab"
              >
                <img
                  className="session-artifact-preview-img"
                  src={artifactUrlFor(selected.name, false)}
                  alt={selected.name}
                />
              </a>
            ) : selected.kind === 'markdown' || selected.kind === 'text' ? (
              selected.size > MAX_INLINE_TEXT_BYTES ? (
                <div className="planner-artifacts-empty">
                  <Icon name="file" size={28} />
                  <p className="planner-artifacts-empty-title">File is too large for inline preview</p>
                  <p className="planner-artifacts-empty-desc">
                    {formatFileSize(selected.size)} — open in a new tab or download to inspect.
                  </p>
                </div>
              ) : previewLoading ? (
                <div className="planner-artifacts-loading">Loading {basename(selected.name)}…</div>
              ) : previewError ? (
                <div className="planner-artifacts-error" role="alert">
                  {previewError}
                </div>
              ) : selected.kind === 'markdown' ? (
                <div className="session-artifact-preview-md">
                  <SessionImageHrefContext.Provider value={sessionImageHref}>
                    <Markdown text={previewText ?? ''} streaming={false} />
                  </SessionImageHrefContext.Provider>
                </div>
              ) : (
                <pre className="session-artifact-preview-code">
                  <code>{previewText ?? ''}</code>
                </pre>
              )
            ) : (
              <div className="planner-artifacts-empty">
                <Icon name="file" size={28} />
                <p className="planner-artifacts-empty-title">{basename(selected.name)}</p>
                <p className="planner-artifacts-empty-desc">
                  {formatFileSize(selected.size)} · {formatArtifactDate(selected.modifiedAt)}
                </p>
              </div>
            )}
          </div>
        ) : loading && artifacts.length === 0 ? (
          <div className="planner-artifacts-loading">Loading artifacts…</div>
        ) : artifacts.length === 0 ? (
          <div className="planner-artifacts-empty">
            <Icon name="folder" size={32} />
            <p className="planner-artifacts-empty-title">No artifacts yet</p>
            <p className="planner-artifacts-empty-desc">
              Plans, rendered images, and files saved by this agent will appear here. Type{' '}
              <code>/artifact</code> anytime to open this panel.
            </p>
          </div>
        ) : (
          <div className="session-artifacts-scroll">
            {primaryArtifacts.length > 0 && (
              <ul className="planner-artifacts-list session-artifacts-list">
                {primaryArtifacts.map(renderItem)}
              </ul>
            )}
            {scratchArtifacts.length > 0 && (
              <div className="session-artifacts-scratch">
                <button
                  type="button"
                  className="session-artifacts-scratch-toggle"
                  onClick={() => setScratchExpanded((v) => !v)}
                  aria-expanded={scratchExpanded || primaryArtifacts.length === 0}
                >
                  <Icon
                    name={scratchExpanded || primaryArtifacts.length === 0 ? 'chevron-down' : 'chevron-right'}
                    size={13}
                  />
                  <span>Scratch files</span>
                  <span className="planner-artifacts-badge">{scratchArtifacts.length}</span>
                </button>
                {(scratchExpanded || primaryArtifacts.length === 0) && (
                  <ul className="planner-artifacts-list session-artifacts-list">
                    {scratchArtifacts.map(renderItem)}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
      </aside>
    </>
  );
}
