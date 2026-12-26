import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown, markdownKeymap, markdownLanguage } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Annotation, Compartment, EditorSelection, EditorState, Text } from '@codemirror/state';
import { drawSelection, EditorView, keymap } from '@codemirror/view';
import { tags as lezerTags } from '@lezer/highlight';
import { GFM } from '@lezer/markdown';
import {
  resolveEffectiveNoteAutocompleteMode,
  type DocFileEntry,
  type NoteAnnotation,
  type NoteAttachmentUploadResponse,
  type NoteSelectionContext,
  type PlainTextIndex,
  type VaultIndexNoteItem,
  type VaultNoteAutocompleteOverride,
  type VaultTagItem,
} from '@pocketagent/protocol';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import { getAutocompleteMetricsCollector } from '../agent/autocomplete-metrics.js';
import {
  getCachedAutocompleteLogText,
  getCachedAutocompleteModelId,
  getCachedNoteAutocompleteMode,
  loadAutocompleteModelId,
  subscribeAutocompleteModelChanged,
  subscribeNoteAutocompleteModeChanged,
} from '../agent/prompt-autocomplete.js';
import {
  ANNOTATION_HOVER_DELAY_MS,
  shouldTriggerAnnotationHover,
} from './annotations/AnnotationPopover.js';
import type { SelectionSnapshot } from './annotations/AnnotationSelectionBar.js';
import { extractMarkdownSurroundingContext } from '../notes/note-translate.js';
import {
  getNativeDockBottomReserve,
  parseMarkAnnotationIds,
  toNoteSelectionAnchor,
  type AnchoredRect,
} from './annotations/helpers.js';
import {
  computeBatchAnchorWriteBackDetailed,
  editorAnnotationsExtension,
  editorAnnotationsExternalReloadAnnotation,
  editorAnnotationsStateField,
  extractSourceSelectionAnchor,
  markEditorAnnotationsSyncedEffect,
  setEditorAnnotationPulseEffect,
  setEditorAnnotationsContextEffect,
  setEditorAnnotationsEffect,
  setEditorAnnotationsVisibleEffect,
  summarizeEditorAnnotationsResolution,
  type AnchorWriteBackBatch,
  type EditorAnnotationsContext,
  type EditorAnnotationsResolutionSummary,
} from '../notes/cm-annotations.js';
import { getLoadedEnglishWords, loadEnglishWords } from '../agent/dictionary-loader.js';
import {
  noteAutocompleteExtension,
  setAutocompleteDataEffect,
} from '../notes/cm-autocomplete.js';
import {
  applyNoteDictationCleanupReplacements,
  clearAllNoteDictationPendingMarks,
  clearNoteDictationSpans,
  getDictatedSpans,
  getNoteDictationState,
  getPendingDictatedSpans,
  getUncleanedDictatedSpans,
  insertNoteDictationCommit,
  insertNoteDictationDelta,
  noteDictationExtension,
  registerNoteDictationCleanupRanges,
  setNoteDictationMarkPending,
  setNoteDictationPartial,
  startNoteDictation,
  stopNoteDictation,
  undoNoteDictationCleanup,
  unregisterNoteDictationCleanupRanges,
  type DictatedSpan,
} from '../notes/cm-dictation.js';
import type { DictationCleanupEditorBridge } from '../notes/dictation-cleanup.js';
import {
  NOTE_INLINE_COMPLETION_INDEX_DEBOUNCE_MS,
  createNoteLocalIndexCache,
  noteInlineCompletionExtension,
  noteInlineCompletionMetricsExtension,
  noteInlineCompletionStateField,
  setNoteInlineCompletionEnabledEffect,
  setNoteInlineCompletionSourcesEffect,
  setNoteModelCompletionEffect,
  type NoteInlineCompletionSources,
} from '../notes/cm-inline-completion.js';
import { noteModelCompletionExtension } from '../notes/cm-note-model-completion.js';
import { NoteModelCompletionController } from '../notes/note-model-autocomplete.js';
import type { NoteRenderContext } from '../notes/note-markdown.js';
import {
  buildExternalContentSpecs,
  detectLineSeparator,
  extractDocHeadings,
  findFrontmatterSpan,
  serializeEditorDoc,
} from '../notes/cm-helpers.js';
import { noteFindExtension, noteFindStateField, setNoteFindEffect } from '../notes/cm-find.js';
import { resolveRawMarkdownLinkAtColumn } from '../notes/cm-link-click.js';
import { noteLineNumbersExtension } from '../notes/cm-line-numbers.js';
import {
  livePreviewContextField,
  livePreviewDecorationsExtension,
  setLivePreviewContextEffect,
  type LivePreviewContext,
} from '../notes/cm-live-preview.js';
import { obsidianShortcutsExtension } from '../notes/cm-shortcuts.js';
import {
  loadCodeWrapPref,
  subscribeCodeWrapPref,
  toggleCodeWrapPref,
} from '../notes/code-wrap-pref.js';
import {
  loadNoteInlineCompletionPref,
  subscribeNoteInlineCompletionPref,
} from '../notes/inline-completion-pref.js';
import type { ModeRestoreTarget, ModeScrollAnchor } from '../notes/cursor.js';
import { extractTextareaSelection } from '../notes/note-context.js';
import { findNextMatchIndexAfter, findTextMatches } from '../notes/note-find.js';
import { headingSlug, isImagePath } from '../notes/wikilink-resolver.js';

/**
 * PA-194 (Notes 7): Desktop-only CodeMirror 6 editor supporting both Obsidian
 * Live Preview (`mode === 'live'`) and raw Markdown Source mode (`mode === 'source'`).
 *
 * Lazily loaded by `NotesVaultPage` only when `useIsDesktop()` is true so phone
 * clients keep the Notes 1 plain `<textarea>` and never download CodeMirror.
 */

export interface CodeMirrorViewportSnapshot {
  selection: { anchor: number; head: number; start: number; end: number };
  anchor: ModeScrollAnchor;
  scrollTop: number;
  hasFocus: boolean;
}

export interface CodeMirrorNoteEditorHandle {
  getSelection: () => { start: number; end: number };
  getViewportSnapshot: () => CodeMirrorViewportSnapshot | null;
  getScrollTop: () => number;
  getTopVisibleLine: () => number;
  hasFocus: () => boolean;
  applyExternalContent: (
    nextContent: string,
    cursor: { start: number; end: number },
    scrollTop: number,
    restoreFocus: boolean,
  ) => void;
  scrollToHeading: (heading: string) => void;
  scrollToLine: (lineNumber: number) => void;
  /** Scrolls the active in-note search match into view without stealing focus from the search input. */
  scrollToFindMatch: (index: number) => void;
  /** Replaces the active find match in a single undoable CodeMirror transaction and advances to the next match. */
  replaceFindMatch: (
    index: number,
    replacement: string,
  ) => { replaced: boolean; nextActiveIndex: number; nextMatchCount: number };
  /** Replaces all matches of `query` in a single atomic, undoable CodeMirror transaction. */
  replaceAllFindMatches: (query: string, replacement: string) => number;
  focus: () => void;
  /** PA-283: Computes changed-only rendered-space anchor updates, baselines, and editSeq for the saved doc (empty on no-op). */
  collectAnchorWriteBackUpdates: (savedContent: string) => AnchorWriteBackBatch;
  /** PA-283: Marks tracked editor annotations synced after a batched sidecar write-back. */
  markAnnotationsSynced: (
    annotations: readonly NoteAnnotation[],
    opts?: { syncedEditSeq?: number; updatedIds?: readonly string[] },
  ) => void;
  /** PA-283: Scrolls & pulses an annotation in Live/Source mode and returns its viewport rect. */
  focusAnnotation: (annId: string) => AnchoredRect | null;
  /** PA-283: Returns the current viewport bounding rect of an anchored annotation mark. */
  getAnnotationRect: (annId: string) => AnchoredRect | null;
  /** PA-283: Collapses selection / dismisses the editor selection bar after an action. */
  clearSelectionBar: () => void;
  /** PA-318 / PA-319: Pins the dictation insertion anchor at `anchor` (or current cursor) and activates dictation decorations. */
  startDictation: (anchor?: number, opts?: { markPendingCleanup?: boolean }) => number | null;
  /** PA-318: Stops dictation decorations & clears any partial preview while retaining tracked spans for PA-319. */
  stopDictation: () => void;
  /** PA-318: Inserts a zero-separator `live_stt_grpc` delta fragment at the dictation anchor. */
  appendDictationDelta: (text: string) => boolean;
  /** PA-318: Inserts a finalized `commit` utterance at the dictation anchor via `mergeDictatedText`. */
  appendDictationCommit: (text: string) => boolean;
  /** PA-318: Updates the inline muted partial preview widget at the dictation anchor. */
  setDictationPartial: (text: string) => void;
  /** PA-319: Toggles whether newly dictated spans receive `'live'` pending-cleanup marks. */
  setDictationMarkPending: (markPendingCleanup: boolean) => void;
  /** PA-318 / PA-319: Returns tracked dictated character ranges and their `userEdited` flags. */
  getDictatedSpans: () => readonly DictatedSpan[];
  /** PA-318 / PA-319: Clears tracked dictated spans after cleanup. */
  clearDictatedSpans: () => void;
  /** PA-319: Returns an edit-safe bridge for `NoteDictationCleanupController`. */
  getDictationCleanupBridge: () => DictationCleanupEditorBridge | null;
  /** PA-319: Undoes the most recent isolated LLM cleanup transaction in CM6 history. */
  undoDictationCleanup: () => boolean;
  /** PA-318: Reads up to `maxChars` preceding the dictation anchor for Whisper continuity prompts. */
  getDictationContextTail: (maxChars?: number) => string;
}

