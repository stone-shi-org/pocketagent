import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { lazyWithRetry } from '../lazy-with-retry.js';
import type {
  BinaryFileData,
  BinaryFiles,
  DataURL,
  ExcalidrawCanvasAppState,
  ExcalidrawImperativeAPI,
} from './ExcalidrawCanvas.js';
import {
  computeExcalidrawSceneSignature,
  mergeExcalidrawSceneForSave,
  parseExcalidrawDocument,
  serializeExcalidrawDocument,
  type ExcalidrawElementRecord,
  type ExcalidrawEmbeddedFileEntry,
  type ParsedExcalidrawFailure,
  type ParsedExcalidrawSuccess,
} from '@pocketagent/protocol';
import { renderMarkdown, type NoteRenderContext } from '../agent/markdown.js';
import { ApiError } from '../api/client.js';
import { useIsDesktop } from '../hooks/useMediaQuery.js';
import { useHostApi } from '../hosts/HostContext.js';
import { parseFrontmatter } from '../notes/frontmatter.js';
import type { NoteViewComponentProps } from '../notes/view-registry.js';
import {
  isImagePath,
  resolveWikilinkTarget,
} from '../notes/wikilink-resolver.js';
import { Icon } from './Icon.js';

/**
 * PA-209 (Notes v2 7): Registered Excalidraw note view for Obsidian Excalidraw
 * v2.29.4 drawings (`.excalidraw.md` compressed/uncompressed and plain
 * `.excalidraw` JSON files).
 *
 * Key invariants:
 * - Lazily loaded via `NoteViewRegistry` so `@excalidraw/excalidraw` never enters
 *   the main application bundle.
 * - Self-hosts Excalidraw font assets at `/excalidraw-assets/` so `APP_CSP`
 *   (`font-src 'self' data:`) is never violated.
 * - Opening and closing with no edits is strictly byte-identical (zero writes).
 * - Preserves frontmatter, user Markdown sections, file encoding
 *   (`compressed-json` vs `json` vs plain `.excalidraw`), and unknown element
 *   and `appState` keys on save.
 * - Debounced autosave with mandatory `baseVersion`; 409 conflicts are surfaced
 *   and never overwritten.
 * - Embedded vault images resolve from the vault; pasted images land through
 *   existing attachment rules (`attachmentFolderPath`) and are recorded in
 *   `## Embedded Files`.
 * - Phone (`!isDesktop`) is strictly view-only.
 * - Corrupt or oversized drawings fall back to Markdown with a clear notice.
 */

const LazyExcalidrawCanvas = lazyWithRetry(
  () => import('./ExcalidrawCanvas.js'),
  'ExcalidrawCanvas',
);

const AUTOSAVE_DEBOUNCE_MS = 850;

function mimeToExt(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg';
    case 'image/gif':
      return 'gif';
    case 'image/webp':
      return 'webp';
    case 'image/svg+xml':
      return 'svg';
    case 'image/avif':
      return 'avif';
    case 'image/bmp':
      return 'bmp';
    default:
      return 'png';
  }
}

function dataUrlToBlob(dataUrl: string, fallbackMime = 'image/png'): { blob: Blob; mimeType: string } | null {
  const comma = dataUrl.indexOf(',');
  if (comma === -1 || !dataUrl.startsWith('data:')) return null;
  const meta = dataUrl.slice(5, comma);
  const payload = dataUrl.slice(comma + 1);
  const isBase64 = /;base64$/i.test(meta);
  const mimeType = meta.replace(/;base64$/i, '').split(';')[0]?.trim() || fallbackMime;
  try {
    if (isBase64) {
      const bin = atob(payload);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      return { blob: new Blob([bytes], { type: mimeType }), mimeType };
    }
    return { blob: new Blob([decodeURIComponent(payload)], { type: mimeType }), mimeType };
  } catch {
    return null;
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Could not read image blob as data URL.'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read image blob.'));
    reader.readAsDataURL(blob);
  });
}

function detectDocumentTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'light';
  const explicit = document.documentElement.getAttribute('data-theme');
  if (explicit === 'dark' || explicit === 'light') return explicit;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

export interface ExcalidrawCorruptFallbackProps {
  path: string;
  content: string;
  failure: ParsedExcalidrawFailure;
  noteRenderContext: NoteRenderContext;
  onShowMarkdown?: () => void;
  onShowSource?: () => void;
}

/**
 * Fallback rendered when an `.excalidraw.md` or `.excalidraw` file fails size
 * caps or has a corrupt JSON / compressed-json block. Exported for unit testing.
 */
export function ExcalidrawCorruptFallback({
  path,
  content,
  failure,
  noteRenderContext,
  onShowMarkdown,
  onShowSource,
}: ExcalidrawCorruptFallbackProps): JSX.Element {
  const isPlainJson = path.trim().toLowerCase().endsWith('.excalidraw');
  const fallbackHtml = useMemo(() => {
    if (isPlainJson) return '';
    const { body } = parseFrontmatter(content);
    return renderMarkdown(body, null, noteRenderContext);
  }, [content, isPlainJson, noteRenderContext]);

  return (
    <div className="excalidraw-fallback" data-excalidraw-fallback={failure.errorCode}>
      <div className="excalidraw-fallback-banner" role="alert">
        <div className="excalidraw-fallback-banner-body">
          <strong>Could not open Excalidraw drawing</strong>
          <span>
            {failure.error} Showing {isPlainJson ? 'raw JSON' : 'Markdown'} fallback without
            modifying the file.
          </span>
        </div>
        <div className="excalidraw-fallback-actions">
          {!isPlainJson && onShowMarkdown && (
            <button type="button" className="notes-btn small" onClick={onShowMarkdown}>
              Markdown
            </button>
          )}
          {onShowSource && (
            <button type="button" className="notes-btn small" onClick={onShowSource}>
              Source
            </button>
          )}
        </div>
      </div>

      {isPlainJson ? (
        <pre className="excalidraw-fallback-raw">{content.slice(0, 200_000)}</pre>
      ) : (
        <article
          className="notes-reader answer excalidraw-fallback-article"
          dangerouslySetInnerHTML={{ __html: fallbackHtml }}
        />
      )}
    </div>
  );
}

interface PendingSceneSnapshot {
  elements: ExcalidrawElementRecord[];
  appState: Record<string, unknown>;
  files: Record<string, unknown>;
}

