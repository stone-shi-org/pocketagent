import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import {
  generateUlid,
  resolveAnnotationsForNote,
  type BatchNoteAnnotationAnchorPatchItem,
  type NoteAnnotation,
  type NoteAnnotationAnchorType,
  type NoteAnnotationColor,
  type NoteAnnotationInkData,
  type NoteAnnotationSidecarState,
  type NoteAnnotationsBatchMutationResponse,
  type NoteAnnotationsListResponse,
  type ResolvedAnnotationEntry,
} from '@pocketagent/protocol';
import { ApiError, type ApiClient } from '../api/client.js';
import { enhanceCodeBlocks } from '../agent/code-blocks.js';
import {
  applyAnnotationsToDom,
  buildPlainTextIndex,
  MARK_ATTR,
  unwrapAnnotations,
  type InlineHostMount,
} from './annotations-dom.js';
import { enforceInkLimitsWithReport, type EnforceInkLimitsResult } from './ink-engine.js';
import { InkSaveQueue } from './ink-save-queue.js';
import {
  snapshotStoredAnnotationAnchor,
  storedAnchorSnapshotsEqual,
  type StoredAnnotationAnchorSnapshot,
} from './annotation-writeback.js';
import type { EditorAnnotationsResolutionSummary } from './cm-annotations.js';
import type { AnnotationComposerSubmitPayload } from '../components/annotations/AnnotationComposer.js';
import {
  ANNOTATION_HOVER_CLOSE_DELAY_MS,
  ANNOTATION_HOVER_DELAY_MS,
  shouldTriggerAnnotationHover,
} from '../components/annotations/AnnotationPopover.js';
import {
  parseMarkAnnotationIds,
  readAnnotationsVisible,
  writeAnnotationsVisible,
  type AnchoredRect,
  type NoteSelectionAnchor,
} from '../components/annotations/helpers.js';

/**
 * PA-282 (Epic PA-280, Notes Annotations 2/5):
 * Manages note annotation fetching, SSE refresh, optimistic mutations with
 * 409 version-conflict refetch+retry-once, Read-mode DOM decoration in
 * `useLayoutEffect`, hover/pin popover state, composer state, and re-attach flow.
 */

export interface AnnotationPopoverState {
  annIds: string[];
  activeId: string;
  mode: 'hover' | 'pinned';
  isSecondary: boolean;
  anchorRect: AnchoredRect | null;
}

export interface AnnotationComposerState {
  mode: 'create' | 'edit';
  initialKind: 'remark' | 'callout';
  quoteExact: string;
  anchor?: NoteSelectionAnchor | null;
  existing?: NoteAnnotation | null;
  initialBody?: string;
  anchorRect: AnchoredRect | null;
  error: string | null;
}

export interface RetryMutationHooks<T> {
  getVersion: () => string | null;
  mutate: (baseVersion: string | null) => Promise<T>;
  refetch: () => Promise<NoteAnnotationsListResponse>;
  /** Optional guard called after a 409 refetch to verify the retry still makes sense (e.g. target still exists). */
  canRetryAfterRefetch?: (fresh: NoteAnnotationsListResponse) => boolean;
}

function isVersionConflictError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status === 409 && (err.code === 'version_conflict' || err.code === '');
  }
  if (err && typeof err === 'object') {
    const rec = err as { status?: unknown; code?: unknown };
    return rec.status === 409 && rec.code === 'version_conflict';
  }
  return false;
}

/**
 * Runs a versioned annotation mutation: sends `baseVersion`, and on HTTP 409
 * `version_conflict` refetches the sidecar and retries once with the fresh
 * version. Throws if the sidecar became `invalid`, the target disappeared,
 * or the retry fails.
 */
export async function runAnnotationMutationWithRetry<T>(
  hooks: RetryMutationHooks<T>,
): Promise<{ result: T; retried: boolean; freshList?: NoteAnnotationsListResponse }> {
  try {
    const result = await hooks.mutate(hooks.getVersion());
    return { result, retried: false };
  } catch (err) {
    if (!isVersionConflictError(err)) {
      throw err;
    }
    const fresh = await hooks.refetch();
    if (fresh.state === 'invalid') {
      throw new Error(fresh.error || "Annotations file can't be read; not modified.");
    }
    if (hooks.canRetryAfterRefetch && !hooks.canRetryAfterRefetch(fresh)) {
      throw new Error('This annotation was removed or modified elsewhere.');
    }
    const result = await hooks.mutate(fresh.version);
    return { result, retried: true, freshList: fresh };
  }
}

/**
 * PA-283: Filters queued batched anchor updates after a 409 refetch, dropping
 * any annotation that was deleted OR whose stored anchor changed on disk since
 * the batch was computed (e.g. another device re-attached or modified it).
 */
export function filterSafeBatchAnchorUpdatesAfterRefetch(
  updates: readonly BatchNoteAnnotationAnchorPatchItem[],
  baselineById: ReadonlyMap<string, StoredAnnotationAnchorSnapshot>,
  freshAnnotations: readonly NoteAnnotation[],
): BatchNoteAnnotationAnchorPatchItem[] {
  const freshById = new Map<string, NoteAnnotation>();
  for (const ann of freshAnnotations) {
    if (ann.deleted !== true) {
      freshById.set(ann.id, ann);
    }
  }

  return updates.filter((u) => {
    const freshAnn = freshById.get(u.id);
    if (!freshAnn) return false;
    const baseline = baselineById.get(u.id);
    if (!baseline) return false;
    return storedAnchorSnapshotsEqual(baseline, freshAnn);
  });
}

export interface BatchAnchorWriteBackRetryHooks {
  getVersion: () => string | null;
  updates: readonly BatchNoteAnnotationAnchorPatchItem[];
  baselineById: ReadonlyMap<string, StoredAnnotationAnchorSnapshot>;
  mutate: (
    baseVersion: string,
    updates: BatchNoteAnnotationAnchorPatchItem[],
  ) => Promise<NoteAnnotationsBatchMutationResponse>;
  refetch: () => Promise<NoteAnnotationsListResponse>;
}

export interface BatchAnchorWriteBackRetryResult {
  result: NoteAnnotationsBatchMutationResponse | null;
  retried: boolean;
  /** True when a 409 refetch showed every queued item was deleted or had its stored anchor modified elsewhere. */
  superseded: boolean;
  freshList?: NoteAnnotationsListResponse;
}

/**
 * PA-283: Executes a batched anchor write-back with 409 refetch-and-retry-once.
 * On 409 `version_conflict`, refetches the latest sidecar and drops any update
 * whose stored anchor has changed since the batch was computed so concurrent
 * re-attaches/updates from another device are never silently overwritten. If
 * every item was dropped, resolves cleanly (`result: null, superseded: true`)
 * so the editor re-anchors from `freshList`.
 */
export async function runBatchAnchorWriteBackWithRetry(
  hooks: BatchAnchorWriteBackRetryHooks,
): Promise<BatchAnchorWriteBackRetryResult> {
  const initialVersion = hooks.getVersion();
  if (!initialVersion || hooks.updates.length === 0) {
    return { result: null, retried: false, superseded: false };
  }

  try {
    const result = await hooks.mutate(initialVersion, [...hooks.updates]);
    return { result, retried: false, superseded: false };
  } catch (err) {
    if (!isVersionConflictError(err)) {
      throw err;
    }
    const fresh = await hooks.refetch();
    if (fresh.state === 'invalid') {
      throw new Error(fresh.error || "Annotations file can't be read; not modified.");
    }
    if (!fresh.version) {
      return { result: null, retried: false, superseded: true, freshList: fresh };
    }
    const safeUpdates = filterSafeBatchAnchorUpdatesAfterRefetch(
      hooks.updates,
      hooks.baselineById,
      fresh.annotations,
    );
    if (safeUpdates.length === 0) {
      return { result: null, retried: false, superseded: true, freshList: fresh };
    }
    const result = await hooks.mutate(fresh.version, safeUpdates);
    return { result, retried: true, superseded: false, freshList: fresh };
  }
}