export interface CodeMirrorNoteEditorProps {
  vaultId: string;
  notePath: string;
  noteName: string;
  content: string;
  mode: 'live' | 'source';
  entries: readonly DocFileEntry[];
  indexNotes: readonly VaultIndexNoteItem[];
  vaultTags: readonly VaultTagItem[];
  aliasesByPath: ReadonlyMap<string, readonly string[]>;
  embeddedNotes: ReadonlyMap<string, string>;
  resolveDownloadUrl: (relPath: string, inline?: boolean) => string;
  onChange: (nextContent: string) => void;
  onSelectionChange: (selection: NoteSelectionContext | null) => void;
  onNavigateNote: (path: string, heading?: string | null, opts?: { newTab?: boolean }) => void;
  onCreateNote: (rawTarget: string) => void;
  onSelectTag: (tag: string) => void;
  onUploadImage: (file: File) => Promise<NoteAttachmentUploadResponse>;
  onUploadError?: (message: string) => void;
  onQuickSwitcher?: () => void;
  onToggleReadMode?: () => void;
  onSaveNow?: () => void;
  onToggleChatPanel?: () => void;
  onToggleOutline?: () => void;
  onFindInNote?: () => void;
  onReplaceInNote?: () => void;
  /** In-note toolbar search query + active match index for CM6 decorations. */
  findQuery?: string;
  findActiveIndex?: number;
  onFindMatchesChange?: (count: number) => void;
  /** PA-255: Toggle breakout file tree (`Cmd/Ctrl+\`). */
  onToggleTree?: () => void;
  /** PA-255: Toggle breakout Zen mode (`Cmd/Ctrl+Shift+\`). */
  onToggleZen?: () => void;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
  onCloseNoteTab?: () => boolean;
  onPrevNoteTab?: () => boolean;
  onNextNoteTab?: () => boolean;
  onScrollTopLineChange?: (lineNumber: number) => void;
  /** PA-256: One-shot scroll/cursor restore instruction across Read ↔ Live ↔ Source switches. */
  restoreTarget?: ModeRestoreTarget | null;
  onRestoreApplied?: (seq: number) => void;
  /** PA-283: Live & Source mode annotation decorations & selection creation. */
  annotations?: readonly NoteAnnotation[];
  annotationsVisible?: boolean;
  annotationsBusy?: boolean;
  annotationsReadOnly?: boolean;
  annotationNoteRenderContext?: NoteRenderContext | null;
  onEditorAnnotationsChange?: (summary: EditorAnnotationsResolutionSummary) => void;
  onEditorSelectionSnapshot?: (snapshot: SelectionSnapshot | null) => void;
  onOpenAnnotationPopover?: (
    annIds: string[],
    activeId: string,
    isSecondary: boolean,
    rect: AnchoredRect,
    popoverMode: 'hover' | 'pinned',
  ) => void;
  onHoverLeaveAnnotation?: () => void;
  onCloseAnnotationPopover?: () => void;
  onSwitchAnnotationToPopover?: (annotation: NoteAnnotation) => void;
  onEditAnnotation?: (annotation: NoteAnnotation) => void;
  onDeleteAnnotation?: (annotation: NoteAnnotation) => void;
  /** PA-285: Called when clicking a compact `"✎ ink"` widget in Live Preview / Source mode. */
  onOpenInkAnnotationInReadMode?: (annotation: NoteAnnotation) => void;
  /** Optional helper building Read-mode rendered DOM PlainTextIndex for exact rendered-space offsets. */
  buildRenderedPlainTextIndex?: (markdown: string) => PlainTextIndex | null;
  /** PA-311: Per-vault override for opt-in model-backed inline note autocomplete (`'inherit'` by default). */
  vaultNoteAutocompleteMode?: VaultNoteAutocompleteOverride;
  /** PA-318: Fired after the CM6 `EditorView` is mounted or reset for `notePath` (handles lazy Suspense mount). */
  onEditorReady?: (notePath: string) => void;
}

const remoteUpdateAnnotation = Annotation.define<boolean>();

const notesHighlightStyle = HighlightStyle.define([
  { tag: lezerTags.heading, fontWeight: '700', color: 'var(--text)' },
  { tag: lezerTags.strong, fontWeight: '700' },
  { tag: lezerTags.emphasis, fontStyle: 'italic' },
  { tag: lezerTags.strikethrough, textDecoration: 'line-through', color: 'var(--text-dim)' },
  { tag: lezerTags.link, color: 'var(--note-link)', textDecoration: 'none' },
  { tag: lezerTags.url, color: 'var(--note-link)' },
  { tag: lezerTags.monospace, fontFamily: "'JetBrainsMono Nerd Font Mono', ui-monospace, SFMono-Regular, Menlo, monospace" },
  { tag: lezerTags.quote, color: 'var(--text-dim)', fontStyle: 'italic' },
  { tag: lezerTags.processingInstruction, color: 'var(--text-dim)' },
  { tag: lezerTags.meta, color: 'var(--text-dim)' },
  { tag: lezerTags.punctuation, color: 'var(--text-dim)' },
  { tag: lezerTags.comment, color: 'var(--text-dim)' },
]);

function extractImageFilesFromDataTransfer(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const files: File[] = [];
  if (dt.items && dt.items.length > 0) {
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i]!;
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file && (file.type.startsWith('image/') || isImagePath(file.name))) {
        files.push(file);
      }
    }
  }
  if (files.length === 0 && dt.files && dt.files.length > 0) {
    for (let i = 0; i < dt.files.length; i++) {
      const file = dt.files[i]!;
      if (file.type.startsWith('image/') || isImagePath(file.name)) {
        files.push(file);
      }
    }
  }
  return files;
}

function initialCursorAfterFrontmatter(doc: EditorState['doc']): number {
  const fm = findFrontmatterSpan(doc);
  if (!fm) return 0;
  if (fm.endLine < doc.lines) {
    // Skip any immediate blank line right after `---` so cursor starts on the body.
    for (let ln = fm.endLine + 1; ln <= doc.lines; ln++) {
      const line = doc.line(ln);
      if (line.text.trim().length > 0) return line.from;
    }
    return doc.line(fm.endLine + 1).from;
  }
  return doc.length;
}

