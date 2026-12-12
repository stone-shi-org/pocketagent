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
import { enforceInkLimits } from './ink-engine.js';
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
  popoverState: AnnotationPopoverState | null;
  composerState: AnnotationComposerState | null;
  reattachingAnnotation: NoteAnnotation | null;
  focusedInkId: string | null;
  refreshAnnotations: () => Promise<NoteAnnotationsListResponse | null>;
  toggleAnnotationsVisible: () => void;
  dismissError: () => void;
  createHighlight: (
    color: NoteAnnotationColor,
    anchor: NoteSelectionAnchor,
  ) => Promise<NoteAnnotation | null>;
  upsertInkAnnotation: (opts: UpsertInkAnnotationOptions) => void;
  updateInkTitle: (ann: NoteAnnotation, title: string | null) => void;
  startCompose: (kind: 'remark' | 'callout', anchor: NoteSelectionAnchor, rect?: AnchoredRect) => void;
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

export function useNoteAnnotations({
  api,
  hostId,
  vaultId,
  notePath,
  mode,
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
  const notePathRef = useRef<string | null>(notePath);
  notePathRef.current = notePath;
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const hoverMarkRef = useRef<Element | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const tempInkIdsRef = useRef<Set<string>>(new Set());
  const inkSaveEntriesRef = useRef<
    Map<
      string,
      {
        serverId: string | null;
        tempId: string | null;
        timer: number | null;
        latestPatch: { inkData?: NoteAnnotationInkData; title?: string | null } | null;
        inFlightCreate: Promise<NoteAnnotation | null> | null;
      }
    >
  >(new Map());

  const clearAllInkSaveTimers = useCallback(() => {
    for (const entry of Array.from(inkSaveEntriesRef.current.values())) {
      if (entry.timer !== null) {
        window.clearTimeout(entry.timer);
        entry.timer = null;
      }
    }
    inkSaveEntriesRef.current.clear();
    tempInkIdsRef.current.clear();
  }, []);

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
    return () => {
      clearHoverTimers();
      clearAllInkSaveTimers();
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    };
  }, [clearHoverTimers, clearAllInkSaveTimers]);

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

  const applyListResponse = useCallback((res: NoteAnnotationsListResponse) => {
    versionRef.current = res.version;
    setSidecarState(res.state);
    setSidecarError(res.state === 'invalid' ? (res.error ?? null) : null);
    setAnnotations(Array.isArray(res.annotations) ? res.annotations : []);
  }, []);

  const refreshAnnotations = useCallback(async (): Promise<NoteAnnotationsListResponse | null> => {
    const targetPath = notePathRef.current;
    if (!targetPath || !/\.md$/i.test(targetPath)) {
      versionRef.current = null;
      setAnnotations([]);
      setSidecarState('ok');
      setSidecarError(null);
      return null;
    }
    try {
      const res = await api.listNoteAnnotations(vaultId, targetPath);
      if (notePathRef.current === targetPath) {
        applyListResponse(res);
      }
      return res;
    } catch (err) {
      onApiError?.(err);
      return null;
    }
  }, [api, vaultId, applyListResponse, onApiError]);

  // Fetch annotations whenever the active Markdown note changes.
  useEffect(() => {
    clearAllInkSaveTimers();
    setPopoverState(null);
    setComposerState(null);
    setReattachingAnnotation(null);
    setFocusedInkId(null);
    setError(null);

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
        if (!ctrl.signal.aborted && notePathRef.current === notePath) {
          applyListResponse(res);
        }
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        // 404 can happen transiently during rename/delete; clear cleanly.
        if (err instanceof ApiError && err.status === 404) {
          versionRef.current = null;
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

    return () => ctrl.abort();
  }, [api, vaultId, notePath, applyListResponse, clearAllInkSaveTimers, onApiError]);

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
    if (mode !== 'read' || !isMarkdownReadView || !notePath || !el) {
      setResolution({ resolved: [], orphaned: [] });
      setInlineHosts([]);
      return;
    }

    // Ensure code blocks are wrapped before indexing so `.code-block-header` / `.code-copy-btn` are skipped cleanly.
    enhanceCodeBlocks(el);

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
  }, [articleRef, mode, isMarkdownReadView, notePath, renderedHtml, domStructureKey, annotationsVisible]);

  const toggleAnnotationsVisible = useCallback(() => {
    setAnnotationsVisible((prev) => {
      const next = !prev;
      writeAnnotationsVisible(vaultId, next, hostId);
      if (!next) setPopoverState(null);
      return next;
    });
  }, [vaultId, hostId]);

  const dismissError = useCallback(() => setError(null), []);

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

        if (notePathRef.current !== targetPath) return result.annotation;
        versionRef.current = result.version;
        setAnnotations((prev) => {
          const base = retried && freshList ? freshList.annotations : prev.filter((a) => a.id !== tempId);
          return [...base.filter((a) => a.id !== result.annotation.id), result.annotation];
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
    [api, vaultId, sidecarState, refetchCurrent, onApiError],
  );

  const scheduleDebouncedInkPatch = useCallback(
    (
      key: string,
      serverId: string,
      patch: { inkData?: NoteAnnotationInkData; title?: string | null },
    ) => {
      const targetPath = notePathRef.current;
      if (!targetPath || sidecarState === 'invalid') return;

      const existingEntry = inkSaveEntriesRef.current.get(key) ?? {
        serverId,
        tempId: null,
        timer: null,
        latestPatch: null,
        inFlightCreate: null,
      };
      existingEntry.serverId = serverId;
      existingEntry.latestPatch = {
        ...(existingEntry.latestPatch ?? {}),
        ...patch,
      };
      if (existingEntry.timer !== null) {
        window.clearTimeout(existingEntry.timer);
      }
      existingEntry.timer = window.setTimeout(() => {
        existingEntry.timer = null;
        const payload = existingEntry.latestPatch;
        existingEntry.latestPatch = null;
        if (!payload || notePathRef.current !== targetPath) return;

        const sanitizedInk = payload.inkData ? enforceInkLimits(payload.inkData) : undefined;
        void runAnnotationMutationWithRetry({
          getVersion: () => versionRef.current,
          mutate: (baseVersion) => {
            if (!baseVersion) throw new Error('Missing sidecar version.');
            return api.updateNoteAnnotation(vaultId, serverId, {
              path: targetPath,
              baseVersion,
              ...(sanitizedInk !== undefined ? { inkData: sanitizedInk } : {}),
              ...(payload.title !== undefined ? { title: payload.title } : {}),
            });
          },
          refetch: refetchCurrent,
          canRetryAfterRefetch: (fresh) => fresh.annotations.some((a) => a.id === serverId),
        })
          .then(({ result, retried, freshList }) => {
            if (notePathRef.current !== targetPath) return;
            versionRef.current = result.version;
            setAnnotations((prev) => {
              const base = retried && freshList ? freshList.annotations : prev;
              return base.map((a) =>
                a.id === result.annotation.id
                  ? existingEntry.latestPatch?.inkData
                    ? { ...result.annotation, inkData: a.inkData }
                    : result.annotation
                  : a,
              );
            });
          })
          .catch((err) => {
            if (notePathRef.current === targetPath) {
              setError(`Could not save ink annotation: ${errorMessage(err, 'Unknown error')}`);
            }
            onApiError?.(err);
          });
      }, 420);
      inkSaveEntriesRef.current.set(key, existingEntry);
    },
    [api, vaultId, sidecarState, refetchCurrent, onApiError],
  );

  const upsertInkAnnotation = useCallback(
    (opts: UpsertInkAnnotationOptions) => {
      const targetPath = notePathRef.current;
      if (!targetPath || sidecarState === 'invalid') return;

      const boundedInk = enforceInkLimits(opts.inkData);

      if (opts.existing && !tempInkIdsRef.current.has(opts.existing.id)) {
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
        scheduleDebouncedInkPatch(`id:${id}`, id, {
          inkData: boundedInk,
          ...(opts.title !== undefined ? { title: opts.title } : {}),
        });
        return;
      }

      const key = opts.key;
      let entry = inkSaveEntriesRef.current.get(key);
      if (!entry && opts.existing && tempInkIdsRef.current.has(opts.existing.id)) {
        for (const candidate of inkSaveEntriesRef.current.values()) {
          if (candidate.tempId === opts.existing.id) {
            entry = candidate;
            break;
          }
        }
      }
      if (entry?.serverId) {
        const id = entry.serverId;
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
        scheduleDebouncedInkPatch(key, id, {
          inkData: boundedInk,
          ...(opts.title !== undefined ? { title: opts.title } : {}),
        });
        return;
      }

      if (entry?.inFlightCreate) {
        const tempId = entry.tempId;
        if (tempId) {
          setAnnotations((prev) =>
            prev.map((a) =>
              a.id === tempId
                ? {
                    ...a,
                    inkData: boundedInk,
                    ...(opts.title !== undefined ? { title: opts.title } : {}),
                  }
                : a,
            ),
          );
        }
        entry.latestPatch = {
          ...(entry.latestPatch ?? {}),
          inkData: boundedInk,
          ...(opts.title !== undefined ? { title: opts.title } : {}),
        };
        return;
      }

      const tempId = generateUlid();
      tempInkIdsRef.current.add(tempId);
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

      entry = {
        serverId: null,
        tempId,
        timer: null,
        latestPatch: null,
        inFlightCreate: null,
      };
      inkSaveEntriesRef.current.set(key, entry);

      const postPromise = runAnnotationMutationWithRetry({
        getVersion: () => versionRef.current,
        mutate: (baseVersion) =>
          api.createNoteAnnotation(vaultId, {
            path: targetPath,
            baseVersion,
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
          }),
        refetch: refetchCurrent,
      })
        .then(({ result, retried, freshList }) => {
          tempInkIdsRef.current.delete(tempId);
          if (notePathRef.current !== targetPath) return result.annotation;
          versionRef.current = result.version;
          entry!.serverId = result.annotation.id;
          const queuedPatch = entry!.latestPatch;
          entry!.latestPatch = null;
          setAnnotations((prev) => {
            const base =
              retried && freshList ? freshList.annotations : prev.filter((a) => a.id !== tempId);
            const merged =
              queuedPatch?.inkData || queuedPatch?.title !== undefined
                ? {
                    ...result.annotation,
                    ...(queuedPatch.inkData ? { inkData: queuedPatch.inkData } : {}),
                    ...(queuedPatch.title !== undefined ? { title: queuedPatch.title } : {}),
                  }
                : result.annotation;
            return [...base.filter((a) => a.id !== result.annotation.id), merged];
          });
          if (queuedPatch) {
            scheduleDebouncedInkPatch(key, result.annotation.id, queuedPatch);
          }
          if (opts.focusOnCreate) {
            setPendingFocusId(result.annotation.id);
          }
          return result.annotation;
        })
        .catch((err) => {
          tempInkIdsRef.current.delete(tempId);
          inkSaveEntriesRef.current.delete(key);
          if (notePathRef.current === targetPath) {
            setAnnotations((prev) => prev.filter((a) => a.id !== tempId));
            setError(`Could not save ink annotation: ${errorMessage(err, 'Unknown error')}`);
          }
          onApiError?.(err);
          return null;
        });

      entry.inFlightCreate = postPromise;
    },
    [api, vaultId, sidecarState, refetchCurrent, scheduleDebouncedInkPatch, onApiError],
  );

  const updateInkTitle = useCallback(
    (ann: NoteAnnotation, title: string | null) => {
      if (sidecarState === 'invalid') return;
      if (tempInkIdsRef.current.has(ann.id)) {
        for (const candidate of inkSaveEntriesRef.current.values()) {
          if (candidate.tempId === ann.id) {
            candidate.latestPatch = { ...(candidate.latestPatch ?? {}), title };
            break;
          }
        }
        setAnnotations((prev) => prev.map((a) => (a.id === ann.id ? { ...a, title } : a)));
        return;
      }
      setAnnotations((prev) => prev.map((a) => (a.id === ann.id ? { ...a, title } : a)));
      scheduleDebouncedInkPatch(`id:${ann.id}`, ann.id, { title });
    },
    [sidecarState, scheduleDebouncedInkPatch],
  );

  const startCompose = useCallback(
    (kind: 'remark' | 'callout', anchor: NoteSelectionAnchor, rect?: AnchoredRect) => {
      if (sidecarState === 'invalid') return;
      setPopoverState(null);
      setComposerState({
        mode: 'create',
        initialKind: kind,
        quoteExact: anchor.exact,
        anchor,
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

          if (notePathRef.current !== targetPath) return;
          versionRef.current = result.version;
          setAnnotations((prev) => {
            const base = retried && freshList ? freshList.annotations : prev;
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

          if (notePathRef.current !== targetPath) return;
          versionRef.current = result.version;
          setAnnotations((prev) => {
            const base = retried && freshList ? freshList.annotations : prev.filter((item) => item.id !== tempId);
            return [...base.filter((item) => item.id !== result.annotation.id), result.annotation];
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
    [api, vaultId, composerState, sidecarState, refetchCurrent, onApiError],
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
        if (notePathRef.current !== targetPath) return;
        versionRef.current = result.version;
        setAnnotations((prev) => {
          const base = retried && freshList ? freshList.annotations : prev;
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
    [api, vaultId, sidecarState, refetchCurrent, onApiError],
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
        if (notePathRef.current !== targetPath) return;
        versionRef.current = result.version;
        setAnnotations((prev) => {
          const base = retried && freshList ? freshList.annotations : prev;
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
    [api, vaultId, sidecarState, refetchCurrent, onApiError],
  );

  const deleteAnnotation = useCallback(
    async (ann: NoteAnnotation): Promise<void> => {
      const targetPath = notePathRef.current;
      if (!targetPath || sidecarState === 'invalid') return;

      // Cancel any pending debounced ink saves targeting this annotation.
      for (const [k, v] of Array.from(inkSaveEntriesRef.current.entries())) {
        if (v.serverId === ann.id || v.tempId === ann.id || k === `id:${ann.id}`) {
          if (v.timer !== null) window.clearTimeout(v.timer);
          inkSaveEntriesRef.current.delete(k);
        }
      }
      if (tempInkIdsRef.current.has(ann.id)) {
        tempInkIdsRef.current.delete(ann.id);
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
        const { result, retried, freshList } = await runAnnotationMutationWithRetry({
          getVersion: () => versionRef.current,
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
        if (notePathRef.current !== targetPath) return;
        versionRef.current = result.version;
        if (retried && freshList) {
          setAnnotations(freshList.annotations.filter((a) => a.id !== ann.id));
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
    [api, vaultId, sidecarState, refetchCurrent, onApiError],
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
        if (notePathRef.current !== targetPath) return result;
        versionRef.current = result.version;
        if (result.updatedIds.length > 0) {
          setAnnotations(result.annotations);
        }
        return result;
      } catch (err) {
        onApiError?.(err);
        return null;
      }
    },
    [api, vaultId, sidecarState, refetchCurrent, onApiError],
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
        if (notePathRef.current !== targetPath) return;
        versionRef.current = result.version;
        setAnnotations((prev) => {
          const base = retried && freshList ? freshList.annotations : prev;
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
    [api, vaultId, sidecarState, refetchCurrent, onApiError],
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
    if (mode !== 'read') {
      // Ink annotations are displayed & focused in Read mode; keep pendingFocusId
      // alive across the mode switch until Read mode mounts.
      if (targetAnn?.kind === 'ink') return;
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
    popoverState,
    composerState,
    reattachingAnnotation,
    focusedInkId,
    refreshAnnotations,
    toggleAnnotationsVisible,
    dismissError,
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