export interface UseNoteAnnotationsOptions {
  api: ApiClient;
  hostId: string;
  vaultId: string;
  notePath: string | null;
  mode: 'read' | 'live' | 'source';
  /** True when the Read article DOM is mounted (single Read mode OR Split view). Defaults to `mode === 'read'`. */
  readPaneMounted?: boolean;
  /** Changes whenever the Read `<article>` remounts across layout transitions (e.g. Read ↔ Split) with identical HTML. */
  readPaneInstanceKey?: string | boolean;
  /** True when Read mode is showing the Markdown article (not a custom view like Canvas/Excalidraw). */
  isMarkdownReadView: boolean;
  /** True on desktop where Live/Source uses CodeMirror 6 with live annotation decorations. */
  isDesktop?: boolean;
  renderedHtml: string;
  articleRef: RefObject<HTMLElement | null>;
  /** PA-283: Live resolved/orphaned resolution reported by CodeMirror 6 in Live/Source modes. */
  editorResolution?: EditorAnnotationsResolutionSummary | null;
  /** PA-283: Looks up an annotation's bounding rect in CodeMirror 6. */
  getEditorAnnotationRect?: (annId: string) => AnchoredRect | null;
  /** PA-283: Scrolls & pulses an annotation in CodeMirror 6 and returns its bounding rect. */
  onEditorFocusAnnotation?: (annId: string) => AnchoredRect | null;
  onApiError?: (err: unknown) => void;
}

export interface UpsertInkAnnotationOptions {
  existing: NoteAnnotation | null;
  key: string;
  anchorType: NoteAnnotationAnchorType;
  targetRef: string | null;
  quoteExact: string;
  quotePrefix?: string;
  quoteSuffix?: string;
  startOffset?: number;
  endOffset?: number;
  headingAnchor: string | null;
  inkData: NoteAnnotationInkData;
  title?: string | null;
  focusOnCreate?: boolean;
}

export interface RefreshAnnotationsOptions {
  /**
   * Optional sidecar sha256 from an `annotations_changed` SSE event. When
   * matching the current or recent local write version, the refetch is skipped;
   * while ink saves are pending/in-flight, the refresh is deferred until drain.
   */
  eventVersion?: string | null;
}