export default function ExcalidrawView({
  vaultId,
  path,
  content,
  version,
  entries,
  onNoteSaved,
  onReloadNote,
  onNavigateNote,
  onShowMarkdown,
  onShowSource,
}: NoteViewComponentProps): JSX.Element {
  const api = useHostApi();
  const isDesktop = useIsDesktop();

  // Keep a local mirror of content/version so serialized saves stay coherent.
  const [localContent, setLocalContent] = useState(content);
  const [localVersion, setLocalVersion] = useState(version);
  const [reloadGeneration, setReloadGeneration] = useState(0);

  const versionRef = useRef(localVersion);
  versionRef.current = localVersion;

  const parsed = useMemo(
    () => parseExcalidrawDocument(localContent, { filePath: path }),
    [localContent, path],
  );

  const [saveState, setSaveState] = useState<'saved' | 'dirty' | 'saving' | 'conflict' | 'error'>('saved');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [uploadingImages, setUploadingImages] = useState(0);
  const [excalidrawApi, setExcalidrawApi] = useState<ExcalidrawImperativeAPI | null>(null);

  // Refs tracking the last committed baseline to guarantee byte-identical no-edit close.
  const baseParsedRef = useRef<ParsedExcalidrawSuccess | null>(parsed.ok ? parsed : null);
  const embeddedFilesRef = useRef<ExcalidrawEmbeddedFileEntry[]>(parsed.ok ? [...parsed.embeddedFiles] : []);
  const lastSavedSigRef = useRef<string>(
    parsed.ok ? computeExcalidrawSceneSignature(parsed.scene, parsed.embeddedFiles) : '',
  );
  const pendingSnapshotRef = useRef<PendingSceneSnapshot | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const dirtyRef = useRef(false);
  const conflictRef = useRef(false);
  const loadedVaultFileIdsRef = useRef<Set<string>>(new Set());
  const uploadingFileIdsRef = useRef<Set<string>>(new Set());
  const selfSavedVersionsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Sync incoming prop updates (file switch or external reload).
  // Skip resetting the live canvas when `version` matches a save we just committed ourselves.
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
    pendingSnapshotRef.current = null;
    loadedVaultFileIdsRef.current.clear();
    uploadingFileIdsRef.current.clear();
    setSaveState('saved');
    setStatusMessage(null);

    const nextParsed = parseExcalidrawDocument(content, { filePath: path });
    baseParsedRef.current = nextParsed.ok ? nextParsed : null;
    embeddedFilesRef.current = nextParsed.ok ? [...nextParsed.embeddedFiles] : [];
    lastSavedSigRef.current = nextParsed.ok
      ? computeExcalidrawSceneSignature(nextParsed.scene, nextParsed.embeddedFiles)
      : '';
    setReloadGeneration((g) => g + 1);
  }, [content, version, path]);

  const noteRenderContext = useMemo<NoteRenderContext>(
    () => ({
      entries,
      sourcePath: path,
      resolveDownloadUrl: (relPath, inline) => api.docWorkspaceFileDownloadUrl(vaultId, relPath, inline),
    }),
    [api, entries, path, vaultId],
  );

  // Resolve and load vault embedded images listed in `## Embedded Files` into Excalidraw.
  useEffect(() => {
    if (!excalidrawApi || !parsed.ok || parsed.format !== 'markdown') return;
    if (parsed.embeddedFiles.length === 0) return;

    let cancelled = false;
    const toLoad = parsed.embeddedFiles.filter(
      (entry): entry is Extract<ExcalidrawEmbeddedFileEntry, { kind: 'wikilink' }> =>
        entry.kind === 'wikilink' && !loadedVaultFileIdsRef.current.has(entry.fileId),
    );
    if (toLoad.length === 0) return;

    void (async () => {
      const filesToAdd: BinaryFileData[] = [];
      for (const entry of toLoad) {
        if (cancelled) return;
        const targetWithoutFragment = entry.target.split('#')[0]?.trim() ?? '';
        if (!targetWithoutFragment) continue;
        const resolved = resolveWikilinkTarget(targetWithoutFragment, entries, path);
        if (!resolved.resolved || !isImagePath(resolved.path)) continue;

        try {
          const url = api.docWorkspaceFileDownloadUrl(vaultId, resolved.path, true);
          const resp = await fetch(url, { credentials: 'same-origin' });
          if (!resp.ok) continue;
          const blob = await resp.blob();
          const dataUrl = await blobToDataUrl(blob);
          const mimeType = (blob.type || 'image/png') as BinaryFileData['mimeType'];
          filesToAdd.push({
            id: entry.fileId as BinaryFileData['id'],
            dataURL: dataUrl as DataURL,
            mimeType,
            created: Date.now(),
          });
          loadedVaultFileIdsRef.current.add(entry.fileId);
        } catch {
          // Non-fatal: missing/unreadable image leaves Excalidraw's placeholder.
        }
      }
      if (!cancelled && filesToAdd.length > 0) {
        excalidrawApi.addFiles(filesToAdd);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [api, entries, excalidrawApi, parsed, path, vaultId]);

  const flushSave = useCallback(
    (opts?: { keepalive?: boolean }): Promise<void> => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }

      const run = async (): Promise<void> => {
        if (!isDesktop || conflictRef.current) return;
        const baseParsed = baseParsedRef.current;
        const snapshot = pendingSnapshotRef.current;
        if (!baseParsed || !snapshot) return;

        const currentEmbedded = [...embeddedFilesRef.current];
        const embeddedIdSet = new Set(currentEmbedded.map((e) => e.fileId));
        const mergedScene = mergeExcalidrawSceneForSave(
          baseParsed.scene,
          snapshot.elements,
          snapshot.appState,
          snapshot.files,
          {
            isMarkdownFormat: baseParsed.format === 'markdown',
            embeddedFileIds: embeddedIdSet,
          },
        );

        const nextSig = computeExcalidrawSceneSignature(mergedScene, currentEmbedded);
        if (nextSig === lastSavedSigRef.current) {
          dirtyRef.current = false;
          if (mountedRef.current) setSaveState('saved');
          return;
        }

        const serialized = serializeExcalidrawDocument(baseParsed, {
          scene: mergedScene,
          embeddedFiles: currentEmbedded,
        });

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

          // Advance our baseline to the newly persisted version.
          selfSavedVersionsRef.current.add(saved.version);
          versionRef.current = saved.version;
          const nextParsed: ParsedExcalidrawSuccess = {
            ...baseParsed,
            scene: mergedScene,
            embeddedFiles: currentEmbedded,
            rawContent: serialized,
          };
          baseParsedRef.current = nextParsed;
          lastSavedSigRef.current = nextSig;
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
                'This drawing changed on disk while you were editing. Your local edits were NOT written so external changes are preserved.',
              );
            }
          } else if (mountedRef.current) {
            setSaveState('error');
            setStatusMessage(
              err instanceof Error ? err.message : 'Failed to save Excalidraw drawing.',
            );
          }
        }
      };

      saveChainRef.current = saveChainRef.current.then(run, run);
      return saveChainRef.current;
    },
    [api, isDesktop, onNoteSaved, path, vaultId],
  );

  // Flush any pending unsaved edits on unmount (never writes when untouched).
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

  const scheduleAutosave = useCallback(() => {
    if (!isDesktop || conflictRef.current) return;
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      void flushSave();
    }, AUTOSAVE_DEBOUNCE_MS);
  }, [flushSave, isDesktop]);

  // Upload newly pasted/inserted images into the vault's attachment folder and
  // record them in `## Embedded Files` for `.excalidraw.md` files.
  const ingestNewPastedFiles = useCallback(
    (elements: readonly ExcalidrawElementRecord[], files: BinaryFiles): void => {
      const baseParsed = baseParsedRef.current;
      if (!isDesktop || !baseParsed || baseParsed.format !== 'markdown') return;

      const activeImageFileIds = new Set<string>();
      for (const el of elements) {
        if (!el.isDeleted && el.type === 'image' && typeof el.fileId === 'string' && el.fileId) {
          activeImageFileIds.add(el.fileId);
        }
      }

      const knownIds = new Set(embeddedFilesRef.current.map((e) => e.fileId));
      const newIds: string[] = [];
      for (const fid of activeImageFileIds) {
        if (knownIds.has(fid) || uploadingFileIdsRef.current.has(fid)) continue;
        const bin = files[fid];
        if (!bin?.dataURL) continue;
        newIds.push(fid);
      }

      if (newIds.length === 0) return;

      for (const fid of newIds) {
        const bin = files[fid];
        if (!bin?.dataURL) continue;
        const converted = dataUrlToBlob(bin.dataURL, bin.mimeType || 'image/png');
        if (!converted) continue;

        uploadingFileIdsRef.current.add(fid);
        if (mountedRef.current) setUploadingImages((n) => n + 1);

        const ext = mimeToExt(converted.mimeType);
        const safeId = fid.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'image';
        const uploadFile = new File([converted.blob], `excalidraw-${safeId}.${ext}`, {
          type: converted.mimeType,
        });

        void api
          .uploadNoteAttachment(vaultId, uploadFile, {
            notePath: path,
            name: uploadFile.name,
          })
          .then((uploaded) => {
            loadedVaultFileIdsRef.current.add(fid);
            const already = embeddedFilesRef.current.some((e) => e.fileId === fid);
            if (!already) {
              embeddedFilesRef.current = [
                ...embeddedFilesRef.current,
                { kind: 'wikilink', fileId: fid, target: uploaded.path },
              ];
            }
            dirtyRef.current = true;
            if (mountedRef.current) {
              setSaveState('dirty');
            }
            scheduleAutosave();
          })
          .catch((err) => {
            if (mountedRef.current) {
              setStatusMessage(
                err instanceof Error
                  ? `Could not save pasted image: ${err.message}`
                  : 'Could not save pasted image to vault attachments.',
              );
            }
          })
          .finally(() => {
            uploadingFileIdsRef.current.delete(fid);
            if (mountedRef.current) setUploadingImages((n) => Math.max(0, n - 1));
          });
      }
    },
    [api, isDesktop, path, scheduleAutosave, vaultId],
  );

  const handleSceneChange = useCallback(
    (
      elements: readonly unknown[],
      appState: ExcalidrawCanvasAppState,
      files: BinaryFiles,
    ): void => {
      if (!isDesktop || conflictRef.current) return;
      const baseParsed = baseParsedRef.current;
      if (!baseParsed) return;

      const typedElements = elements as readonly ExcalidrawElementRecord[];
      const appStateRecord = appState as unknown as Record<string, unknown>;
      const filesRecord = files as unknown as Record<string, unknown>;

      // First check for any newly pasted images so they upload to `attachmentFolderPath`.
      ingestNewPastedFiles(typedElements, files);

      // Prune embedded-file entries whose image element was deleted? Keep existing
      // equations / hyperlinks / markdown-images untouched; keep wikilink images while
      // referenced or already loaded.
      const currentEmbedded = embeddedFilesRef.current;
      const embeddedIdSet = new Set(currentEmbedded.map((e) => e.fileId));

      const mergedScene = mergeExcalidrawSceneForSave(
        baseParsed.scene,
        typedElements,
        appStateRecord,
        filesRecord,
        {
          isMarkdownFormat: baseParsed.format === 'markdown',
          embeddedFileIds: embeddedIdSet,
        },
      );

      const nextSig = computeExcalidrawSceneSignature(mergedScene, currentEmbedded);
      if (nextSig === lastSavedSigRef.current) {
        return;
      }

      pendingSnapshotRef.current = {
        elements: typedElements.map((el) => ({ ...el })),
        appState: { ...appStateRecord },
        files: { ...filesRecord },
      };
      dirtyRef.current = true;
      setSaveState('dirty');
      scheduleAutosave();
    },
    [ingestNewPastedFiles, isDesktop, scheduleAutosave],
  );

  const handleLinkOpen = useCallback(
    (element: { link?: string | null }, event: CustomEvent<{ nativeEvent: MouseEvent | React.MouseEvent }>) => {
      const rawLink = element.link?.trim();
      if (!rawLink) return;
      const wikiMatch = /^\[\[([^[\]\n]+)\]\]$/.exec(rawLink);
      if (wikiMatch?.[1] && onNavigateNote) {
        const resolved = resolveWikilinkTarget(wikiMatch[1], entries, path);
        if (resolved.resolved) {
          event.preventDefault();
          onNavigateNote(resolved.path, resolved.heading ?? undefined);
        }
      }
    },
    [entries, onNavigateNote, path],
  );

  const handleReloadFromDisk = useCallback(async () => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    conflictRef.current = false;
    dirtyRef.current = false;
    pendingSnapshotRef.current = null;
    setStatusMessage(null);
    setSaveState('saved');
    if (onReloadNote) {
      await onReloadNote();
    } else {
      const fresh = await api.readNote(vaultId, path);
      setLocalContent(fresh.content);
      setLocalVersion(fresh.version);
      versionRef.current = fresh.version;
      onNoteSaved?.({ content: fresh.content, version: fresh.version });
    }
  }, [api, onNoteSaved, onReloadNote, path, vaultId]);

  const initialData = useMemo(() => {
    if (!parsed.ok) return null;
    const savedTheme =
      parsed.scene.appState.theme === 'dark' || parsed.scene.appState.theme === 'light'
        ? parsed.scene.appState.theme
        : detectDocumentTheme();
    return {
      elements: parsed.scene.elements as never,
      appState: {
        ...parsed.scene.appState,
        theme: savedTheme,
      } as Partial<ExcalidrawCanvasAppState>,
      files: (parsed.format === 'json' ? parsed.scene.files : {}) as BinaryFiles,
      scrollToContent: true,
    };
  }, [parsed]);

  if (!parsed.ok) {
    return (
      <ExcalidrawCorruptFallback
        path={path}
        content={localContent}
        failure={parsed}
        noteRenderContext={noteRenderContext}
        onShowMarkdown={onShowMarkdown}
        onShowSource={onShowSource}
      />
    );
  }

  const activeElementCount = parsed.scene.elements.filter((el) => !el.isDeleted).length;
  const encodingLabel =
    parsed.encoding === 'compressed-json'
      ? 'Compressed'
      : parsed.encoding === 'json'
        ? 'Plain JSON'
        : '.excalidraw';

  return (
    <div className="excalidraw-view" data-excalidraw-encoding={parsed.encoding}>
      <div className="excalidraw-toolbar">
        <span className="excalidraw-meta-pill" title={`Encoding: ${parsed.encoding}`}>
          {encodingLabel}
        </span>
        <span className="excalidraw-meta-count">
          {activeElementCount} {activeElementCount === 1 ? 'element' : 'elements'}
        </span>
        {!isDesktop && (
          <span className="excalidraw-readonly-pill" data-excalidraw-readonly="phone">
            <Icon name="eye" size={12} />
            <span>View only on phone</span>
          </span>
        )}
        {uploadingImages > 0 && (
          <span className="excalidraw-status-text">Saving image to vault…</span>
        )}
        <span className="spacer" />
        {isDesktop && (
          <>
            <span className={`excalidraw-save-state state-${saveState}`} role="status">
              {saveState === 'saving'
                ? 'Saving…'
                : saveState === 'dirty'
                  ? 'Unsaved changes'
                  : saveState === 'conflict'
                    ? 'Conflict'
                    : saveState === 'error'
                      ? 'Save failed'
                      : 'Saved'}
            </span>
            {saveState === 'dirty' && (
              <button
                type="button"
                className="notes-btn small primary"
                onClick={() => void flushSave()}
              >
                Save now
              </button>
            )}
          </>
        )}
      </div>

      {statusMessage && (
        <div
          className={`excalidraw-notice tone-${saveState === 'conflict' ? 'conflict' : 'error'}`}
          role="alert"
        >
          <span>{statusMessage}</span>
          {saveState === 'conflict' && (
            <div className="excalidraw-notice-actions">
              <button
                type="button"
                className="notes-btn small primary"
                onClick={() => void handleReloadFromDisk()}
              >
                Reload from disk
              </button>
              {onShowSource && (
                <button type="button" className="notes-btn small" onClick={onShowSource}>
                  View Source
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <div className="excalidraw-canvas-shell">
        <Suspense fallback={<div className="spinner">Loading Excalidraw canvas…</div>}>
          <LazyExcalidrawCanvas
            key={`${path}:${reloadGeneration}`}
            onApiReady={setExcalidrawApi}
            initialData={initialData}
            viewModeEnabled={!isDesktop}
            onChange={handleSceneChange}
            onLinkOpen={handleLinkOpen}
          />
        </Suspense>
      </div>
    </div>
  );
}
