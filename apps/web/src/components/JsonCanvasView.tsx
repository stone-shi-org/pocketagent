import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  computeCanvasSignature,
  parseCanvasDocument,
  serializeCanvasDocument,
  type CanvasDocument,
  type ParsedCanvasFailure,
  type ParsedCanvasSuccess,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { useIsDesktop } from '../hooks/useMediaQuery.js';
import { useHostApi } from '../hosts/HostContext.js';
import type { NoteViewComponentProps } from '../notes/view-registry.js';
import { JsonCanvasRenderer } from './JsonCanvasRenderer.js';

/**
 * PA-210 (Notes v2 8): Registered JSON Canvas (`.canvas`) note view.
 *
 * - Lazily loaded via `NoteViewRegistry` for `.canvas` files.
 * - Reuses `JsonCanvasRenderer` (`'interactive'` on desktop, `'readonly'` on phone).
 * - Opening & closing with no edits performs zero writes (strictly byte-identical).
 * - Debounced autosave with mandatory `baseVersion`; 409 conflicts are surfaced
 *   and never silently overwritten.
 * - Corrupt or oversized `.canvas` files fall back to raw text with a clear banner
 *   and Source button without modifying the file on disk.
 */

const AUTOSAVE_DEBOUNCE_MS = 650;

export interface JsonCanvasCorruptFallbackProps {
  path: string;
  content: string;
  failure: ParsedCanvasFailure;
  onShowSource?: () => void;
}

/**
 * Fallback rendered when a `.canvas` file contains invalid JSON, invalid
 * node/edge structures, or exceeds size/node/edge caps. Exported for testing.
 */
export function JsonCanvasCorruptFallback({
  content,
  failure,
  onShowSource,
}: JsonCanvasCorruptFallbackProps): JSX.Element {
  return (
    <div className="json-canvas-fallback" data-canvas-fallback={failure.errorCode}>
      <div className="json-canvas-fallback-banner" role="alert">
        <div className="json-canvas-fallback-banner-body">
          <strong>Could not open JSON Canvas</strong>
          <span>
            {failure.error} Showing raw text fallback without modifying the file.
          </span>
        </div>
        {onShowSource && (
          <div className="json-canvas-fallback-actions">
            <button type="button" className="notes-btn small" onClick={onShowSource}>
              Source
            </button>
          </div>
        )}
      </div>
      <pre className="json-canvas-fallback-raw">{content.slice(0, 200_000)}</pre>
    </div>
  );
}