export const CodeMirrorNoteEditor = forwardRef<CodeMirrorNoteEditorHandle, CodeMirrorNoteEditorProps>(
  function CodeMirrorNoteEditor(props, ref): JSX.Element {
    const hostRef = useRef<HTMLDivElement | null>(null);
    const viewRef = useRef<EditorView | null>(null);
    const modeCompartmentRef = useRef(new Compartment());
    const lineSepCompartmentRef = useRef(new Compartment());
    const metricsCompartmentRef = useRef(new Compartment());
    const lastContentRef = useRef<string>(props.content);
    const mountedNotePathRef = useRef<string | null>(null);
    const lastAppliedModeRef = useRef<'live' | 'source'>(props.mode);
    const lastAppliedRestoreSeqRef = useRef<number | null>(null);
    const cancelRestoreRefineRef = useRef<(() => void) | null>(null);
    const lastTopLineRef = useRef<number>(1);
    const scrollRafRef = useRef<number | null>(null);
    const lastReportedResolutionSeqRef = useRef<number>(-1);
    const lastReportedFindCountRef = useRef<number>(-1);
    const selBarTimerRef = useRef<number | null>(null);
    const annHoverTimerRef = useRef<number | null>(null);
    const annHoverMarkRef = useRef<Element | null>(null);
    const annPulseTimerRef = useRef<number | null>(null);
    const [uploadingCount, setUploadingCount] = useState(0);
    const [dragOver, setDragOver] = useState(false);
    const [codeWrap, setCodeWrap] = useState<boolean>(() => loadCodeWrapPref());
    const codeWrapRef = useRef(codeWrap);
    codeWrapRef.current = codeWrap;
    const [inlineCompletionEnabled, setInlineCompletionEnabled] = useState<boolean>(() =>
      loadNoteInlineCompletionPref(),
    );
    const inlineCompletionEnabledRef = useRef(inlineCompletionEnabled);
    inlineCompletionEnabledRef.current = inlineCompletionEnabled;
    const inlineCompletionCacheRef = useRef(createNoteLocalIndexCache());
    const inlineCompletionTimerRef = useRef<number | null>(null);
    const englishWordsRef = useRef<readonly string[] | null>(getLoadedEnglishWords());
    const dictionaryLoadPendingRef = useRef(false);
    const mountedRef = useRef(true);
    const hostApi = useHostApi();
    const hostId = useHostEndpoint().id;
    const hostApiRef = useRef(hostApi);
    hostApiRef.current = hostApi;
    const hostIdRef = useRef(hostId);
    hostIdRef.current = hostId;
    const metricsCollector = useMemo(
      () => getAutocompleteMetricsCollector(hostId, hostApi),
      [hostApi, hostId],
    );
    const metricsCollectorRef = useRef(metricsCollector);
    metricsCollectorRef.current = metricsCollector;
    const appliedMetricsCollectorRef = useRef<typeof metricsCollector | null>(null);
    const [autocompleteModelId, setAutocompleteModelId] = useState<string | null>(
      () => getCachedAutocompleteModelId(hostId) ?? null,
    );
    const [noteAutocompleteMode, setNoteAutocompleteMode] = useState(() =>
      getCachedNoteAutocompleteMode(hostId),
    );
    const autocompleteModelIdRef = useRef(autocompleteModelId);
    autocompleteModelIdRef.current = autocompleteModelId;
    const noteAutocompleteModeRef = useRef(noteAutocompleteMode);
    noteAutocompleteModeRef.current = noteAutocompleteMode;
    const noteModelControllerRef = useRef<NoteModelCompletionController | null>(null);
    if (noteModelControllerRef.current === null) {
      noteModelControllerRef.current = new NoteModelCompletionController();
    }

    // Keep latest callbacks in a ref so CM6 listeners never hold stale closures.
    const propsRef = useRef(props);
    propsRef.current = props;

    const buildAnnotationContext = (p: CodeMirrorNoteEditorProps): EditorAnnotationsContext => ({
      busy: Boolean(p.annotationsBusy),
      readOnly: Boolean(p.annotationsReadOnly),
      noteRenderContext: p.annotationNoteRenderContext ?? null,
      onOpenPopover: (annIds, activeId, isSecondary, rect, popoverMode) =>
        propsRef.current.onOpenAnnotationPopover?.(annIds, activeId, isSecondary, rect, popoverMode),
      onHoverLeave: () => propsRef.current.onHoverLeaveAnnotation?.(),
      onSwitchToPopover: (ann) => propsRef.current.onSwitchAnnotationToPopover?.(ann),
      onEdit: (ann) => propsRef.current.onEditAnnotation?.(ann),
      onDelete: (ann) => propsRef.current.onDeleteAnnotation?.(ann),
      onOpenInkInReadMode: (ann) => propsRef.current.onOpenInkAnnotationInReadMode?.(ann),
    });

    const reportResolutionIfChanged = (state: EditorState, force = false): void => {
      const annState = state.field(editorAnnotationsStateField, false);
      if (!annState) return;
      if (!force && annState.resolutionSeq === lastReportedResolutionSeqRef.current) return;
      lastReportedResolutionSeqRef.current = annState.resolutionSeq;
      propsRef.current.onEditorAnnotationsChange?.(summarizeEditorAnnotationsResolution(state));
    };

    const reportFindMatchesIfChanged = (state: EditorState, force = false): void => {
      const findState = state.field(noteFindStateField, false);
      const count = findState ? findState.matches.length : 0;
      if (!force && count === lastReportedFindCountRef.current) return;
      lastReportedFindCountRef.current = count;
      propsRef.current.onFindMatchesChange?.(count);
    };

    const readRectForDocRange = (
      view: EditorView,
      from: number,
      to: number,
    ): AnchoredRect | null => {
      try {
        const startCoords = view.coordsAtPos(Math.max(0, Math.min(from, view.state.doc.length)));
        const endCoords = view.coordsAtPos(
          Math.max(0, Math.min(Math.max(from, to - 1), view.state.doc.length)),
        );
        const tailCoords = view.coordsAtPos(Math.max(0, Math.min(to, view.state.doc.length)));
        const pts = [startCoords, endCoords, tailCoords].filter(
          (c): c is NonNullable<typeof c> => Boolean(c),
        );
        if (pts.length === 0) return null;
        const top = Math.min(...pts.map((p) => p.top));
        const bottom = Math.max(...pts.map((p) => p.bottom));
        const left = Math.min(...pts.map((p) => p.left));
        const right = Math.max(...pts.map((p) => p.right));
        return {
          top,
          left,
          bottom,
          width: Math.max(8, right - left),
          height: Math.max(16, bottom - top),
        };
      } catch {
        return null;
      }
    };

    const readRectForAnnotationId = (view: EditorView, annId: string): AnchoredRect | null => {
      const markEl = view.contentDOM.querySelector<HTMLElement>(
        `[data-pa-ann-mark="1"][data-ann-primary="${CSS.escape(annId)}"]`,
      );
      if (markEl) {
        const r = markEl.getBoundingClientRect();
        if (r.width > 0 || r.height > 0) {
          return { top: r.top, left: r.left, bottom: r.bottom, width: r.width, height: r.height };
        }
      }
      const annState = view.state.field(editorAnnotationsStateField, false);
      const entry = annState?.tracked.find((t) => t.annotation.id === annId);
      if (!entry?.primary) return null;
      return readRectForDocRange(view, entry.primary.from, entry.primary.to);
    };

    const emitSelectionBarSnapshot = (view: EditorView): void => {
      const cb = propsRef.current.onEditorSelectionSnapshot;
      if (!cb) return;
      const main = view.state.selection.main;
      if (main.empty || main.to <= main.from) {
        cb(null);
        return;
      }
      const curProps = propsRef.current;
      const renderedIndex =
        curProps.buildRenderedPlainTextIndex?.(serializeEditorDoc(view.state)) ?? null;
      const extracted = extractSourceSelectionAnchor(
        view.state.doc,
        main.from,
        main.to,
        {
          vaultId: curProps.vaultId,
          notePath: curProps.notePath,
          noteTitle: curProps.noteName,
        },
        renderedIndex,
      );
      if (!extracted) {
        cb(null);
        return;
      }

      let rect: AnchoredRect | null = null;
      const domSel = typeof window !== 'undefined' ? window.getSelection() : null;
      if (
        domSel &&
        !domSel.isCollapsed &&
        domSel.rangeCount > 0 &&
        view.contentDOM.contains(domSel.getRangeAt(0).commonAncestorContainer)
      ) {
        const domRect = domSel.getRangeAt(0).getBoundingClientRect();
        if (domRect && (domRect.width > 0 || domRect.height > 0)) {
          rect = {
            top: domRect.top,
            left: domRect.left,
            bottom: domRect.bottom,
            width: domRect.width,
            height: domRect.height,
          };
        }
      }
      if (!rect) {
        rect = readRectForDocRange(view, main.from, main.to);
      }
      if (!rect) {
        cb(null);
        return;
      }

      const anchor = toNoteSelectionAnchor(extracted, {
        vaultId: curProps.vaultId,
        notePath: curProps.notePath,
        noteTitle: curProps.noteName,
      });

      const vw = typeof window !== 'undefined' ? window.innerWidth : 1200;
      const vh =
        typeof window !== 'undefined'
          ? Math.max(200, window.innerHeight - getNativeDockBottomReserve())
          : 800;
      const below = rect.top < 110;
      const left = Math.max(170, Math.min(vw - 170, rect.left + (rect.width ?? 0) / 2));
      const top = below ? Math.min(vh - 64, rect.bottom + 10) : Math.max(56, rect.top - 10);

      cb({
        text: extracted.quoteExact.slice(0, 4_000),
        top,
        left,
        below,
        anchor,
        rect,
        surroundingText: extractMarkdownSurroundingContext(
          view.state.doc.toString(),
          main.from,
          main.to,
        ),
      });
    };

    const scheduleSelectionBarUpdate = (view: EditorView, delayMs: number): void => {
      if (selBarTimerRef.current !== null) {
        window.clearTimeout(selBarTimerRef.current);
        selBarTimerRef.current = null;
      }
      selBarTimerRef.current = window.setTimeout(() => {
        selBarTimerRef.current = null;
        if (viewRef.current !== view) return;
        emitSelectionBarSnapshot(view);
      }, delayMs);
    };

    const readTopVisibleLine = (view: EditorView): number => {
      try {
        const block = view.lineBlockAtHeight(view.scrollDOM.scrollTop + 24);
        return view.state.doc.lineAt(block.from).number;
      } catch {
        return 1;
      }
    };

    const readViewportSnapshot = (view: EditorView): CodeMirrorViewportSnapshot => {
      const scrollTop = view.scrollDOM.scrollTop;
      const main = view.state.selection.main;
      const selection = {
        anchor: main.anchor,
        head: main.head,
        start: main.from,
        end: main.to,
      };
      const padTop = view.documentPadding.top;
      if (scrollTop <= 1) {
        return {
          selection,
          anchor: { line: 1, offsetPx: Math.round(padTop), atTop: true },
          scrollTop,
          hasFocus: view.hasFocus,
        };
      }
      try {
        const docTop = Math.max(0, scrollTop - padTop);
        let block = view.lineBlockAtHeight(docTop);
        if (block.bottom - docTop < 4 && block.to < view.state.doc.length) {
          block = view.lineBlockAt(block.to + 1);
        }
        const line = view.state.doc.lineAt(block.from).number;
        const offsetPx = Math.round(block.top + padTop - scrollTop);
        return {
          selection,
          anchor: { line, offsetPx, atTop: false },
          scrollTop,
          hasFocus: view.hasFocus,
        };
      } catch {
        return {
          selection,
          anchor: { line: 1, offsetPx: Math.round(padTop), atTop: true },
          scrollTop,
          hasFocus: view.hasFocus,
        };
      }
    };

    const applyScrollAnchor = (
      view: EditorView,
      anchor: ModeScrollAnchor,
      restoreFocus = false,
    ): void => {
      cancelRestoreRefineRef.current?.();
      cancelRestoreRefineRef.current = null;

      let aborted = false;
      let raf1: number | null = null;
      let raf2: number | null = null;
      const scroller = view.scrollDOM;
      const onUserInteract = (): void => {
        aborted = true;
        cleanup();
      };
      const cleanup = (): void => {
        if (raf1 !== null) {
          cancelAnimationFrame(raf1);
          raf1 = null;
        }
        if (raf2 !== null) {
          cancelAnimationFrame(raf2);
          raf2 = null;
        }
        scroller.removeEventListener('wheel', onUserInteract);
        scroller.removeEventListener('touchstart', onUserInteract);
        scroller.removeEventListener('pointerdown', onUserInteract);
      };
      cancelRestoreRefineRef.current = cleanup;
      scroller.addEventListener('wheel', onUserInteract, { passive: true });
      scroller.addEventListener('touchstart', onUserInteract, { passive: true });
      scroller.addEventListener('pointerdown', onUserInteract, { passive: true });

      const clampedLine = Math.max(1, Math.min(Math.floor(anchor.line), view.state.doc.lines));
      const targetPos = view.state.doc.line(clampedLine).from;

      if (anchor.atTop) {
        scroller.scrollTop = 0;
      } else {
        view.dispatch({
          effects: EditorView.scrollIntoView(targetPos, {
            y: 'start',
            yMargin: anchor.offsetPx,
          }),
        });
      }

      const refine = (): void => {
        if (aborted || viewRef.current !== view) return;
        if (anchor.atTop) {
          if (scroller.scrollTop !== 0) scroller.scrollTop = 0;
          return;
        }
        try {
          const pos = Math.min(targetPos, view.state.doc.length);
          const block = view.lineBlockAt(pos);
          const desired = block.top + view.documentPadding.top - anchor.offsetPx;
          const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          const clamped = Math.max(0, Math.min(Math.round(desired), maxScroll));
          if (Math.abs(scroller.scrollTop - clamped) > 1) {
            scroller.scrollTop = clamped;
          }
        } catch {
          /* ignore if view state changed mid-frame */
        }
      };

      // Live Preview block widgets and font metrics settle over 1-2 measure frames;
      // refine twice unless the user begins scrolling manually.
      raf1 = requestAnimationFrame(() => {
        raf1 = null;
        refine();
        if (aborted || viewRef.current !== view) return;
        raf2 = requestAnimationFrame(() => {
          raf2 = null;
          refine();
          cleanup();
          if (viewRef.current === view) {
            scheduleReportTopLine(view);
          }
        });
      });

      if (restoreFocus && !view.hasFocus) {
        view.contentDOM.focus({ preventScroll: true });
      }
    };

    const scheduleReportTopLine = (view: EditorView): void => {
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        if (viewRef.current !== view) return;
        const topLine = readTopVisibleLine(view);
        if (topLine !== lastTopLineRef.current) {
          lastTopLineRef.current = topLine;
          propsRef.current.onScrollTopLineChange?.(topLine);
        }
      });
    };

    const buildLiveContext = (p: CodeMirrorNoteEditorProps): LivePreviewContext => ({
      vaultId: p.vaultId,
      sourcePath: p.notePath,
      entries: p.entries,
      aliasesByPath: p.aliasesByPath,
      embeddedNotes: p.embeddedNotes,
      resolveDownloadUrl: p.resolveDownloadUrl,
      onNavigateNote: (targetPath, heading, opts) => propsRef.current.onNavigateNote(targetPath, heading, opts),
      onCreateNote: (rawTarget) => propsRef.current.onCreateNote(rawTarget),
      onSelectTag: (tag) => propsRef.current.onSelectTag(tag),
      codeWrap: codeWrapRef.current,
      onToggleCodeWrap: () => {
        toggleCodeWrapPref(codeWrapRef.current);
      },
    });

    const uploadAndInsertImages = async (
      view: EditorView,
      files: File[],
      insertFrom: number,
      insertTo: number,
    ): Promise<void> => {
      if (files.length === 0) return;
      setUploadingCount((c) => c + files.length);
      const uploadedEmbeds: string[] = [];
      try {
        for (const file of files) {
          try {
            const res = await propsRef.current.onUploadImage(file);
            uploadedEmbeds.push(res.embedText);
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Could not upload pasted image.';
            propsRef.current.onUploadError?.(msg);
          }
        }
        if (uploadedEmbeds.length === 0) return;
        const activeView = viewRef.current;
        if (!activeView || activeView !== view) return;
        const docLen = activeView.state.doc.length;
        const from = Math.max(0, Math.min(insertFrom, docLen));
        const to = Math.max(from, Math.min(insertTo, docLen));
        const inserted = Text.of(uploadedEmbeds);
        activeView.dispatch({
          changes: { from, to, insert: inserted },
          selection: { anchor: from + inserted.length },
          userEvent: 'input.paste',
        });
        activeView.focus();
      } finally {
        setUploadingCount((c) => Math.max(0, c - files.length));
      }
    };

    const buildInlineCompletionSources = (
      noteText: string,
      p: CodeMirrorNoteEditorProps,
    ): NoteInlineCompletionSources =>
      inlineCompletionCacheRef.current.update({
        noteText,
        indexNotes: p.indexNotes,
        aliasesByPath: p.aliasesByPath,
        englishWords: englishWordsRef.current,
      });

    const cancelInlineCompletionRebuild = (): void => {
      if (inlineCompletionTimerRef.current !== null) {
        window.clearTimeout(inlineCompletionTimerRef.current);
        inlineCompletionTimerRef.current = null;
      }
    };

    const syncInlineCompletionSourcesNow = (view: EditorView): void => {
      cancelInlineCompletionRebuild();
      if (!inlineCompletionEnabledRef.current) return;
      const noteText = view.state.doc.sliceString(0, view.state.doc.length, '\n');
      const nextSources = buildInlineCompletionSources(noteText, propsRef.current);
      const cur = view.state.field(noteInlineCompletionStateField, false);
      if (
        cur &&
        cur.sources.vocabulary === nextSources.vocabulary &&
        cur.sources.ngramTable === nextSources.ngramTable &&
        cur.sources.wordDictionary === nextSources.wordDictionary
      ) {
        return;
      }
      view.dispatch({
        effects: setNoteInlineCompletionSourcesEffect.of(nextSources),
      });
    };

    const scheduleInlineCompletionRebuild = (view: EditorView): void => {
      cancelInlineCompletionRebuild();
      if (!inlineCompletionEnabledRef.current) return;
      inlineCompletionTimerRef.current = window.setTimeout(() => {
        inlineCompletionTimerRef.current = null;
        if (!mountedRef.current || viewRef.current !== view || !inlineCompletionEnabledRef.current) {
          return;
        }
        syncInlineCompletionSourcesNow(view);
      }, NOTE_INLINE_COMPLETION_INDEX_DEBOUNCE_MS);
    };

    const requestEnglishWordsIfNeeded = (): void => {
      if (
        !inlineCompletionEnabledRef.current ||
        englishWordsRef.current !== null ||
        dictionaryLoadPendingRef.current
      ) {
        return;
      }
      dictionaryLoadPendingRef.current = true;
      loadEnglishWords().then(
        (words) => {
          dictionaryLoadPendingRef.current = false;
          englishWordsRef.current = words;
          const activeView = viewRef.current;
          if (!mountedRef.current || !activeView || !inlineCompletionEnabledRef.current) return;
          syncInlineCompletionSourcesNow(activeView);
        },
        () => {
          dictionaryLoadPendingRef.current = false;
          // Chunk load failed: keep running without dictionary ghosts until next word typed.
        },
      );
    };

    const createEditorState = (p: CodeMirrorNoteEditorProps): EditorState => {
      const lineSep = detectLineSeparator(p.content);
      const modeExt = p.mode === 'live' ? livePreviewDecorationsExtension() : [];
      cancelInlineCompletionRebuild();
      const initialInlineSources = inlineCompletionEnabledRef.current
        ? buildInlineCompletionSources(p.content, p)
        : {};

      appliedMetricsCollectorRef.current = metricsCollectorRef.current;
      const baseState = EditorState.create({
        doc: p.content,
        extensions: [
          lineSepCompartmentRef.current.of(EditorState.lineSeparator.of(lineSep)),
          noteLineNumbersExtension(),
          history(),
          drawSelection(),
          EditorView.lineWrapping,
          EditorView.contentAttributes.of({
            'aria-label': `Edit ${p.noteName}`,
            spellcheck: 'true',
          }),
          markdown({ base: markdownLanguage, extensions: GFM }),
          syntaxHighlighting(notesHighlightStyle),
          livePreviewContextField.init(() => buildLiveContext(p)),
          modeCompartmentRef.current.of(modeExt),
          editorAnnotationsExtension({
            initialAnnotations: p.annotations ?? [],
            visible: p.annotationsVisible ?? true,
            context: buildAnnotationContext(p),
          }),
          noteFindExtension(),
          noteAutocompleteExtension({
            notes: p.indexNotes,
            tags: p.vaultTags,
            entries: p.entries,
            sourcePath: p.notePath,
          }),
          noteDictationExtension(),
          noteInlineCompletionExtension({
            enabled: inlineCompletionEnabledRef.current,
            sources: initialInlineSources,
            observer: {
              onNeedDictionary: requestEnglishWordsIfNeeded,
            },
          }),
          metricsCompartmentRef.current.of(
            noteInlineCompletionMetricsExtension({
              collector: metricsCollectorRef.current,
              device: 'desktop',
              getIncludeText: () => getCachedAutocompleteLogText(hostIdRef.current),
            }),
          ),
          noteModelCompletionExtension({
            controller: noteModelControllerRef.current!,
            getConfig: () => ({
              vaultId: propsRef.current.vaultId,
              relPath: propsRef.current.notePath,
              noteName: propsRef.current.noteName,
              enabled: inlineCompletionEnabledRef.current,
              autocompleteModelId: autocompleteModelIdRef.current,
              globalMode: noteAutocompleteModeRef.current,
              vaultOverride: propsRef.current.vaultNoteAutocompleteMode ?? 'inherit',
              device: 'desktop',
            }),
            completeNote: (vid, body, signal) => hostApiRef.current.completeNote(vid, body, signal),
            isRemoteTransaction: (tr) => Boolean(tr.annotation(remoteUpdateAnnotation)),
          }),
          obsidianShortcutsExtension({
            onQuickSwitcher: () => propsRef.current.onQuickSwitcher?.(),
            onToggleReadMode: () => propsRef.current.onToggleReadMode?.(),
            onSaveNow: () => propsRef.current.onSaveNow?.(),
            ...(p.onToggleChatPanel
              ? { onToggleChatPanel: () => propsRef.current.onToggleChatPanel?.() }
              : {}),
            onToggleOutline: () => propsRef.current.onToggleOutline?.(),
            ...(p.onFindInNote ? { onFindInNote: () => propsRef.current.onFindInNote?.() } : {}),
            ...(p.onReplaceInNote ? { onReplaceInNote: () => propsRef.current.onReplaceInNote?.() } : {}),
            ...(p.onToggleTree ? { onToggleTree: () => propsRef.current.onToggleTree?.() } : {}),
            ...(p.onToggleZen ? { onToggleZen: () => propsRef.current.onToggleZen?.() } : {}),
            onNavigateBack: () => propsRef.current.onNavigateBack?.(),
            onNavigateForward: () => propsRef.current.onNavigateForward?.(),
            onCloseNoteTab: () => propsRef.current.onCloseNoteTab?.() === true,
            onPrevNoteTab: () => propsRef.current.onPrevNoteTab?.() === true,
            onNextNoteTab: () => propsRef.current.onNextNoteTab?.() === true,
          }),
          keymap.of([indentWithTab, ...markdownKeymap, ...defaultKeymap, ...historyKeymap]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const isRemote = update.transactions.some((tr) =>
                tr.annotation(remoteUpdateAnnotation),
              );
              const nextDoc = serializeEditorDoc(update.state);
              lastContentRef.current = nextDoc;
              scheduleInlineCompletionRebuild(update.view);
              if (!isRemote) {
                propsRef.current.onChange(nextDoc);
                if (selBarTimerRef.current !== null) {
                  window.clearTimeout(selBarTimerRef.current);
                  selBarTimerRef.current = null;
                }
                propsRef.current.onEditorSelectionSnapshot?.(null);
                propsRef.current.onCloseAnnotationPopover?.();
              }
            }
            reportResolutionIfChanged(update.state);
            reportFindMatchesIfChanged(update.state);
            if (update.selectionSet || update.docChanged) {
              const main = update.state.selection.main;
              if (main.empty) {
                if (update.view.hasFocus) {
                  propsRef.current.onSelectionChange(null);
                }
                if (selBarTimerRef.current !== null) {
                  window.clearTimeout(selBarTimerRef.current);
                  selBarTimerRef.current = null;
                }
                propsRef.current.onEditorSelectionSnapshot?.(null);
              } else {
                const extracted = extractTextareaSelection(
                  update.state.doc.sliceString(0, update.state.doc.length, '\n'),
                  main.from,
                  main.to,
                  propsRef.current.notePath,
                );
                propsRef.current.onSelectionChange(extracted);
                if (!update.docChanged) {
                  scheduleSelectionBarUpdate(update.view, 40);
                }
              }
            }
            if (update.viewportChanged || update.geometryChanged || update.docChanged) {
              scheduleReportTopLine(update.view);
            }
          }),
          EditorView.domEventHandlers({
            mousedown(event, view) {
              const isModifierOpen = (event.metaKey || event.ctrlKey) && !event.altKey && event.button === 0;
              const isMiddleOpen = !event.altKey && event.button === 1;
              if (!isModifierOpen && !isMiddleOpen) return false;
              const target = event.target as HTMLElement | null;
              if (
                !target ||
                !view.contentDOM.contains(target) ||
                target.closest('[data-note-path], [data-note-create], [data-annotation-ui="true"]')
              ) {
                return false;
              }
              const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
              if (pos === null) return false;
              const line = view.state.doc.lineAt(pos);
              const p = propsRef.current;
              const hit = resolveRawMarkdownLinkAtColumn(line.text, pos - line.from, {
                entries: p.entries,
                sourcePath: p.notePath,
                aliasesByPath: p.aliasesByPath,
              });
              if (!hit) return false;
              event.preventDefault();
              event.stopPropagation();
              if (hit.kind === 'note') {
                p.onNavigateNote(hit.path, hit.heading, { newTab: true });
              } else if (hit.kind === 'create') {
                p.onCreateNote(hit.target);
              } else {
                window.open(hit.href, '_blank', 'noopener,noreferrer');
              }
              return true;
            },
            scroll(_event, view) {
              scheduleReportTopLine(view);
              if (selBarTimerRef.current !== null) {
                window.clearTimeout(selBarTimerRef.current);
                selBarTimerRef.current = null;
              }
              propsRef.current.onEditorSelectionSnapshot?.(null);
              return false;
            },
            mouseup(_event, view) {
              if (!view.state.selection.main.empty) {
                scheduleSelectionBarUpdate(view, 10);
              }
              return false;
            },
            keyup(_event, view) {
              if (!view.state.selection.main.empty) {
                scheduleSelectionBarUpdate(view, 10);
              }
              return false;
            },
            pointerover(event, view) {
              if (!shouldTriggerAnnotationHover(event.pointerType)) return false;
              const target = event.target as HTMLElement | null;
              if (!target || target.closest('[data-annotation-ui="true"]')) return false;
              const mark = target.closest('[data-pa-ann-mark="1"]');
              if (!mark || !view.contentDOM.contains(mark)) return false;
              if (annHoverMarkRef.current === mark && annHoverTimerRef.current !== null) {
                return false;
              }
              annHoverMarkRef.current = mark;
              if (annHoverTimerRef.current !== null) {
                window.clearTimeout(annHoverTimerRef.current);
              }
              annHoverTimerRef.current = window.setTimeout(() => {
                annHoverTimerRef.current = null;
                if (viewRef.current !== view || !mark.isConnected) return;
                const { annIds, primaryId, isSecondary } = parseMarkAnnotationIds(mark);
                if (annIds.length === 0) return;
                const r = mark.getBoundingClientRect();
                propsRef.current.onOpenAnnotationPopover?.(
                  annIds,
                  primaryId ?? annIds[0]!,
                  isSecondary,
                  { top: r.top, left: r.left, bottom: r.bottom, width: r.width, height: r.height },
                  'hover',
                );
              }, ANNOTATION_HOVER_DELAY_MS);
              return false;
            },
            pointerout(event) {
              if (!shouldTriggerAnnotationHover(event.pointerType)) return false;
              const mark = (event.target as HTMLElement | null)?.closest('[data-pa-ann-mark="1"]');
              if (!mark) return false;
              const rel = event.relatedTarget as Element | null;
              if (rel && (mark.contains(rel) || rel.closest?.('[data-annotation-ui="true"]'))) {
                return false;
              }
              if (annHoverTimerRef.current !== null) {
                window.clearTimeout(annHoverTimerRef.current);
                annHoverTimerRef.current = null;
              }
              annHoverMarkRef.current = null;
              propsRef.current.onHoverLeaveAnnotation?.();
              return false;
            },
            paste(event, view) {
              const images = extractImageFilesFromDataTransfer(event.clipboardData);
              if (images.length === 0) return false;
              event.preventDefault();
              const sel = view.state.selection.main;
              void uploadAndInsertImages(view, images, sel.from, sel.to);
              return true;
            },
            dragover(event) {
              const dt = event.dataTransfer;
              if (!dt || !Array.from(dt.types).includes('Files')) return false;
              event.preventDefault();
              dt.dropEffect = 'copy';
              setDragOver(true);
              return true;
            },
            dragleave(event, view) {
              const related = event.relatedTarget as Node | null;
              if (!related || !view.dom.contains(related)) {
                setDragOver(false);
              }
              return false;
            },
            drop(event, view) {
              setDragOver(false);
              const images = extractImageFilesFromDataTransfer(event.dataTransfer);
              if (images.length === 0) return false;
              event.preventDefault();
              const pos =
                view.posAtCoords({ x: event.clientX, y: event.clientY }) ??
                view.state.selection.main.head;
              void uploadAndInsertImages(view, images, pos, pos);
              return true;
            },
          }),
        ],
      });

      const restore = p.restoreTarget;
      if (restore && restore.notePath === p.notePath && restore.selection) {
        const docLen = baseState.doc.length;
        const anchor = Math.max(0, Math.min(restore.selection.anchor, docLen));
        const head = Math.max(0, Math.min(restore.selection.head, docLen));
        return baseState.update({ selection: { anchor, head } }).state;
      }

      const initialPos = initialCursorAfterFrontmatter(baseState.doc);
      if (initialPos === 0) return baseState;
      return baseState.update({ selection: { anchor: initialPos } }).state;
    };

    // Mount once and reset state whenever the active `notePath` changes.
    useLayoutEffect(() => {
      const host = hostRef.current;
      if (!host) return;

      const curProps = propsRef.current;
      const restore =
        curProps.restoreTarget &&
        curProps.restoreTarget.notePath === curProps.notePath &&
        lastAppliedRestoreSeqRef.current !== curProps.restoreTarget.seq
          ? curProps.restoreTarget
          : null;

      if (!viewRef.current) {
        const state = createEditorState(curProps);
        lastContentRef.current = curProps.content;
        mountedNotePathRef.current = curProps.notePath;
        lastAppliedModeRef.current = curProps.mode;
        lastTopLineRef.current = 1;
        lastReportedResolutionSeqRef.current = -1;
        lastReportedFindCountRef.current = -1;
        viewRef.current = new EditorView({ state, parent: host });
        reportResolutionIfChanged(viewRef.current.state, true);
        if (restore) {
          lastAppliedRestoreSeqRef.current = restore.seq;
          applyScrollAnchor(viewRef.current, restore.anchor, Boolean(restore.restoreFocus));
          curProps.onRestoreApplied?.(restore.seq);
        }
        scheduleReportTopLine(viewRef.current);
        curProps.onEditorReady?.(curProps.notePath);
      } else if (mountedNotePathRef.current !== props.notePath) {
        cancelRestoreRefineRef.current?.();
        cancelRestoreRefineRef.current = null;
        const state = createEditorState(curProps);
        lastContentRef.current = curProps.content;
        mountedNotePathRef.current = props.notePath;
        lastAppliedModeRef.current = curProps.mode;
        lastTopLineRef.current = 1;
        lastReportedResolutionSeqRef.current = -1;
        lastReportedFindCountRef.current = -1;
        viewRef.current.setState(state);
        reportResolutionIfChanged(viewRef.current.state, true);
        if (restore) {
          lastAppliedRestoreSeqRef.current = restore.seq;
          applyScrollAnchor(viewRef.current, restore.anchor, Boolean(restore.restoreFocus));
          curProps.onRestoreApplied?.(restore.seq);
        }
        scheduleReportTopLine(viewRef.current);
        curProps.onEditorReady?.(curProps.notePath);
      }
    }, [props.notePath]);

    // Attach a direct scroll listener on CM6's scrollDOM because `scroll` does not bubble.
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const scroller = view.scrollDOM;
      const onScroll = (): void => {
        scheduleReportTopLine(view);
      };
      scroller.addEventListener('scroll', onScroll, { passive: true });
      return () => scroller.removeEventListener('scroll', onScroll);
    }, [props.notePath]);

    // Cleanup on unmount
    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        noteModelControllerRef.current?.resetSession();
        cancelRestoreRefineRef.current?.();
        cancelRestoreRefineRef.current = null;
        cancelInlineCompletionRebuild();
        if (scrollRafRef.current !== null) {
          cancelAnimationFrame(scrollRafRef.current);
          scrollRafRef.current = null;
        }
        if (selBarTimerRef.current !== null) {
          window.clearTimeout(selBarTimerRef.current);
          selBarTimerRef.current = null;
        }
        if (annHoverTimerRef.current !== null) {
          window.clearTimeout(annHoverTimerRef.current);
          annHoverTimerRef.current = null;
        }
        if (annPulseTimerRef.current !== null) {
          window.clearTimeout(annPulseTimerRef.current);
          annPulseTimerRef.current = null;
        }
        propsRef.current.onEditorSelectionSnapshot?.(null);
        if (viewRef.current) {
          viewRef.current.destroy();
          viewRef.current = null;
        }
      };
    }, []);

    // Toggle Live vs Source decorations smoothly via Compartment (preserves undo, cursor, and scroll).
    useLayoutEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      if (lastAppliedModeRef.current === props.mode) return;
      lastAppliedModeRef.current = props.mode;

      const curProps = propsRef.current;
      const restore =
        curProps.restoreTarget &&
        curProps.restoreTarget.notePath === curProps.notePath &&
        lastAppliedRestoreSeqRef.current !== curProps.restoreTarget.seq
          ? curProps.restoreTarget
          : null;
      const anchor = restore ? restore.anchor : readViewportSnapshot(view).anchor;
      const restoreFocus = restore ? Boolean(restore.restoreFocus) : view.hasFocus;

      view.dispatch({
        effects: modeCompartmentRef.current.reconfigure(
          props.mode === 'live' ? livePreviewDecorationsExtension() : [],
        ),
      });
      // Re-measure document top padding and line heights when switching Live <-> Source typography.
      view.requestMeasure();
      if (restore) {
        lastAppliedRestoreSeqRef.current = restore.seq;
        curProps.onRestoreApplied?.(restore.seq);
      }
      applyScrollAnchor(view, anchor, restoreFocus);
    }, [props.mode]);

    // Keep inline ghost-text autocomplete synced with the shared persisted preference.
    useEffect(() => subscribeNoteInlineCompletionPref(setInlineCompletionEnabled), []);

    // PA-313: Re-bind the metrics tracker if the active host changes while mounted.
    useEffect(() => {
      const view = viewRef.current;
      if (!view || appliedMetricsCollectorRef.current === metricsCollector) return;
      appliedMetricsCollectorRef.current = metricsCollector;
      view.dispatch({
        effects: metricsCompartmentRef.current.reconfigure(
          noteInlineCompletionMetricsExtension({
            collector: metricsCollector,
            device: 'desktop',
            getIncludeText: () => getCachedAutocompleteLogText(hostIdRef.current),
          }),
        ),
      });
    }, [metricsCollector]);

    // PA-311: Sync host-level autocomplete model and note autocomplete mode (read once per host).
    useEffect(() => {
      setAutocompleteModelId(getCachedAutocompleteModelId(hostId) ?? null);
      setNoteAutocompleteMode(getCachedNoteAutocompleteMode(hostId));
      const unsubModel = subscribeAutocompleteModelChanged((changedHostId, nextModelId) => {
        if (changedHostId === hostId) setAutocompleteModelId(nextModelId);
      });
      const unsubMode = subscribeNoteAutocompleteModeChanged((changedHostId, nextMode) => {
        if (changedHostId === hostId) setNoteAutocompleteMode(nextMode);
      });
      if (getCachedAutocompleteModelId(hostId) === undefined) {
        void loadAutocompleteModelId(hostApi, hostId).then((id) => {
          if (mountedRef.current) {
            setAutocompleteModelId(id);
            setNoteAutocompleteMode(getCachedNoteAutocompleteMode(hostId));
          }
        });
      }
      return () => {
        unsubModel();
        unsubMode();
      };
    }, [hostApi, hostId]);

    // Reset note model completion controller on vault/note switch.
    useEffect(() => {
      noteModelControllerRef.current?.resetSession();
    }, [props.vaultId, props.notePath]);

    // Cancel and clear any pending model ghost when disabled globally, per vault, or per browser.
    const effectiveNoteModelMode =
      inlineCompletionEnabled && autocompleteModelId
        ? resolveEffectiveNoteAutocompleteMode(
            noteAutocompleteMode,
            props.vaultNoteAutocompleteMode ?? 'inherit',
          )
        : 'off';
    useEffect(() => {
      if (effectiveNoteModelMode === 'off') {
        noteModelControllerRef.current?.cancel({ includeWarmup: true });
        const view = viewRef.current;
        const field = view?.state.field(noteInlineCompletionStateField, false);
        if (view && field?.modelCompletion !== null) {
          view.dispatch({ effects: setNoteModelCompletionEffect.of(null) });
        }
      } else if (effectiveNoteModelMode === 'manual') {
        noteModelControllerRef.current?.cancel({ includeWarmup: true });
      }
    }, [effectiveNoteModelMode]);

    useEffect(() => {
      const view = viewRef.current;
      cancelInlineCompletionRebuild();
      if (!view) return;
      if (inlineCompletionEnabled) {
        const cur = view.state.field(noteInlineCompletionStateField, false);
        const noteText = view.state.doc.sliceString(0, view.state.doc.length, '\n');
        const nextSources = buildInlineCompletionSources(noteText, propsRef.current);
        const unchanged =
          cur &&
          cur.enabled &&
          cur.sources.vocabulary === nextSources.vocabulary &&
          cur.sources.ngramTable === nextSources.ngramTable &&
          cur.sources.wordDictionary === nextSources.wordDictionary;
        if (!unchanged) {
          view.dispatch({
            effects: [
              setNoteInlineCompletionSourcesEffect.of(nextSources),
              setNoteInlineCompletionEnabledEffect.of(true),
            ],
          });
        }
        if (view.state.field(noteInlineCompletionStateField, false)?.wantsDictionary) {
          requestEnglishWordsIfNeeded();
        }
      } else {
        const cur = view.state.field(noteInlineCompletionStateField, false);
        if (cur && cur.enabled) {
          view.dispatch({
            effects: setNoteInlineCompletionEnabledEffect.of(false),
          });
        }
      }
    }, [inlineCompletionEnabled]);

    // Refresh vault-title vocabulary when already-loaded note metadata updates.
    useEffect(() => {
      const view = viewRef.current;
      if (!view || !inlineCompletionEnabledRef.current) return;
      syncInlineCompletionSourcesNow(view);
    }, [props.indexNotes, props.aliasesByPath]);

    // Keep Live Preview code-block line wrap synced with the shared persisted preference.
    useEffect(() => subscribeCodeWrapPref(setCodeWrap), []);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const cur = view.state.field(livePreviewContextField, false);
      if (cur && Boolean(cur.codeWrap) === codeWrap) return;
      view.dispatch({
        effects: setLivePreviewContextEffect.of(buildLiveContext(propsRef.current)),
      });
    }, [codeWrap]);

    // Propagate updated vault entries, embedded notes, aliases, index notes, and tags.
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: [
          setLivePreviewContextEffect.of(buildLiveContext(propsRef.current)),
          setAutocompleteDataEffect.of({
            notes: props.indexNotes,
            tags: props.vaultTags,
            entries: props.entries,
            sourcePath: props.notePath,
          }),
        ],
      });
    }, [
      props.vaultId,
      props.notePath,
      props.entries,
      props.indexNotes,
      props.vaultTags,
      props.aliasesByPath,
      props.embeddedNotes,
      props.resolveDownloadUrl,
    ]);

    // PA-283: Sync annotations list, visibility, and interaction context into CM6 StateField.
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const incoming = props.annotations ?? [];
      const curState = view.state.field(editorAnnotationsStateField, false);
      if (curState && curState.annotations === incoming) return;
      view.dispatch({
        effects: setEditorAnnotationsEffect.of({ annotations: incoming }),
      });
    }, [props.annotations]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: setEditorAnnotationsVisibleEffect.of(props.annotationsVisible ?? true),
      });
    }, [props.annotationsVisible]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: setEditorAnnotationsContextEffect.of(buildAnnotationContext(propsRef.current)),
      });
    }, [props.annotationsBusy, props.annotationsReadOnly, props.annotationNoteRenderContext]);

    // Sync toolbar in-note search query and active match highlight into CM6 StateField.
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: setNoteFindEffect.of({
          query: props.findQuery ?? '',
          activeIndex: props.findActiveIndex ?? -1,
        }),
      });
      reportFindMatchesIfChanged(view.state, true);
    }, [props.notePath, props.findQuery, props.findActiveIndex]);

    // Sync external content changes (e.g. conflict Reload) without firing `onChange`.
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      if (props.content === lastContentRef.current) return;
      if (serializeEditorDoc(view.state) === props.content) {
        lastContentRef.current = props.content;
        return;
      }
      lastContentRef.current = props.content;
      const specs = buildExternalContentSpecs(
        view.state,
        lineSepCompartmentRef.current,
        props.content,
        { anchor: view.state.selection.main.anchor },
        [remoteUpdateAnnotation.of(true), editorAnnotationsExternalReloadAnnotation.of(true)],
      );
      for (const spec of specs) {
        view.dispatch(spec);
      }
    }, [props.content]);

    useImperativeHandle(
      ref,
      () => ({
        getSelection: () => {
          const view = viewRef.current;
          if (!view) return { start: 0, end: 0 };
          const main = view.state.selection.main;
          return { start: main.from, end: main.to };
        },
        getViewportSnapshot: () => (viewRef.current ? readViewportSnapshot(viewRef.current) : null),
        getScrollTop: () => viewRef.current?.scrollDOM.scrollTop ?? 0,
        getTopVisibleLine: () => (viewRef.current ? readTopVisibleLine(viewRef.current) : 1),
        hasFocus: () => viewRef.current?.hasFocus ?? false,
        applyExternalContent: (nextContent, cursor, scrollTop, restoreFocus) => {
          const view = viewRef.current;
          if (!view) return;
          cancelRestoreRefineRef.current?.();
          cancelRestoreRefineRef.current = null;
          lastContentRef.current = nextContent;
          const specs = buildExternalContentSpecs(
            view.state,
            lineSepCompartmentRef.current,
            nextContent,
            { anchor: cursor.start, head: cursor.end },
            [remoteUpdateAnnotation.of(true), editorAnnotationsExternalReloadAnnotation.of(true)],
          );
          for (const spec of specs) {
            view.dispatch(spec);
          }
          requestAnimationFrame(() => {
            if (viewRef.current !== view) return;
            view.scrollDOM.scrollTop = scrollTop;
            if (restoreFocus && !view.hasFocus) {
              view.focus();
            }
          });
        },
        scrollToHeading: (heading) => {
          const view = viewRef.current;
          if (!view) return;
          cancelRestoreRefineRef.current?.();
          cancelRestoreRefineRef.current = null;
          const targetSlug = headingSlug(heading);
          const targetLower = heading.trim().toLowerCase();
          const headings = extractDocHeadings(view.state.doc);
          const hit = headings.find(
            (h) => h.slug === targetSlug || h.text.toLowerCase() === targetLower,
          );
          if (!hit) return;
          view.dispatch({
            selection: { anchor: hit.from },
            effects: EditorView.scrollIntoView(hit.from, { y: 'start', yMargin: 16 }),
          });
        },
        scrollToLine: (lineNumber) => {
          const view = viewRef.current;
          if (!view) return;
          cancelRestoreRefineRef.current?.();
          cancelRestoreRefineRef.current = null;
          const clamped = Math.max(1, Math.min(lineNumber, view.state.doc.lines));
          const line = view.state.doc.line(clamped);
          view.dispatch({
            selection: { anchor: line.from },
            effects: EditorView.scrollIntoView(line.from, { y: 'start', yMargin: 16 }),
          });
          // Live Preview can re-measure offscreen widgets/wrapping after jumping far
          // in a long document; refine scrollTop on the next frame so the target
          // heading sits cleanly at the top edge.
          requestAnimationFrame(() => {
            if (viewRef.current !== view) return;
            try {
              const targetPos = Math.min(line.from, view.state.doc.length);
              const block = view.lineBlockAt(targetPos);
              const desired = Math.max(0, block.top - 16);
              const maxScroll = Math.max(0, view.scrollDOM.scrollHeight - view.scrollDOM.clientHeight);
              const clampedScroll = Math.min(desired, maxScroll);
              if (Math.abs(view.scrollDOM.scrollTop - clampedScroll) > 8) {
                view.scrollDOM.scrollTop = clampedScroll;
              }
            } catch {
              /* ignore if view state changed mid-frame */
            }
          });
        },
        scrollToFindMatch: (index) => {
          const view = viewRef.current;
          if (!view) return;
          const findState = view.state.field(noteFindStateField, false);
          const hit = findState?.matches[index];
          if (!hit) return;
          const from = Math.max(0, Math.min(hit.from, view.state.doc.length));
          const to = Math.max(from, Math.min(hit.to, view.state.doc.length));
          view.dispatch({
            effects: EditorView.scrollIntoView(EditorSelection.range(from, to), { y: 'center' }),
          });
        },
        replaceFindMatch: (index, replacement) => {
          const view = viewRef.current;
          if (!view) return { replaced: false, nextActiveIndex: -1, nextMatchCount: 0 };
          const findState = view.state.field(noteFindStateField, false);
          if (!findState || !findState.query.trim() || findState.matches.length === 0) {
            return { replaced: false, nextActiveIndex: -1, nextMatchCount: 0 };
          }
          const idx = index >= 0 && index < findState.matches.length ? index : 0;
          const hit = findState.matches[idx];
          if (!hit) return { replaced: false, nextActiveIndex: -1, nextMatchCount: 0 };
          const replacedEnd = hit.from + replacement.length;
          view.dispatch({
            changes: { from: hit.from, to: hit.to, insert: replacement },
            selection: EditorSelection.cursor(replacedEnd),
            userEvent: 'input.replace',
          });
          const updated = view.state.field(noteFindStateField, false);
          const remaining = updated?.matches ?? [];
          const nextActiveIndex = findNextMatchIndexAfter(remaining, replacedEnd);
          const nextHit = nextActiveIndex >= 0 ? remaining[nextActiveIndex] : null;
          view.dispatch({
            effects: [
              setNoteFindEffect.of({
                query: findState.query,
                activeIndex: nextActiveIndex,
              }),
              ...(nextHit
                ? [
                    EditorView.scrollIntoView(EditorSelection.range(nextHit.from, nextHit.to), {
                      y: 'center',
                    }),
                  ]
                : []),
            ],
          });
          reportFindMatchesIfChanged(view.state, true);
          return {
            replaced: true,
            nextActiveIndex,
            nextMatchCount: remaining.length,
          };
        },
        replaceAllFindMatches: (query, replacement) => {
          const view = viewRef.current;
          if (!view || !query.trim()) return 0;
          const docText = view.state.doc.toString();
          const matches = findTextMatches(docText, query, Number.POSITIVE_INFINITY);
          if (matches.length === 0) return 0;
          view.dispatch({
            changes: matches.map((m) => ({ from: m.from, to: m.to, insert: replacement })),
            userEvent: 'input.replace',
          });
          const updated = view.state.field(noteFindStateField, false);
          const remaining = updated?.matches ?? [];
          const nextActiveIndex = remaining.length > 0 ? 0 : -1;
          view.dispatch({
            effects: setNoteFindEffect.of({
              query,
              activeIndex: nextActiveIndex,
            }),
          });
          reportFindMatchesIfChanged(view.state, true);
          return matches.length;
        },
        focus: () => {
          viewRef.current?.focus();
        },
        collectAnchorWriteBackUpdates: (savedContent) => {
          const view = viewRef.current;
          if (!view) return { updates: [], baseAnchorsById: {}, editSeq: 0 };
          const annState = view.state.field(editorAnnotationsStateField, false);
          if (!annState || !annState.hasUserEdits || annState.tracked.length === 0) {
            return { updates: [], baseAnchorsById: {}, editSeq: annState?.editSeq ?? 0 };
          }
          if (serializeEditorDoc(view.state) !== savedContent) {
            return { updates: [], baseAnchorsById: {}, editSeq: annState.editSeq };
          }
          const renderedIndex =
            propsRef.current.buildRenderedPlainTextIndex?.(savedContent) ?? null;
          const { updates, baseAnchorsById } = computeBatchAnchorWriteBackDetailed(
            view.state.doc,
            annState.tracked,
            annState.hasUserEdits,
            { renderedIndex },
          );
          return { updates, baseAnchorsById, editSeq: annState.editSeq };
        },
        markAnnotationsSynced: (annotations, opts) => {
          const view = viewRef.current;
          if (!view) return;
          view.dispatch({
            effects: markEditorAnnotationsSyncedEffect.of({
              annotations,
              ...(opts?.syncedEditSeq !== undefined ? { syncedEditSeq: opts.syncedEditSeq } : {}),
              ...(opts?.updatedIds !== undefined ? { updatedIds: opts.updatedIds } : {}),
            }),
          });
        },
        focusAnnotation: (annId) => {
          const view = viewRef.current;
          if (!view) return null;
          const annState = view.state.field(editorAnnotationsStateField, false);
          const entry = annState?.tracked.find((t) => t.annotation.id === annId);
          if (!entry?.primary) return null;
          const from = Math.max(0, Math.min(entry.primary.from, view.state.doc.length));
          view.dispatch({
            effects: [
              EditorView.scrollIntoView(from, { y: 'center' }),
              setEditorAnnotationPulseEffect.of(annId),
            ],
          });
          if (annPulseTimerRef.current !== null) {
            window.clearTimeout(annPulseTimerRef.current);
          }
          annPulseTimerRef.current = window.setTimeout(() => {
            annPulseTimerRef.current = null;
            if (viewRef.current === view) {
              view.dispatch({ effects: setEditorAnnotationPulseEffect.of(null) });
            }
          }, 1500);
          return readRectForAnnotationId(view, annId);
        },
        getAnnotationRect: (annId) => {
          const view = viewRef.current;
          if (!view) return null;
          return readRectForAnnotationId(view, annId);
        },
        clearSelectionBar: () => {
          if (selBarTimerRef.current !== null) {
            window.clearTimeout(selBarTimerRef.current);
            selBarTimerRef.current = null;
          }
          propsRef.current.onEditorSelectionSnapshot?.(null);
          const view = viewRef.current;
          if (view && !view.state.selection.main.empty) {
            const head = view.state.selection.main.to;
            view.dispatch({ selection: { anchor: head } });
          }
        },
        startDictation: (anchor, opts) => {
          const view = viewRef.current;
          if (!view) return null;
          const pinned = startNoteDictation(view, {
            ...(anchor !== undefined ? { anchor } : {}),
            ...(opts?.markPendingCleanup !== undefined
              ? { markPendingCleanup: opts.markPendingCleanup }
              : {}),
          });
          if (anchor !== undefined) {
            view.dispatch({
              selection: EditorSelection.cursor(pinned),
              effects: EditorView.scrollIntoView(pinned, { y: 'center' }),
            });
          } else {
            view.dispatch({
              effects: EditorView.scrollIntoView(pinned, { y: 'nearest' }),
            });
          }
          return pinned;
        },
        stopDictation: () => {
          const view = viewRef.current;
          if (!view) return;
          stopNoteDictation(view);
        },
        appendDictationDelta: (text) => {
          const view = viewRef.current;
          if (!view) return false;
          return insertNoteDictationDelta(view, text);
        },
        appendDictationCommit: (text) => {
          const view = viewRef.current;
          if (!view) return false;
          return insertNoteDictationCommit(view, text);
        },
        setDictationPartial: (text) => {
          const view = viewRef.current;
          if (!view) return;
          setNoteDictationPartial(view, text);
        },
        setDictationMarkPending: (markPendingCleanup) => {
          const view = viewRef.current;
          if (!view) return;
          setNoteDictationMarkPending(view, markPendingCleanup);
        },
        getDictatedSpans: () => {
          const view = viewRef.current;
          return view ? getDictatedSpans(view.state) : [];
        },
        clearDictatedSpans: () => {
          const view = viewRef.current;
          if (!view) return;
          clearNoteDictationSpans(view);
        },
        getDictationCleanupBridge: () => {
          const view = viewRef.current;
          if (!view) return null;
          return {
            getDocText: () => viewRef.current?.state.doc.toString() ?? '',
            getUncleanedSpans: () =>
              viewRef.current ? getUncleanedDictatedSpans(viewRef.current.state) : [],
            getPendingSpans: () =>
              viewRef.current ? getPendingDictatedSpans(viewRef.current.state) : [],
            registerCleanupRanges: (ranges) => {
              if (viewRef.current) registerNoteDictationCleanupRanges(viewRef.current, ranges);
            },
            unregisterCleanupRanges: (tokens) => {
              if (viewRef.current) unregisterNoteDictationCleanupRanges(viewRef.current, tokens);
            },
            applyCleanupReplacements: (replacements) =>
              viewRef.current
                ? applyNoteDictationCleanupReplacements(viewRef.current, replacements)
                : { appliedCount: 0, discardedCount: replacements.length, unchangedCount: 0 },
            clearAllPendingMarks: () => {
              if (viewRef.current) clearAllNoteDictationPendingMarks(viewRef.current);
            },
          };
        },
        undoDictationCleanup: () => {
          const view = viewRef.current;
          if (!view) return false;
          return undoNoteDictationCleanup(view);
        },
        getDictationContextTail: (maxChars = 200) => {
          const view = viewRef.current;
          if (!view) return '';
          const dState = getNoteDictationState(view.state);
          const anchor = dState?.anchor ?? view.state.selection.main.head;
          const end = Math.max(0, Math.min(anchor, view.state.doc.length));
          const start = Math.max(0, end - Math.max(0, maxChars));
          return view.state.doc.sliceString(start, end);
        },
      }),
      [],
    );

    return (
      <div
        className={`cm-notes-editor cm-notes-mode-${props.mode}${dragOver ? ' drag-over' : ''}`}
        data-editor-mode={props.mode}
      >
        {uploadingCount > 0 && (
          <div className="cm-notes-upload-toast" role="status" aria-live="polite">
            Uploading {uploadingCount === 1 ? 'image' : `${uploadingCount} images`}…
          </div>
        )}
        <div ref={hostRef} className="cm-notes-host" />
      </div>
    );
  },
);

export default CodeMirrorNoteEditor;