export interface UseNoteAnnotationsReturn {
  annotations: NoteAnnotation[];
  resolved: ResolvedAnnotationEntry[];
  orphaned: NoteAnnotation[];
  inlineHosts: InlineHostMount[];
  annotationsVisible: boolean;
  sidecarState: NoteAnnotationSidecarState;
  sidecarError: string | null;
  loading: boolean;
  busy: boolean;
  error: string | null;
  inkNotice: string | null;
  popoverState: AnnotationPopoverState | null;
  composerState: AnnotationComposerState | null;
  reattachingAnnotation: NoteAnnotation | null;
  focusedInkId: string | null;
  refreshAnnotations: (
    opts?: RefreshAnnotationsOptions,
  ) => Promise<NoteAnnotationsListResponse | null>;
  toggleAnnotationsVisible: () => void;
  dismissError: () => void;
  dismissInkNotice: () => void;
  createHighlight: (
    color: NoteAnnotationColor,
    anchor: NoteSelectionAnchor,
  ) => Promise<NoteAnnotation | null>;
  upsertInkAnnotation: (opts: UpsertInkAnnotationOptions) => void;
  updateInkTitle: (ann: NoteAnnotation, title: string | null) => void;
  startCompose: (
    kind: 'remark' | 'callout',
    anchor: NoteSelectionAnchor,
    rect?: AnchoredRect,
    initialBody?: string,
  ) => void;
  editAnnotation: (ann: NoteAnnotation, overrideKind?: 'remark' | 'callout') => void;
  submitComposer: (payload: AnnotationComposerSubmitPayload) => Promise<void>;
  cancelComposer: () => void;
  recolorAnnotation: (ann: NoteAnnotation, color: NoteAnnotationColor) => Promise<void>;
  toggleDisplayMode: (ann: NoteAnnotation) => Promise<void>;
  deleteAnnotation: (ann: NoteAnnotation) => Promise<void>;
  batchUpdateAnchors: (
    updates: BatchNoteAnnotationAnchorPatchItem[],
    baseAnchorsById?: Readonly<Record<string, StoredAnnotationAnchorSnapshot>>,
  ) => Promise<NoteAnnotationsBatchMutationResponse | null>;
  startReattach: (ann: NoteAnnotation) => void;
  cancelReattach: () => void;
  confirmReattach: (ann: NoteAnnotation, anchor: NoteSelectionAnchor) => Promise<void>;
  focusAnnotation: (ann: NoteAnnotation) => void;
  openPopoverAtRect: (
    annIds: string[],
    activeId: string,
    isSecondary: boolean,
    anchorRect: AnchoredRect,
    popoverMode: 'hover' | 'pinned',
  ) => void;
  scheduleHoverClose: () => void;
  selectPopoverAnnotation: (id: string) => void;
  closePopover: () => void;
  onPointerEnterPopover: () => void;
  onPointerLeavePopover: () => void;
  handleMarkClick: (e: ReactMouseEvent<HTMLElement>) => boolean;
  handleMarkKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => void;
  handleMarkPointerOver: (e: ReactPointerEvent<HTMLElement>) => void;
  handleMarkPointerOut: (e: ReactPointerEvent<HTMLElement>) => void;
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message || fallback;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

export function formatInkLimitsNotice(report: EnforceInkLimitsResult): string | null {
  if (report.droppedStrokeCount <= 0) return null;
  const noun = report.droppedStrokeCount === 1 ? 'stroke' : 'strokes';
  const reason =
    report.dropReason === 'size_limit'
      ? '100 KB size limit'
      : report.dropReason === 'stroke_limit'
        ? '500-stroke limit'
        : '500-stroke / 100 KB limit';
  return `Ink ${reason} reached — trimmed ${report.droppedStrokeCount} oldest ${noun} so changes stay saved.`;
}

export function useNoteAnnotations({
  api,
  hostId,
  vaultId,
  notePath,
  mode,
  readPaneMounted = mode === 'read',
  readPaneInstanceKey,
  isMarkdownReadView,
  isDesktop = true,
  renderedHtml,
  articleRef,
  editorResolution = null,
  getEditorAnnotationRect,
  onEditorFocusAnnotation,
  onApiError,
}: UseNoteAnnotationsOptions): UseNoteAnnotationsReturn {
  const [annotations, setAnnotations] = useState<NoteAnnotation[]>([]);
  const [sidecarState, setSidecarState] = useState<NoteAnnotationSidecarState>('ok');
  const [sidecarError, setSidecarError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inkNotice, setInkNotice] = useState<string | null>(null);
  const [annotationsVisible, setAnnotationsVisible] = useState<boolean>(() =>
    readAnnotationsVisible(vaultId, hostId),
  );
  const [resolution, setResolution] = useState<{
    resolved: ResolvedAnnotationEntry[];
    orphaned: NoteAnnotation[];
  }>({ resolved: [], orphaned: [] });
  const [inlineHosts, setInlineHosts] = useState<InlineHostMount[]>([]);
  const [popoverState, setPopoverState] = useState<AnnotationPopoverState | null>(null);
  const [composerState, setComposerState] = useState<AnnotationComposerState | null>(null);
  const [reattachingAnnotation, setReattachingAnnotation] = useState<NoteAnnotation | null>(null);
  const [pendingFocusId, setPendingFocusId] = useState<string | null>(null);
  const [focusedInkId, setFocusedInkId] = useState<string | null>(null);

  const versionRef = useRef<string | null>(null);
  const annotationsRef = useRef<NoteAnnotation[]>([]);
  annotationsRef.current = annotations;
  const apiRef = useRef(api);
  apiRef.current = api;
  const vaultIdRef = useRef(vaultId);
  vaultIdRef.current = vaultId;
  const notePathRef = useRef<string | null>(notePath);
  notePathRef.current = notePath;
  const onApiErrorRef = useRef(onApiError);
  onApiErrorRef.current = onApiError;
  const unmountedRef = useRef(false);
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const hoverMarkRef = useRef<Element | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const deferredRefreshTriggerRef = useRef<() => void>(() => undefined);

  const inkSaveQueueRef = useRef<InkSaveQueue | null>(null);
  const getInkSaveQueue = useCallback((): InkSaveQueue => {
    if (!inkSaveQueueRef.current) {
      inkSaveQueueRef.current = new InkSaveQueue(
        {
          listNoteAnnotations: (vId, p) => apiRef.current.listNoteAnnotations(vId, p),
          createNoteAnnotation: (vId, body, opts) =>
            apiRef.current.createNoteAnnotation(vId, body, opts),
          updateNoteAnnotation: (vId, annId, body, opts) =>
            apiRef.current.updateNoteAnnotation(vId, annId, body, opts),
          deleteNoteAnnotation: (vId, annId, p, baseVersion) =>
            apiRef.current.deleteNoteAnnotation(vId, annId, { path: p, baseVersion }),
        },
        {
          onCreateSuccess: (vId, p, tempId, result, opts) => {
            if (unmountedRef.current || vaultIdRef.current !== vId || notePathRef.current !== p) {
              return;
            }
            versionRef.current = result.version;
            setAnnotations((prev) => {
              const queue = inkSaveQueueRef.current!;
              const base =
                opts.retried && opts.freshList
                  ? queue.mergeServerAnnotations(vId, p, opts.freshList.annotations)
                  : prev.filter((a) => a.id !== tempId);
              const merged =
                opts.queuedPatch?.inkData || opts.queuedPatch?.title !== undefined
                  ? {
                      ...result.annotation,
                      ...(opts.queuedPatch.inkData ? { inkData: opts.queuedPatch.inkData } : {}),
                      ...(opts.queuedPatch.title !== undefined
                        ? { title: opts.queuedPatch.title }
                        : {}),
                    }
                  : result.annotation;
              return [...base.filter((a) => a.id !== result.annotation.id && a.id !== tempId), merged];
            });
            if (opts.focusOnCreate) {
              setPendingFocusId(result.annotation.id);
            }
          },
          onCreateError: (vId, p, tempId, err) => {
            if (!unmountedRef.current && vaultIdRef.current === vId && notePathRef.current === p) {
              setAnnotations((prev) => prev.filter((a) => a.id !== tempId));
              setError(`Could not save ink annotation: ${errorMessage(err, 'Unknown error')}`);
            }
            onApiErrorRef.current?.(err);
          },
          onPatchSuccess: (vId, p, result, opts) => {
            if (unmountedRef.current || vaultIdRef.current !== vId || notePathRef.current !== p) {
              return;
            }
            versionRef.current = result.version;
            setAnnotations((prev) => {
              const queue = inkSaveQueueRef.current!;
              const base =
                opts.retried && opts.freshList
                  ? queue.mergeServerAnnotations(vId, p, opts.freshList.annotations)
                  : prev;
              return base.map((a) => {
                if (a.id !== result.annotation.id) return a;
                return {
                  ...result.annotation,
                  ...(opts.queuedPatch?.inkData !== undefined
                    ? { inkData: opts.queuedPatch.inkData }
                    : {}),
                  ...(opts.queuedPatch?.title !== undefined
                    ? { title: opts.queuedPatch.title }
                    : {}),
                };
              });
            });
          },
          onPatchError: (vId, p, _serverId, err) => {
            if (!unmountedRef.current && vaultIdRef.current === vId && notePathRef.current === p) {
              setError(`Could not save ink annotation: ${errorMessage(err, 'Unknown error')}`);
            }
            onApiErrorRef.current?.(err);
          },
          onRefetchList: (vId, p, fresh) => {
            if (unmountedRef.current || vaultIdRef.current !== vId || notePathRef.current !== p) {
              return;
            }
            versionRef.current = fresh.version;
            setSidecarState(fresh.state);
            setSidecarError(fresh.state === 'invalid' ? (fresh.error ?? null) : null);
            const queue = inkSaveQueueRef.current!;
            setAnnotations(
              queue.mergeServerAnnotations(
                vId,
                p,
                Array.isArray(fresh.annotations) ? fresh.annotations : [],
              ),
            );
          },
          onDeferredExternalRefresh: (vId, p) => {
            if (unmountedRef.current || vaultIdRef.current !== vId || notePathRef.current !== p) {
              return;
            }
            deferredRefreshTriggerRef.current();
          },
          onInkLimitsTrimmed: (report) => {
            if (unmountedRef.current) return;
            const msg = formatInkLimitsNotice(report);
            if (msg) setInkNotice(msg);
          },
        },
      );
    }
    return inkSaveQueueRef.current;
  }, []);

  const recordVersionForScope = useCallback(
    (
      targetVaultId: string,
      targetPath: string,
      version: string | null,
      opts?: { localWrite?: boolean },
    ) => {
      getInkSaveQueue().setKnownVersion(targetVaultId, targetPath, version, opts);
      if (
        !unmountedRef.current &&
        vaultIdRef.current === targetVaultId &&
        notePathRef.current === targetPath
      ) {
        versionRef.current = version;
      }
    },
    [getInkSaveQueue],
  );

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    const onPageHide = (): void => {
      inkSaveQueueRef.current?.flushAll({ keepalive: true });
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      unmountedRef.current = true;
      window.removeEventListener('pagehide', onPageHide);
      clearHoverTimers();
      inkSaveQueueRef.current?.flushAll();
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    };
  }, [clearHoverTimers]);

  // Sync per-vault visibility preference when vault/host changes.
  useEffect(() => {
    setAnnotationsVisible(readAnnotationsVisible(vaultId, hostId));
  }, [vaultId, hostId]);

  // Dismiss any stale popover when switching Read <-> Live <-> Source so old
  // DOM coordinates never float at (0, 0) in the new view.
  useEffect(() => {
    clearHoverTimers();
    setPopoverState(null);
  }, [mode, clearHoverTimers]);

  const applyListResponse = useCallback(
    (res: NoteAnnotationsListResponse, targetVaultId = vaultIdRef.current) => {
      const queue = getInkSaveQueue();
      queue.setKnownVersion(targetVaultId, res.path, res.version);
      versionRef.current = res.version;
      setSidecarState(res.state);
      setSidecarError(res.state === 'invalid' ? (res.error ?? null) : null);
      const serverList = Array.isArray(res.annotations) ? res.annotations : [];
      setAnnotations(queue.mergeServerAnnotations(targetVaultId, res.path, serverList));
    },
    [getInkSaveQueue],
  );

  const refreshAnnotations = useCallback(
    async (opts?: RefreshAnnotationsOptions): Promise<NoteAnnotationsListResponse | null> => {
      const targetVaultId = vaultIdRef.current;
      const targetPath = notePathRef.current;
      if (!targetPath || !/\.md$/i.test(targetPath)) {
        if (!opts || !('eventVersion' in opts)) {
          versionRef.current = null;
          setAnnotations([]);
          setSidecarState('ok');
          setSidecarError(null);
        }
        return null;
      }
      const queue = getInkSaveQueue();
      if (opts && 'eventVersion' in opts) {
        if (queue.shouldSkipSseRefresh(targetVaultId, targetPath, opts.eventVersion)) {
          return null;
        }
        if (queue.deferSseRefreshIfBusy(targetVaultId, targetPath, opts.eventVersion)) {
          return null;
        }
      }
      try {
        const res = await api.listNoteAnnotations(targetVaultId, targetPath);
        if (
          !unmountedRef.current &&
          vaultIdRef.current === targetVaultId &&
          notePathRef.current === targetPath
        ) {
          applyListResponse(res, targetVaultId);
        }
        return res;
      } catch (err) {
        onApiError?.(err);
        return null;
      }
    },
    [api, applyListResponse, getInkSaveQueue, onApiError],
  );

  deferredRefreshTriggerRef.current = () => {
    void refreshAnnotations();
  };

  // Fetch annotations whenever the active Markdown note changes; flush pending
  // ink saves for the departing note immediately instead of discarding them.
  useEffect(() => {
    setPopoverState(null);
    setComposerState(null);
    setReattachingAnnotation(null);
    setFocusedInkId(null);
    setError(null);
    setInkNotice(null);

    if (!notePath || !/\.md$/i.test(notePath)) {
      versionRef.current = null;
      setAnnotations([]);
      setSidecarState('ok');
      setSidecarError(null);
      setLoading(false);
      return;
    }

    const ctrl = new AbortController();
    setLoading(true);
    api
      .listNoteAnnotations(vaultId, notePath, ctrl.signal)
      .then((res) => {
        if (
          !ctrl.signal.aborted &&
          !unmountedRef.current &&
          vaultIdRef.current === vaultId &&
          notePathRef.current === notePath
        ) {
          applyListResponse(res, vaultId);
        }
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        // 404 can happen transiently during rename/delete; clear cleanly.
        if (err instanceof ApiError && err.status === 404) {
          recordVersionForScope(vaultId, notePath, null);
          setAnnotations([]);
          setSidecarState('ok');
          setSidecarError(null);
          return;
        }
        onApiError?.(err);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });

    return () => {
      ctrl.abort();
      inkSaveQueueRef.current?.flushScope(vaultId, notePath);
    };
  }, [api, vaultId, notePath, applyListResponse, recordVersionForScope, onApiError]);

  // Structural fingerprint of annotations that affect DOM `<mark>` wrapping or
  // inline portal host placement. Deliberately excludes `inkData.strokes`, `title`,
  // `body`, and `updatedAt` so drawing freehand strokes in a SketchCalloutCard or
  // editing its title never tears down the portal host or resets InkCanvas undo stacks.
  const domStructureKey = useMemo(
    () =>
      annotations
        .map((a) =>
          [
            a.id,
            a.kind,
            a.anchorType,
            a.color,
            a.calloutStyle ?? '',
            a.displayMode,
            a.matchAll ? '1' : '0',
            a.startOffset,
            a.endOffset,
            a.headingAnchor ?? '',
            a.targetRef ?? '',
            a.quote.exact,
            a.quote.prefix,
            a.quote.suffix,
            a.inkData?.mode ?? '',
            a.deleted ? '1' : '0',
          ].join('\u001f'),
        )
        .join('\u001e'),
    [annotations],
  );

  // Apply / unwrap annotations in DOM synchronously before paint whenever Read-mode HTML or
  // structural annotation state changes. Because `renderedHtml` changes on outside `file_changed`
  // reloads, this automatically re-anchors with zero fetch.
  useLayoutEffect(() => {
    const el = articleRef.current;
    if (!readPaneMounted || !isMarkdownReadView || !notePath || !el) {
      setResolution({ resolved: [], orphaned: [] });
      setInlineHosts([]);
      return;
    }

    // Ensure code blocks are wrapped before indexing so `.code-block-header` / `.code-wrap-btn` / `.code-copy-btn` are skipped cleanly.
    enhanceCodeBlocks(el, { wrapToggle: true });

    const currentAnnotations = annotationsRef.current;
    if (annotationsVisible) {
      const res = applyAnnotationsToDom(el, currentAnnotations);
      setResolution({ resolved: res.resolved, orphaned: res.orphaned });
      setInlineHosts(res.inlineHosts);
    } else {
      unwrapAnnotations(el);
      const idx = buildPlainTextIndex(el);
      const res = resolveAnnotationsForNote(idx, currentAnnotations);
      setResolution({ resolved: res.resolved, orphaned: res.orphaned });
      setInlineHosts([]);
    }

    return () => {
      unwrapAnnotations(el);
    };
  }, [articleRef, readPaneMounted, readPaneInstanceKey, isMarkdownReadView, notePath, renderedHtml, domStructureKey, annotationsVisible]);

  const toggleAnnotationsVisible = useCallback(() => {
    setAnnotationsVisible((prev) => {
      const next = !prev;
      writeAnnotationsVisible(vaultId, next, hostId);
      if (!next) setPopoverState(null);
      return next;
    });
  }, [vaultId, hostId]);

  const dismissError = useCallback(() => setError(null), []);
  const dismissInkNotice = useCallback(() => setInkNotice(null), []);

  const refetchCurrent = useCallback(async (): Promise<NoteAnnotationsListResponse> => {
    const targetPath = notePathRef.current;
    if (!targetPath) {
      throw new Error('No active note.');
    }
    const fresh = await api.listNoteAnnotations(vaultId, targetPath);
    if (notePathRef.current === targetPath) {
      applyListResponse(fresh);
    }
    return fresh;
  }, [api, vaultId, applyListResponse]);

  const createHighlight = useCallback(
    async (
      color: NoteAnnotationColor,
      anchor: NoteSelectionAnchor,
    ): Promise<NoteAnnotation | null> => {
      const targetPath = notePathRef.current;
      if (!targetPath || sidecarState === 'invalid') return null;

      const tempId = generateUlid();
      const nowIso = new Date().toISOString();
      const optimistic: NoteAnnotation = {
        id: tempId,
        kind: 'highlight',
        anchorType: 'text',
        color,
        calloutStyle: null,
        displayMode: 'popover',
        matchAll: false,
        title: null,
        body: '',
        quote: {
          exact: anchor.exact,
          prefix: anchor.prefix,
          suffix: anchor.suffix,
        },
        startOffset: anchor.startOffset,
        endOffset: anchor.endOffset,
        headingAnchor: anchor.headingAnchor,
        targetRef: null,
        source: 'user',
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const snapshot = annotationsRef.current;
      setError(null);
      setAnnotations((prev) => [...prev, optimistic]);

      try {
        const { result, retried, freshList } = await runAnnotationMutationWithRetry({
          getVersion: () => versionRef.current,
          mutate: (baseVersion) =>
            api.createNoteAnnotation(vaultId, {
              path: targetPath,
              baseVersion,
              kind: 'highlight',
              color,
              quote: {
                exact: anchor.exact,
                prefix: anchor.prefix,
                suffix: anchor.suffix,
              },
              startOffset: anchor.startOffset,
              endOffset: anchor.endOffset,
              headingAnchor: anchor.headingAnchor,
            }),
          refetch: refetchCurrent,
        });

        recordVersionForScope(vaultId, targetPath, result.version, { localWrite: true });
        if (notePathRef.current !== targetPath || vaultIdRef.current !== vaultId) {
          return result.annotation;
        }
        setAnnotations((prev) => {
          const queue = getInkSaveQueue();
          const base =
            retried && freshList
              ? queue.mergeServerAnnotations(vaultId, targetPath, freshList.annotations)
              : prev.filter((a) => a.id !== tempId);
          return [...base.filter((a) => a.id !== result.annotation.id && a.id !== tempId), result.annotation];
        });
        return result.annotation;
      } catch (err) {
        if (notePathRef.current === targetPath) {
          setAnnotations(snapshot);
          setError(`Could not save highlight: ${errorMessage(err, 'Unknown error')}`);
        }
        onApiError?.(err);
        return null;
      }
    },
    [api, vaultId, sidecarState, refetchCurrent, recordVersionForScope, getInkSaveQueue, onApiError],
  );

  const upsertInkAnnotation = useCallback(
    (opts: UpsertInkAnnotationOptions) => {
      const targetPath = notePathRef.current;
      if (!targetPath || sidecarState === 'invalid') return;

      const limitReport = enforceInkLimitsWithReport(opts.inkData);
      const boundedInk = limitReport.inkData;
      const limitMsg = formatInkLimitsNotice(limitReport);
      if (limitMsg) {
        setInkNotice(limitMsg);
      }

      const queue = getInkSaveQueue();
      const patchPayload = {
        inkData: boundedInk,
        ...(opts.title !== undefined ? { title: opts.title } : {}),
      };

      if (opts.existing) {
        const id = opts.existing.id;
        setError(null);
        setAnnotations((prev) =>
          prev.map((a) =>
            a.id === id
              ? {
                  ...a,
                  inkData: boundedInk,
                  ...(opts.title !== undefined ? { title: opts.title } : {}),
                }
              : a,
          ),
        );
        queue.enqueuePatch(vaultId, targetPath, id, patchPayload, opts.key);
        return;
      }

      const existingEntry = queue.findEntryForScope(vaultId, targetPath, {
        createKey: opts.key,
      });
      if (existingEntry) {
        const matchId = existingEntry.serverId ?? existingEntry.tempId;
        if (matchId) {
          setError(null);
          setAnnotations((prev) =>
            prev.map((a) =>
              a.id === matchId
                ? {
                    ...a,
                    inkData: boundedInk,
                    ...(opts.title !== undefined ? { title: opts.title } : {}),
                  }
                : a,
            ),
          );
          queue.enqueuePatch(vaultId, targetPath, matchId, patchPayload, opts.key);
          return;
        }
      }

      const tempId = generateUlid();
      const nowIso = new Date().toISOString();
      const optimistic: NoteAnnotation = {
        id: tempId,
        kind: 'ink',
        anchorType: opts.anchorType,
        color: 'blue',
        calloutStyle: null,
        displayMode: boundedInk.mode === 'sketch_card' ? 'inline' : 'popover',
        matchAll: false,
        title: opts.title ?? null,
        body: '',
        quote: {
          exact: opts.quoteExact,
          prefix: opts.quotePrefix ?? '',
          suffix: opts.quoteSuffix ?? '',
        },
        startOffset: opts.startOffset ?? 0,
        endOffset: opts.endOffset ?? 0,
        headingAnchor: opts.headingAnchor,
        targetRef: opts.targetRef,
        source: 'user',
        createdAt: nowIso,
        updatedAt: nowIso,
        inkData: boundedInk,
      };
      setError(null);
      setAnnotations((prev) => [...prev, optimistic]);

      queue.enqueueCreate({
        vaultId,
        notePath: targetPath,
        createKey: opts.key,
        tempId,
        optimisticAnnotation: optimistic,
        requestBody: {
          path: targetPath,
          kind: 'ink',
          anchorType: opts.anchorType,
          color: 'blue',
          displayMode: boundedInk.mode === 'sketch_card' ? 'inline' : 'popover',
          title: opts.title ?? null,
          quote: {
            exact: opts.quoteExact,
            prefix: opts.quotePrefix ?? '',
            suffix: opts.quoteSuffix ?? '',
          },
          startOffset: opts.startOffset ?? 0,
          endOffset: opts.endOffset ?? 0,
          headingAnchor: opts.headingAnchor,
          targetRef: opts.targetRef,
          inkData: boundedInk,
        },
        focusOnCreate: opts.focusOnCreate,
      });
    },
    [vaultId, sidecarState, getInkSaveQueue],
  );

  const updateInkTitle = useCallback(
    (ann: NoteAnnotation, title: string | null) => {
      const targetPath = notePathRef.current;
      if (!targetPath || sidecarState === 'invalid') return;
      setAnnotations((prev) => prev.map((a) => (a.id === ann.id ? { ...a, title } : a)));
      getInkSaveQueue().enqueuePatch(vaultId, targetPath, ann.id, { title });
    },
    [vaultId, sidecarState, getInkSaveQueue],
  );

  const startCompose = useCallback(
    (kind: 'remark' | 'callout', anchor: NoteSelectionAnchor, rect?: AnchoredRect, initialBody?: string) => {
      if (sidecarState === 'invalid') return;
      setPopoverState(null);
      setComposerState({
        mode: 'create',
        initialKind: kind,
        quoteExact: anchor.exact,
        anchor,
        ...(initialBody !== undefined ? { initialBody } : {}),
        anchorRect: rect ?? null,
        error: null,
      });
    },
    [sidecarState],
  );

  const editAnnotation = useCallback(
    (ann: NoteAnnotation, overrideKind?: 'remark' | 'callout') => {
      if (sidecarState === 'invalid') return;
      if (ann.kind === 'ink') {
        setPendingFocusId(ann.id);
        return;
      }
      setPopoverState(null);
      let anchorRect: AnchoredRect | null = null;
      const el = articleRef.current;
      if (el) {
        const mark = el.querySelector<HTMLElement>(
          `mark[${MARK_ATTR}="1"][data-ann-primary="${CSS.escape(ann.id)}"]`,
        );
        if (mark) {
          const r = mark.getBoundingClientRect();
          anchorRect = { top: r.top, left: r.left, bottom: r.bottom, width: r.width, height: r.height };
        }
      } else if (getEditorAnnotationRect) {
        anchorRect = getEditorAnnotationRect(ann.id);
      }
      setComposerState({
        mode: 'edit',
        initialKind: overrideKind ?? (ann.kind === 'callout' ? 'callout' : 'remark'),
        quoteExact: ann.quote.exact,
        existing: ann,
        anchorRect,
        error: null,
      });
    },
    [articleRef, getEditorAnnotationRect, sidecarState],
  );

  const cancelComposer = useCallback(() => setComposerState(null), []);

  const submitComposer = useCallback(
    async (payload: AnnotationComposerSubmitPayload): Promise<void> => {
      const targetPath = notePathRef.current;
      if (!targetPath || !composerState || sidecarState === 'invalid') return;

      setBusy(true);
      setError(null);
      setComposerState((prev) => (prev ? { ...prev, error: null } : prev));
      const snapshot = annotationsRef.current;

      try {
        if (composerState.mode === 'edit' && composerState.existing) {
          const targetId = composerState.existing.id;
          const optimistic: NoteAnnotation = {
            ...composerState.existing,
            kind: payload.kind,
            color: payload.color,
            calloutStyle: payload.calloutStyle,
            displayMode: payload.displayMode,
            matchAll: payload.matchAll,
            title: payload.title,
            body: payload.body,
            updatedAt: new Date().toISOString(),
          };
          setAnnotations((prev) => prev.map((a) => (a.id === targetId ? optimistic : a)));

          const { result, retried, freshList } = await runAnnotationMutationWithRetry({
            getVersion: () => versionRef.current,
            mutate: (baseVersion) => {
              if (!baseVersion) throw new Error('Missing sidecar version.');
              return api.updateNoteAnnotation(vaultId, targetId, {
                path: targetPath,
                baseVersion,
                kind: payload.kind,
                color: payload.color,
                calloutStyle: payload.calloutStyle,
                displayMode: payload.displayMode,
                matchAll: payload.matchAll,
                title: payload.title,
                body: payload.body,
              });
            },
            refetch: refetchCurrent,
            canRetryAfterRefetch: (fresh) => fresh.annotations.some((a) => a.id === targetId),
          });

          recordVersionForScope(vaultId, targetPath, result.version, { localWrite: true });
          if (notePathRef.current !== targetPath || vaultIdRef.current !== vaultId) return;
          setAnnotations((prev) => {
            const base =
              retried && freshList
                ? getInkSaveQueue().mergeServerAnnotations(vaultId, targetPath, freshList.annotations)
                : prev;
            return base.map((a) => (a.id === targetId ? result.annotation : a));
          });
        } else if (composerState.anchor) {
          const a = composerState.anchor;
          const tempId = generateUlid();
          const nowIso = new Date().toISOString();
          const optimistic: NoteAnnotation = {
            id: tempId,
            kind: payload.kind,
            anchorType: 'text',
            color: payload.color,
            calloutStyle: payload.calloutStyle,
            displayMode: payload.displayMode,
            matchAll: payload.matchAll,
            title: payload.title,
            body: payload.body,
            quote: { exact: a.exact, prefix: a.prefix, suffix: a.suffix },
            startOffset: a.startOffset,
            endOffset: a.endOffset,
            headingAnchor: a.headingAnchor,
            targetRef: null,
            source: 'user',
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          setAnnotations((prev) => [...prev, optimistic]);

          const { result, retried, freshList } = await runAnnotationMutationWithRetry({
            getVersion: () => versionRef.current,
            mutate: (baseVersion) =>
              api.createNoteAnnotation(vaultId, {
                path: targetPath,
                baseVersion,
                kind: payload.kind,
                color: payload.color,
                calloutStyle: payload.calloutStyle,
                displayMode: payload.displayMode,
                matchAll: payload.matchAll,
                title: payload.title,
                body: payload.body,
                quote: { exact: a.exact, prefix: a.prefix, suffix: a.suffix },
                startOffset: a.startOffset,
                endOffset: a.endOffset,
                headingAnchor: a.headingAnchor,
              }),
            refetch: refetchCurrent,
          });

          recordVersionForScope(vaultId, targetPath, result.version, { localWrite: true });
          if (notePathRef.current !== targetPath || vaultIdRef.current !== vaultId) return;
          setAnnotations((prev) => {
            const base =
              retried && freshList
                ? getInkSaveQueue().mergeServerAnnotations(vaultId, targetPath, freshList.annotations)
                : prev.filter((item) => item.id !== tempId);
            return [
              ...base.filter((item) => item.id !== result.annotation.id && item.id !== tempId),
              result.annotation,
            ];
          });
        }
        setComposerState(null);
      } catch (err) {
        if (notePathRef.current === targetPath) {
          setAnnotations(snapshot);
          const msg = errorMessage(err, 'Could not save annotation.');
          setComposerState((prev) => (prev ? { ...prev, error: msg } : prev));
        }
        onApiError?.(err);
      } finally {
        setBusy(false);
      }
    },
    [api, vaultId, composerState, sidecarState, refetchCurrent, recordVersionForScope, getInkSaveQueue, onApiError],
  );

  const recolorAnnotation = useCallback(
    async (ann: NoteAnnotation, color: NoteAnnotationColor): Promise<void> => {
      const targetPath = notePathRef.current;
      if (!targetPath || ann.color === color || sidecarState === 'invalid') return;

      const snapshot = annotationsRef.current;
      setError(null);
      setAnnotations((prev) => prev.map((a) => (a.id === ann.id ? { ...a, color } : a)));

      try {
        const { result, retried, freshList } = await runAnnotationMutationWithRetry({
          getVersion: () => versionRef.current,
          mutate: (baseVersion) => {
            if (!baseVersion) throw new Error('Missing sidecar version.');
            return api.updateNoteAnnotation(vaultId, ann.id, {
              path: targetPath,
              baseVersion,
              color,
            });
          },
          refetch: refetchCurrent,
          canRetryAfterRefetch: (fresh) => fresh.annotations.some((a) => a.id === ann.id),
        });
        recordVersionForScope(vaultId, targetPath, result.version, { localWrite: true });
        if (notePathRef.current !== targetPath || vaultIdRef.current !== vaultId) return;
        setAnnotations((prev) => {
          const base =
            retried && freshList
              ? getInkSaveQueue().mergeServerAnnotations(vaultId, targetPath, freshList.annotations)
              : prev;
          return base.map((a) => (a.id === ann.id ? result.annotation : a));
        });
      } catch (err) {
        if (notePathRef.current === targetPath) {
          setAnnotations(snapshot);
          setError(`Could not update color: ${errorMessage(err, 'Unknown error')}`);
        }
        onApiError?.(err);
      }
    },
    [api, vaultId, sidecarState, refetchCurrent, recordVersionForScope, getInkSaveQueue, onApiError],
  );

  const toggleDisplayMode = useCallback(
    async (ann: NoteAnnotation): Promise<void> => {
      const targetPath = notePathRef.current;
      if (!targetPath || ann.kind !== 'callout' || sidecarState === 'invalid') return;

      const nextMode = ann.displayMode === 'inline' ? 'popover' : 'inline';
      const snapshot = annotationsRef.current;
      setBusy(true);
      setError(null);
      setAnnotations((prev) => prev.map((a) => (a.id === ann.id ? { ...a, displayMode: nextMode } : a)));

      try {
        const { result, retried, freshList } = await runAnnotationMutationWithRetry({
          getVersion: () => versionRef.current,
          mutate: (baseVersion) => {
            if (!baseVersion) throw new Error('Missing sidecar version.');
            return api.updateNoteAnnotation(vaultId, ann.id, {
              path: targetPath,
              baseVersion,
              displayMode: nextMode,
            });
          },
          refetch: refetchCurrent,
          canRetryAfterRefetch: (fresh) => fresh.annotations.some((a) => a.id === ann.id),
        });
        recordVersionForScope(vaultId, targetPath, result.version, { localWrite: true });
        if (notePathRef.current !== targetPath || vaultIdRef.current !== vaultId) return;
        setAnnotations((prev) => {
          const base =
            retried && freshList
              ? getInkSaveQueue().mergeServerAnnotations(vaultId, targetPath, freshList.annotations)
              : prev;
          return base.map((a) => (a.id === ann.id ? result.annotation : a));
        });
        if (nextMode === 'inline') {
          setPopoverState(null);
        }
      } catch (err) {
        if (notePathRef.current === targetPath) {
          setAnnotations(snapshot);
          setError(`Could not switch display mode: ${errorMessage(err, 'Unknown error')}`);
        }
        onApiError?.(err);
      } finally {
        setBusy(false);
      }
    },
    [api, vaultId, sidecarState, refetchCurrent, recordVersionForScope, getInkSaveQueue, onApiError],
  );

  const deleteAnnotation = useCallback(
    async (ann: NoteAnnotation): Promise<void> => {
      const targetPath = notePathRef.current;
      if (!targetPath || sidecarState === 'invalid') return;

      // Cancel any pending debounced ink saves targeting this annotation; if an
      // ink PATCH for this annotation is in flight, wait for it before DELETE.
      const { wasTemp, waitForInFlight } = getInkSaveQueue().cancelAnnotation(
        vaultId,
        targetPath,
        ann.id,
      );
      if (wasTemp) {
        setAnnotations((prev) => prev.filter((a) => a.id !== ann.id));
        return;
      }

      const snapshot = annotationsRef.current;
      setBusy(true);
      setError(null);
      setAnnotations((prev) => prev.filter((a) => a.id !== ann.id));
      setReattachingAnnotation((prev) => (prev?.id === ann.id ? null : prev));
      setPopoverState((prev) => {
        if (!prev) return null;
        const remaining = prev.annIds.filter((id) => id !== ann.id);
        if (remaining.length === 0) return null;
        return {
          ...prev,
          annIds: remaining,
          activeId: prev.activeId === ann.id ? remaining[0]! : prev.activeId,
        };
      });

      try {
        await waitForInFlight;
        const { result, retried, freshList } = await runAnnotationMutationWithRetry({
          getVersion: () => getInkSaveQueue().getKnownVersion(vaultId, targetPath) ?? versionRef.current,
          mutate: (baseVersion) => {
            if (!baseVersion) throw new Error('Missing sidecar version.');
            return api.deleteNoteAnnotation(vaultId, ann.id, {
              path: targetPath,
              baseVersion,
            });
          },
          refetch: refetchCurrent,
          canRetryAfterRefetch: (fresh) => fresh.annotations.some((a) => a.id === ann.id),
        });
        recordVersionForScope(vaultId, targetPath, result.version, { localWrite: true });
        if (notePathRef.current !== targetPath || vaultIdRef.current !== vaultId) return;
        if (retried && freshList) {
          setAnnotations(
            getInkSaveQueue()
              .mergeServerAnnotations(vaultId, targetPath, freshList.annotations)
              .filter((a) => a.id !== ann.id),
          );
        }
      } catch (err) {
        if (notePathRef.current === targetPath) {
          setAnnotations(snapshot);
          setError(`Could not delete annotation: ${errorMessage(err, 'Unknown error')}`);
        }
        onApiError?.(err);
      } finally {
        setBusy(false);
      }
    },
    [api, vaultId, sidecarState, refetchCurrent, recordVersionForScope, getInkSaveQueue, onApiError],
  );

  const batchUpdateAnchors = useCallback(
    async (
      updates: BatchNoteAnnotationAnchorPatchItem[],
      baseAnchorsById?: Readonly<Record<string, StoredAnnotationAnchorSnapshot>>,
    ): Promise<NoteAnnotationsBatchMutationResponse | null> => {
      const targetPath = notePathRef.current;
      if (!targetPath || updates.length === 0 || sidecarState === 'invalid') return null;
      if (!versionRef.current) return null;

      // Record the stored anchor each update was computed from (preferring the
      // explicit baseline captured by the editor, falling back to current local state)
      // so a 409 retry drops any item whose anchor was modified concurrently elsewhere.
      const baselineById = new Map<string, StoredAnnotationAnchorSnapshot>();
      for (const u of updates) {
        const explicit = baseAnchorsById?.[u.id];
        if (explicit) {
          baselineById.set(u.id, explicit);
        } else {
          const localAnn = annotationsRef.current.find((a) => a.id === u.id);
          if (localAnn) {
            baselineById.set(u.id, snapshotStoredAnnotationAnchor(localAnn));
          }
        }
      }

      try {
        const { result } = await runBatchAnchorWriteBackWithRetry({
          getVersion: () => versionRef.current,
          updates,
          baselineById,
          mutate: (baseVersion, activeUpdates) =>
            api.batchUpdateNoteAnnotations(vaultId, {
              path: targetPath,
              baseVersion,
              updates: activeUpdates,
            }),
          refetch: async () => {
            if (notePathRef.current !== targetPath) {
              return { path: targetPath, annotations: [], version: null, state: 'ok' };
            }
            return refetchCurrent();
          },
        });

        if (!result) return null;
        recordVersionForScope(vaultId, targetPath, result.version, { localWrite: true });
        if (notePathRef.current !== targetPath || vaultIdRef.current !== vaultId) return result;
        if (result.updatedIds.length > 0) {
          setAnnotations(
            getInkSaveQueue().mergeServerAnnotations(vaultId, targetPath, result.annotations),
          );
        }
        return result;
      } catch (err) {
        onApiError?.(err);
        return null;
      }
    },
    [api, vaultId, sidecarState, refetchCurrent, recordVersionForScope, getInkSaveQueue, onApiError],
  );

  const startReattach = useCallback(
    (ann: NoteAnnotation) => {
      if (sidecarState === 'invalid') return;
      setPopoverState(null);
      setReattachingAnnotation(ann);
    },
    [sidecarState],
  );

  const cancelReattach = useCallback(() => setReattachingAnnotation(null), []);

  const confirmReattach = useCallback(
    async (ann: NoteAnnotation, anchor: NoteSelectionAnchor): Promise<void> => {
      const targetPath = notePathRef.current;
      if (!targetPath || sidecarState === 'invalid') return;

      const snapshot = annotationsRef.current;
      setBusy(true);
      setError(null);
      const optimistic: NoteAnnotation = {
        ...ann,
        quote: {
          exact: anchor.exact,
          prefix: anchor.prefix,
          suffix: anchor.suffix,
        },
        startOffset: anchor.startOffset,
        endOffset: anchor.endOffset,
        headingAnchor: anchor.headingAnchor,
        updatedAt: new Date().toISOString(),
      };
      setAnnotations((prev) => prev.map((a) => (a.id === ann.id ? optimistic : a)));
      setReattachingAnnotation(null);

      try {
        const { result, retried, freshList } = await runAnnotationMutationWithRetry({
          getVersion: () => versionRef.current,
          mutate: (baseVersion) => {
            if (!baseVersion) throw new Error('Missing sidecar version.');
            return api.updateNoteAnnotation(vaultId, ann.id, {
              path: targetPath,
              baseVersion,
              quote: {
                exact: anchor.exact,
                prefix: anchor.prefix,
                suffix: anchor.suffix,
              },
              startOffset: anchor.startOffset,
              endOffset: anchor.endOffset,
              headingAnchor: anchor.headingAnchor,
            });
          },
          refetch: refetchCurrent,
          canRetryAfterRefetch: (fresh) => fresh.annotations.some((a) => a.id === ann.id),
        });
        recordVersionForScope(vaultId, targetPath, result.version, { localWrite: true });
        if (notePathRef.current !== targetPath || vaultIdRef.current !== vaultId) return;
        setAnnotations((prev) => {
          const base =
            retried && freshList
              ? getInkSaveQueue().mergeServerAnnotations(vaultId, targetPath, freshList.annotations)
              : prev;
          return base.map((a) => (a.id === ann.id ? result.annotation : a));
        });
        setPendingFocusId(ann.id);
      } catch (err) {
        if (notePathRef.current === targetPath) {
          setAnnotations(snapshot);
          setError(`Could not re-attach annotation: ${errorMessage(err, 'Unknown error')}`);
        }
        onApiError?.(err);
      } finally {
        setBusy(false);
      }
    },
    [api, vaultId, sidecarState, refetchCurrent, recordVersionForScope, getInkSaveQueue, onApiError],
  );

  const openPopoverAtRect = useCallback(
    (
      annIds: string[],
      activeId: string,
      isSecondary: boolean,
      anchorRect: AnchoredRect,
      popoverMode: 'hover' | 'pinned',
    ) => {
      if (annIds.length === 0) return;
      const validIds = annIds.filter((id) => annotationsRef.current.some((a) => a.id === id));
      if (validIds.length === 0) return;
      const resolvedActive = activeId && validIds.includes(activeId) ? activeId : validIds[0]!;
      if (hoverCloseTimerRef.current !== null) {
        window.clearTimeout(hoverCloseTimerRef.current);
        hoverCloseTimerRef.current = null;
      }
      setPopoverState((prev) => {
        if (popoverMode === 'hover' && prev?.mode === 'pinned') return prev;
        return {
          annIds: validIds,
          activeId: resolvedActive,
          mode: popoverMode,
          isSecondary,
          anchorRect,
        };
      });
    },
    [],
  );

  const openPopoverForMark = useCallback(
    (mark: Element, popoverMode: 'hover' | 'pinned') => {
      const { annIds, primaryId, isSecondary } = parseMarkAnnotationIds(mark);
      if (annIds.length === 0) return;
      const r = mark.getBoundingClientRect();
      openPopoverAtRect(
        annIds,
        primaryId ?? annIds[0]!,
        isSecondary,
        { top: r.top, left: r.left, bottom: r.bottom, width: r.width, height: r.height },
        popoverMode,
      );
    },
    [openPopoverAtRect],
  );

  const scheduleHoverClose = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
    }
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      hoverMarkRef.current = null;
      setPopoverState((prev) => (prev?.mode === 'hover' ? null : prev));
    }, ANNOTATION_HOVER_CLOSE_DELAY_MS);
  }, []);

  const onPointerEnterPopover = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const onPointerLeavePopover = useCallback(() => {
    if (popoverState?.mode === 'hover') {
      scheduleHoverClose();
    }
  }, [popoverState?.mode, scheduleHoverClose]);

  const handleMarkClick = useCallback(
    (e: ReactMouseEvent<HTMLElement>): boolean => {
      const targetEl = e.target as HTMLElement | null;
      if (!targetEl) return false;

      // Never intercept links, wikilinks, tags, or interactive buttons inside a <mark>.
      if (
        targetEl.closest(
          'a, button, [data-note-path], [data-note-create], [data-note-tag], [data-annotation-ui="true"]',
        )
      ) {
        return false;
      }

      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return false;

      const mark = targetEl.closest(`mark[${MARK_ATTR}="1"]`);
      if (!mark) return false;

      clearHoverTimers();
      openPopoverForMark(mark, 'pinned');
      return true;
    },
    [clearHoverTimers, openPopoverForMark],
  );

  const handleMarkKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLElement>): void => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.matches?.(`mark[${MARK_ATTR}="1"]`)) {
        e.preventDefault();
        clearHoverTimers();
        openPopoverForMark(targetEl, 'pinned');
      }
    },
    [clearHoverTimers, openPopoverForMark],
  );

  const handleMarkPointerOver = useCallback(
    (e: ReactPointerEvent<HTMLElement>): void => {
      if (!shouldTriggerAnnotationHover(e.pointerType)) return;
      if (popoverState?.mode === 'pinned') return;
      const mark = (e.target as HTMLElement | null)?.closest(`mark[${MARK_ATTR}="1"]`);
      if (!mark) return;
      if (hoverCloseTimerRef.current !== null) {
        window.clearTimeout(hoverCloseTimerRef.current);
        hoverCloseTimerRef.current = null;
      }
      if (hoverMarkRef.current === mark && popoverState?.mode === 'hover') return;
      hoverMarkRef.current = mark;
      if (hoverOpenTimerRef.current !== null) window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = window.setTimeout(() => {
        hoverOpenTimerRef.current = null;
        openPopoverForMark(mark, 'hover');
      }, ANNOTATION_HOVER_DELAY_MS);
    },
    [popoverState?.mode, openPopoverForMark],
  );

  const handleMarkPointerOut = useCallback(
    (e: ReactPointerEvent<HTMLElement>): void => {
      if (!shouldTriggerAnnotationHover(e.pointerType)) return;
      const mark = (e.target as HTMLElement | null)?.closest(`mark[${MARK_ATTR}="1"]`);
      if (!mark) return;
      const rel = e.relatedTarget as Element | null;
      if (rel && (mark.contains(rel) || rel.closest?.('[data-annotation-ui="true"]'))) return;
      scheduleHoverClose();
    },
    [scheduleHoverClose],
  );

  const focusAnnotation = useCallback(
    (ann: NoteAnnotation) => {
      if (!annotationsVisible) {
        writeAnnotationsVisible(vaultId, true, hostId);
        setAnnotationsVisible(true);
      }
      setPendingFocusId(ann.id);
    },
    [annotationsVisible, vaultId, hostId],
  );

  // Execute scroll + pulse + open popover once the mark is painted in the DOM (Read or desktop Live/Source).
  useEffect(() => {
    if (!pendingFocusId || !annotationsVisible) return;
    const targetAnn = annotations.find((a) => a.id === pendingFocusId) ?? null;
    if (targetAnn?.kind === 'ink') {
      // Ink annotations are displayed & focused in the Read pane; keep pendingFocusId
      // alive across a mode switch until the Read pane mounts.
      if (!readPaneMounted) return;
    } else if (mode !== 'read') {
      if (!isDesktop || !onEditorFocusAnnotation) return;
      const rect = onEditorFocusAnnotation(pendingFocusId);
      if (rect) {
        setPopoverState({
          annIds: [pendingFocusId],
          activeId: pendingFocusId,
          mode: 'pinned',
          isSecondary: false,
          anchorRect: rect,
        });
      }
      setPendingFocusId(null);
      return;
    }
    if (!isMarkdownReadView) return;
    const el = articleRef.current;
    if (!el) return;

    const tryFocusInReadMode = (): boolean => {
      const allMarks = Array.from(el.querySelectorAll<HTMLElement>(`mark[${MARK_ATTR}="1"]`));
      const matchingMarks = allMarks.filter((m) => parseMarkAnnotationIds(m).annIds.includes(pendingFocusId));
      const primaryMark =
        matchingMarks.find((m) => m.getAttribute('data-ann-primary') === pendingFocusId) ??
        matchingMarks[0] ??
        null;
      const inlineHostEl = el.querySelector<HTMLElement>(
        `.pa-ann-inline-host[data-ann-host-for="${CSS.escape(pendingFocusId)}"]`,
      );
      const stageRoot = el.parentElement ?? el;
      const inkOverlayEl = stageRoot.querySelector<HTMLElement>(
        `[data-ann-ink-id="${CSS.escape(pendingFocusId)}"]`,
      );
      const scrollTarget = primaryMark ?? inlineHostEl ?? inkOverlayEl;
      if (!scrollTarget) return false;

      scrollTarget.scrollIntoView({ behavior: 'smooth', block: 'center' });
      for (const m of matchingMarks) m.classList.add('pa-ann-pulse');
      if (inlineHostEl) inlineHostEl.classList.add('pa-ann-pulse');
      if (inkOverlayEl) setFocusedInkId(pendingFocusId);
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
      pulseTimerRef.current = window.setTimeout(() => {
        for (const m of matchingMarks) m.classList.remove('pa-ann-pulse');
        inlineHostEl?.classList.remove('pa-ann-pulse');
        setFocusedInkId((cur) => (cur === pendingFocusId ? null : cur));
      }, 1500);

      if (primaryMark) {
        const { annIds, isSecondary } = parseMarkAnnotationIds(primaryMark);
        const r = primaryMark.getBoundingClientRect();
        setPopoverState({
          annIds: annIds.length > 0 ? annIds : [pendingFocusId],
          activeId: pendingFocusId,
          mode: 'pinned',
          isSecondary,
          anchorRect: { top: r.top, left: r.left, bottom: r.bottom, width: r.width, height: r.height },
        });
      }
      return true;
    };

    if (tryFocusInReadMode()) {
      setPendingFocusId(null);
      return;
    }

    // Diagram and prose ink overlays measure their DOM rects in sibling effects
    // (or after image load). Retry briefly before clearing pendingFocusId.
    if (targetAnn?.kind === 'ink') {
      let attempts = 0;
      const timer = window.setInterval(() => {
        attempts += 1;
        if (tryFocusInReadMode() || attempts >= 8) {
          window.clearInterval(timer);
          setPendingFocusId(null);
        }
      }, 80);
      return () => window.clearInterval(timer);
    }

    setPendingFocusId(null);
  }, [
    pendingFocusId,
    mode,
    readPaneMounted,
    isDesktop,
    isMarkdownReadView,
    articleRef,
    annotationsVisible,
    inlineHosts,
    annotations,
    onEditorFocusAnnotation,
  ]);

  const selectPopoverAnnotation = useCallback((id: string) => {
    setPopoverState((prev) => (prev ? { ...prev, activeId: id } : prev));
  }, []);

  const closePopover = useCallback(() => {
    clearHoverTimers();
    setPopoverState(null);
  }, [clearHoverTimers]);

  const effectiveResolution =
    mode === 'read'
      ? resolution
      : isDesktop && editorResolution
        ? editorResolution
        : resolution;

  return {
    annotations,
    resolved: effectiveResolution.resolved,
    orphaned: effectiveResolution.orphaned,
    inlineHosts,
    annotationsVisible,
    sidecarState,
    sidecarError,
    loading,
    busy,
    error,
    inkNotice,
    popoverState,
    composerState,
    reattachingAnnotation,
    focusedInkId,
    refreshAnnotations,
    toggleAnnotationsVisible,
    dismissError,
    dismissInkNotice,
    createHighlight,
    upsertInkAnnotation,
    updateInkTitle,
    startCompose,
    editAnnotation,
    submitComposer,
    cancelComposer,
    recolorAnnotation,
    toggleDisplayMode,
    deleteAnnotation,
    batchUpdateAnchors,
    startReattach,
    cancelReattach,
    confirmReattach,
    focusAnnotation,
    openPopoverAtRect,
    scheduleHoverClose,
    selectPopoverAnnotation,
    closePopover,
    onPointerEnterPopover,
    onPointerLeavePopover,
    handleMarkClick,
    handleMarkKeyDown,
    handleMarkPointerOver,
    handleMarkPointerOut,
  };
}