export default function JsonCanvasView({
  vaultId,
  path,
  content,
  version,
  entries,
  onNoteSaved,
  onReloadNote,
  onNavigateNote,
  onShowSource,
}: NoteViewComponentProps): JSX.Element {
  const api = useHostApi();
  const isDesktop = useIsDesktop();

  const [localContent, setLocalContent] = useState(content);
  const [localVersion, setLocalVersion] = useState(version);
  const [saveState, setSaveState] = useState<'saved' | 'dirty' | 'saving' | 'conflict' | 'error'>('saved');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const initialParsed = useMemo(() => parseCanvasDocument(localContent), [localContent]);
  const [draftDoc, setDraftDoc] = useState<CanvasDocument | null>(() =>
    initialParsed.ok ? initialParsed.document : null,
  );

  const versionRef = useRef(localVersion);
  versionRef.current = localVersion;

  const baseParsedRef = useRef<ParsedCanvasSuccess | null>(initialParsed.ok ? initialParsed : null);
  const draftDocRef = useRef<CanvasDocument | null>(draftDoc);
  draftDocRef.current = draftDoc;

  const lastSavedSigRef = useRef<string>(initialParsed.ok ? initialParsed.signature : '');
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const dirtyRef = useRef(false);
  const conflictRef = useRef(false);
  const selfSavedVersionsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Sync incoming prop updates (file switch or external reload).
  // Skip resetting local state when `version` matches a save we just committed.
  useEffect(() => {
    if (selfSavedVersionsRef.current.has(version)) {
      selfSavedVersionsRef.current.delete(version);
      versionRef.current = version;
      setLocalVersion(version);
      return;
    }

    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }

    setLocalContent(content);
    setLocalVersion(version);
    versionRef.current = version;
    dirtyRef.current = false;
    conflictRef.current = false;
    setSaveState('saved');
    setStatusMessage(null);

    const nextParsed = parseCanvasDocument(content);
    baseParsedRef.current = nextParsed.ok ? nextParsed : null;
    lastSavedSigRef.current = nextParsed.ok ? nextParsed.signature : '';
    const nextDoc = nextParsed.ok ? nextParsed.document : null;
    draftDocRef.current = nextDoc;
    setDraftDoc(nextDoc);
  }, [content, version, path]);

  const flushSave = useCallback(
    (opts?: { keepalive?: boolean }): Promise<void> => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }

      const run = async (): Promise<void> => {
        if (!isDesktop || conflictRef.current) return;
        const baseParsed = baseParsedRef.current;
        const nextDoc = draftDocRef.current;
        if (!baseParsed || !nextDoc) return;

        const nextSig = computeCanvasSignature(nextDoc);
        if (nextSig === lastSavedSigRef.current) {
          dirtyRef.current = false;
          if (mountedRef.current) setSaveState('saved');
          return;
        }

        const serialized = serializeCanvasDocument(baseParsed, nextDoc);

        if (mountedRef.current) {
          setSaveState('saving');
          setStatusMessage(null);
        }

        try {
          const saved = await api.saveNote(
            vaultId,
            {
              path,
              content: serialized,
              baseVersion: versionRef.current,
            },
            opts?.keepalive ? { keepalive: true } : undefined,
          );

          selfSavedVersionsRef.current.add(saved.version);
          versionRef.current = saved.version;
          const reParsed = parseCanvasDocument(serialized);
          if (reParsed.ok) {
            baseParsedRef.current = reParsed;
            lastSavedSigRef.current = reParsed.signature;
          } else {
            lastSavedSigRef.current = nextSig;
          }
          dirtyRef.current = false;

          if (mountedRef.current) {
            setLocalVersion(saved.version);
            setSaveState('saved');
            setStatusMessage(null);
          }
          onNoteSaved?.({ content: serialized, version: saved.version });
        } catch (err) {
          if (err instanceof ApiError && err.status === 409 && err.code === 'version_conflict') {
            conflictRef.current = true;
            if (mountedRef.current) {
              setSaveState('conflict');
              setStatusMessage(
                'This canvas changed on disk while you were editing. Your local edits were NOT written so external changes are preserved.',
              );
            }
          } else if (mountedRef.current) {
            setSaveState('error');
            setStatusMessage(
              err instanceof Error ? err.message : 'Failed to save canvas.',
            );
          }
        }
      };

      saveChainRef.current = saveChainRef.current.then(run, run);
      return saveChainRef.current;
    },
    [api, isDesktop, onNoteSaved, path, vaultId],
  );

  // Flush dirty edits on unmount; never write if untouched.
  const flushOnUnmountRef = useRef<() => void>(() => undefined);
  flushOnUnmountRef.current = () => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (dirtyRef.current && !conflictRef.current) {
      void flushSave({ keepalive: true });
    }
  };
  useEffect(() => () => flushOnUnmountRef.current(), []);

  const handleChangeDocument = useCallback(
    (nextDoc: CanvasDocument) => {
      if (!isDesktop || conflictRef.current) return;
      draftDocRef.current = nextDoc;
      setDraftDoc(nextDoc);

      const nextSig = computeCanvasSignature(nextDoc);
      if (nextSig === lastSavedSigRef.current) {
        dirtyRef.current = false;
        setSaveState('saved');
        return;
      }

      dirtyRef.current = true;
      setSaveState('dirty');
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        void flushSave();
      }, AUTOSAVE_DEBOUNCE_MS);
    },
    [flushSave, isDesktop],
  );

  const handleLoadFilePreview = useCallback(
    async (relPath: string): Promise<string | null> => {
      try {
        const doc = await api.readNote(vaultId, relPath);
        return doc.content;
      } catch {
        return null;
      }
    },
    [api, vaultId],
  );

  const resolveDownloadUrl = useCallback(
    (relPath: string, inline?: boolean) => api.docWorkspaceFileDownloadUrl(vaultId, relPath, inline),
    [api, vaultId],
  );

  if (!initialParsed.ok || !draftDoc) {
    return (
      <JsonCanvasCorruptFallback
        path={path}
        content={localContent}
        failure={
          initialParsed.ok
            ? { ok: false, errorCode: 'invalid_json', error: 'Canvas state unavailable.' }
            : initialParsed
        }
        onShowSource={onShowSource}
      />
    );
  }

  const statusBadge = !isDesktop ? (
    <span className="json-canvas-status-pill">View-only</span>
  ) : saveState === 'saving' ? (
    <span className="json-canvas-status-pill">Saving…</span>
  ) : saveState === 'dirty' ? (
    <span className="json-canvas-status-pill tone-dirty">Unsaved</span>
  ) : saveState === 'conflict' ? (
    <span className="json-canvas-status-pill tone-conflict">Conflict</span>
  ) : saveState === 'error' ? (
    <span className="json-canvas-status-pill tone-error">Save failed</span>
  ) : (
    <span className="json-canvas-status-pill tone-saved">Saved</span>
  );

  const extraToolbarActions =
    isDesktop && (saveState === 'dirty' || saveState === 'error') ? (
      <button type="button" className="notes-btn small primary" onClick={() => void flushSave()}>
        Save
      </button>
    ) : null;

  return (
    <div className="json-canvas-view" data-canvas-save-state={saveState}>
      {(saveState === 'conflict' || saveState === 'error') && statusMessage && (
        <div className={`json-canvas-notice tone-${saveState}`} role="alert">
          <span>{statusMessage}</span>
          <div className="json-canvas-notice-actions">
            {saveState === 'conflict' && onReloadNote && (
              <button
                type="button"
                className="notes-btn small primary"
                onClick={() => void onReloadNote()}
              >
                Reload from disk
              </button>
            )}
            {saveState === 'error' && (
              <button type="button" className="notes-btn small primary" onClick={() => void flushSave()}>
                Retry save
              </button>
            )}
            {onShowSource && (
              <button type="button" className="notes-btn small" onClick={onShowSource}>
                Source
              </button>
            )}
          </div>
        </div>
      )}

      <JsonCanvasRenderer
        document={draftDoc}
        mode={isDesktop ? 'interactive' : 'readonly'}
        vaultId={vaultId}
        canvasPath={path}
        entries={entries}
        onLoadFilePreview={handleLoadFilePreview}
        resolveDownloadUrl={resolveDownloadUrl}
        onNavigateNote={onNavigateNote}
        onChangeDocument={handleChangeDocument}
        statusBadge={statusBadge}
        extraToolbarActions={extraToolbarActions}
      />
    </div>
  );
}
