import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { lazyWithRetry } from '../lazy-with-retry.js';
import {
  CALENDAR_VIRTUAL_PATH,
  KNOWLEDGE_HUB_VIRTUAL_PATH,
  chatDotState,
  createNewCanvasContent,
  createNewDashboardMarkdown,
  createNewExcalidrawContent,
  createNewKanbanBoardMarkdown,
  formatLocalIsoDate,
  generateUlid,
  isInkNotebookPageJsonPath,
  isInkNotebookPath,
  normalizeVaultDashboardsConfig,
  normalizeVaultKnowledgeConfig,
  plannerChatDotState,
  spliceFrontmatterIcon,
  type ChatDotState,
  type DetectedBrowserQuestion,
  type DocFileEntry,
  type DocFilePreviewResponse,
  type DocTrashEntry,
  type DocWorkspaceTruncationReason,
  type LearningNoteContext,
  type NotebookDailyCrossLinksResponse,
  type NotebookPagePromptContext,
  type NoteAnnotation,
  type NoteAnnotationColor,
  type NoteAnnotationInkData,
  type NoteAttachmentUploadResponse,
  type NoteBacklinksResponse,
  type NoteDocumentResponse,
  type NoteRenamePreviewResponse,
  type NoteSelectionContext,
  type NoteVaultEvent,
  type NoteVaultInfo,
  type NoteVersionConflictDetail,
  type PlainTextIndex,
  type UpdateNoteMasteryResponse,
  type VaultIndexNoteItem,
  type VaultConfigResponse,
  type VaultSyncStatus,
  type VaultTagItem,
  type VaultWatcherStatus,
  type VaultWorktreeInfo,
  VAULT_SETTINGS_VIRTUAL_PATH,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import {
  describeQuickLookError,
  inferQuickLookMimeType,
  quickLookResultToFile,
  supportsQuickLookMarkup,
} from '../agent/quick-look.js';
import { enhanceCodeBlocks, handleCodeBlockClick } from '../agent/code-blocks.js';
import { renderMarkdown } from '../agent/markdown.js';
import { ChatStatusDot } from '../components/ChatStatusDot.js';
import type { CodeMirrorNoteEditorHandle } from '../components/CodeMirrorNoteEditor.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { CreateVaultWorktreeDialog } from '../components/CreateVaultWorktreeDialog.js';
import { Icon } from '../components/Icon.js';
import {
  InkBreakoutTopBar,
  type InkBreakoutSyncIndicator,
  type InkBreakoutTabItem,
} from '../components/InkBreakoutTopBar.js';
import { InkLibraryDrawer } from '../components/InkLibraryDrawer.js';
import { LessonHeaderStrip } from '../components/LessonHeaderStrip.js';
import { NoteCompareView } from '../components/NoteCompareView.js';
import { NoteContentToolbar } from '../components/NoteContentToolbar.js';
import { StickerTray } from '../components/StickerTray.js';
import { NoteDiffDialog } from '../components/NoteDiffDialog.js';
import { NoteOutlinePanel } from '../components/NoteOutlinePanel.js';
import { NoteSplitView } from '../components/NoteSplitView.js';
import { NotesRightDock, type NotesRightDockTab } from '../components/NotesRightDock.js';
import { TabBar, type Tab } from '../components/TabBar.js';
import {
  NoteReadContent,
  RegisteredNoteViewHost,
  RegisteredVirtualViewHost,
  VaultConfigStatusBanner,
} from '../components/NoteViewHost.js';
import { VaultActionsMenu } from '../components/VaultActionsMenu.js';
import { VaultBacklinksPanel } from '../components/VaultBacklinksPanel.js';
import { DetectedQuestionChips } from '../components/DetectedQuestionChips.js';
import { FloatingVaultChatPanel } from '../components/FloatingVaultChatPanel.js';
import type {
  PendingInlineImageAttachment,
  PendingQuestionPrompt,
} from '../components/PromptBox.js';
import {
  buildDetectedQuestionAnswerPrompt,
  useBrowserContext,
} from '../hooks/useBrowserContext.js';
import {
  highestDotState,
  VaultChatPanel,
  type VaultRemovedChatTarget,
} from '../components/VaultChatPanel.js';
import { VaultConflictDialog } from '../components/VaultConflictDialog.js';
import { VaultFileTree, type VaultFileTreeHandle } from '../components/VaultFileTree.js';
import {
  NewNotebookDialog,
  submitCreateNotebookPayload,
  type CreateNotebookRequestPayload,
  type NewNotebookDialogMode,
} from '../components/NewNotebookDialog.js';
import { VaultIcon } from '../components/VaultIcon.js';
import {
  VaultIconPickerDialog,
  type VaultIconPickerTarget,
} from '../components/VaultIconPickerDialog.js';
import { VaultPinnedDashboards } from '../components/VaultPinnedDashboards.js';
import { VaultQuickSwitcher } from '../components/VaultQuickSwitcher.js';
import { VaultSearchPanel } from '../components/VaultSearchPanel.js';
import { VaultTagsView } from '../components/VaultTagsView.js';
import { VaultWorktreeMergeDialog } from '../components/VaultWorktreeMergeDialog.js';
import { useHostApi, useHostEndpoint, useHubHostId } from '../hosts/HostContext.js';
import { useIsDesktop, useIsWidePane } from '../hooks/useMediaQuery.js';
import { useNoteDictation } from '../notes/useNoteDictation.js';
import {
  clearActiveWindowContextTitle,
  reportActiveWindowContextTitle,
} from '../agent/window-title.js';
import { nativeBridge } from '../native-bridge.js';
import {
  classifyNotesNativeDrop,
  type NotesNativeDropPlan,
} from '../agent/native-drop.js';
import {
  subscribeOfflineNotesResync,
  syncNativeOfflineNote,
} from '../notes/offline-cache.js';
import {
  breakoutDocumentTitle,
  breakoutHostSegment,
  openBreakoutWindow,
  openInkBreakoutWindow,
  openNoteInFullApp,
  openRouteInFullApp,
  shouldOpenInkBreakoutInPlace,
} from '../notes/breakout.js';
import {
  clampBreakoutChatWidth,
  clampBreakoutTreeWidth,
  DEFAULT_BREAKOUT_CHAT_WIDTH,
  DEFAULT_BREAKOUT_LAYOUT_PREF,
  DEFAULT_BREAKOUT_TREE_WIDTH,
  isBreakoutChatVisible,
  loadBreakoutLayoutPref,
  MAX_BREAKOUT_CHAT_WIDTH,
  MAX_BREAKOUT_TREE_WIDTH,
  MIN_BREAKOUT_CHAT_WIDTH,
  MIN_BREAKOUT_TREE_WIDTH,
  saveBreakoutLayoutPref,
  setBreakoutChatOpen,
  shouldPollVaultChatDot,
  toggleBreakoutChat,
  toggleBreakoutTree,
  toggleBreakoutZen,
  type BreakoutLayoutPref,
  type BreakoutLayoutStorageScope,
} from '../notes/breakout-layout-pref.js';
import {
  loadVaultChatPanelOpen,
  saveVaultChatPanelOpen,
  type VaultActiveChatRef,
} from '../notes/chat-panel-pref.js';
import { loadCodeWrapPref, subscribeCodeWrapPref } from '../notes/code-wrap-pref.js';
import {
  anchorToTextareaScrollTop,
  computeReadScrollTopForAnchor,
  countSourceLines,
  findTopVisibleRenderedBlock,
  findVisibleLineRange,
  preserveCodeMirrorCursorPosition,
  preserveCursorPosition,
  resolveReadToEditCursor,
  textareaScrollTopToAnchor,
  type ModeRestoreTarget,
  type ModeScrollAnchor,
  type RenderedBlockAnchor,
  type SavedEditPosition,
  type TextareaScrollMetrics,
} from '../notes/cursor.js';
import { frontmatterBodyStartLine, parseFrontmatter, type FrontmatterProperty } from '../notes/frontmatter.js';
import {
  classifyVaultEvent,
  reconcileDeferredEventsAfterSave,
  type DeferredActiveVaultEvent,
  type LiveReloadAction,
} from '../notes/live-reload.js';
import {
  extractTextareaSelection,
  locateSelectionLinesInMarkdown,
  type ActiveNoteContext,
} from '../notes/note-context.js';
import {
  applyReadModeFindHighlights,
  clearReadModeFindHighlights,
  findTextMatches,
  replaceAllFindMatches,
  replaceFindMatchAt,
  setActiveReadModeFindMatch,
  stepFindMatchIndex,
} from '../notes/note-find.js';
import { extractEmbeddedNotePaths } from '../notes/note-markdown.js';
import {
  buildNoteBreadcrumbs,
  canGoBack,
  canGoForward,
  emptyNoteNavHistory,
  formatNoteNavLabel,
  jumpNoteHistory,
  peekBackPath,
  peekForwardPath,
  pushNoteHistory,
  removeHistoryPaths,
  rewriteHistoryPaths,
  singleEntryNoteHistory,
  stepNoteHistory,
  type NoteNavHistory,
} from '../notes/note-nav-history.js';
import {
  emptyNoteTabsState,
  getActiveNoteTab,
  noteTabsReducer,
  tabsToCloseOnCloseAll,
  tabsToCloseOnCloseOthers,
  tabsToCloseOnCloseToRight,
  type NoteTabsAction,
  type NoteTabsState,
} from '../notes/note-tabs.js';
import { dispatchNoteTabShortcut, isEditableKeyboardTarget } from '../notes/note-tab-shortcuts.js';
import {
  loadNoteTabsState,
  saveNoteTabsState,
  type NoteTabsStorageScope,
} from '../notes/note-tabs-pref.js';
import {
  extractOutlineHeadings,
  findActiveHeadingIndexByLine,
  findActiveHeadingIndexByOffsets,
  type OutlineHeading,
} from '../notes/outline.js';
import {
  loadOutlineLevelPref,
  loadOutlinePanelPref,
  loadToolbarHeadingDepth,
  saveOutlineLevelPref,
  saveOutlinePanelPref,
  saveToolbarHeadingDepth,
  subscribeToolbarHeadingDepth,
  type OutlineDockMode,
  type OutlineLevelPref,
  type OutlinePanelPref,
  type ToolbarHeadingDepth,
} from '../notes/outline-panel-pref.js';
import {
  enterSplitPref,
  loadSplitViewPref,
  saveSplitViewPref,
  SPLIT_VIEW_MIN_CONTAINER_WIDTH,
  swapSplitSides,
  type SplitEditorMode,
  type SplitViewPref,
} from '../notes/split-view-pref.js';
import {
  describeVaultSyncBadge,
  formatAheadBehind,
  formatRelativeSyncTime,
  SYNC_INTERVAL_OPTIONS,
} from '../notes/sync-format.js';
import type { ChangedFileDiffTarget } from '../notes/turn-changed-files.js';
import {
  clearStashedDraft,
  clearStashedDraftIfMatches,
  decideDiskSyncReconcile,
  decideLeaveNoteAction,
  executeExternalNoteNavigation,
  flushPendingDraftOnPageHide,
  flushPendingDraftOnUnmount,
  handleBeforeUnloadGuard,
  hasUnsavedEditorState,
  readStashedDraft,
  reconcileSettledSaveAfterUnmount,
  type UnsavedEditorSnapshot,
} from '../notes/unsaved-guard.js';
import { useVaultEvents } from '../notes/useVaultEvents.js';
import { useVaultIcons } from '../notes/vault-icons-store.js';
import { useExcalidrawEmbedHydration } from '../notes/useExcalidrawEmbedHydration.js';
import { useMermaidHydration } from '../notes/useMermaidHydration.js';
import {
  useNoteAnnotations,
  type RefreshAnnotationsOptions,
} from '../notes/useNoteAnnotations.js';
import { buildPlainTextIndex, extractSelectionAnchor } from '../notes/annotations-dom.js';
import {
  ANNOTATION_WRITEBACK_IDLE_MS,
  AnnotationWriteBackScheduler,
} from '../notes/annotation-writeback.js';
import type { EditorAnnotationsResolutionSummary } from '../notes/cm-annotations.js';
import { AnnotationComposer } from '../components/annotations/AnnotationComposer.js';
import { AnnotationPopover } from '../components/annotations/AnnotationPopover.js';
import {
  AnnotationSelectionBar,
  type SelectionSnapshot,
} from '../components/annotations/AnnotationSelectionBar.js';
import { AnnotationsPanel } from '../components/annotations/AnnotationsPanel.js';
import {
  DiagramInkOverlay,
  type DiagramInkBoxRect,
} from '../components/annotations/DiagramInkOverlay.js';
import { InlineCalloutCard } from '../components/annotations/InlineCalloutCard.js';
import type { InkCanvasHistoryState, InkCanvasTool } from '../components/annotations/InkCanvas.js';
import { PencilHighlightOverlay } from '../components/annotations/PencilHighlightOverlay.js';
import { PencilPalette, type PencilPaletteTool } from '../components/annotations/PencilPalette.js';
import {
  TranslatePopover,
  type TranslateRequestPayload,
} from '../components/annotations/TranslatePopover.js';
import { ProseInkOverlay } from '../components/annotations/ProseInkOverlay.js';
import { SketchCalloutCard } from '../components/annotations/SketchCalloutCard.js';
import { usePencilHighlight } from '../components/annotations/usePencilHighlight.js';
import { toNoteSelectionAnchor, type NoteSelectionAnchor } from '../components/annotations/helpers.js';
import {
  buildNativePdfAskAiPrompt,
  describeNativePdfInkCancelReason,
  ensureVerifiedStandalonePdfCompanion,
  findVerifiedStandalonePdfCompanion,
  inkNotebookPageToNativePdfSeed,
  nativePdfCropToPngFile,
  saveNativePdfPagesToNotebook,
  saveNativePdfResultToAnnotations,
} from '../notes/native-pdf-ink.js';
import {
  collectArticleBlockElements,
  computeElementBlockFingerprint,
  createEmptyInkData,
  findEligibleVaultImages,
  findNearestHeadingAnchorForElement,
  INK_WIDTH_PRESETS,
  type EligibleDiagramImage,
  type InkWidthPreset,
} from '../notes/ink-engine.js';
import {
  consumePendingVaultNoteOpenIntent,
  emitVaultConfigChanged,
  emitVaultRevealFile,
  emitVaultTagFilter,
  emitVaultTreeChanged,
  subscribeVaultConfigChanged,
  subscribeVaultNoteOpenIntent,
  subscribeVaultPathMutation,
  subscribeVaultTreeChanged,
} from '../notes/vault-sidebar-bus.js';
import {
  buildIngestRawFilePrompt,
  buildWorktreeLintBranchName,
  buildWorktreeLintPrompt,
  masteryMeta,
  shouldShowLessonHeaderStrip,
} from '../notes/knowledge-helpers.js';
import { setLastOpenedNotePath } from '../notes/vault-last-note-pref.js';
import { emitVaultInkEvent } from '../notes/vault-ink-bus.js';
import { defaultNoteViewRegistry } from '../notes/view-registry.js';
import '../notes/register-views.js';
import {
  headingSlug,
  isImagePath,
  isMarkdownPath,
  resolveNewNotePath,
  stripMarkdownExtension,
} from '../notes/wikilink-resolver.js';

const AUTOSAVE_DEBOUNCE_MS = 800;
const TREE_REFRESH_DEBOUNCE_MS = 150;
const OUTLINE_DEBOUNCE_MS = 200;
const PREVIEW_RENDER_DEBOUNCE_MS = 120;

const resolveVirtualNavLabel = (path: string): string | null =>
  defaultNoteViewRegistry.matchVirtualView(path)?.label ?? null;

function initNoteTabsForVault(
  hostId: string,
  vaultId: string,
  initialNotePath: string | undefined,
  isDesktop: boolean,
  scope: NoteTabsStorageScope = 'main',
): NoteTabsState {
  if (!isDesktop) return emptyNoteTabsState();
  let state = loadNoteTabsState(hostId, vaultId, undefined, scope);
  if (initialNotePath) {
    const intent =
      scope === 'main' ? consumePendingVaultNoteOpenIntent(hostId, vaultId, initialNotePath) : null;
    if (intent) {
      state = noteTabsReducer(state, {
        type: intent.mode === 'permanent' ? 'openPermanent' : 'openPreview',
        path: initialNotePath,
      });
    } else {
      state = noteTabsReducer(state, { type: 'syncUrl', path: initialNotePath });
    }
    saveNoteTabsState(hostId, vaultId, state, undefined, scope);
  }
  return state;
}

/**
 * PA-194 (Notes 7): Lazily load CodeMirror 6 only on desktop (`useIsDesktop()`)
 * so phone browsers keep the Notes 1 plain editor and never download the CM6 chunk.
 */
const CodeMirrorNoteEditor = lazyWithRetry(
  () =>
    import('../components/CodeMirrorNoteEditor.js').then((m) => ({
      default: m.CodeMirrorNoteEditor,
    })),
  'CodeMirrorNoteEditor',
);

/**
 * PA-332 (Notes Knowledge Studio, Phase 6): Lazily load the Study panel only
 * when opened inside a Knowledge-enabled vault so regular vaults stay untouched.
 */
const LazyVaultStudyPanel = lazyWithRetry(
  () =>
    import('../components/VaultStudyPanel.js').then((m) => ({
      default: m.VaultStudyPanel,
    })),
  'VaultStudyPanel',
);

const LazyNotesQuickCaptureSheet = lazyWithRetry(
  () =>
    import('../components/NotesQuickCaptureSheet.js').then((m) => ({
      default: m.NotesQuickCaptureSheet,
    })),
  'NotesQuickCaptureSheet',
);

type NoteViewMode = 'read' | 'live' | 'source';

interface Props {
  vaultId: string;
  notePath?: string;
  /** PA-297 / PA-298: Optional deep-link date (`today` or `YYYY-MM-DD`), 1-based notebook page, or highlighted ink group id. */
  initialDate?: string;
  initialPage?: number;
  initialHighlightGroupId?: string;
  /** Chrome extension "Clip page & ingest with AI" deep-link (`?ingest=1`). */
  initialIngest?: boolean;
  /** PA-165 / PA-191: false while this vault sits in a hidden desktop tab. */
  active?: boolean;
  /** PA-255 / PA-263: focused breakout window (tree + note tabs + note + collapsible vault AI chat, no app shell). */
  breakout?: boolean;
  /** PA-303: dedicated GoodNotes-style Ink Breakout mode (slim document tab bar + slide-over Library drawer, zero Markdown topbar). */
  inkBreakout?: boolean;
  onSelectNote: (notePath: string | undefined) => void;
  /** PA-255: in-place fallback when opening the current note in the full app (e.g. phone or closed opener). */
  onOpenInFullApp?: () => void;
  /** PA-255: phone in-place navigation into `#/breakout/notes/...` (no new window). */
  onOpenBreakoutInPlace?: (notePath?: string) => void;
  /** PA-303: in-place navigation into `#/breakout/ink/...` (used on iPad / touch / PWA standalone / phone). */
  onOpenInkBreakoutInPlace?: (notePath?: string) => void;
  onComposeInVault: (cwd: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenPlannerChat: (chatId: string) => void;
  onChatRemoved?: (target: VaultRemovedChatTarget) => void;
  /** Desktop tab-strip close guard so closing a vault tab flushes or confirms unsaved/conflict drafts. */
  onRegisterCloseGuard?: (
    guard: ((forceClose: () => void, focusTab: () => void) => Promise<boolean>) | null,
  ) => void;
  onBack: () => void;
  onApiError: (error: unknown) => void;
}

type SaveState = 'saved' | 'dirty' | 'saving' | 'conflict' | 'error';

type NoteConflictState =
  | {
      kind: 'modified';
      message: string;
      detail?: NoteVersionConflictDetail;
    }
  | {
      kind: 'deleted';
      actorLabel: string;
      changedAt: number;
    }
  | {
      kind: 'renamed';
      fromPath: string;
      toPath: string;
      detail: NoteVersionConflictDetail;
    };

function isEditableNotePath(relPath: string): boolean {
  return isMarkdownPath(relPath) || defaultNoteViewRegistry.hasExtensionMatch(relPath);
}

function formatTime(epochMs: number): string {
  try {
    return new Date(epochMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function collectReadModeHeadings(article: HTMLElement): HTMLElement[] {
  return Array.from(article.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')).filter(
    (el) => !el.closest('.note-embed-body') && !el.closest('.notes-block-view-host'),
  );
}

function findReadModeHeadingElement(
  article: HTMLElement,
  heading: OutlineHeading,
  headingIndex: number,
): HTMLElement | null {
  const all = collectReadModeHeadings(article);
  const bySlug = all.filter((el) => el.id === heading.slug);
  if (bySlug[heading.slugIndex]) return bySlug[heading.slugIndex]!;
  if (all[headingIndex]?.tagName === `H${heading.level}`) return all[headingIndex]!;
  return bySlug[0] ?? all[headingIndex] ?? null;
}

function collectReadModeBlockAnchors(
  article: HTMLElement,
  container: HTMLElement,
  coordinateMode: 'viewport' | 'content',
): RenderedBlockAnchor[] {
  const containerRect = container.getBoundingClientRect();
  const scrollOffset = coordinateMode === 'content' ? container.scrollTop : 0;
  const els = article.querySelectorAll<HTMLElement>('[data-source-line]');
  const out: RenderedBlockAnchor[] = [];
  for (const el of els) {
    if (el.closest('.note-embed-body')) continue;
    if (el.getAttribute('data-mermaid-hydrated') === '1') continue;
    const line = Number(el.getAttribute('data-source-line'));
    if (!Number.isInteger(line) || line < 1) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    out.push({
      line,
      top: rect.top - containerRect.top + scrollOffset,
      bottom: rect.bottom - containerRect.top + scrollOffset,
    });
  }
  return out;
}

function measureTextareaScrollMetrics(ta: HTMLTextAreaElement): TextareaScrollMetrics {
  const cs = getComputedStyle(ta);
  const fontSize = parseFloat(cs.fontSize) || 14;
  const lineHeightPx = parseFloat(cs.lineHeight) || fontSize * 1.6;
  const paddingTopPx = parseFloat(cs.paddingTop) || 0;
  const paddingBottomPx = parseFloat(cs.paddingBottom) || 0;
  const paddingLeftPx = parseFloat(cs.paddingLeft) || 0;
  const paddingRightPx = parseFloat(cs.paddingRight) || 0;
  const contentWidthPx = Math.max(1, ta.clientWidth - paddingLeftPx - paddingRightPx);
  return {
    scrollTop: ta.scrollTop,
    scrollHeight: ta.scrollHeight,
    clientHeight: ta.clientHeight,
    contentWidthPx,
    lineHeightPx,
    charWidthPx: fontSize * 0.6,
    paddingTopPx,
    paddingBottomPx,
  };
}

/**
 * PA-188 (Notes 1): Full Obsidian-style Notes vault page — file tree, extended
 * Read mode (frontmatter properties, wikilinks, embeds, #tags, create-note
 * links), and Plain edit mode with debounced `baseVersion` autosave and
 * non-destructive conflict surfacing.
 */
export function NotesVaultPage({
  vaultId,
  notePath,
  initialDate,
  initialPage,
  initialHighlightGroupId,
  initialIngest = false,
  active = true,
  breakout: breakoutProp = false,
  inkBreakout = false,
  onSelectNote,
  onOpenInFullApp,
  onOpenBreakoutInPlace,
  onOpenInkBreakoutInPlace,
  onComposeInVault,
  onOpenSession,
  onOpenPlannerChat,
  onChatRemoved,
  onRegisterCloseGuard,
  onBack,
  onApiError,
}: Props): JSX.Element {
  const breakout = breakoutProp || inkBreakout;
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const hubHostId = useHubHostId();
  const isDesktop = useIsDesktop();
  const isWidePane = useIsWidePane();
  const noteTabsEnabled = isDesktop || inkBreakout;
  const showToolbarLabels = isDesktop && isWidePane && !breakout;
  const storageScope: NoteTabsStorageScope = inkBreakout
    ? 'ink-breakout'
    : breakout
      ? 'breakout'
      : 'main';
  const breakoutLayoutScope: BreakoutLayoutStorageScope = inkBreakout ? 'ink-breakout' : 'breakout';
  // Breakout persists layout, tabs, collapsed folders, and outline dock state
  // under its own `(hostId, vaultId)` namespace independent of the main app.
  const storageHostId = breakout ? (hubHostId ?? endpoint.id) : endpoint.id;
  const hostSegment = breakoutHostSegment(endpoint, hubHostId);

  // PA-255 / PA-263 / PA-303: Breakout layout & chat state (tree width, tree collapsed, Zen, chat open/width/active) + phone tree sheet
  const [breakoutLayout, setBreakoutLayoutState] = useState<BreakoutLayoutPref>(() =>
    breakout
      ? loadBreakoutLayoutPref(storageHostId, vaultId, undefined, breakoutLayoutScope)
      : { ...DEFAULT_BREAKOUT_LAYOUT_PREF },
  );
  const breakoutLayoutRef = useRef<BreakoutLayoutPref>(breakoutLayout);
  breakoutLayoutRef.current = breakoutLayout;
  const [phoneTreeSheetOpen, setPhoneTreeSheetOpen] = useState(false);
  // PA-303: Ink Breakout slide-over Library drawer, controlled Pages panel, New Notebook modal, & Stickers/Settings modal
  const [inkLibraryOpen, setInkLibraryOpen] = useState(false);
  const [inkPagesPanelOpen, setInkPagesPanelOpen] = useState(isDesktop);
  const [inkNewNotebookMode, setInkNewNotebookMode] = useState<NewNotebookDialogMode | null>(null);
  const [inkStickersModalOpen, setInkStickersModalOpen] = useState(false);
  const [nativeDropCapture, setNativeDropCapture] = useState<NotesNativeDropPlan | null>(null);
  const [isResizingBreakoutTree, setIsResizingBreakoutTree] = useState(false);
  const isResizingBreakoutTreeRef = useRef(false);
  const [isResizingBreakoutChat, setIsResizingBreakoutChat] = useState(false);
  const isResizingBreakoutChatRef = useRef(false);
  const breakoutTreeRef = useRef<VaultFileTreeHandle | null>(null);

  const updateBreakoutLayout = useCallback(
    (updater: (prev: BreakoutLayoutPref) => BreakoutLayoutPref) => {
      setBreakoutLayoutState((prev) => {
        const next = updater(prev);
        breakoutLayoutRef.current = next;
        if (breakout) {
          saveBreakoutLayoutPref(storageHostId, vaultId, next, undefined, breakoutLayoutScope);
        }
        return next;
      });
    },
    [breakout, breakoutLayoutScope, storageHostId, vaultId],
  );

  useEffect(() => {
    if (!breakout) return;
    const loaded = loadBreakoutLayoutPref(storageHostId, vaultId, undefined, breakoutLayoutScope);
    breakoutLayoutRef.current = loaded;
    setBreakoutLayoutState(loaded);
    setPhoneTreeSheetOpen(false);
    setInkLibraryOpen(false);
  }, [breakout, breakoutLayoutScope, storageHostId, vaultId]);

  // PA-191 / PA-201 / PA-263: per-vault AI chat state (main app uses `chat-panel-pref`;
  // breakout persists open/closed, width, and active chat inside `breakoutLayout`).
  const [chatPanelOpen, setChatPanelOpenState] = useState<boolean>(() =>
    breakout ? false : loadVaultChatPanelOpen(endpoint.id, vaultId),
  );
  const [chatLaunchRequest, setChatLaunchRequest] = useState<{
    kind: 'coding' | 'pocket';
    seq: number;
    cwd?: string;
  } | null>(null);
  const chatLaunchSeqRef = useRef(0);
  const [vaultChatDot, setVaultChatDot] = useState<ChatDotState | null>(null);
  const [noteSelection, setNoteSelection] = useState<NoteSelectionContext | null>(null);
  const [noteSelectionAnchor, setNoteSelectionAnchor] = useState<NoteSelectionAnchor | null>(null);
  const [notebookPageContext, setNotebookPageContext] = useState<NotebookPagePromptContext | null>(null);
  const [statusBarLeftSlot, setStatusBarLeftSlot] = useState<HTMLDivElement | null>(null);
  const [textStickerTrayOpen, setTextStickerTrayOpen] = useState(false);
  const [dailyPlannerLinks, setDailyPlannerLinks] = useState<NotebookDailyCrossLinksResponse | null>(null);
  const [pendingNotebookJump, setPendingNotebookJump] = useState<{
    notebookPath: string;
    page?: number;
    date?: string;
    highlightGroupId?: string;
    seq: number;
  } | null>(null);
  const notebookJumpSeqRef = useRef(0);
  const deepLinkResolvedRef = useRef<string | null>(null);
  const [noteChipDismissed, setNoteChipDismissed] = useState(false);
  const [selectionChipDismissed, setSelectionChipDismissed] = useState(false);
  const [diffTarget, setDiffTarget] = useState<ChangedFileDiffTarget | null>(null);
  const [togglingAutoApprove, setTogglingAutoApprove] = useState(false);

  const isChatPanelVisible = breakout
    ? isBreakoutChatVisible(breakoutLayout, isDesktop || inkBreakout)
    : chatPanelOpen;

  const setChatPanelOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      if (breakout) {
        updateBreakoutLayout((prev) => {
          const desktopNow = isDesktopRef.current;
          const zenScopeDesktop = desktopNow || inkBreakout;
          const prevVisible = isBreakoutChatVisible(prev, zenScopeDesktop);
          const resolved = typeof next === 'function' ? next(prevVisible) : next;
          if (resolved && !desktopNow) {
            setPhoneTreeSheetOpen(false);
          }
          return setBreakoutChatOpen(prev, resolved, zenScopeDesktop);
        });
        return;
      }
      setChatPanelOpenState((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        saveVaultChatPanelOpen(endpoint.id, vaultId, resolved);
        return resolved;
      });
    },
    [breakout, endpoint.id, inkBreakout, vaultId, updateBreakoutLayout],
  );

  const handleToggleChatPanel = useCallback(() => {
    if (breakout) {
      updateBreakoutLayout((prev) => {
        const desktopNow = isDesktopRef.current;
        const next = toggleBreakoutChat(prev, desktopNow || inkBreakout);
        if (next.chatOpen && !desktopNow) {
          setPhoneTreeSheetOpen(false);
        }
        return next;
      });
      return;
    }
    setChatPanelOpen((v) => !v);
  }, [breakout, inkBreakout, updateBreakoutLayout, setChatPanelOpen]);

  const breakoutActiveChatStore = useMemo(() => {
    if (!breakout) return undefined;
    return {
      load: (): VaultActiveChatRef | null => breakoutLayoutRef.current.activeChat,
      save: (next: VaultActiveChatRef | null): void => {
        updateBreakoutLayout((prev) => ({ ...prev, activeChat: next }));
      },
    };
  }, [breakout, storageHostId, vaultId, updateBreakoutLayout]);

  useEffect(() => {
    setChatPanelOpenState(breakout ? false : loadVaultChatPanelOpen(endpoint.id, vaultId));
    setVaultChatDot(null);
    setDiffTarget(null);
  }, [breakout, endpoint.id, vaultId]);

  const openChatPanelForNew = useCallback(
    (kind: 'coding' | 'pocket', cwd?: string) => {
      const seq = ++chatLaunchSeqRef.current;
      setChatLaunchRequest({ kind, seq, ...(cwd ? { cwd } : {}) });
      setChatPanelOpen(true);
    },
    [setChatPanelOpen],
  );

  const [vault, setVault] = useState<NoteVaultInfo | null>(null);
  const [entries, setEntries] = useState<DocFileEntry[]>([]);
  const [treeTruncated, setTreeTruncated] = useState(false);
  const [treeTruncationReason, setTreeTruncationReason] = useState<DocWorkspaceTruncationReason | null>(null);
  const [treeMaxEntries, setTreeMaxEntries] = useState<number | null>(null);
  const [trashEntries, setTrashEntries] = useState<DocTrashEntry[]>([]);
  const [trashOpen, setTrashOpen] = useState(false);
  const [loadingTree, setLoadingTree] = useState(true);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<{
    title: string;
    body: string;
    run: () => void | Promise<void>;
  } | null>(null);

  // Active file state
  const [doc, setDoc] = useState<NoteDocumentResponse | null>(null);
  const [attachmentPreview, setAttachmentPreview] = useState<DocFilePreviewResponse | null>(null);
  const [loadingNote, setLoadingNote] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [mode, setMode] = useState<NoteViewMode>('read');
  const [customViewBypass, setCustomViewBypass] = useState(false);
  const [virtualRefreshNonce, setVirtualRefreshNonce] = useState(0);
  const [vaultConfig, setVaultConfig] = useState<VaultConfigResponse | null>(null);
  const [propertiesOpen, setPropertiesOpen] = useState(true);

  // Editor & optimistic concurrency state
  const [draft, setDraft] = useState('');
  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<NoteConflictState | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [compareDiskContent, setCompareDiskContent] = useState<string | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [deletedNotice, setDeletedNotice] = useState<{ actorLabel: string; changedAt: number } | null>(null);
  const [watcherStatus, setWatcherStatus] = useState<VaultWatcherStatus | null>(null);
  const [rescanning, setRescanning] = useState(false);
  const [syncStatus, setSyncStatus] = useState<VaultSyncStatus | null>(null);
  const [syncingNow, setSyncingNow] = useState(false);
  const [syncPopoverOpen, setSyncPopoverOpen] = useState(false);
  const [conflictDialogOpen, setConflictDialogOpen] = useState(false);
  const [worktrees, setWorktrees] = useState<VaultWorktreeInfo[]>([]);
  const [createWorktreeOpen, setCreateWorktreeOpen] = useState(false);
  const [mergeBranch, setMergeBranch] = useState<string | null>(null);
  const [confirmDiscardBranch, setConfirmDiscardBranch] = useState<string | null>(null);
  const [syncActionError, setSyncActionError] = useState<string | null>(null);
  const [pendingHeading, setPendingHeading] = useState<{ path: string; heading: string } | null>(null);
  const [noteTabsState, setNoteTabsState] = useState<NoteTabsState>(() =>
    initNoteTabsForVault(storageHostId, vaultId, notePath, noteTabsEnabled, storageScope),
  );
  const [phoneNavHistory, setPhoneNavHistory] = useState<NoteNavHistory>(() =>
    notePath ? singleEntryNoteHistory(notePath) : emptyNoteNavHistory(),
  );
  const [embeddedNotes, setEmbeddedNotes] = useState<Map<string, string>>(() => new Map());
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const [iconPickerTarget, setIconPickerTarget] = useState<VaultIconPickerTarget | null>(null);
  const { iconsData, refresh: refreshIcons } = useVaultIcons(api, endpoint.id, vaultId);

  // PA-193 (Notes 6): Link index — Backlinks panel, Tags view, Quick Switcher, and link-updating rename Undo
  const [sidebarTab, setSidebarTab] = useState<'files' | 'search' | 'tags'>('files');
  const [vaultTags, setVaultTags] = useState<VaultTagItem[]>([]);
  const [loadingTags, setLoadingTags] = useState(false);
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [tagMatchingPaths, setTagMatchingPaths] = useState<Set<string> | null>(null);
  const [indexNotes, setIndexNotes] = useState<VaultIndexNoteItem[]>([]);
  const [loadingIndexNotes, setLoadingIndexNotes] = useState(false);
  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);
  const [recentNotePaths, setRecentNotePaths] = useState<string[]>([]);
  const [backlinks, setBacklinks] = useState<NoteBacklinksResponse | null>(null);
  const [loadingBacklinks, setLoadingBacklinks] = useState(false);
  const [backlinksError, setBacklinksError] = useState<string | null>(null);
  const [backlinksOpen, setBacklinksOpen] = useState(false);
  const [annotationsOpen, setAnnotationsOpen] = useState(false);
  const [studyOpen, setStudyOpen] = useState(false);
  const [learningNoteContext, setLearningNoteContext] = useState<LearningNoteContext | null>(null);
  const [loadingLearningContext, setLoadingLearningContext] = useState(false);
  const refreshAnnotationsRef = useRef<(opts?: RefreshAnnotationsOptions) => Promise<unknown>>(
    () => Promise.resolve(null),
  );

  // PA-204 (Notes v2): Outline panel state (per-vault persisted open/floating/docked/position) + right-side dock tab
  const [outlinePref, setOutlinePrefState] = useState<OutlinePanelPref>(() =>
    loadOutlinePanelPref(storageHostId, vaultId, undefined, storageScope),
  );
  // PA-256: Global per-host Outline heading-level selector preference (`1..6` or `'all'`).
  const [outlineLevelPref, setOutlineLevelPrefState] = useState<OutlineLevelPref>(() =>
    loadOutlineLevelPref(endpoint.id),
  );
  const [rightDockTab, setRightDockTab] = useState<NotesRightDockTab>('outline');
  const [outlineState, setOutlineState] = useState<{ path: string; headings: OutlineHeading[] }>({
    path: '',
    headings: [],
  });
  const outlineHeadings = outlineState.headings;
  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null);
  const outlineHeadingsRef = useRef<OutlineHeading[]>([]);
  outlineHeadingsRef.current = outlineHeadings;
  const lastOutlineDocPathRef = useRef<string | null>(null);
  const outlineClickLockUntilRef = useRef<number>(0);

  // In-note toolbar heading depth (`1` = L1 only, `2` = L1+L2 default, `3` = L1+L2+L3), persisted
  // globally in localStorage and synced across mounted vault tabs & breakout windows.
  const [toolbarHeadingDepth, setToolbarHeadingDepth] = useState<ToolbarHeadingDepth>(() =>
    loadToolbarHeadingDepth(),
  );
  useEffect(() => subscribeToolbarHeadingDepth(setToolbarHeadingDepth), []);
  const handleChangeToolbarHeadingDepth = useCallback((next: ToolbarHeadingDepth) => {
    setToolbarHeadingDepth(next);
    saveToolbarHeadingDepth(next);
  }, []);

  // In-note toolbar search state (highlight + step next/prev across Read, Live, Source, and Phone edit)
  const [noteFindQuery, setNoteFindQuery] = useState('');
  const [noteFindMatchCount, setNoteFindMatchCount] = useState(0);
  const [noteFindActiveIndex, setNoteFindActiveIndex] = useState(-1);
  const noteFindActiveIndexRef = useRef(-1);
  noteFindActiveIndexRef.current = noteFindActiveIndex;
  const noteFindMatchCountRef = useRef(0);
  noteFindMatchCountRef.current = noteFindMatchCount;
  const noteFindQueryRef = useRef('');
  noteFindQueryRef.current = noteFindQuery;
  const noteFindInputRef = useRef<HTMLInputElement | null>(null);
  const lastFindQueryRef = useRef('');
  const showNoteToolbarRef = useRef(false);
  const canReplaceNoteRef = useRef(false);
  const [noteReplaceOpen, setNoteReplaceOpen] = useState(false);
  const noteReplaceOpenRef = useRef(false);
  noteReplaceOpenRef.current = noteReplaceOpen;
  const [noteReplaceText, setNoteReplaceText] = useState('');
  const noteReplaceTextRef = useRef('');
  noteReplaceTextRef.current = noteReplaceText;
  const [noteReplaceStatus, setNoteReplaceStatus] = useState<string | null>(null);
  const noteReplaceStatusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noteReplaceInputRef = useRef<HTMLInputElement | null>(null);
  const openNoteReplaceRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    return () => {
      if (noteReplaceStatusTimerRef.current !== null) {
        clearTimeout(noteReplaceStatusTimerRef.current);
      }
    };
  }, []);

  const focusNoteFindInput = useCallback(() => {
    const input = noteFindInputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  const updateOutlinePref = useCallback(
    (updater: (prev: OutlinePanelPref) => OutlinePanelPref) => {
      setOutlinePrefState((prev) => {
        const next = updater(prev);
        saveOutlinePanelPref(storageHostId, vaultId, next, storageScope);
        return next;
      });
    },
    [storageHostId, vaultId, storageScope],
  );

  const handleChangeOutlineLevelPref = useCallback(
    (level: OutlineLevelPref) => {
      setOutlineLevelPrefState(level);
      saveOutlineLevelPref(endpoint.id, level);
    },
    [endpoint.id],
  );

  useEffect(() => {
    setOutlinePrefState(loadOutlinePanelPref(storageHostId, vaultId, undefined, storageScope));
  }, [storageHostId, vaultId, storageScope]);

  useEffect(() => {
    setOutlineLevelPrefState(loadOutlineLevelPref(endpoint.id));
  }, [endpoint.id]);

  // Split-view layout preference (per host, vault, and main/breakout scope).
  const [splitPref, setSplitPrefState] = useState<SplitViewPref>(() =>
    loadSplitViewPref(storageHostId, vaultId, storageScope),
  );
  const splitPrefRef = useRef<SplitViewPref>(splitPref);
  splitPrefRef.current = splitPref;

  const updateSplitPref = useCallback(
    (updater: (prev: SplitViewPref) => SplitViewPref, persist = true) => {
      setSplitPrefState((prev) => {
        const next = updater(prev);
        splitPrefRef.current = next;
        if (persist) {
          saveSplitViewPref(storageHostId, vaultId, next, storageScope);
        }
        return next;
      });
    },
    [storageHostId, vaultId, storageScope],
  );

  useEffect(() => {
    const loaded = loadSplitViewPref(storageHostId, vaultId, storageScope);
    splitPrefRef.current = loaded;
    setSplitPrefState(loaded);
  }, [storageHostId, vaultId, storageScope]);

  const contentPaneRef = useRef<HTMLElement | null>(null);
  const [contentPaneWidth, setContentPaneWidth] = useState<number | null>(null);
  useEffect(() => {
    const el = contentPaneRef.current;
    if (!el || !isDesktop) {
      setContentPaneWidth(null);
      return;
    }
    const measure = (): void => {
      const w = el.getBoundingClientRect().width;
      setContentPaneWidth(w > 0 ? Math.round(w) : null);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isDesktop, breakout, notePath]);

  const isNarrowSplitFallback =
    contentPaneWidth !== null && contentPaneWidth > 0 && contentPaneWidth < SPLIT_VIEW_MIN_CONTAINER_WIDTH;
  const isSplitActive = isDesktop && splitPref.open && !isNarrowSplitFallback;
  const hasReadPane = isSplitActive || mode === 'read';
  const hasEditorPane = isSplitActive || mode !== 'read';
  const effectiveEditorMode: SplitEditorMode = isSplitActive
    ? splitPref.editorMode
    : mode === 'source'
      ? 'source'
      : 'live';
  const annotationMode: NoteViewMode = isSplitActive ? splitPref.editorMode : mode;
  const isSplitActiveRef = useRef<boolean>(isSplitActive);
  isSplitActiveRef.current = isSplitActive;
  const hasReadPaneRef = useRef<boolean>(hasReadPane);
  hasReadPaneRef.current = hasReadPane;
  const hasEditorPaneRef = useRef<boolean>(hasEditorPane);
  hasEditorPaneRef.current = hasEditorPane;
  /** Guards against bidirectional scroll-sync feedback loops between editor and preview. */
  const scrollSyncLockRef = useRef<{ source: 'editor' | 'preview'; until: number } | null>(null);
  const [lastRenameUndo, setLastRenameUndo] = useState<{
    changeId: string;
    fromPath: string;
    toPath: string;
    isDir: boolean;
    affectedCount: number;
    linkCount: number;
    partiallyApplied?: boolean;
    partialDetail?: string;
    skippedConflicts?: Array<{ relPath: string; reason: string }>;
  } | null>(null);
  const [undoingRename, setUndoingRename] = useState(false);
  const [confirmForceUndoOpen, setConfirmForceUndoOpen] = useState(false);

  // Refs for serialized debounced autosave (prevents self-conflicts when typing fast)
  const versionRef = useRef<string | null>(null);
  const savedContentRef = useRef<string>('');
  const draftRef = useRef<string>('');
  const activePathRef = useRef<string | null>(null);
  const activeTagRef = useRef<string | null>(null);
  const inFlightSaveRef = useRef<Promise<boolean> | null>(null);
  const deferredActiveEventsRef = useRef<DeferredActiveVaultEvent[]>([]);
  const applyLiveReloadActionsRef = useRef<(actions: readonly LiveReloadAction[]) => void>(() => undefined);
  const needsResaveRef = useRef(false);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const treeRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const backlinksRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const conflictRef = useRef(false);
  const saveErrorRef = useRef<string | null>(null);
  const compareOpenRef = useRef(false);
  const modeRef = useRef<NoteViewMode>('read');
  const lastEditModeRef = useRef<'live' | 'source'>('live');
  const isDesktopRef = useRef(isDesktop);
  const noteTabsEnabledRef = useRef(noteTabsEnabled);
  const embeddedTargetsRef = useRef<string[]>([]);
  const skipNextLoadPathRef = useRef<string | null>(null);
  const lastEffectNotePathRef = useRef<string | null>(null);
  const hasMountedNoteEffectRef = useRef(false);
  const onSelectNoteRef = useRef(onSelectNote);
  onSelectNoteRef.current = onSelectNote;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const onApiErrorRef = useRef(onApiError);
  onApiErrorRef.current = onApiError;
  const notePathRef = useRef<string | undefined>(notePath);
  notePathRef.current = notePath;
  const noteTabsStateRef = useRef<NoteTabsState>(noteTabsState);
  noteTabsStateRef.current = noteTabsState;
  const entriesRef = useRef<DocFileEntry[]>(entries);
  entriesRef.current = entries;
  const handleToggleNotePinRef = useRef<(relPath: string, nextPinned: boolean) => Promise<void>>(
    async () => {},
  );
  const phoneNavHistoryRef = useRef<NoteNavHistory>(phoneNavHistory);
  phoneNavHistoryRef.current = phoneNavHistory;
  const lastTabsVaultKeyRef = useRef(`${storageScope}\0${storageHostId}\0${vaultId}`);
  /** Tracks the path of our own `onSelectNote` calls so the `notePath` effect
      does not treat internal tab/link transitions as external URL edits. */
  const internalTargetPathRef = useRef<string | null | undefined>(undefined);
  const breadcrumbsNavRef = useRef<HTMLElement | null>(null);
  const landingAppliedVaultRef = useRef<string | null>(null);
  const externalNavSeqRef = useRef(0);
  const unmountedRef = useRef(false);
  const pageHideFlushPromiseRef = useRef<Promise<unknown> | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  const [codeBlockWrap, setCodeBlockWrap] = useState<boolean>(() => loadCodeWrapPref());
  const readerScrollRef = useRef<HTMLDivElement | null>(null);
  const editorTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const cmEditorRef = useRef<CodeMirrorNoteEditorHandle | null>(null);
  // PA-318: Ref to cleanly stop & flush active note dictation before leaving a note or switching to Read mode.
  const stopNoteDictationRef = useRef<() => Promise<void>>(async () => {});

  // PA-283: Desktop Live/Source CodeMirror annotation resolution, selection bar, and batched anchor write-back.
  const [editorAnnotationResolution, setEditorAnnotationResolution] =
    useState<EditorAnnotationsResolutionSummary | null>(null);
  const [editorSelectionSnapshot, setEditorSelectionSnapshot] =
    useState<SelectionSnapshot | null>(null);
  const [translateRequest, setTranslateRequest] = useState<TranslateRequestPayload | null>(null);
  const annotationWriteBackSchedulerRef = useRef(new AnnotationWriteBackScheduler());
  const scheduleAnnotationWriteBackRef = useRef<
    (targetPath: string, savedContent: string, opts: { immediate: boolean }) => Promise<void>
  >(async () => undefined);
  // PA-285: Suppress trailing synthetic click after an Apple Pencil swipe-to-highlight.
  const pencilShouldSuppressClickRef = useRef<() => boolean>(() => false);

  // PA-256: Preserve scroll & cursor/selection position across Read ↔ Live ↔ Source switches.
  const modeRestoreSeqRef = useRef(0);
  const [pendingModeRestore, setPendingModeRestore] = useState<ModeRestoreTarget | null>(null);
  const lastEditPositionRef = useRef<SavedEditPosition | null>(null);
  const lastAppliedReadScrollTopRef = useRef<number | null>(null);
  const appliedNonCmRestoreSeqRef = useRef<number | null>(null);

  draftRef.current = draft;
  activeTagRef.current = activeTag;
  conflictRef.current = conflict !== null;
  compareOpenRef.current = compareOpen;
  modeRef.current = mode;
  isDesktopRef.current = isDesktop;
  noteTabsEnabledRef.current = noteTabsEnabled;

  const activeNoteTab = useMemo(
    () => (noteTabsEnabled ? getActiveNoteTab(noteTabsState) : null),
    [noteTabsEnabled, noteTabsState],
  );
  const activeTrail = noteTabsEnabled
    ? (activeNoteTab?.history ?? emptyNoteNavHistory())
    : phoneNavHistory;
  const activeTrailRef = useRef<NoteNavHistory>(activeTrail);
  activeTrailRef.current = activeTrail;

  const applyNoteTabsAction = useCallback(
    (action: NoteTabsAction): NoteTabsState => {
      if (!noteTabsEnabledRef.current) return noteTabsStateRef.current;
      const next = noteTabsReducer(noteTabsStateRef.current, action);
      if (next !== noteTabsStateRef.current) {
        noteTabsStateRef.current = next;
        setNoteTabsState(next);
        saveNoteTabsState(storageHostId, vaultId, next, undefined, storageScope);
      }
      return next;
    },
    [storageHostId, vaultId, storageScope],
  );

  // A note tab's pin mirrors its note's own pin (`entry.pinned`, server-side),
  // so a pin made on another device, in the tree, or from the topbar shows in
  // the strip. Only real notes in the loaded tree are reconciled.
  useEffect(() => {
    if (!noteTabsEnabled || entries.length === 0) return;
    const pins = new Map<string, boolean>();
    for (const entry of entries) {
      if (!entry.isDir) pins.set(entry.path, Boolean(entry.pinned));
    }
    applyNoteTabsAction({ type: 'syncNotePins', pins });
  }, [noteTabsEnabled, entries, noteTabsState, applyNoteTabsAction]);

  const updatePhoneNavHistory = useCallback((updater: (prev: NoteNavHistory) => NoteNavHistory) => {
    setPhoneNavHistory((prev) => {
      const next = updater(prev);
      phoneNavHistoryRef.current = next;
      return next;
    });
  }, []);

  const navigateInternalPath = useCallback((targetPath: string | null) => {
    internalTargetPathRef.current = targetPath;
    onSelectNoteRef.current(targetPath ?? undefined);
  }, []);

  const lastDesktopForTabsRef = useRef(noteTabsEnabled);
  useEffect(() => {
    const key = `${storageScope}\0${storageHostId}\0${vaultId}`;
    const vaultChanged = lastTabsVaultKeyRef.current !== key;
    const enteredTabs = noteTabsEnabled && !lastDesktopForTabsRef.current;
    lastDesktopForTabsRef.current = noteTabsEnabled;
    if (!vaultChanged && !enteredTabs) return;
    if (vaultChanged) {
      lastTabsVaultKeyRef.current = key;
      internalTargetPathRef.current = undefined;
      const resetPhone = notePathRef.current
        ? singleEntryNoteHistory(notePathRef.current)
        : emptyNoteNavHistory();
      phoneNavHistoryRef.current = resetPhone;
      setPhoneNavHistory(resetPhone);
    }
    const restored = initNoteTabsForVault(
      storageHostId,
      vaultId,
      notePathRef.current,
      noteTabsEnabled,
      storageScope,
    );
    noteTabsStateRef.current = restored;
    setNoteTabsState(restored);
  }, [storageHostId, vaultId, noteTabsEnabled, storageScope]);

  // If the vault opened without a `notePath` on desktop (or Ink Breakout) but persisted tabs exist
  // for this (host, vault), restore the active persisted tab into the URL once.
  const restoredVaultKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const key = `${storageScope}\0${storageHostId}\0${vaultId}`;
    if (restoredVaultKeyRef.current === key) return;
    restoredVaultKeyRef.current = key;
    if (!noteTabsEnabled || notePath) return;
    const active = getActiveNoteTab(noteTabsStateRef.current);
    if (active?.path) {
      navigateInternalPath(active.path);
    }
  }, [storageHostId, vaultId, noteTabsEnabled, notePath, storageScope, navigateInternalPath]);

  useEffect(() => {
    const navEl = breadcrumbsNavRef.current;
    if (!navEl) return;
    navEl.scrollLeft = navEl.scrollWidth;
  }, [activeTrail.index, activeTrail.entries.length, notePath]);

  const loadWorktrees = useCallback(async () => {
    try {
      const res = await api.listVaultWorktrees(vaultId);
      setWorktrees(res.worktrees);
    } catch {
      // Non-fatal if vault is not a git repo.
    }
  }, [api, vaultId]);

  const loadVaultConfig = useCallback(async () => {
    try {
      const cfg = await api.getVaultConfig(vaultId);
      setVaultConfig(cfg);
    } catch {
      // Non-fatal; vault config banner stays hidden if endpoint unavailable.
    }
    void refreshIcons();
  }, [api, vaultId, refreshIcons]);

  const loadTree = useCallback(async (): Promise<DocFileEntry[] | null> => {
    try {
      const [treeRes, trashRes] = await Promise.all([
        api.getVaultTree(vaultId),
        api.listDocWorkspaceTrash(vaultId).catch(() => ({ entries: [] })),
      ]);
      setVault(treeRes.vault);
      if (treeRes.vault.watcherStatus) {
        setWatcherStatus(treeRes.vault.watcherStatus);
      }
      if (treeRes.vault.syncStatus) {
        setSyncStatus(treeRes.vault.syncStatus);
      }
      setEntries(treeRes.entries);
      setTreeTruncated(Boolean(treeRes.truncated));
      setTreeTruncationReason(treeRes.truncationReason ?? null);
      setTreeMaxEntries(treeRes.maxEntries ?? null);
      setTrashEntries(trashRes.entries);
      setTreeError(null);
      return treeRes.entries;
    } catch (err) {
      onApiErrorRef.current(err);
      if (err instanceof ApiError && err.status === 404) {
        onBackRef.current();
        return null;
      }
      setTreeError(err instanceof ApiError ? err.message : 'Could not load vault.');
      return null;
    } finally {
      setLoadingTree(false);
    }
  }, [api, vaultId]);

  useEffect(() => {
    void api
      .getVaultSyncStatus(vaultId)
      .then((s) => setSyncStatus(s))
      .catch(() => undefined);
    void loadWorktrees();
    void loadVaultConfig();
  }, [api, vaultId, loadWorktrees, loadVaultConfig]);

  // PA-211: Auto-open the first pinned dashboard when `dashboards.landingPage`
  // is enabled and the vault was opened without an explicit note path. Runs at
  // most once per vault visit so phone users can still navigate back to the file tree.
  useEffect(() => {
    if (notePath || (isDesktop && noteTabsStateRef.current.tabs.length > 0)) {
      landingAppliedVaultRef.current = vaultId;
      return;
    }
    if (!vaultConfig || landingAppliedVaultRef.current === vaultId) return;
    const { pinned, landingPage } = normalizeVaultDashboardsConfig(vaultConfig.config.dashboards);
    landingAppliedVaultRef.current = vaultId;
    if (landingPage && pinned.length > 0 && pinned[0]?.path) {
      if (isDesktop) {
        applyNoteTabsAction({ type: 'openPermanent', path: pinned[0].path });
      } else {
        updatePhoneNavHistory(() => singleEntryNoteHistory(pinned[0]!.path));
      }
      navigateInternalPath(pinned[0].path);
    }
  }, [vaultId, notePath, vaultConfig, isDesktop, applyNoteTabsAction, updatePhoneNavHistory, navigateInternalPath]);

  const loadLinkIndexData = useCallback(async () => {
    setLoadingTags(true);
    setLoadingIndexNotes(true);
    try {
      const currentTag = activeTagRef.current;
      const [tagsRes, indexRes] = await Promise.all([
        api.getVaultTags(vaultId, currentTag ?? undefined),
        api.listVaultIndexNotes(vaultId),
      ]);
      setVaultTags(tagsRes.tags);
      if (currentTag && tagsRes.matchingPaths) {
        setTagMatchingPaths(new Set(tagsRes.matchingPaths));
      }
      setIndexNotes(indexRes.notes);
    } catch {
      // Non-fatal: tree and note editing stay functional if index refresh fails transiently.
    } finally {
      setLoadingTags(false);
      setLoadingIndexNotes(false);
    }
  }, [api, vaultId]);

  const loadBacklinks = useCallback(
    async (targetPath: string | null) => {
      if (!targetPath || defaultNoteViewRegistry.matchVirtualView(targetPath)) {
        setBacklinks(null);
        setBacklinksError(null);
        setLoadingBacklinks(false);
        return;
      }
      setLoadingBacklinks(true);
      setBacklinksError(null);
      try {
        const res = await api.getVaultBacklinks(vaultId, targetPath, { includeUnlinked: true, limit: 100 });
        if (activePathRef.current === targetPath) {
          setBacklinks(res);
        }
      } catch (err) {
        if (activePathRef.current === targetPath) {
          setBacklinks(null);
          setBacklinksError(err instanceof ApiError ? err.message : 'Could not load backlinks.');
        }
      } finally {
        if (activePathRef.current === targetPath) {
          setLoadingBacklinks(false);
        }
      }
    },
    [api, vaultId],
  );

  const scheduleBacklinksRefresh = useCallback(() => {
    if (backlinksRefreshTimerRef.current) {
      clearTimeout(backlinksRefreshTimerRef.current);
    }
    backlinksRefreshTimerRef.current = setTimeout(() => {
      backlinksRefreshTimerRef.current = null;
      void loadBacklinks(activePathRef.current);
    }, TREE_REFRESH_DEBOUNCE_MS);
  }, [loadBacklinks]);

  const scheduleTreeRefresh = useCallback(() => {
    if (treeRefreshTimerRef.current) {
      clearTimeout(treeRefreshTimerRef.current);
    }
    treeRefreshTimerRef.current = setTimeout(() => {
      treeRefreshTimerRef.current = null;
      void loadTree();
      void loadLinkIndexData();
    }, TREE_REFRESH_DEBOUNCE_MS);
  }, [loadTree, loadLinkIndexData]);

  useEffect(() => {
    setLoadingTree(true);
    setActiveTag(null);
    setTagMatchingPaths(null);
    setLastRenameUndo(null);
    setRecentNotePaths([]);
    void loadTree();
    void loadLinkIndexData();
  }, [loadTree, loadLinkIndexData]);

  useEffect(
    () => () => {
      if (treeRefreshTimerRef.current) {
        clearTimeout(treeRefreshTimerRef.current);
        treeRefreshTimerRef.current = null;
      }
      if (backlinksRefreshTimerRef.current) {
        clearTimeout(backlinksRefreshTimerRef.current);
        backlinksRefreshTimerRef.current = null;
      }
    },
    [],
  );

  const cancelDebounce = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  /**
   * Executes one serialized save against `PUT /api/notes/vaults/:id/note` using
   * `baseVersionOverride ?? versionRef.current`. Returns true if disk matches
   * the draft (or unchanged), false on conflict or error.
   */
  const runSave = useCallback(
    async (baseVersionOverride?: string): Promise<boolean> => {
      const targetPath = activePathRef.current;
      const baseVersion = baseVersionOverride ?? versionRef.current;
      if (!targetPath || !baseVersion) return true;
      if (!baseVersionOverride && conflictRef.current) return false;

      if (inFlightSaveRef.current) {
        needsResaveRef.current = true;
        return inFlightSaveRef.current;
      }

      const contentToSave = draftRef.current;
      if (!baseVersionOverride && contentToSave === savedContentRef.current) {
        setSaveState('saved');
        return true;
      }

      setSaveState('saving');
      setSaveError(null);
      saveErrorRef.current = null;

      const promise = (async (): Promise<boolean> => {
        let saveSucceeded = false;
        let conflictVersion: string | null = null;
        try {
          const res = await api.saveNote(vaultId, {
            path: targetPath,
            content: contentToSave,
            baseVersion,
          });
          saveSucceeded = true;
          // While still mounted, clear any stale recovery stash unconditionally
          // (the in-memory editor is authoritative); if already unmounted, clear
          // only when matching `contentToSave` and chain one final save for any
          // trailing edits typed mid-save before unmount.
          void reconcileSettledSaveAfterUnmount({
            vaultId,
            path: targetPath,
            savedContent: contentToSave,
            savedVersion: res.version,
            latestDraft: draftRef.current,
            unmounted: unmountedRef.current,
            saveFollowUp: (payload) => api.saveNote(vaultId, payload),
            onApiError,
          });
          // Only update state if we're still on the same note and still mounted.
          if (!unmountedRef.current && activePathRef.current === targetPath) {
            versionRef.current = res.version;
            savedContentRef.current = contentToSave;
            conflictRef.current = false;
            saveErrorRef.current = null;
            setConflict(null);
            setCompareOpen(false);
            setCompareDiskContent(null);
            setDeletedNotice(null);
            setDoc((prev) =>
              prev && prev.path === targetPath
                ? { ...prev, content: contentToSave, version: res.version, size: res.size, mtimeMs: res.mtimeMs }
                : prev,
            );
            if (draftRef.current === contentToSave) {
              setSaveState('saved');
            } else {
              setSaveState('dirty');
            }
            // PA-283: After saving, batch-refresh any shifted/edited annotation anchors in one sidecar write.
            await scheduleAnnotationWriteBackRef.current(targetPath, contentToSave, {
              immediate: draftRef.current === contentToSave,
            });
          }
          void loadLinkIndexData();
          scheduleBacklinksRefresh();
        } catch (err) {
          onApiError(err);
          if (activePathRef.current === targetPath) {
            if (err instanceof ApiError && err.status === 409 && err.code === 'version_conflict') {
              conflictVersion = err.conflict?.currentVersion ?? null;
              conflictRef.current = true;
              setConflict({
                kind: 'modified',
                message: err.message,
                ...(err.conflict ? { detail: err.conflict } : {}),
              });
              setSaveState('conflict');
            } else {
              const msg = err instanceof ApiError ? err.message : 'Could not save note.';
              saveErrorRef.current = msg;
              setSaveError(msg);
              setSaveState('error');
            }
          }
        } finally {
          inFlightSaveRef.current = null;
        }

        if (activePathRef.current === targetPath) {
          const deferred = deferredActiveEventsRef.current.splice(0);
          if (deferred.length > 0) {
            const replayActions = reconcileDeferredEventsAfterSave(deferred, {
              activePath: targetPath,
              settledVersion: versionRef.current,
              savedFromVersion: saveSucceeded ? baseVersion : null,
              conflictVersion,
              isDirty: draftRef.current !== savedContentRef.current || conflictRef.current,
              embeddedPaths: embeddedTargetsRef.current,
            });
            if (replayActions.length > 0) {
              applyLiveReloadActionsRef.current(replayActions);
            }
          }
        }

        if (conflictRef.current) {
          needsResaveRef.current = false;
        } else if (needsResaveRef.current && activePathRef.current === targetPath) {
          needsResaveRef.current = false;
          if (draftRef.current !== savedContentRef.current) {
            return runSave();
          }
        }

        return saveSucceeded && !conflictRef.current;
      })();

      inFlightSaveRef.current = promise;
      return promise;
    },
    [api, vaultId, onApiError],
  );

  // Load selected note or attachment whenever `notePath` changes
  const loadActiveFile = useCallback(
    async (targetPath: string, initialMode?: NoteViewMode) => {
      cancelDebounce();
      deferredActiveEventsRef.current = [];
      conflictRef.current = false;
      setLoadingNote(true);
      setNoteError(null);
      setSaveError(null);
      setConflict(null);
      setCompareOpen(false);
      setCompareDiskContent(null);
      setDeletedNotice(null);
      setCustomViewBypass(false);
      lastEditPositionRef.current = null;
      lastAppliedReadScrollTopRef.current = null;
      setPendingModeRestore(null);
      setPendingHeading((prev) => (prev && prev.path === targetPath ? prev : null));
      activePathRef.current = targetPath;

      if (defaultNoteViewRegistry.matchVirtualView(targetPath)) {
        setDoc(null);
        setAttachmentPreview(null);
        versionRef.current = null;
        savedContentRef.current = '';
        draftRef.current = '';
        setDraft('');
        setSaveState('saved');
        setLoadingNote(false);
        return;
      }

      if (isEditableNotePath(targetPath)) {
        setAttachmentPreview(null);
        try {
          const loaded = await api.readNote(vaultId, targetPath);
          if (activePathRef.current !== targetPath) return;
          setDoc(loaded);
          savedContentRef.current = loaded.content;
          versionRef.current = loaded.version;
          const stashed = readStashedDraft(vaultId, targetPath);
          if (stashed) {
            if (stashed.content === loaded.content) {
              // The server already has the exact bytes (e.g. an in-flight save succeeded after unmount).
              clearStashedDraft(vaultId, targetPath);
              setDraft(loaded.content);
              draftRef.current = loaded.content;
              setSaveState('saved');
              if (initialMode) setMode(initialMode);
            } else {
              // Restore the preserved draft so an interrupted conflict, in-flight save, or
              // failed unmount save is never silently lost.
              setDraft(stashed.content);
              draftRef.current = stashed.content;
              conflictRef.current = true;
              setCompareDiskContent(loaded.content);
              setConflict({
                kind: 'modified',
                message:
                  'Recovered unsaved local draft from a previous tab or interrupted save. Keep editing, Compare, Save mine, or Reload disk version.',
                detail: {
                  currentVersion: loaded.version,
                  actor: loaded.lastActor ?? 'external',
                  actorLabel: loaded.lastActor ?? 'external',
                  changedAt: loaded.lastUpdatedAt ?? loaded.mtimeMs,
                },
              });
              setSaveState('conflict');
              setMode(isDesktopRef.current ? 'live' : 'source');
            }
          } else {
            setDraft(loaded.content);
            draftRef.current = loaded.content;
            setSaveState('saved');
            if (initialMode) setMode(initialMode);
          }
        } catch (err) {
          onApiError(err);
          if (activePathRef.current === targetPath) {
            setDoc(null);
            setNoteError(err instanceof ApiError ? err.message : 'Could not load note.');
          }
        } finally {
          if (activePathRef.current === targetPath) setLoadingNote(false);
        }
      } else {
        setDoc(null);
        versionRef.current = null;
        setMode('read');
        if (isImagePath(targetPath)) {
          setAttachmentPreview(null);
          setLoadingNote(false);
        } else {
          try {
            const preview = await api.previewDocWorkspaceFile(vaultId, targetPath);
            if (activePathRef.current === targetPath) setAttachmentPreview(preview);
          } catch (err) {
            onApiError(err);
            if (activePathRef.current === targetPath) {
              setNoteError(err instanceof ApiError ? err.message : 'Could not preview file.');
            }
          } finally {
            if (activePathRef.current === targetPath) setLoadingNote(false);
          }
        }
      }
    },
    [api, vaultId, cancelDebounce, onApiError],
  );

  /**
   * PA-189 (Notes 2): Silently reloads the active markdown note in place while
   * keeping scroll position (Read & Edit modes) and cursor/selection (Edit mode).
   * When `force` is false, re-verifies after the network fetch that the user did
   * not start typing mid-fetch; if they did, escalates to the conflict banner
   * instead of overwriting their unsaved draft.
   */
  const reloadActiveNoteInPlace = useCallback(
    async (targetPath: string, force = false): Promise<void> => {
      if (!isEditableNotePath(targetPath)) {
        if (!isImagePath(targetPath)) {
          try {
            const preview = await api.previewDocWorkspaceFile(vaultId, targetPath);
            if (activePathRef.current === targetPath) setAttachmentPreview(preview);
          } catch {
            // Leave existing preview intact on transient failure.
          }
        }
        return;
      }

      const prevText = draftRef.current;
      const readerEl = readerScrollRef.current;
      const editorEl = editorTextareaRef.current;
      const cmHandle = cmEditorRef.current;
      const usingCm = isDesktopRef.current && hasEditorPaneRef.current && cmHandle !== null;
      const prevReaderScroll = readerEl ? readerEl.scrollTop : 0;
      const prevEditorScroll = usingCm
        ? cmHandle.getScrollTop()
        : editorEl
          ? editorEl.scrollTop
          : 0;
      const cmSel = usingCm ? cmHandle.getSelection() : null;
      const prevSelStart = cmSel ? cmSel.start : editorEl ? editorEl.selectionStart : 0;
      const prevSelEnd = cmSel ? cmSel.end : editorEl ? editorEl.selectionEnd : 0;
      const prevSelDir = editorEl ? editorEl.selectionDirection : undefined;
      const editorHadFocus = usingCm
        ? cmHandle.hasFocus()
        : editorEl !== null && document.activeElement === editorEl;

      let loaded: NoteDocumentResponse;
      try {
        loaded = await api.readNote(vaultId, targetPath);
      } catch (err) {
        onApiError(err);
        return;
      }

      if (activePathRef.current !== targetPath) return;

      // Guard against a user starting to type during the read round-trip:
      // never lose unsaved edits to a racing reload.
      if (
        !force &&
        (draftRef.current !== savedContentRef.current ||
          conflictRef.current ||
          inFlightSaveRef.current !== null)
      ) {
        if (loaded.version !== versionRef.current) {
          cancelDebounce();
          conflictRef.current = true;
          setCompareDiskContent(loaded.content);
          setConflict({
            kind: 'modified',
            message: `Modified by ${loaded.lastActor ?? 'external'} at ${formatTime(loaded.lastUpdatedAt ?? loaded.mtimeMs)}.`,
            detail: {
              currentVersion: loaded.version,
              actor: loaded.lastActor ?? 'external',
              actorLabel: loaded.lastActor ?? 'external',
              changedAt: loaded.lastUpdatedAt ?? loaded.mtimeMs,
            },
          });
          setSaveState('conflict');
        }
        return;
      }

      cancelDebounce();
      if (force) clearStashedDraft(vaultId, targetPath);
      deferredActiveEventsRef.current = [];
      conflictRef.current = false;
      saveErrorRef.current = null;
      setDoc(loaded);
      setDraft(loaded.content);
      draftRef.current = loaded.content;
      savedContentRef.current = loaded.content;
      versionRef.current = loaded.version;
      setConflict(null);
      setCompareOpen(false);
      setCompareDiskContent(null);
      setDeletedNotice(null);
      setSaveError(null);
      setNoteError(null);
      setSaveState('saved');
      // PA-191: External reload changed the note buffer; drop any earlier
      // selection so stale line numbers/text are never attached to a prompt.
      setNoteSelection(null);
      setNoteSelectionAnchor(null);

      const nextCursor = usingCm
        ? preserveCodeMirrorCursorPosition(prevText, loaded.content, prevSelStart, prevSelEnd)
        : preserveCursorPosition(prevText, loaded.content, prevSelStart, prevSelEnd);
      if (isDesktopRef.current && hasEditorPaneRef.current && cmEditorRef.current) {
        annotationWriteBackSchedulerRef.current.cancel();
        setEditorSelectionSnapshot(null);
        cmEditorRef.current.applyExternalContent(
          loaded.content,
          nextCursor,
          prevEditorScroll,
          editorHadFocus,
        );
        if (hasReadPaneRef.current) {
          requestAnimationFrame(() => {
            if (activePathRef.current !== targetPath) return;
            if (hasReadPaneRef.current && readerScrollRef.current) {
              readerScrollRef.current.scrollTop = prevReaderScroll;
            }
          });
        }
      } else {
        requestAnimationFrame(() => {
          if (activePathRef.current !== targetPath) return;
          if (hasReadPaneRef.current && readerScrollRef.current) {
            readerScrollRef.current.scrollTop = prevReaderScroll;
          } else if (hasEditorPaneRef.current && editorTextareaRef.current) {
            const ta = editorTextareaRef.current;
            ta.scrollTop = prevEditorScroll;
            ta.setSelectionRange(nextCursor.start, nextCursor.end, prevSelDir ?? 'none');
            if (editorHadFocus && document.activeElement !== ta) {
              ta.focus();
            }
          }
        });
      }
    },
    [api, vaultId, cancelDebounce, onApiError],
  );

  const fetchCompareDiskContent = useCallback(
    async (targetPath: string): Promise<void> => {
      setCompareLoading(true);
      try {
        const latest = await api.readNote(vaultId, targetPath);
        if (activePathRef.current !== targetPath) return;
        setCompareDiskContent(latest.content);
        // Keep the conflict's target baseVersion fresh if disk advanced again.
        setConflict((prev) =>
          prev && prev.kind === 'modified'
            ? {
                ...prev,
                detail: {
                  currentVersion: latest.version,
                  actor: prev.detail?.actor ?? latest.lastActor ?? 'external',
                  actorLabel: prev.detail?.actorLabel ?? latest.lastActor ?? 'external',
                  changedAt: prev.detail?.changedAt ?? latest.lastUpdatedAt ?? latest.mtimeMs,
                },
              }
            : prev,
        );
      } catch (err) {
        onApiError(err);
      } finally {
        if (activePathRef.current === targetPath) setCompareLoading(false);
      }
    },
    [api, vaultId, onApiError],
  );

  /**
   * Re-checks the open note against disk (used on SSE reconnect or `vault_resync`).
   * Never clobbers unsaved edits.
   */
  const syncActiveNoteWithDisk = useCallback(async () => {
    const targetPath = activePathRef.current;
    if (!targetPath || !isEditableNotePath(targetPath)) return;
    // Wait briefly for any in-flight `pagehide` keepalive save to commit before
    // reading disk on bfcache restore, preventing a false conflict race.
    const pendingPageHide = pageHideFlushPromiseRef.current;
    if (pendingPageHide) {
      await Promise.race([
        pendingPageHide.catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);
      if (activePathRef.current !== targetPath) return;
    }
    if (inFlightSaveRef.current) {
      deferredActiveEventsRef.current.push({
        type: 'vault_resync',
        vaultId,
        changedAt: Date.now(),
        reason: 'Re-check deferred until in-flight save settles',
      });
      return;
    }
    const isDirty = draftRef.current !== savedContentRef.current || conflictRef.current;
    try {
      const latest = await api.readNote(vaultId, targetPath);
      if (unmountedRef.current || activePathRef.current !== targetPath) return;
      const reconcile = decideDiskSyncReconcile(
        {
          draft: draftRef.current,
          savedContent: savedContentRef.current,
          version: versionRef.current,
          hasConflict: conflictRef.current,
        },
        latest,
      );
      if (reconcile.kind === 'unchanged') return;
      if (reconcile.kind === 'mark_saved_matches_disk') {
        cancelDebounce();
        clearStashedDraft(vaultId, targetPath);
        versionRef.current = latest.version;
        savedContentRef.current = latest.content;
        conflictRef.current = false;
        saveErrorRef.current = null;
        setDoc(latest);
        setConflict(null);
        setCompareOpen(false);
        setCompareDiskContent(null);
        setDeletedNotice(null);
        setSaveError(null);
        setSaveState('saved');
        return;
      }
      if (reconcile.kind === 'conflict_modified') {
        cancelDebounce();
        conflictRef.current = true;
        setCompareDiskContent(latest.content);
        setConflict({
          kind: 'modified',
          message: `Modified by ${latest.lastActor ?? 'external'} at ${formatTime(latest.lastUpdatedAt ?? latest.mtimeMs)}.`,
          detail: {
            currentVersion: latest.version,
            actor: latest.lastActor ?? 'external',
            actorLabel: latest.lastActor ?? 'external',
            changedAt: latest.lastUpdatedAt ?? latest.mtimeMs,
          },
        });
        setSaveState('conflict');
      } else {
        await reloadActiveNoteInPlace(targetPath, false);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 404 && activePathRef.current === targetPath) {
        if (isDirty) {
          cancelDebounce();
          conflictRef.current = true;
          setConflict({ kind: 'deleted', actorLabel: 'external', changedAt: Date.now() });
          setSaveState('conflict');
        } else {
          setDeletedNotice({ actorLabel: 'external', changedAt: Date.now() });
        }
      }
    }
  }, [api, vaultId, cancelDebounce, reloadActiveNoteInPlace]);

  const clearActiveFileState = useCallback(() => {
    cancelDebounce();
    deferredActiveEventsRef.current = [];
    conflictRef.current = false;
    activePathRef.current = null;
    versionRef.current = null;
    savedContentRef.current = '';
    draftRef.current = '';
    setDoc(null);
    setAttachmentPreview(null);
    setConflict(null);
    setCompareOpen(false);
    setCompareDiskContent(null);
    setDeletedNotice(null);
    setNoteError(null);
  }, [cancelDebounce]);

  const applyLiveReloadActions = useCallback(
    (actions: readonly LiveReloadAction[]) => {
      for (const action of actions) {
        switch (action.kind) {
          case 'update_watcher_status':
            setWatcherStatus(action.status);
            setVault((prev) => (prev ? { ...prev, watcherStatus: action.status } : prev));
            break;

          case 'update_sync_status':
            setSyncStatus(action.status);
            setVault((prev) => (prev ? { ...prev, syncStatus: action.status } : prev));
            break;

          case 'refresh_worktrees':
            void loadWorktrees();
            break;

          case 'refresh_config':
            void loadVaultConfig();
            setVirtualRefreshNonce((n) => n + 1);
            break;

          case 'refresh_tree':
            scheduleTreeRefresh();
            scheduleBacklinksRefresh();
            void refreshIcons();
            setVirtualRefreshNonce((n) => n + 1);
            break;

          case 'refresh_embed':
            setEmbeddedNotes((prev) => {
              if (!prev.has(action.path)) return prev;
              const next = new Map(prev);
              next.delete(action.path);
              return next;
            });
            break;

          case 'defer_until_save_settles':
            deferredActiveEventsRef.current.push(action.event);
            break;

          case 'reload_active_in_place':
            void reloadActiveNoteInPlace(action.path, false);
            break;

          case 'show_modified_conflict':
            cancelDebounce();
            conflictRef.current = true;
            setConflict({
              kind: 'modified',
              message: `Changed by ${action.detail.actorLabel} at ${formatTime(action.detail.changedAt)}.`,
              detail: action.detail,
            });
            setSaveState('conflict');
            if (compareOpenRef.current) {
              void fetchCompareDiskContent(action.path);
            }
            break;

          case 'follow_active_rename':
            activePathRef.current = action.toPath;
            skipNextLoadPathRef.current = action.toPath;
            applyNoteTabsAction({
              type: 'renamePath',
              fromPath: action.fromPath,
              toPath: action.toPath,
              isDir: false,
            });
            updatePhoneNavHistory((prev) => rewriteHistoryPaths(prev, action.fromPath, action.toPath, false));
            setDoc((prev) =>
              prev && prev.path === action.fromPath
                ? { ...prev, path: action.toPath, name: action.toPath.split('/').pop() ?? prev.name }
                : prev,
            );
            navigateInternalPath(action.toPath);
            if (versionRef.current && action.version !== versionRef.current) {
              void reloadActiveNoteInPlace(action.toPath, false);
            }
            break;

          case 'show_renamed_conflict':
            cancelDebounce();
            conflictRef.current = true;
            setConflict({
              kind: 'renamed',
              fromPath: action.fromPath,
              toPath: action.toPath,
              detail: action.detail,
            });
            setSaveState('conflict');
            break;

          case 'show_deleted_notice':
            if (isDesktopRef.current && activePathRef.current) {
              const next = applyNoteTabsAction({
                type: 'deletePath',
                path: activePathRef.current,
                isDir: false,
              });
              const nextActive = getActiveNoteTab(next);
              if (nextActive) {
                navigateInternalPath(nextActive.path);
              } else {
                clearActiveFileState();
                navigateInternalPath(null);
              }
            } else {
              setDeletedNotice({ actorLabel: action.actorLabel, changedAt: action.changedAt });
            }
            break;

          case 'show_deleted_conflict':
            cancelDebounce();
            conflictRef.current = true;
            setConflict({
              kind: 'deleted',
              actorLabel: action.actorLabel,
              changedAt: action.changedAt,
            });
            setSaveState('conflict');
            break;

          case 'resync_vault':
            scheduleTreeRefresh();
            scheduleBacklinksRefresh();
            void syncActiveNoteWithDisk();
            setVirtualRefreshNonce((n) => n + 1);
            break;
        }
      }
    },
    [
      applyNoteTabsAction,
      cancelDebounce,
      clearActiveFileState,
      fetchCompareDiskContent,
      loadVaultConfig,
      loadWorktrees,
      navigateInternalPath,
      reloadActiveNoteInPlace,
      scheduleBacklinksRefresh,
      scheduleTreeRefresh,
      syncActiveNoteWithDisk,
      updatePhoneNavHistory,
    ],
  );
  applyLiveReloadActionsRef.current = applyLiveReloadActions;

  const handleVaultEvent = useCallback(
    (event: NoteVaultEvent) => {
      const isDirty = draftRef.current !== savedContentRef.current || conflictRef.current;
      // Keep inactive desktop note tabs and per-tab trails synchronized with external
      // file renames and deletions even when the affected note is not the active tab.
      if (event.type === 'file_renamed' && event.fromPath && event.toPath) {
        const affectsActive = activePathRef.current === event.fromPath;
        if (!affectsActive) {
          applyNoteTabsAction({
            type: 'renamePath',
            fromPath: event.fromPath,
            toPath: event.toPath,
            isDir: false,
          });
          updatePhoneNavHistory((prev) => rewriteHistoryPaths(prev, event.fromPath, event.toPath, false));
        } else if (isDirty) {
          // Active tab has a conflicting draft: rewrite sibling tabs only, keeping the
          // active tab's path intact while the rename-conflict banner is shown.
          applyNoteTabsAction({
            type: 'renamePath',
            fromPath: event.fromPath,
            toPath: event.toPath,
            isDir: false,
            skipTabId: noteTabsStateRef.current.activeTabId,
          });
        }
      } else if (event.type === 'file_deleted' && event.path) {
        const affectsActive = activePathRef.current === event.path;
        if (!affectsActive) {
          applyNoteTabsAction({
            type: 'deletePath',
            path: event.path,
            isDir: false,
          });
          updatePhoneNavHistory((prev) => removeHistoryPaths(prev, event.path, false));
        } else if (isDirty) {
          // Keep the active tab with its deleted-conflict draft while stripping
          // the deleted path from sibling tabs/trails.
          applyNoteTabsAction({
            type: 'deletePath',
            path: event.path,
            isDir: false,
            keepTabId: noteTabsStateRef.current.activeTabId,
          });
        }
      }
      if (event.type === 'annotations_changed') {
        if (activePathRef.current && event.path === activePathRef.current) {
          void refreshAnnotationsRef.current({ eventVersion: event.version ?? null });
        }
        return;
      }
      if (
        (event.type === 'file_changed' || event.type === 'file_deleted') &&
        event.path &&
        isInkNotebookPageJsonPath(event.path)
      ) {
        emitVaultInkEvent(vaultId, event);
        return;
      }
      const actions = classifyVaultEvent(event, {
        activePath: activePathRef.current,
        currentVersion: versionRef.current,
        isDirty,
        inFlightSave: inFlightSaveRef.current !== null,
        embeddedPaths: embeddedTargetsRef.current,
      });
      applyLiveReloadActions(actions);
    },
    [applyLiveReloadActions, applyNoteTabsAction, updatePhoneNavHistory],
  );

  useVaultEvents({
    api,
    vaultId,
    onEvent: handleVaultEvent,
    onReconnect: () => {
      scheduleTreeRefresh();
      void loadVaultConfig();
      void syncActiveNoteWithDisk();
      void refreshAnnotationsRef.current();
    },
    onApiError,
  });

  const currentUnsavedSnapshot = useCallback((): UnsavedEditorSnapshot => {
    return {
      path: activePathRef.current,
      draft: draftRef.current,
      savedContent: savedContentRef.current,
      version: versionRef.current,
      hasConflict: conflictRef.current,
      inFlightSave: inFlightSaveRef.current !== null,
    };
  }, []);

  const buildDiscardLeaveDialog = useCallback((defaultTitle: string): { title: string; body: string } => {
    if (conflictRef.current) {
      return {
        title: defaultTitle,
        body: 'This note has unsaved edits in an active conflict banner. Leaving now will discard those unsaved local edits.',
      };
    }
    const errMsg = saveErrorRef.current;
    return {
      title: 'Save failed — discard unsaved edits?',
      body: errMsg
        ? `Could not save this note (${errMsg}). Cancel to stay and retry, or discard your unsaved local edits and leave.`
        : 'Could not save this note. Cancel to stay and retry, or discard your unsaved local edits and leave.',
    };
  }, []);

  /**
   * Guards every in-app note leave/switch/rename/Back/tab-close action:
   * - Clean state: runs `proceed()` immediately.
   * - Dirty draft / in-flight save: flushes the save first; if saving fails
   *   (409, 413, offline, or validation), offers "Discard & leave" in a confirm
   *   dialog so the user is never trapped on the note.
   * - Active conflict draft: prompts for explicit confirmation before discarding.
   */
  const guardBeforeLeavingNote = useCallback(
    async (title: string, proceed: () => void | Promise<void>): Promise<boolean> => {
      // PA-318: Flush any active hands-free dictation before checking unsaved drafts or navigating away.
      await stopNoteDictationRef.current();
      const decision = decideLeaveNoteAction(currentUnsavedSnapshot());
      if (decision.kind === 'proceed') {
        await proceed();
        return true;
      }
      if (decision.kind === 'confirm_discard_conflict') {
        setPendingLeaveAction({ ...buildDiscardLeaveDialog(title), run: proceed });
        return false;
      }
      cancelDebounce();
      const ok = await runSave();
      if (!ok) {
        setPendingLeaveAction({ ...buildDiscardLeaveDialog(title), run: proceed });
        return false;
      }
      await proceed();
      return true;
    },
    [buildDiscardLeaveDialog, cancelDebounce, currentUnsavedSnapshot, runSave],
  );

  // Register a Desktop tab-strip close guard so clicking `×` on a vault tab
  // flushes dirty edits or confirms before discarding conflict/failed-save drafts.
  const onRegisterCloseGuardRef = useRef(onRegisterCloseGuard);
  onRegisterCloseGuardRef.current = onRegisterCloseGuard;
  const guardBeforeLeavingNoteRef = useRef(guardBeforeLeavingNote);
  guardBeforeLeavingNoteRef.current = guardBeforeLeavingNote;
  const currentUnsavedSnapshotRef = useRef(currentUnsavedSnapshot);
  currentUnsavedSnapshotRef.current = currentUnsavedSnapshot;
  useEffect(() => {
    const register = onRegisterCloseGuardRef.current;
    if (!register) return;
    register((forceClose, focusTab) => {
      if (decideLeaveNoteAction(currentUnsavedSnapshotRef.current()).kind !== 'proceed') {
        focusTab();
      }
      return guardBeforeLeavingNoteRef.current('Discard unsaved conflict edits?', forceClose);
    });
    return () => register(null);
  }, []);

  // Browser tab close / page reload guard whenever unsaved edits or conflict drafts exist.
  // `beforeunload` ONLY prompts the leave dialog and never fires a raw save (so clicking
  // "Stay" never advances the server version behind `versionRef` to trigger a false 409).
  // Best-effort `keepalive` flushing runs only on `pagehide` (actual unload) and only
  // when the serialized payload fits under Chromium's 64 KiB `keepalive` limit.
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent): void => {
      handleBeforeUnloadGuard(currentUnsavedSnapshot(), e);
    };
    const onPageHide = (): void => {
      const pending = flushPendingDraftOnPageHide(currentUnsavedSnapshot(), {
        cancelDebounce,
        saveKeepalive: async (payload) => {
          const res = await api.saveNote(vaultId, payload, { keepalive: true });
          // If the page stayed alive in bfcache and the keepalive save committed,
          // keep local refs in sync so returning via `pageshow` never conflicts.
          if (!unmountedRef.current && activePathRef.current === payload.path) {
            versionRef.current = res.version;
            if (draftRef.current === payload.content) {
              savedContentRef.current = payload.content;
              setSaveState('saved');
            }
            clearStashedDraft(vaultId, payload.path);
          } else {
            clearStashedDraftIfMatches(vaultId, payload.path, payload.content);
          }
          return res;
        },
      });
      if (pending) {
        pageHideFlushPromiseRef.current = pending;
        void pending.finally(() => {
          if (pageHideFlushPromiseRef.current === pending) {
            pageHideFlushPromiseRef.current = null;
          }
        });
      }
    };
    const onPageShow = (e: PageTransitionEvent): void => {
      if (e.persisted) {
        void syncActiveNoteWithDisk();
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [api, vaultId, cancelDebounce, currentUnsavedSnapshot, syncActiveNoteWithDisk]);

  useEffect(() => {
    const nextPath = notePath ?? null;
    if (hasMountedNoteEffectRef.current && lastEffectNotePathRef.current === nextPath) {
      return;
    }
    hasMountedNoteEffectRef.current = true;
    lastEffectNotePathRef.current = nextPath;

    const wasInternal =
      internalTargetPathRef.current !== undefined && internalTargetPathRef.current === nextPath;
    if (wasInternal) {
      internalTargetPathRef.current = undefined;
    }

    if (skipNextLoadPathRef.current !== null && skipNextLoadPathRef.current === nextPath) {
      skipNextLoadPathRef.current = null;
      return;
    }
    const navSeq = ++externalNavSeqRef.current;
    void executeExternalNoteNavigation({
      snapshot: currentUnsavedSnapshot(),
      nextPath,
      isSuperseded: () => unmountedRef.current || externalNavSeqRef.current !== navSeq,
      cancelDebounce,
      runSave,
      loadNext: (path) => {
        if (!wasInternal) {
          const intent = consumePendingVaultNoteOpenIntent(endpoint.id, vaultId, path);
          if (isDesktopRef.current) {
            if (intent) {
              if (intent.heading) setPendingHeading({ path, heading: intent.heading });
              if (intent.page !== undefined || intent.date !== undefined || intent.highlightGroupId !== undefined) {
                setPendingNotebookJump({
                  notebookPath: path,
                  ...(intent.page !== undefined ? { page: intent.page } : {}),
                  ...(intent.date !== undefined ? { date: intent.date } : {}),
                  ...(intent.highlightGroupId !== undefined
                    ? { highlightGroupId: intent.highlightGroupId }
                    : {}),
                  seq: ++notebookJumpSeqRef.current,
                });
              }
              applyNoteTabsAction({
                type: intent.mode === 'permanent' ? 'openPermanent' : 'openPreview',
                path,
              });
            } else {
              applyNoteTabsAction({ type: 'syncUrl', path });
            }
          } else {
            if (intent?.heading) setPendingHeading({ path, heading: intent.heading });
            if (
              intent &&
              (intent.page !== undefined || intent.date !== undefined || intent.highlightGroupId !== undefined)
            ) {
              setPendingNotebookJump({
                notebookPath: path,
                ...(intent.page !== undefined ? { page: intent.page } : {}),
                ...(intent.date !== undefined ? { date: intent.date } : {}),
                ...(intent.highlightGroupId !== undefined
                  ? { highlightGroupId: intent.highlightGroupId }
                  : {}),
                seq: ++notebookJumpSeqRef.current,
              });
            }
            if (intent) {
              updatePhoneNavHistory(() => singleEntryNoteHistory(path));
            } else {
              updatePhoneNavHistory((prev) =>
                prev.index >= 0 && prev.entries[prev.index] === path
                  ? prev
                  : singleEntryNoteHistory(path),
              );
            }
          }
        }
        void loadActiveFile(path);
      },
      clearActive: () => {
        clearActiveFileState();
        if (!wasInternal && noteTabsEnabledRef.current) {
          applyNoteTabsAction({ type: 'syncUrl', path: null });
        }
      },
      bounceToPrev: (prevPath) => {
        skipNextLoadPathRef.current = prevPath;
        onSelectNoteRef.current(prevPath);
      },
      promptDiscardConflict: (targetPath) => {
        setPendingLeaveAction({
          ...buildDiscardLeaveDialog('Discard unsaved conflict edits?'),
          run: () => {
            onSelectNoteRef.current(targetPath ?? undefined);
          },
        });
      },
      promptDiscardFailedSave: (targetPath) => {
        setPendingLeaveAction({
          ...buildDiscardLeaveDialog('Discard unsaved conflict edits?'),
          run: () => {
            onSelectNoteRef.current(targetPath ?? undefined);
          },
        });
      },
    });
  }, [
    endpoint.id,
    vaultId,
    notePath,
    loadActiveFile,
    clearActiveFileState,
    buildDiscardLeaveDialog,
    cancelDebounce,
    currentUnsavedSnapshot,
    runSave,
    applyNoteTabsAction,
    updatePhoneNavHistory,
  ]);

  // PA-248: Handle open intents from the desktop left sidebar (tree single-click,
  // double-click, capture "Open", Calendar, pinned dashboards, Hub search) and
  // rename/delete mutations from `VaultSidebarExplorer`.
  useEffect(() => {
    const unsubIntent = subscribeVaultNoteOpenIntent((intent) => {
      if (intent.hostId !== endpoint.id || intent.vaultId !== vaultId) return;
      const samePath = intent.path === activePathRef.current;
      // When leaving a dirty/conflicted note, defer tab mutation until the
      // `notePath` effect's `executeExternalNoteNavigation` flushes or confirms.
      if (!samePath && decideLeaveNoteAction(currentUnsavedSnapshot()).kind !== 'proceed') {
        return;
      }
      consumePendingVaultNoteOpenIntent(endpoint.id, vaultId, intent.path);
      if (intent.heading) setPendingHeading({ path: intent.path, heading: intent.heading });
      if (intent.page !== undefined || intent.date !== undefined || intent.highlightGroupId !== undefined) {
        setPendingNotebookJump({
          notebookPath: intent.path,
          ...(intent.page !== undefined ? { page: intent.page } : {}),
          ...(intent.date !== undefined ? { date: intent.date } : {}),
          ...(intent.highlightGroupId !== undefined
            ? { highlightGroupId: intent.highlightGroupId }
            : {}),
          seq: ++notebookJumpSeqRef.current,
        });
      }
      if (!samePath) {
        setMode('read');
        internalTargetPathRef.current = intent.path;
      }
      if (isDesktopRef.current) {
        applyNoteTabsAction({
          type: intent.mode === 'permanent' ? 'openPermanent' : 'openPreview',
          path: intent.path,
        });
      } else {
        updatePhoneNavHistory(() => singleEntryNoteHistory(intent.path));
      }
    });

    const unsubMutation = subscribeVaultPathMutation((notice) => {
      if (notice.hostId !== endpoint.id || notice.vaultId !== vaultId) return false;
      const activePath = activePathRef.current;
      const snap = currentUnsavedSnapshot();
      const activeDirty = hasUnsavedEditorState(snap);

      if (notice.kind === 'renamed') {
        const affectsActive =
          Boolean(activePath) &&
          (activePath === notice.fromPath ||
            (notice.isDir && activePath !== null && activePath.startsWith(`${notice.fromPath}/`)));

        if (affectsActive && activeDirty) {
          applyNoteTabsAction({
            type: 'renamePath',
            fromPath: notice.fromPath,
            toPath: notice.toPath,
            isDir: notice.isDir,
            skipTabId: noteTabsStateRef.current.activeTabId,
          });
          return true;
        }

        applyNoteTabsAction({
          type: 'renamePath',
          fromPath: notice.fromPath,
          toPath: notice.toPath,
          isDir: notice.isDir,
        });
        updatePhoneNavHistory((prev) =>
          rewriteHistoryPaths(prev, notice.fromPath, notice.toPath, notice.isDir),
        );

        if (affectsActive && activePath) {
          const nextActivePath =
            activePath === notice.fromPath
              ? notice.toPath
              : `${notice.toPath}/${activePath.slice(notice.fromPath.length + 1)}`;
          activePathRef.current = nextActivePath;
          skipNextLoadPathRef.current = nextActivePath;
          setDoc((prev) =>
            prev && prev.path === activePath
              ? { ...prev, path: nextActivePath, name: nextActivePath.split('/').pop() ?? prev.name }
              : prev,
          );
          navigateInternalPath(nextActivePath);
        }
        return true;
      }

      // Deleted file or folder from sidebar explorer
      const affectsActive =
        Boolean(activePath) &&
        (activePath === notice.path ||
          (notice.isDir && activePath !== null && activePath.startsWith(`${notice.path}/`)));

      if (affectsActive && activeDirty) {
        applyNoteTabsAction({
          type: 'deletePath',
          path: notice.path,
          isDir: notice.isDir,
          keepTabId: noteTabsStateRef.current.activeTabId,
        });
        cancelDebounce();
        conflictRef.current = true;
        setConflict({ kind: 'deleted', actorLabel: 'you', changedAt: Date.now() });
        setSaveState('conflict');
        return true;
      }

      const next = applyNoteTabsAction({
        type: 'deletePath',
        path: notice.path,
        isDir: notice.isDir,
      });
      updatePhoneNavHistory((prev) => removeHistoryPaths(prev, notice.path, notice.isDir));

      if (affectsActive) {
        if (isDesktopRef.current) {
          const nextActive = getActiveNoteTab(next);
          if (nextActive) {
            navigateInternalPath(nextActive.path);
          } else {
            clearActiveFileState();
            navigateInternalPath(null);
          }
        } else {
          clearActiveFileState();
          navigateInternalPath(null);
        }
      }
      return true;
    });

    return () => {
      unsubIntent();
      unsubMutation();
    };
  }, [
    endpoint.id,
    vaultId,
    applyNoteTabsAction,
    updatePhoneNavHistory,
    currentUnsavedSnapshot,
    cancelDebounce,
    clearActiveFileState,
    navigateInternalPath,
  ]);

  // Flush any pending non-conflicted edit on unmount (e.g. closing a desktop vault tab,
  // switching hosts, or navigating back to Home while the SPA stays alive). Uses a normal
  // `fetch` (no 64 KiB `keepalive` limit), surfaces failures through `onApiError`, and
  // preserves active conflict drafts, interrupted in-flight saves, and failed saves in
  // `sessionStorage` so reopening the note restores them instead of silently dropping edits.
  const flushOnUnmountRef = useRef<() => void>(() => undefined);
  flushOnUnmountRef.current = () => {
    unmountedRef.current = true;
    void flushPendingDraftOnUnmount(currentUnsavedSnapshot(), {
      vaultId,
      cancelDebounce,
      saveNormal: (payload) => api.saveNote(vaultId, payload),
      onApiError,
      onDraftPreserved: (reason) => {
        console.warn(`[NotesVaultPage] Preserved unsaved draft in sessionStorage (${reason}).`);
      },
      onStashFailed: (reason) => {
        console.warn(
          `[NotesVaultPage] Could not preserve unsaved draft in sessionStorage (${reason}); browser storage quota may be full.`,
        );
      },
    });
  };
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      hasMountedNoteEffectRef.current = false;
      flushOnUnmountRef.current();
    };
  }, []);

  // Fetch embedded notes referenced via `![[note]]` in Read, Split, and Live Preview modes
  const markdownSource = doc ? draft : '';
  const embeddedTargets = useMemo(() => {
    if (!doc || (!hasReadPane && effectiveEditorMode !== 'live')) return [];
    return extractEmbeddedNotePaths(markdownSource, entries, doc.path);
  }, [doc, hasReadPane, effectiveEditorMode, markdownSource, entries]);
  embeddedTargetsRef.current = embeddedTargets;

  useEffect(() => {
    if (embeddedTargets.length === 0) return;
    let cancelled = false;
    for (const target of embeddedTargets) {
      if (embeddedNotes.has(target)) continue;
      void api
        .readNote(vaultId, target)
        .then((res) => {
          if (cancelled) return;
          setEmbeddedNotes((prev) => {
            const next = new Map(prev);
            next.set(target, res.content);
            return next;
          });
        })
        .catch(() => {
          // Leave unloaded on transient failure.
        });
    }
    return () => {
      cancelled = true;
    };
  }, [api, vaultId, embeddedTargets, embeddedNotes]);

  // Scroll to heading after navigating via `[[note#heading]]`.
  // Guard on `doc.path === pendingHeading.path` so setting `pendingHeading` before
  // `navigateInternalPath`'s async hashchange/loadNote never consumes the jump
  // against the previous note's DOM.
  useEffect(() => {
    if (!pendingHeading || loadingNote || !doc || doc.path !== pendingHeading.path) return;
    setPendingModeRestore(null);
    lastAppliedReadScrollTopRef.current = null;
    let scrolled = false;
    if (hasReadPane && articleRef.current) {
      const slug = headingSlug(pendingHeading.heading);
      const el = articleRef.current.querySelector<HTMLElement>(`[id="${CSS.escape(slug)}"]`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      scrolled = true;
    }
    if (hasEditorPane && isDesktop && cmEditorRef.current) {
      cmEditorRef.current.scrollToHeading(pendingHeading.heading);
      scrolled = true;
    }
    if (scrolled) {
      setPendingHeading(null);
    }
  }, [pendingHeading, loadingNote, hasReadPane, hasEditorPane, doc, isDesktop]);

  // PA-191 + PA-193: Reset note-context dismissal & selection, track recent notes, and load backlinks.
  useEffect(() => {
    setNoteSelection(null);
    setNoteSelectionAnchor(null);
    setNoteChipDismissed(false);
    setSelectionChipDismissed(false);
    if (notePath) {
      if (!breakout) {
        setLastOpenedNotePath(endpoint.id, vaultId, notePath);
      }
      setRecentNotePaths((prev) => [notePath, ...prev.filter((p) => p !== notePath)].slice(0, 25));
      void loadBacklinks(notePath);
    } else {
      setBacklinks(null);
      setBacklinksError(null);
    }
  }, [breakout, endpoint.id, vaultId, notePath, loadBacklinks]);

  // PA-191 / PA-263: Keep the topbar AI Chat status dot updated even while the
  // panel is collapsed (or hidden by Zen mode in a breakout window).
  useEffect(() => {
    if (!shouldPollVaultChatDot({ active, chatVisible: isChatPanelVisible, hasVault: Boolean(vault) }) || !vault) {
      return;
    }
    let cancelled = false;
    const poll = async (): Promise<void> => {
      try {
        const res = await api.listVaultChats(vault.id);
        if (cancelled) return;
        const states = [
          ...res.codingChats.map((c) => chatDotState(c)),
          ...res.plannerChats.map((p) => plannerChatDotState(p)),
        ];
        setVaultChatDot(highestDotState(states));
      } catch {
        // Non-fatal background indicator refresh.
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 10_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [api, active, isChatPanelVisible, vault]);

  // PA-191: Capture selection in Read pane (single Read or Split preview) without losing it when focus moves to chat.
  const captureArticleSelection = useCallback(() => {
    const article = articleRef.current;
    if (!article || !hasReadPaneRef.current) return;
    const sel = window.getSelection();
    if (!sel) return;
    const anchorIn = sel.anchorNode !== null && article.contains(sel.anchorNode);
    const focusIn = sel.focusNode !== null && article.contains(sel.focusNode);
    if (!anchorIn || !focusIn) return;
    if (sel.isCollapsed) {
      setNoteSelection(null);
      setNoteSelectionAnchor(null);
      return;
    }
    const extracted = locateSelectionLinesInMarkdown(
      draftRef.current,
      sel.toString(),
      activePathRef.current,
    );
    if (extracted) {
      setNoteSelection(extracted);
      setSelectionChipDismissed(false);
      if (sel.rangeCount > 0 && activePathRef.current) {
        const domAnchor = extractSelectionAnchor(article, sel.getRangeAt(0));
        if (domAnchor) {
          const title = activePathRef.current.split('/').pop()?.replace(/\.(md|markdown)$/i, '') ?? activePathRef.current;
          setNoteSelectionAnchor(
            toNoteSelectionAnchor(domAnchor, {
              vaultId,
              notePath: activePathRef.current,
              noteTitle: title,
            }),
          );
        } else {
          setNoteSelectionAnchor(null);
        }
      }
    }
  }, [vaultId]);

  useEffect(() => {
    if (!hasReadPane || !doc) return;
    const onSelectionChange = (): void => {
      captureArticleSelection();
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, [hasReadPane, doc, captureArticleSelection]);

  // PA-191: Capture selection + 1-based line range in plain Edit mode textarea.
  const captureEditorSelection = useCallback(() => {
    const ta = editorTextareaRef.current;
    if (!ta || !hasEditorPaneRef.current) return;
    const start = ta.selectionStart ?? 0;
    const end = ta.selectionEnd ?? 0;
    if (end <= start) {
      if (document.activeElement === ta) {
        setNoteSelection(null);
      }
      return;
    }
    const extracted = extractTextareaSelection(draftRef.current, start, end, activePathRef.current);
    if (extracted) {
      setNoteSelection(extracted);
      setSelectionChipDismissed(false);
    }
  }, []);

  const knowledgeConfig = useMemo(
    () => normalizeVaultKnowledgeConfig(vaultConfig?.config.knowledge),
    [vaultConfig?.config.knowledge],
  );
  const knowledgeEnabled = Boolean(vaultConfig?.config.knowledge?.enabled);

  useEffect(() => {
    if (!knowledgeEnabled) {
      setStudyOpen(false);
      setLearningNoteContext(null);
    }
  }, [knowledgeEnabled]);

  // PA-352: Push opened Markdown notes + Knowledge Studio lesson metadata into
  // the opt-in native iOS/iPadOS OfflineNotesCache (strict no-op in browsers;
  // native ignores when the opt-in toggle is OFF or App Lock is active).
  const syncOfflineNoteRef = useRef<() => void>(() => {});
  syncOfflineNoteRef.current = () => {
    if (!active || !nativeBridge.capabilities.offlineNotes || !doc) return;
    if (!isMarkdownPath(doc.path)) return;
    syncNativeOfflineNote({
      hostId: hubHostId ?? endpoint.id,
      vaultId,
      vaultName: vault?.name ?? null,
      doc,
      learningContext: learningNoteContext,
    });
  };

  useEffect(() => {
    syncOfflineNoteRef.current();
  }, [active, doc, learningNoteContext, vault?.name, vaultId, hubHostId, endpoint.id]);

  useEffect(() => {
    if (!active) return;
    return subscribeOfflineNotesResync(() => syncOfflineNoteRef.current());
  }, [active]);

  // PA-352: Accept iPad Split-View drag-and-drop (`pocketagent:native-drop`) on
  // Notes — opening Quick Capture pre-filled to clip dropped URLs or stage
  // dropped images, PDFs, or text. Strict no-op in regular browsers.
  useEffect(() => {
    if (!active || !nativeBridge.capabilities.nativeDrop) return;
    return nativeBridge.onNativeDrop((detail, event) => {
      if (event.defaultPrevented) return;
      const plan = classifyNotesNativeDrop(detail);
      if (!plan) return;
      event.preventDefault();
      setNativeDropCapture(plan);
    });
  }, [active]);

  const loadLearningNoteContext = useCallback(
    async (targetPath: string): Promise<void> => {
      if (!knowledgeEnabled || !targetPath) {
        setLearningNoteContext(null);
        return;
      }
      setLoadingLearningContext(true);
      try {
        const res = await api.getVaultLearningStatus(vaultId, {
          path: targetPath,
          asOf: formatLocalIsoDate(),
        });
        setLearningNoteContext(res.noteContext ?? null);
      } catch {
        // Non-fatal: keep previous context cleared on error
        setLearningNoteContext(null);
      } finally {
        setLoadingLearningContext(false);
      }
    },
    [api, vaultId, knowledgeEnabled],
  );

  // Keyboard shortcuts: Ctrl/Cmd+O opens Quick Switcher; Ctrl/Cmd+Shift+O toggles Outline;
  // Ctrl/Cmd+E toggles Read/Edit (Live on desktop); Ctrl/Cmd+S saves immediately;
  // Ctrl/Cmd+Shift+L toggles AI chat panel.
  // Gated on `active` so hidden desktop vault tabs never hijack shortcuts.
  const toggleOutline = useCallback(() => {
    if (!doc) return;
    const otherDockedOpen = backlinksOpen || annotationsOpen || (knowledgeEnabled && studyOpen);
    if (isDesktop && outlinePref.open && outlinePref.mode === 'docked' && otherDockedOpen && rightDockTab !== 'outline') {
      setRightDockTab('outline');
      return;
    }
    updateOutlinePref((prev) => {
      const nextOpen = !prev.open;
      if (nextOpen && prev.mode === 'docked') {
        setRightDockTab('outline');
      }
      return { ...prev, open: nextOpen };
    });
  }, [doc, isDesktop, outlinePref.open, outlinePref.mode, backlinksOpen, annotationsOpen, knowledgeEnabled, studyOpen, rightDockTab, updateOutlinePref]);

  const toggleBacklinks = useCallback(() => {
    const otherDockedOpen =
      (outlinePref.open && outlinePref.mode === 'docked' && Boolean(doc)) ||
      annotationsOpen ||
      (knowledgeEnabled && studyOpen);
    if (isDesktop && backlinksOpen && otherDockedOpen && rightDockTab !== 'backlinks') {
      setRightDockTab('backlinks');
      return;
    }
    setBacklinksOpen((prev) => {
      const next = !prev;
      if (next && isDesktop) {
        setRightDockTab('backlinks');
      }
      return next;
    });
  }, [isDesktop, backlinksOpen, outlinePref.open, outlinePref.mode, doc, annotationsOpen, knowledgeEnabled, studyOpen, rightDockTab]);

  const toggleAnnotations = useCallback(() => {
    if (!doc) return;
    const otherDockedOpen =
      (outlinePref.open && outlinePref.mode === 'docked') ||
      backlinksOpen ||
      (knowledgeEnabled && studyOpen);
    if (isDesktop && annotationsOpen && otherDockedOpen && rightDockTab !== 'annotations') {
      setRightDockTab('annotations');
      return;
    }
    setAnnotationsOpen((prev) => {
      const next = !prev;
      if (next && isDesktop) {
        setRightDockTab('annotations');
      }
      return next;
    });
  }, [doc, isDesktop, annotationsOpen, outlinePref.open, outlinePref.mode, backlinksOpen, knowledgeEnabled, studyOpen, rightDockTab]);

  const toggleStudy = useCallback(() => {
    if (!doc || !knowledgeEnabled) return;
    const otherDockedOpen =
      (outlinePref.open && outlinePref.mode === 'docked') || backlinksOpen || annotationsOpen;
    if (isDesktop && studyOpen && otherDockedOpen && rightDockTab !== 'study') {
      setRightDockTab('study');
      return;
    }
    setStudyOpen((prev) => {
      const next = !prev;
      if (next && isDesktop) {
        setRightDockTab('study');
      }
      return next;
    });
  }, [doc, knowledgeEnabled, isDesktop, studyOpen, outlinePref.open, outlinePref.mode, backlinksOpen, annotationsOpen, rightDockTab]);

  const getDirtyTabId = useCallback((): string | null => {
    if (!noteTabsEnabledRef.current) return null;
    return hasUnsavedEditorState(currentUnsavedSnapshot()) ? noteTabsStateRef.current.activeTabId : null;
  }, [currentUnsavedSnapshot]);

  const handleHistoryStep = useCallback(
    async (delta: -1 | 1): Promise<void> => {
      if (!stepNoteHistory(activeTrailRef.current, delta)) return;
      await guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
        if (isDesktopRef.current) {
          const next = applyNoteTabsAction({ type: 'stepHistory', delta });
          const nextActive = getActiveNoteTab(next);
          if (!nextActive) return;
          setPendingHeading(null);
          if (nextActive.path !== notePathRef.current) {
            navigateInternalPath(nextActive.path);
          }
          return;
        }
        const stepped = stepNoteHistory(phoneNavHistoryRef.current, delta);
        if (!stepped) return;
        setPendingHeading(null);
        phoneNavHistoryRef.current = stepped.history;
        setPhoneNavHistory(stepped.history);
        if (stepped.path !== notePathRef.current) {
          navigateInternalPath(stepped.path);
        }
      });
    },
    [guardBeforeLeavingNote, applyNoteTabsAction, navigateInternalPath],
  );

  const handleHistoryJump = useCallback(
    async (targetIndex: number): Promise<void> => {
      if (!jumpNoteHistory(activeTrailRef.current, targetIndex)) return;
      await guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
        if (isDesktopRef.current) {
          const next = applyNoteTabsAction({ type: 'jumpHistory', targetIndex });
          const nextActive = getActiveNoteTab(next);
          if (!nextActive) return;
          setPendingHeading(null);
          if (nextActive.path !== notePathRef.current) {
            navigateInternalPath(nextActive.path);
          }
          return;
        }
        const jumped = jumpNoteHistory(phoneNavHistoryRef.current, targetIndex);
        if (!jumped) return;
        setPendingHeading(null);
        phoneNavHistoryRef.current = jumped.history;
        setPhoneNavHistory(jumped.history);
        if (jumped.path !== notePathRef.current) {
          navigateInternalPath(jumped.path);
        }
      });
    },
    [guardBeforeLeavingNote, applyNoteTabsAction, navigateInternalPath],
  );

  const handleSelectNoteTab = useCallback(
    async (tabId: string): Promise<void> => {
      const current = noteTabsStateRef.current;
      if (tabId === current.activeTabId) return;
      const target = current.tabs.find((t) => t.id === tabId);
      if (!target) return;
      await guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
        const next = applyNoteTabsAction({ type: 'select', id: tabId });
        const nextActive = getActiveNoteTab(next);
        if (!nextActive) return;
        setPendingHeading(null);
        if (nextActive.path !== notePathRef.current) {
          navigateInternalPath(nextActive.path);
        }
      });
    },
    [guardBeforeLeavingNote, applyNoteTabsAction, navigateInternalPath],
  );

  const handleDoubleClickNoteTab = useCallback(
    (tabId: string): void => {
      applyNoteTabsAction({ type: 'promotePreview', id: tabId });
    },
    [applyNoteTabsAction],
  );

  const handleCloseNoteTab = useCallback(
    async (tabId: string): Promise<void> => {
      const current = noteTabsStateRef.current;
      if (!current.tabs.some((t) => t.id === tabId)) return;
      if (tabId !== current.activeTabId) {
        // Inactive note tabs are always saved; close immediately without guarding.
        applyNoteTabsAction({ type: 'close', id: tabId });
        return;
      }
      await guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
        const next = applyNoteTabsAction({ type: 'close', id: tabId });
        const nextActive = getActiveNoteTab(next);
        setPendingHeading(null);
        if (nextActive) {
          if (nextActive.path !== notePathRef.current) {
            navigateInternalPath(nextActive.path);
          }
        } else {
          clearActiveFileState();
          navigateInternalPath(null);
        }
      });
    },
    [guardBeforeLeavingNote, applyNoteTabsAction, clearActiveFileState, navigateInternalPath],
  );

  const handleCloseManyNoteTabs = useCallback(
    async (idsToClose: readonly string[], preferredActiveId?: string | null): Promise<void> => {
      if (idsToClose.length === 0) return;
      const activeId = noteTabsStateRef.current.activeTabId;
      const closesActive = activeId !== null && idsToClose.includes(activeId);
      const execute = (): void => {
        const next = applyNoteTabsAction({
          type: 'closeMany',
          ids: idsToClose,
          ...(preferredActiveId !== undefined ? { preferredActiveId } : {}),
        });
        const nextActive = getActiveNoteTab(next);
        setPendingHeading(null);
        if (nextActive) {
          if (nextActive.path !== notePathRef.current) {
            navigateInternalPath(nextActive.path);
          }
        } else {
          clearActiveFileState();
          navigateInternalPath(null);
        }
      };
      if (closesActive) {
        await guardBeforeLeavingNote('Discard unsaved conflict edits?', execute);
      } else {
        execute();
      }
    },
    [guardBeforeLeavingNote, applyNoteTabsAction, clearActiveFileState, navigateInternalPath],
  );

  const handleCloseAllNoteTabs = useCallback(
    (sourceTabId?: string): void => {
      const toClose = tabsToCloseOnCloseAll(noteTabsStateRef.current.tabs, sourceTabId).map((t) => t.id);
      void handleCloseManyNoteTabs(toClose);
    },
    [handleCloseManyNoteTabs],
  );

  const handleCloseOtherNoteTabs = useCallback(
    (keepId: string): void => {
      const toClose = tabsToCloseOnCloseOthers(noteTabsStateRef.current.tabs, keepId).map((t) => t.id);
      void handleCloseManyNoteTabs(toClose, keepId);
    },
    [handleCloseManyNoteTabs],
  );

  const handleCloseNoteTabsToRight = useCallback(
    (sourceTabId: string): void => {
      const toClose = tabsToCloseOnCloseToRight(noteTabsStateRef.current.tabs, sourceTabId).map((t) => t.id);
      void handleCloseManyNoteTabs(toClose, sourceTabId);
    },
    [handleCloseManyNoteTabs],
  );

  const handleTogglePinNoteTab = useCallback(
    (tabId: string): void => {
      const target = noteTabsStateRef.current.tabs.find((t) => t.id === tabId);
      if (!target) return;
      const nextPinned = !target.pinned;
      // A tab showing a real note shares that note's own pin, so pinning from
      // the strip pins the note (tree + topbar) and vice versa. Virtual views
      // (calendar, dashboards) have no note pin and stay tab-only.
      const isNote = entriesRef.current.some((e) => !e.isDir && e.path === target.path);
      if (isNote) {
        void handleToggleNotePinRef.current(target.path, nextPinned);
        return;
      }
      applyNoteTabsAction({ type: 'setPinned', id: tabId, pinned: nextPinned });
    },
    [applyNoteTabsAction],
  );

  const handleReorderNoteTabs = useCallback(
    (orderedIds: string[]): void => {
      applyNoteTabsAction({ type: 'reorder', orderedIds });
    },
    [applyNoteTabsAction],
  );

  const handleRevealNoteTabInTree = useCallback(
    (tabId: string): void => {
      const target = noteTabsStateRef.current.tabs.find((t) => t.id === tabId);
      if (!target || defaultNoteViewRegistry.matchVirtualView(target.path)) return;
      if (breakout) {
        setSidebarTab('files');
        setTrashOpen(false);
        setActiveTag(null);
        setTagMatchingPaths(null);
        updateBreakoutLayout((prev) => ({ ...prev, zen: false, treeCollapsed: false }));
        requestAnimationFrame(() => {
          breakoutTreeRef.current?.revealPath(target.path);
        });
        return;
      }
      emitVaultRevealFile({ hostId: endpoint.id, vaultId, path: target.path });
    },
    [breakout, endpoint.id, vaultId, updateBreakoutLayout],
  );

  const handleToggleBreakoutTree = useCallback((): void => {
    if (!breakout) return;
    if (inkBreakout) {
      setInkLibraryOpen((v) => !v);
      return;
    }
    if (!isDesktopRef.current) {
      setPhoneTreeSheetOpen((v) => !v);
      return;
    }
    updateBreakoutLayout(toggleBreakoutTree);
  }, [breakout, inkBreakout, updateBreakoutLayout]);

  const handleToggleBreakoutZen = useCallback((): void => {
    if (!breakout) return;
    if (!inkBreakout && !isDesktopRef.current) return;
    const willEnterZen = !breakoutLayoutRef.current.zen;
    updateBreakoutLayout(toggleBreakoutZen);
    if (inkBreakout && typeof document !== 'undefined' && !shouldOpenInkBreakoutInPlace()) {
      try {
        if (willEnterZen) {
          if (!document.fullscreenElement) {
            void document.documentElement.requestFullscreen?.()?.catch(() => undefined);
          }
        } else if (document.fullscreenElement) {
          void document.exitFullscreen?.()?.catch(() => undefined);
        }
      } catch {
        /* ignore browser fullscreen restrictions */
      }
    }
  }, [breakout, inkBreakout, updateBreakoutLayout]);

  const handleOpenBreakout = useCallback(
    (opts?: { newTab?: boolean }): void => {
      const targetIsInkNotebook = Boolean(notePath && isInkNotebookPath(notePath));
      if (targetIsInkNotebook) {
        if (
          activePathRef.current &&
          isEditableNotePath(activePathRef.current) &&
          !conflictRef.current &&
          !inFlightSaveRef.current &&
          draftRef.current !== savedContentRef.current
        ) {
          cancelDebounce();
          void runSave();
        }
        if (
          !isDesktopRef.current &&
          !nativeBridge.capabilities.multiWindow &&
          !opts?.newTab &&
          onOpenInkBreakoutInPlace
        ) {
          void guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
            onOpenInkBreakoutInPlace(notePath);
          });
          return;
        }
        openInkBreakoutWindow({
          vaultId,
          ...(notePath ? { notePath } : {}),
          hostId: hostSegment,
          newTab: opts?.newTab === true,
          ...(onOpenInkBreakoutInPlace
            ? {
                onNavigateInPlace: () => {
                  void guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
                    onOpenInkBreakoutInPlace(notePath);
                  });
                },
              }
            : {}),
        });
        return;
      }

      if (
        !isDesktopRef.current &&
        !nativeBridge.capabilities.multiWindow &&
        onOpenBreakoutInPlace
      ) {
        void guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
          onOpenBreakoutInPlace(notePath);
        });
        return;
      }
      // Flush any clean debounced edits in the background without awaiting so
      // `window.open` stays synchronous inside the user click gesture.
      if (
        activePathRef.current &&
        isEditableNotePath(activePathRef.current) &&
        !conflictRef.current &&
        !inFlightSaveRef.current &&
        draftRef.current !== savedContentRef.current
      ) {
        cancelDebounce();
        void runSave();
      }
      openBreakoutWindow({
        vaultId,
        ...(notePath ? { notePath } : {}),
        hostId: hostSegment,
        newTab: opts?.newTab === true,
      });
    },
    [
      vaultId,
      notePath,
      hostSegment,
      onOpenBreakoutInPlace,
      onOpenInkBreakoutInPlace,
      guardBeforeLeavingNote,
      cancelDebounce,
      runSave,
    ],
  );

  const handleOpenClassicBreakout = useCallback((): void => {
    if ((!isDesktopRef.current || shouldOpenInkBreakoutInPlace()) && onOpenBreakoutInPlace) {
      void guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
        onOpenBreakoutInPlace(notePath);
      });
      return;
    }
    openBreakoutWindow({
      vaultId,
      ...(notePath ? { notePath } : {}),
      hostId: hostSegment,
    });
  }, [vaultId, notePath, hostSegment, onOpenBreakoutInPlace, guardBeforeLeavingNote]);

  const handleOpenInFullApp = useCallback((): void => {
    const preferInPlace = !isDesktopRef.current || (inkBreakout && shouldOpenInkBreakoutInPlace());
    if (preferInPlace) {
      void guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
        openNoteInFullApp({
          vaultId,
          ...(notePath ? { notePath } : {}),
          hostId: hostSegment,
          isDesktop: false,
          ...(onOpenInFullApp ? { onNavigateInPlace: onOpenInFullApp } : {}),
        });
      });
      return;
    }
    if (
      activePathRef.current &&
      isEditableNotePath(activePathRef.current) &&
      !conflictRef.current &&
      !inFlightSaveRef.current &&
      draftRef.current !== savedContentRef.current
    ) {
      cancelDebounce();
      void runSave();
    }
    openNoteInFullApp({
      vaultId,
      ...(notePath ? { notePath } : {}),
      hostId: hostSegment,
      isDesktop: true,
      ...(onOpenInFullApp ? { onNavigateInPlace: onOpenInFullApp } : {}),
    });
  }, [
    vaultId,
    notePath,
    hostSegment,
    inkBreakout,
    onOpenInFullApp,
    guardBeforeLeavingNote,
    cancelDebounce,
    runSave,
  ]);

  const handleBreakoutResizerMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>): void => {
      e.preventDefault();
      isResizingBreakoutTreeRef.current = true;
      setIsResizingBreakoutTree(true);
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const treeLeft = e.currentTarget.parentElement?.getBoundingClientRect().left ?? 0;

      const onMouseMove = (moveEvent: MouseEvent): void => {
        if (!isResizingBreakoutTreeRef.current) return;
        const clamped = clampBreakoutTreeWidth(moveEvent.clientX - treeLeft);
        setBreakoutLayoutState((prev) =>
          prev.treeWidth === clamped ? prev : { ...prev, treeWidth: clamped },
        );
      };

      const onMouseUp = (upEvent: MouseEvent): void => {
        if (!isResizingBreakoutTreeRef.current) return;
        isResizingBreakoutTreeRef.current = false;
        setIsResizingBreakoutTree(false);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        const finalWidth = clampBreakoutTreeWidth(upEvent.clientX - treeLeft);
        updateBreakoutLayout((prev) => ({ ...prev, treeWidth: finalWidth }));
      };

      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    },
    [updateBreakoutLayout],
  );

  const handleBreakoutResizerDoubleClick = useCallback((): void => {
    updateBreakoutLayout((prev) => ({ ...prev, treeWidth: DEFAULT_BREAKOUT_TREE_WIDTH }));
  }, [updateBreakoutLayout]);

  const handleBreakoutResizerKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>): void => {
      const step = e.shiftKey ? 32 : 16;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        updateBreakoutLayout((prev) => ({
          ...prev,
          treeWidth: clampBreakoutTreeWidth(prev.treeWidth - step),
        }));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        updateBreakoutLayout((prev) => ({
          ...prev,
          treeWidth: clampBreakoutTreeWidth(prev.treeWidth + step),
        }));
      } else if (e.key === 'Home') {
        e.preventDefault();
        updateBreakoutLayout((prev) => ({ ...prev, treeWidth: DEFAULT_BREAKOUT_TREE_WIDTH }));
      }
    },
    [updateBreakoutLayout],
  );

  // PA-263: Drag & keyboard resizer for the desktop breakout right-hand AI chat panel.
  const handleBreakoutChatResizerPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>): void => {
      if (e.button !== 0) return;
      e.preventDefault();
      isResizingBreakoutChatRef.current = true;
      setIsResizingBreakoutChat(true);
      const prevCursor = document.body.style.cursor;
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const startX = e.clientX;
      const startWidth = breakoutLayoutRef.current.chatWidth;

      const onMove = (moveEvent: PointerEvent): void => {
        if (!isResizingBreakoutChatRef.current) return;
        // Panel is on the right: dragging left increases width.
        const clamped = clampBreakoutChatWidth(startWidth + (startX - moveEvent.clientX));
        setBreakoutLayoutState((prev) => {
          if (prev.chatWidth === clamped) return prev;
          const next = { ...prev, chatWidth: clamped };
          breakoutLayoutRef.current = next;
          return next;
        });
      };

      const finish = (endEvent: PointerEvent): void => {
        if (!isResizingBreakoutChatRef.current) return;
        isResizingBreakoutChatRef.current = false;
        setIsResizingBreakoutChat(false);
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevUserSelect;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        const finalWidth = clampBreakoutChatWidth(startWidth + (startX - endEvent.clientX));
        updateBreakoutLayout((prev) => ({ ...prev, chatWidth: finalWidth }));
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    },
    [updateBreakoutLayout],
  );

  const handleBreakoutChatResizerDoubleClick = useCallback((): void => {
    updateBreakoutLayout((prev) => ({ ...prev, chatWidth: DEFAULT_BREAKOUT_CHAT_WIDTH }));
  }, [updateBreakoutLayout]);

  const handleBreakoutChatResizerKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>): void => {
      const step = e.shiftKey ? 32 : 16;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        updateBreakoutLayout((prev) => ({
          ...prev,
          chatWidth: clampBreakoutChatWidth(prev.chatWidth + step),
        }));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        updateBreakoutLayout((prev) => ({
          ...prev,
          chatWidth: clampBreakoutChatWidth(prev.chatWidth - step),
        }));
      } else if (e.key === 'Home') {
        e.preventDefault();
        updateBreakoutLayout((prev) => ({ ...prev, chatWidth: DEFAULT_BREAKOUT_CHAT_WIDTH }));
      }
    },
    [updateBreakoutLayout],
  );

  // PA-255 / PA-303: Dismiss phone breakout tree sheet or Ink Breakout Zen mode on Escape.
  useEffect(() => {
    if (!breakout) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (!isDesktop && phoneTreeSheetOpen) {
        setPhoneTreeSheetOpen(false);
        return;
      }
      if (
        inkBreakout &&
        breakoutLayoutRef.current.zen &&
        !inkLibraryOpen &&
        !inkNewNotebookMode &&
        !inkStickersModalOpen &&
        !quickSwitcherOpen &&
        !syncPopoverOpen
      ) {
        e.preventDefault();
        handleToggleBreakoutZen();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    breakout,
    isDesktop,
    phoneTreeSheetOpen,
    inkBreakout,
    inkLibraryOpen,
    inkNewNotebookMode,
    inkStickersModalOpen,
    quickSwitcherOpen,
    syncPopoverOpen,
    handleToggleBreakoutZen,
  ]);

  const handleCycleNoteTab = useCallback(
    (delta: -1 | 1): boolean => {
      const { tabs, activeTabId } = noteTabsStateRef.current;
      if (tabs.length < 2 || !activeTabId) return false;
      const idx = tabs.findIndex((t) => t.id === activeTabId);
      if (idx === -1) return false;
      const nextIdx = (idx + delta + tabs.length) % tabs.length;
      const target = tabs[nextIdx];
      if (!target) return false;
      void handleSelectNoteTab(target.id);
      return true;
    },
    [handleSelectNoteTab],
  );

  const handleCloseActiveNoteTab = useCallback((): boolean => {
    const activeId = noteTabsStateRef.current.activeTabId;
    if (!activeId) return false;
    void handleCloseNoteTab(activeId);
    return true;
  }, [handleCloseNoteTab]);

  const handleSelectMode = useCallback(
    async (nextMode: NoteViewMode, opts?: { fromKeyboard?: boolean }): Promise<void> => {
      const activeDocPath = activePathRef.current;
      const currentMode = modeRef.current;
      const wasSplit = isSplitActiveRef.current;
      if (!activeDocPath || !doc) return;
      if (!wasSplit && nextMode === currentMode) return;

      const fromKeyboard = opts?.fromKeyboard === true;

      if (nextMode === 'read') {
        // PA-318: Flush any trailing dictated words before saving and switching back to Read mode.
        await stopNoteDictationRef.current();
        cancelDebounce();
        if (draftRef.current !== savedContentRef.current) {
          const ok = await runSave();
          if (!ok) return; // Stay in edit mode when conflict banner is showing
          if (activePathRef.current !== activeDocPath || (!isSplitActiveRef.current && modeRef.current === 'read')) return;
        }
        // Flush any debounced idle annotation anchor write-back before unmounting CodeMirror.
        await annotationWriteBackSchedulerRef.current.flushNow();
        setEditorSelectionSnapshot(null);

        let anchor: ModeScrollAnchor | null = null;
        if (isDesktopRef.current && cmEditorRef.current) {
          const snap = cmEditorRef.current.getViewportSnapshot();
          if (snap) {
            anchor = snap.anchor;
            lastEditPositionRef.current = {
              notePath: activeDocPath,
              content: draftRef.current,
              selection: { anchor: snap.selection.anchor, head: snap.selection.head },
              coordinateSpace: 'codemirror',
            };
          }
        } else if (editorTextareaRef.current) {
          const ta = editorTextareaRef.current;
          const metrics = measureTextareaScrollMetrics(ta);
          anchor = textareaScrollTopToAnchor(ta.value, metrics);
          const selAnchor = ta.selectionDirection === 'backward' ? ta.selectionEnd : ta.selectionStart;
          const selHead = ta.selectionDirection === 'backward' ? ta.selectionStart : ta.selectionEnd;
          lastEditPositionRef.current = {
            notePath: activeDocPath,
            content: draftRef.current,
            selection: { anchor: selAnchor, head: selHead },
            coordinateSpace: 'textarea',
          };
        }

        if (anchor) {
          setPendingModeRestore({
            seq: ++modeRestoreSeqRef.current,
            notePath: activeDocPath,
            anchor,
          });
        } else {
          setPendingModeRestore(null);
        }
        if (splitPrefRef.current.open) {
          updateSplitPref((prev) => ({ ...prev, open: false }));
        }
        setMode('read');
        return;
      }

      if (currentMode !== 'read' || wasSplit) {
        if (isDesktopRef.current && cmEditorRef.current) {
          const snap = cmEditorRef.current.getViewportSnapshot();
          if (snap) {
            setPendingModeRestore({
              seq: ++modeRestoreSeqRef.current,
              notePath: activeDocPath,
              anchor: snap.anchor,
              preserveExistingSelection: true,
              restoreFocus: snap.hasFocus || fromKeyboard,
            });
          }
        }
        lastEditModeRef.current = nextMode;
        if (wasSplit) {
          updateSplitPref((prev) => ({ ...prev, editorMode: nextMode }));
        }
        setMode(nextMode);
        return;
      }

      const container = readerScrollRef.current;
      const article = articleRef.current;
      if (container && article) {
        const content = draftRef.current;
        const totalLines = countSourceLines(content);
        const blocks = collectReadModeBlockAnchors(article, container, 'viewport');
        const atTop = container.scrollTop <= 1;
        const found = findTopVisibleRenderedBlock(blocks, { totalLines });
        const anchor: ModeScrollAnchor = atTop
          ? { line: found?.line ?? 1, offsetPx: found?.offsetPx ?? 0, atTop: true }
          : (found ?? { line: 1, offsetPx: 0, atTop: true });
        const visibleLineRange = findVisibleLineRange(blocks, container.clientHeight, totalLines);
        const savedEdit =
          lastEditPositionRef.current && lastEditPositionRef.current.notePath === activeDocPath
            ? lastEditPositionRef.current
            : null;
        const readScrolledAway =
          lastAppliedReadScrollTopRef.current === null ||
          Math.abs(container.scrollTop - lastAppliedReadScrollTopRef.current) > 32;
        const targetCoordinateSpace = isDesktopRef.current ? 'codemirror' : 'textarea';
        const selection = resolveReadToEditCursor({
          content,
          anchor,
          savedEdit,
          readScrolledAway,
          visibleLineRange,
          targetCoordinateSpace,
          frontmatterBodyLine: frontmatterBodyStartLine(content),
        });
        setPendingModeRestore({
          seq: ++modeRestoreSeqRef.current,
          notePath: activeDocPath,
          anchor,
          selection,
          restoreFocus: fromKeyboard,
        });
      } else {
        setPendingModeRestore(null);
      }
      lastEditModeRef.current = nextMode;
      setMode(nextMode);
    },
    [doc, cancelDebounce, runSave, updateSplitPref],
  );

  const handleToggleMode = useCallback(
    async (opts?: { fromKeyboard?: boolean }): Promise<void> => {
      if (!doc) return;
      if (isSplitActiveRef.current || modeRef.current !== 'read') {
        await handleSelectMode('read', opts);
      } else {
        await handleSelectMode(lastEditModeRef.current, opts);
      }
    },
    [doc, handleSelectMode],
  );

  const handleCloseSplit = useCallback(() => {
    const keepEditMode = splitPrefRef.current.editorMode;
    lastEditModeRef.current = keepEditMode;
    setMode(keepEditMode);
    updateSplitPref((prev) => ({ ...prev, open: false }));
  }, [updateSplitPref]);

  const handleToggleSplit = useCallback(
    (opts?: { fromKeyboard?: boolean }) => {
      if (!isDesktopRef.current || !doc) return;
      if (splitPrefRef.current.open) {
        handleCloseSplit();
        return;
      }
      const activeDocPath = activePathRef.current;
      const currentMode = modeRef.current;
      const nextPref = enterSplitPref(splitPrefRef.current, currentMode);
      const fromKeyboard = opts?.fromKeyboard === true;

      if (activeDocPath) {
        if (currentMode === 'read') {
          const container = readerScrollRef.current;
          const article = articleRef.current;
          if (container && article) {
            const content = draftRef.current;
            const totalLines = countSourceLines(content);
            const blocks = collectReadModeBlockAnchors(article, container, 'viewport');
            const atTop = container.scrollTop <= 1;
            const found = findTopVisibleRenderedBlock(blocks, { totalLines });
            const anchor: ModeScrollAnchor = atTop
              ? { line: found?.line ?? 1, offsetPx: found?.offsetPx ?? 0, atTop: true }
              : (found ?? { line: 1, offsetPx: 0, atTop: true });
            const visibleLineRange = findVisibleLineRange(blocks, container.clientHeight, totalLines);
            const savedEdit =
              lastEditPositionRef.current && lastEditPositionRef.current.notePath === activeDocPath
                ? lastEditPositionRef.current
                : null;
            const readScrolledAway =
              lastAppliedReadScrollTopRef.current === null ||
              Math.abs(container.scrollTop - lastAppliedReadScrollTopRef.current) > 32;
            const selection = resolveReadToEditCursor({
              content,
              anchor,
              savedEdit,
              readScrolledAway,
              visibleLineRange,
              targetCoordinateSpace: 'codemirror',
              frontmatterBodyLine: frontmatterBodyStartLine(content),
            });
            setPendingModeRestore({
              seq: ++modeRestoreSeqRef.current,
              notePath: activeDocPath,
              anchor,
              selection,
              restoreFocus: fromKeyboard,
            });
          }
        } else if (cmEditorRef.current) {
          const snap = cmEditorRef.current.getViewportSnapshot();
          if (snap) {
            setPendingModeRestore({
              seq: ++modeRestoreSeqRef.current,
              notePath: activeDocPath,
              anchor: snap.anchor,
              preserveExistingSelection: true,
              restoreFocus: snap.hasFocus || fromKeyboard,
            });
          }
        }
      }

      lastEditModeRef.current = nextPref.editorMode;
      setMode(nextPref.editorMode);
      updateSplitPref(() => nextPref);
    },
    [doc, handleCloseSplit, updateSplitPref],
  );

  const handleChangeSplitEditorMode = useCallback(
    (nextEditorMode: SplitEditorMode) => {
      if (splitPrefRef.current.editorMode === nextEditorMode) return;
      const activeDocPath = activePathRef.current;
      if (activeDocPath && isDesktopRef.current && cmEditorRef.current) {
        const snap = cmEditorRef.current.getViewportSnapshot();
        if (snap) {
          setPendingModeRestore({
            seq: ++modeRestoreSeqRef.current,
            notePath: activeDocPath,
            anchor: snap.anchor,
            preserveExistingSelection: true,
            restoreFocus: snap.hasFocus,
          });
        }
      }
      lastEditModeRef.current = nextEditorMode;
      setMode(nextEditorMode);
      updateSplitPref((prev) => ({ ...prev, editorMode: nextEditorMode }));
    },
    [updateSplitPref],
  );

  const handleToggleSplitScrollSync = useCallback(() => {
    updateSplitPref((prev) => ({ ...prev, scrollSync: !prev.scrollSync }));
  }, [updateSplitPref]);

  const handleSwapSplitSides = useCallback(() => {
    updateSplitPref((prev) => swapSplitSides(prev));
  }, [updateSplitPref]);

  const handleSplitRatioChange = useCallback(
    (ratio: number) => {
      updateSplitPref((prev) => ({ ...prev, ratio }), false);
    },
    [updateSplitPref],
  );

  const handleSplitRatioCommit = useCallback(
    (ratio: number) => {
      updateSplitPref((prev) => ({ ...prev, ratio }), true);
    },
    [updateSplitPref],
  );

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return;
      const keyLower = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && e.altKey && !e.shiftKey) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          void handleHistoryStep(-1);
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          void handleHistoryStep(1);
          return;
        }
      }
      if (
        e.altKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        !isEditableKeyboardTarget(e.target)
      ) {
        if (e.key === 'ArrowLeft' && canGoBack(activeTrailRef.current)) {
          e.preventDefault();
          void handleHistoryStep(-1);
          return;
        }
        if (e.key === 'ArrowRight' && canGoForward(activeTrailRef.current)) {
          e.preventDefault();
          void handleHistoryStep(1);
          return;
        }
      }
      if (isDesktopRef.current) {
        if (
          dispatchNoteTabShortcut(
            e,
            {},
            {
              onClose: handleCloseActiveNoteTab,
              onPrev: () => handleCycleNoteTab(-1),
              onNext: () => handleCycleNoteTab(1),
            },
          )
        ) {
          return;
        }
      }
      if (!(e.metaKey || e.ctrlKey)) return;
      if (
        breakout &&
        !e.altKey &&
        (e.code === 'Backslash' || e.key === '\\' || e.key === '|')
      ) {
        e.preventDefault();
        if (e.shiftKey) handleToggleBreakoutZen();
        else handleToggleBreakoutTree();
      } else if (keyLower === 'o' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setQuickSwitcherOpen((v) => {
          const next = !v;
          if (next) void loadLinkIndexData();
          return next;
        });
      } else if (keyLower === 'o' && e.shiftKey && !e.altKey && doc) {
        e.preventDefault();
        toggleOutline();
      } else if (keyLower === 'l' && e.shiftKey) {
        e.preventDefault();
        handleToggleChatPanel();
      } else if (keyLower === 'e' && e.shiftKey && !e.altKey && doc && isDesktopRef.current) {
        e.preventDefault();
        handleToggleSplit({ fromKeyboard: true });
      } else if (keyLower === 'e' && !e.shiftKey && doc) {
        e.preventDefault();
        void handleToggleMode({ fromKeyboard: true });
      } else if (keyLower === 'f' && !e.shiftKey && !e.altKey && showNoteToolbarRef.current) {
        const targetEl = e.target as HTMLElement | null;
        if (!targetEl?.closest('.vault-chat-panel, .notes-floating-chat, [role="dialog"]')) {
          e.preventDefault();
          focusNoteFindInput();
        }
      } else if (
        keyLower === 'r' &&
        !e.shiftKey &&
        !e.altKey &&
        showNoteToolbarRef.current &&
        canReplaceNoteRef.current
      ) {
        const targetEl = e.target as HTMLElement | null;
        if (!targetEl?.closest('.vault-chat-panel, .notes-floating-chat, [role="dialog"]')) {
          e.preventDefault();
          openNoteReplaceRef.current();
        }
      } else if (keyLower === 's' && doc && hasEditorPane) {
        e.preventDefault();
        cancelDebounce();
        void runSave();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    active,
    breakout,
    doc,
    hasEditorPane,
    cancelDebounce,
    runSave,
    handleToggleChatPanel,
    loadLinkIndexData,
    toggleOutline,
    handleToggleBreakoutTree,
    handleToggleBreakoutZen,
    handleHistoryStep,
    handleCloseActiveNoteTab,
    handleCycleNoteTab,
    handleToggleMode,
    handleToggleSplit,
    focusNoteFindInput,
  ]);

  const handleChatPromptSent = useCallback(() => {
    // PA-191: Selection context is one-shot per prompt so subsequent prompts
    // never silently re-send up to 8,000 chars of an earlier selection.
    setNoteSelection(null);
    setNoteSelectionAnchor(null);
    setSelectionChipDismissed(false);
  }, []);

  const flushDirtyDraftForChat = useCallback(() => {
    // PA-191: When focus moves into the AI chat panel while the open note has a
    // debounced unsaved draft, flush the save immediately so disk line numbers
    // match the editor's current selection before the agent reads the file.
    if (!activePathRef.current || !isEditableNotePath(activePathRef.current)) return;
    if (conflictRef.current || inFlightSaveRef.current) return;
    if (draftRef.current !== savedContentRef.current) {
      cancelDebounce();
      void runSave();
    }
  }, [cancelDebounce, runSave]);

  // PA-263: "Promote to full tab" from a breakout chat panel opens the chat in
  // the main app using the same opener / new-tab / in-place logic as "Open in
  // full app" (the breakout itself has no session tab strip).
  const handlePromoteSession = useCallback(
    (sessionId: string): void => {
      if (!breakout) {
        onOpenSession?.(sessionId);
        return;
      }
      if (!isDesktopRef.current) {
        void guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
          openRouteInFullApp({
            route: { name: 'terminal', sessionId },
            hostId: hostSegment,
            isDesktop: false,
            ...(onOpenSession ? { onNavigateInPlace: () => onOpenSession(sessionId) } : {}),
          });
        });
        return;
      }
      flushDirtyDraftForChat();
      openRouteInFullApp({
        route: { name: 'terminal', sessionId },
        hostId: hostSegment,
        isDesktop: true,
        ...(onOpenSession ? { onNavigateInPlace: () => onOpenSession(sessionId) } : {}),
      });
    },
    [breakout, hostSegment, onOpenSession, guardBeforeLeavingNote, flushDirtyDraftForChat],
  );

  const handlePromotePlannerChat = useCallback(
    (chatId: string): void => {
      if (!breakout) {
        onOpenPlannerChat(chatId);
        return;
      }
      if (!isDesktopRef.current) {
        void guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
          openRouteInFullApp({
            route: { name: 'planner-chat', chatId },
            hostId: hostSegment,
            isDesktop: false,
            onNavigateInPlace: () => onOpenPlannerChat(chatId),
          });
        });
        return;
      }
      flushDirtyDraftForChat();
      openRouteInFullApp({
        route: { name: 'planner-chat', chatId },
        hostId: hostSegment,
        isDesktop: true,
        onNavigateInPlace: () => onOpenPlannerChat(chatId),
      });
    },
    [breakout, hostSegment, onOpenPlannerChat, guardBeforeLeavingNote, flushDirtyDraftForChat],
  );

  const handleDraftChange = (nextValue: string): void => {
    setDraft(nextValue);
    draftRef.current = nextValue;
    // PA-191: Editing invalidates previously captured selection line numbers.
    setNoteSelection(null);
    // PA-248: Starting to edit a preview tab promotes it to permanent.
    if (isDesktopRef.current && nextValue !== savedContentRef.current) {
      const currentTab = getActiveNoteTab(noteTabsStateRef.current);
      if (currentTab?.preview) {
        applyNoteTabsAction({ type: 'promotePreview', id: currentTab.id });
      }
    }
    if (conflictRef.current) return;
    if (nextValue === savedContentRef.current) {
      cancelDebounce();
      setSaveState('saved');
      return;
    }
    setSaveState('dirty');
    cancelDebounce();
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      void runSave();
    }, AUTOSAVE_DEBOUNCE_MS);
  };

  const scrollToHeadingInActiveNote = (heading: string): void => {
    if (hasReadPaneRef.current && articleRef.current) {
      const el = articleRef.current.querySelector<HTMLElement>(`[id="${CSS.escape(headingSlug(heading))}"]`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    if (isDesktopRef.current && hasEditorPaneRef.current && cmEditorRef.current) {
      cmEditorRef.current.scrollToHeading(heading);
    }
  };

  /**
   * Opens a note directly (tree, Quick Switcher, backlinks, chat, Calendar,
   * pinned dashboard, Trash restore, attachment upload, or Ctrl/Cmd+click link).
   * Always resets the target tab's trail (or phone trail) to `[targetPath]`.
   */
  const openNoteDirect = async (
    targetPath: string,
    opts?: {
      mode?: 'preview' | 'permanent';
      heading?: string | null;
      preserveMode?: boolean;
      forceNew?: boolean;
    },
  ): Promise<void> => {
    const openMode = opts?.mode ?? 'permanent';
    const isSameActive =
      targetPath === notePath && (!noteTabsEnabledRef.current || getActiveNoteTab(noteTabsStateRef.current)?.path === targetPath);
    if (isSameActive) {
      if (opts?.heading) scrollToHeadingInActiveNote(opts.heading);
      if (noteTabsEnabledRef.current) {
        applyNoteTabsAction({
          type: openMode === 'permanent' ? 'openPermanent' : 'openPreview',
          path: targetPath,
        });
      } else {
        updatePhoneNavHistory(() => singleEntryNoteHistory(targetPath));
      }
      return;
    }
    await guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
      if (opts?.heading) setPendingHeading({ path: targetPath, heading: opts.heading });
      if (!opts?.preserveMode) {
        setMode('read');
      }
      if (noteTabsEnabledRef.current) {
        applyNoteTabsAction({
          type: openMode === 'permanent' ? 'openPermanent' : 'openPreview',
          path: targetPath,
          ...(opts?.forceNew ? { forceNew: true } : {}),
          dirtyTabId: getDirtyTabId(),
        });
      } else {
        updatePhoneNavHistory(() => singleEntryNoteHistory(targetPath));
      }
      navigateInternalPath(targetPath);
    });
  };

  /**
   * Navigates via an in-note link / wikilink. Normal clicks navigate inside the
   * current tab and extend its link trail; clicks from a pinned note or
   * Ctrl/Cmd+click / middle-click open in a separate permanent tab with a fresh
   * trail (no breadcrumb back to the source note).
   */
  const handleLinkNavigation = async (
    targetPath: string,
    heading?: string | null,
    opts?: { preserveMode?: boolean; newTab?: boolean },
  ): Promise<void> => {
    const activeTab = noteTabsEnabledRef.current ? getActiveNoteTab(noteTabsStateRef.current) : null;
    const isCurrentNotePinned = Boolean(
      activeTab?.pinned ||
        (notePath && entriesRef.current.some((e) => !e.isDir && e.path === notePath && e.pinned)),
    );
    if (noteTabsEnabledRef.current && (opts?.newTab || isCurrentNotePinned)) {
      if (targetPath === notePath) {
        if (heading) scrollToHeadingInActiveNote(heading);
        return;
      }
      await openNoteDirect(targetPath, {
        mode: 'permanent',
        ...(heading !== undefined ? { heading } : {}),
        ...(opts?.preserveMode !== undefined ? { preserveMode: opts.preserveMode } : {}),
      });
      return;
    }
    if (targetPath === notePath) {
      if (heading) scrollToHeadingInActiveNote(heading);
      return;
    }
    await guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
      if (heading) setPendingHeading({ path: targetPath, heading });
      if (!opts?.preserveMode) {
        setMode('read');
      }
      if (noteTabsEnabledRef.current) {
        applyNoteTabsAction({
          type: 'navigateLink',
          path: targetPath,
          dirtyTabId: getDirtyTabId(),
        });
      } else {
        updatePhoneNavHistory((prev) => {
          const base =
            prev.entries.length > 0
              ? prev
              : activePathRef.current
                ? singleEntryNoteHistory(activePathRef.current)
                : prev;
          return pushNoteHistory(base, targetPath);
        });
      }
      navigateInternalPath(targetPath);
    });
  };

  const openCreatedNoteInTab = (createdPath: string): void => {
    if (isDesktopRef.current) {
      applyNoteTabsAction({
        type: 'openPermanent',
        path: createdPath,
        resetTrail: true,
      });
    } else {
      updatePhoneNavHistory(() => singleEntryNoteHistory(createdPath));
    }
    navigateInternalPath(createdPath);
  };

  const handleCreateNote = async (relPath: string, initialContent = ''): Promise<void> => {
    await guardBeforeLeavingNote('Discard unsaved conflict edits?', async () => {
      const created = await api.createNote(vaultId, { path: relPath, content: initialContent });
      await loadTree();
      emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
      activePathRef.current = created.path;
      skipNextLoadPathRef.current = created.path;
      setDoc(created);
      setDraft(created.content);
      draftRef.current = created.content;
      savedContentRef.current = created.content;
      versionRef.current = created.version;
      setConflict(null);
      setSaveState('saved');
      setMode(lastEditModeRef.current);
      openCreatedNoteInTab(created.path);
    });
  };

  /** PA-206: Creates a new Obsidian Kanban board in the plugin's own template shape and opens it in Board view. */
  const handleCreateBoard = async (relPath: string): Promise<void> => {
    await guardBeforeLeavingNote('Discard unsaved conflict edits?', async () => {
      const created = await api.createNote(vaultId, {
        path: relPath,
        content: createNewKanbanBoardMarkdown(),
      });
      await loadTree();
      emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
      activePathRef.current = created.path;
      skipNextLoadPathRef.current = created.path;
      setDoc(created);
      setDraft(created.content);
      draftRef.current = created.content;
      savedContentRef.current = created.content;
      versionRef.current = created.version;
      setConflict(null);
      setSaveState('saved');
      setCustomViewBypass(false);
      setMode('read');
      openCreatedNoteInTab(created.path);
    });
  };

  /** PA-296 / PA-300: Creates a PDF, generated planner, or blank/paper Ink Notebook and opens it in Notebook view. */
  const handleCreateNotebook = async (payload: CreateNotebookRequestPayload): Promise<void> => {
    await guardBeforeLeavingNote('Discard unsaved conflict edits?', async () => {
      const created = await submitCreateNotebookPayload(api, vaultId, payload);
      await loadTree();
      emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
      setCustomViewBypass(false);
      setMode('read');
      openCreatedNoteInTab(created.notebook.path);
    });
  };

  /** PA-209: Creates a new Excalidraw drawing in the plugin's configured encoding and opens it in Drawing view. */
  const handleCreateDrawing = async (relPath: string): Promise<void> => {
    await guardBeforeLeavingNote('Discard unsaved conflict edits?', async () => {
      const created = await api.createNote(vaultId, {
        path: relPath,
        content: createNewExcalidrawContent(vault?.excalidrawConfig),
      });
      await loadTree();
      emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
      activePathRef.current = created.path;
      skipNextLoadPathRef.current = created.path;
      setDoc(created);
      setDraft(created.content);
      draftRef.current = created.content;
      savedContentRef.current = created.content;
      versionRef.current = created.version;
      setConflict(null);
      setSaveState('saved');
      setCustomViewBypass(false);
      setMode('read');
      openCreatedNoteInTab(created.path);
    });
  };

  /** PA-210: Creates a new JSON Canvas (`.canvas`) file and opens it in Canvas view. */
  const handleCreateCanvas = async (relPath: string): Promise<void> => {
    await guardBeforeLeavingNote('Discard unsaved conflict edits?', async () => {
      const created = await api.createNote(vaultId, {
        path: relPath,
        content: createNewCanvasContent(),
      });
      await loadTree();
      emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
      activePathRef.current = created.path;
      skipNextLoadPathRef.current = created.path;
      setDoc(created);
      setDraft(created.content);
      draftRef.current = created.content;
      savedContentRef.current = created.content;
      versionRef.current = created.version;
      setConflict(null);
      setSaveState('saved');
      setCustomViewBypass(false);
      setMode('read');
      openCreatedNoteInTab(created.path);
    });
  };

  /** PA-211: Creates a new dashboard note from starter template, pins it in `vault.json`, and opens it. */
  const handleCreateDashboard = async (relPath: string): Promise<void> => {
    await guardBeforeLeavingNote('Discard unsaved conflict edits?', async () => {
      const title = stripMarkdownExtension(relPath.split('/').pop() ?? 'Dashboard');
      const created = await api.createNote(vaultId, {
        path: relPath,
        content: createNewDashboardMarkdown(title),
      });
      try {
        const cfg = await api.getVaultConfig(vaultId);
        if (!cfg.readOnly && !cfg.readOnlySections.includes('dashboards')) {
          const current = normalizeVaultDashboardsConfig(cfg.config.dashboards);
          if (!current.pinned.some((p) => p.path === created.path)) {
            const updated = await api.patchVaultConfig(vaultId, {
              baseVersion: cfg.version,
              patch: {
                dashboards: {
                  pinned: [...current.pinned, { path: created.path }],
                  ...(current.landingPage ? { landingPage: true } : {}),
                },
              },
            });
            setVaultConfig(updated);
          }
        }
      } catch {
        // Non-fatal: dashboard note was created even if pinning failed transiently.
      }
      await loadTree();
      emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
      activePathRef.current = created.path;
      skipNextLoadPathRef.current = created.path;
      setDoc(created);
      setDraft(created.content);
      draftRef.current = created.content;
      savedContentRef.current = created.content;
      versionRef.current = created.version;
      setConflict(null);
      setSaveState('saved');
      setCustomViewBypass(false);
      setMode('read');
      openCreatedNoteInTab(created.path);
    });
  };

  /** PA-206: Syncs explicit baseVersion saves made by a registered view (e.g. KanbanBoardView) without triggering autosave. */
  const handleCustomViewNoteSaved = useCallback(
    (saved: { content: string; version: string }) => {
      cancelDebounce();
      if (isDesktopRef.current) {
        const currentTab = getActiveNoteTab(noteTabsStateRef.current);
        if (currentTab?.preview) {
          applyNoteTabsAction({ type: 'promotePreview', id: currentTab.id });
        }
      }
      setDoc((prev) => (prev ? { ...prev, content: saved.content, version: saved.version } : prev));
      setDraft(saved.content);
      draftRef.current = saved.content;
      savedContentRef.current = saved.content;
      versionRef.current = saved.version;
      setConflict(null);
      setSaveState('saved');
    },
    [cancelDebounce, applyNoteTabsAction],
  );

  const handleCreateNoteFromLink = (rawTarget: string): void => {
    if (!vault || !rawTarget) return;
    const newPath = resolveNewNotePath(rawTarget, vault.obsidianConfig, notePath ?? null);
    const title = stripMarkdownExtension(newPath.split('/').pop() ?? rawTarget);
    void handleCreateNote(newPath, `# ${title}\n\n`).catch((err) => {
      onApiError(err);
      setNoteError(err instanceof ApiError ? err.message : 'Could not create note.');
    });
  };

  const handleUploadPastedImage = useCallback(
    async (file: File): Promise<NoteAttachmentUploadResponse> => {
      const res = await api.uploadNoteAttachment(vaultId, file, {
        ...(activePathRef.current ? { notePath: activePathRef.current } : {}),
        ...(file.name ? { name: file.name } : {}),
      });
      // Immediately include the newly landed attachment in `entries` so Live
      // Preview resolves and renders the inserted embed without waiting for SSE.
      setEntries((prev) => {
        if (prev.some((e) => e.path === res.path)) return prev;
        const synthetic: DocFileEntry = {
          path: res.path,
          name: res.name,
          isDir: false,
          size: res.size,
          mtimeMs: res.mtimeMs,
          kind: 'other',
          extractStatus: 'none',
          extractError: null,
          extractedChars: null,
          pages: null,
          totalPages: null,
          truncated: false,
        };
        return [...prev, synthetic];
      });
      scheduleTreeRefresh();
      return res;
    },
    [api, vaultId, scheduleTreeRefresh],
  );

  const resolveVaultDownloadUrl = useCallback(
    (relPath: string, inline?: boolean) => api.docWorkspaceFileDownloadUrl(vaultId, relPath, inline),
    [api, vaultId],
  );

  const handleOpenAttachmentQuickLook = useCallback(
    (relPath: string, explicitMime?: string | null) => {
      if (!nativeBridge.capabilities.quickLook) return;
      const filename = relPath.split('/').pop() ?? relPath;
      const mimeType = inferQuickLookMimeType(filename, explicitMime);
      if (!mimeType) return;
      const url = api.docWorkspaceFileDownloadUrl(vaultId, relPath, true);
      void nativeBridge
        .openQuickLook({
          url,
          filename,
          mimeType,
          allowMarkup: supportsQuickLookMarkup(mimeType),
        })
        .then(async (result) => {
          if (result.status === 'done') {
            const annotated = quickLookResultToFile(result);
            if (!annotated) return;
            try {
              const saved = await handleUploadPastedImage(annotated);
              nativeBridge.showToast({
                kind: 'success',
                message: `Saved ${saved.name}`,
              });
            } catch (err) {
              onApiError(err);
              setNoteError(err instanceof ApiError ? err.message : 'Could not save annotated file.');
            }
          } else {
            const msg = describeQuickLookError(result);
            if (msg) setNoteError(msg);
          }
        });
    },
    [api, vaultId, handleUploadPastedImage, onApiError],
  );

  const handleCreateFolder = async (relPath: string): Promise<void> => {
    await api.mkdirDocWorkspaceFile(vaultId, { path: relPath });
    await loadTree();
  };

  const handlePreviewRename = async (
    fromPath: string,
    toPath: string,
  ): Promise<NoteRenamePreviewResponse> => {
    return api.previewVaultRename(vaultId, { fromPath, toPath });
  };

  const handleRenameEntry = async (
    fromPath: string,
    toPath: string,
    updateLinks = true,
  ): Promise<void> => {
    const affectsOpenNote =
      Boolean(notePath) &&
      (notePath === fromPath || (notePath !== undefined && notePath.startsWith(`${fromPath}/`)));

    // Never silently drop a conflict draft when renaming the open note or its folder.
    if (affectsOpenNote && conflictRef.current) {
      setNoteError('Resolve or reload the active edit conflict before renaming this note.');
      return;
    }

    // Flush dirty edits on the open note before renaming/rewriting so nothing is lost.
    if (doc && activePathRef.current && (draftRef.current !== savedContentRef.current || inFlightSaveRef.current)) {
      cancelDebounce();
      const ok = await runSave();
      if (!ok) return;
    }

    let res;
    try {
      res = await api.renameVaultEntry(vaultId, { fromPath, toPath, updateLinks });
    } catch (err) {
      if (err instanceof ApiError && err.partialRename) {
        setLastRenameUndo({
          changeId: err.partialRename.changeId,
          fromPath: err.partialRename.fromPath,
          toPath: err.partialRename.toPath,
          isDir: err.partialRename.isDir,
          affectedCount: err.partialRename.rolledBackPaths.length,
          linkCount: 0,
          partiallyApplied: true,
          partialDetail: err.message,
          skippedConflicts: err.partialRename.skippedRollbackConflicts.map((c) => ({
            relPath: c.relPath,
            reason: c.reason,
          })),
        });
        const [freshEntries] = await Promise.all([loadTree(), loadLinkIndexData()]);
        if (freshEntries) {
          const entryPaths = new Set(freshEntries.map((e) => e.path));
          const pr = err.partialRename;
          // Rewrite any open tabs and per-tab/phone trail entries whose files actually moved on disk.
          if (pr.isDir) {
            const prefix = `${pr.fromPath}/`;
            const candidateOldPaths = new Set<string>();
            for (const tab of noteTabsStateRef.current.tabs) {
              if (tab.path.startsWith(prefix)) candidateOldPaths.add(tab.path);
              for (const entry of tab.history.entries) {
                if (entry.startsWith(prefix)) candidateOldPaths.add(entry);
              }
            }
            for (const entry of phoneNavHistoryRef.current.entries) {
              if (entry.startsWith(prefix)) candidateOldPaths.add(entry);
            }
            for (const oldPath of candidateOldPaths) {
              const candidate = `${pr.toPath}/${oldPath.slice(prefix.length)}`;
              if (!entryPaths.has(oldPath) && entryPaths.has(candidate)) {
                applyNoteTabsAction({ type: 'renamePath', fromPath: oldPath, toPath: candidate, isDir: false });
                updatePhoneNavHistory((prev) => rewriteHistoryPaths(prev, oldPath, candidate, false));
              }
            }
          } else if (!entryPaths.has(pr.fromPath) && entryPaths.has(pr.toPath)) {
            applyNoteTabsAction({ type: 'renamePath', fromPath: pr.fromPath, toPath: pr.toPath, isDir: false });
            updatePhoneNavHistory((prev) => rewriteHistoryPaths(prev, pr.fromPath, pr.toPath, false));
          }
          if (notePath) {
            if (notePath === pr.fromPath && !entryPaths.has(notePath) && entryPaths.has(pr.toPath)) {
              updatePhoneNavHistory((prev) =>
                rewriteHistoryPaths(prev, pr.fromPath, pr.toPath, false),
              );
              activePathRef.current = pr.toPath;
              navigateInternalPath(pr.toPath);
            } else if (notePath.startsWith(`${pr.fromPath}/`)) {
              const nextNote = `${pr.toPath}/${notePath.slice(pr.fromPath.length + 1)}`;
              if (!entryPaths.has(notePath) && entryPaths.has(nextNote)) {
                updatePhoneNavHistory((prev) =>
                  rewriteHistoryPaths(prev, pr.fromPath, pr.toPath, true),
                );
                activePathRef.current = nextNote;
                navigateInternalPath(nextNote);
              }
            } else if (entryPaths.has(notePath)) {
              await reloadActiveNoteInPlace(notePath, false).catch(() => undefined);
            }
          }
        }
        scheduleBacklinksRefresh();
      }
      throw err;
    }
    setLastRenameUndo({
      changeId: res.changeId,
      fromPath: res.fromPath,
      toPath: res.toPath,
      isDir: res.isDir,
      affectedCount: res.updatedNotePaths.length,
      linkCount: res.totalLinkUpdates,
    });
    applyNoteTabsAction({
      type: 'renamePath',
      fromPath: res.fromPath,
      toPath: res.toPath,
      isDir: res.isDir,
    });
    updatePhoneNavHistory((prev) => rewriteHistoryPaths(prev, res.fromPath, res.toPath, res.isDir));
    await Promise.all([loadTree(), loadLinkIndexData()]);
    if (notePath === res.fromPath) {
      activePathRef.current = res.toPath;
      navigateInternalPath(res.toPath);
    } else if (notePath && notePath.startsWith(`${res.fromPath}/`)) {
      const nextNote = `${res.toPath}/${notePath.slice(res.fromPath.length + 1)}`;
      activePathRef.current = nextNote;
      navigateInternalPath(nextNote);
    } else if (notePath && res.updatedNotePaths.includes(notePath)) {
      await reloadActiveNoteInPlace(notePath, false);
    }
    scheduleBacklinksRefresh();
  };

  const handleUndoLastRename = async (confirmConflicts = false): Promise<void> => {
    if (!lastRenameUndo || undoingRename) return;
    setUndoingRename(true);
    setConfirmForceUndoOpen(false);
    const target = lastRenameUndo;

    const followUndoneNote = async (
      restoredSet: ReadonlySet<string> | null,
      freshEntries: DocFileEntry[] | null,
      assumeRestoredIfUnknown: boolean,
    ): Promise<void> => {
      const entryPaths = freshEntries ? new Set(freshEntries.map((e) => e.path)) : null;
      // Follow restored paths for every open desktop note tab (not just the active one).
      for (const tab of noteTabsStateRef.current.tabs) {
        if (tab.path === target.toPath) {
          const restored =
            restoredSet !== null
              ? restoredSet.has(target.fromPath)
              : entryPaths !== null
                ? !entryPaths.has(target.toPath) && entryPaths.has(target.fromPath)
                : assumeRestoredIfUnknown;
          if (restored) {
            applyNoteTabsAction({
              type: 'renamePath',
              fromPath: target.toPath,
              toPath: target.fromPath,
              isDir: false,
            });
          }
        } else if (tab.path.startsWith(`${target.toPath}/`)) {
          const restoredPath = `${target.fromPath}/${tab.path.slice(target.toPath.length + 1)}`;
          const restored =
            restoredSet !== null
              ? restoredSet.has(restoredPath)
              : entryPaths !== null
                ? !entryPaths.has(tab.path) && entryPaths.has(restoredPath)
                : assumeRestoredIfUnknown;
          if (restored) {
            applyNoteTabsAction({
              type: 'renamePath',
              fromPath: tab.path,
              toPath: restoredPath,
              isDir: false,
            });
          }
        }
      }
      if (notePath === target.toPath) {
        const restored =
          restoredSet !== null
            ? restoredSet.has(target.fromPath)
            : entryPaths !== null
              ? !entryPaths.has(target.toPath) && entryPaths.has(target.fromPath)
              : assumeRestoredIfUnknown;
        if (restored) {
          updatePhoneNavHistory((prev) => rewriteHistoryPaths(prev, target.toPath, target.fromPath, false));
          activePathRef.current = target.fromPath;
          navigateInternalPath(target.fromPath);
        }
      } else if (notePath && notePath.startsWith(`${target.toPath}/`)) {
        const restoredPath = `${target.fromPath}/${notePath.slice(target.toPath.length + 1)}`;
        const restored =
          restoredSet !== null
            ? restoredSet.has(restoredPath)
            : entryPaths !== null
              ? !entryPaths.has(notePath) && entryPaths.has(restoredPath)
              : assumeRestoredIfUnknown;
        if (restored) {
          updatePhoneNavHistory((prev) => rewriteHistoryPaths(prev, notePath, restoredPath, false));
          activePathRef.current = restoredPath;
          navigateInternalPath(restoredPath);
        }
      } else if (notePath) {
        const shouldReload =
          restoredSet !== null
            ? restoredSet.has(notePath)
            : entryPaths !== null
              ? entryPaths.has(notePath)
              : assumeRestoredIfUnknown;
        if (shouldReload) {
          await reloadActiveNoteInPlace(notePath, false).catch(() => undefined);
        }
      }
    };

    try {
      const res = await api.undoVaultChange(vaultId, target.changeId, { confirmConflicts });
      if (!res.ok) {
        if (res.restoredPaths.length > 0) {
          const [freshEntries] = await Promise.all([loadTree(), loadLinkIndexData()]);
          await followUndoneNote(new Set(res.restoredPaths), freshEntries, false);
          scheduleBacklinksRefresh();
        }
        if (res.skippedConflicts.length > 0) {
          const detail = `Skipped ${res.skippedConflicts.length} conflicted ${res.skippedConflicts.length === 1 ? 'path' : 'paths'}: ${res.skippedConflicts.map((c) => c.reason).join('; ')}`;
          setLastRenameUndo((prev) =>
            prev && prev.changeId === target.changeId
              ? {
                  ...prev,
                  partiallyApplied: true,
                  partialDetail: detail,
                  skippedConflicts: res.skippedConflicts.map((c) => ({
                    relPath: c.relPath,
                    reason: c.reason,
                  })),
                }
              : prev,
          );
          setNoteError(`Could not undo automatically: ${res.skippedConflicts.map((c) => c.reason).join('; ')}`);
        } else {
          setNoteError('This rename was already undone or has no restorable versions.');
        }
        return;
      }
      setLastRenameUndo(null);
      applyNoteTabsAction({
        type: 'renamePath',
        fromPath: target.toPath,
        toPath: target.fromPath,
        isDir: target.isDir,
      });
      updatePhoneNavHistory((prev) =>
        rewriteHistoryPaths(prev, target.toPath, target.fromPath, target.isDir),
      );
      const [freshEntries] = await Promise.all([loadTree(), loadLinkIndexData()]);
      await followUndoneNote(null, freshEntries, true);
      scheduleBacklinksRefresh();
    } catch (err) {
      onApiError(err);
      setNoteError(err instanceof ApiError ? err.message : 'Could not undo rename.');
      // A mid-way Phase-2 failure (DocWorkspacePartialUndoError) may have already
      // restored earlier tracks on disk; refresh the tree/index and follow any moved note
      // only when the refreshed tree confirms it actually moved.
      const [freshEntries] = await Promise.all([loadTree(), loadLinkIndexData()]).catch(
        () => [null, undefined] as const,
      );
      await followUndoneNote(null, freshEntries, false);
      scheduleBacklinksRefresh();
    } finally {
      setUndoingRename(false);
    }
  };

  const handleSelectTag = useCallback(
    async (rawTag: string) => {
      const cleaned = rawTag.trim().replace(/^#+/, '').toLowerCase();
      if (!cleaned) return;
      try {
        const res = await api.getVaultTags(vaultId, cleaned);
        setVaultTags(res.tags);
        setActiveTag(res.filteredTag ?? cleaned);
        setTagMatchingPaths(new Set(res.matchingPaths ?? []));
        setSidebarTab('files');
        setTrashOpen(false);
        if (isDesktop) {
          if (breakout) {
            updateBreakoutLayout((prev) => ({ ...prev, zen: false, treeCollapsed: false }));
          } else {
            emitVaultTagFilter({ hostId: endpoint.id, vaultId, tag: res.filteredTag ?? cleaned });
          }
        } else if (breakout) {
          setPhoneTreeSheetOpen(true);
        } else if (notePath) {
          await guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
            onSelectNote(undefined);
          });
        }
      } catch (err) {
        onApiError(err);
      }
    },
    [
      api,
      breakout,
      endpoint.id,
      vaultId,
      isDesktop,
      notePath,
      onSelectNote,
      onApiError,
      guardBeforeLeavingNote,
      updateBreakoutLayout,
    ],
  );

  const handleClearTagFilter = useCallback(() => {
    setActiveTag(null);
    setTagMatchingPaths(null);
  }, []);

  const handleDeleteEntry = async (targetPath: string): Promise<void> => {
    const isDir =
      entries.some((e) => e.path === targetPath && e.isDir) ||
      entries.some((e) => e.path.startsWith(`${targetPath}/`));
    try {
      await api.deleteDocWorkspaceFile(vaultId, targetPath);
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not delete item.');
      throw err;
    }
    const next = applyNoteTabsAction({ type: 'deletePath', path: targetPath, isDir });
    updatePhoneNavHistory((prev) => removeHistoryPaths(prev, targetPath, isDir));
    await loadTree();
    emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
    if (notePath === targetPath || (notePath && notePath.startsWith(`${targetPath}/`))) {
      activePathRef.current = null;
      conflictRef.current = false;
      savedContentRef.current = '';
      draftRef.current = '';
      setConflict(null);
      const nextActive = isDesktopRef.current ? getActiveNoteTab(next) : null;
      navigateInternalPath(nextActive?.path ?? null);
    }
  };

  const handleToggleNotePin = async (relPath: string, nextPinned: boolean): Promise<void> => {
    // A pinned note is also a pinned note tab (opened at the front if it has
    // no tab yet); unpinning it unpins its tab.
    applyNoteTabsAction({ type: 'pinPath', path: relPath, pinned: nextPinned });
    setEntries((prev) =>
      prev.map((entry) =>
        entry.path === relPath ? { ...entry, ...(nextPinned ? { pinned: true } : { pinned: undefined }) } : entry,
      ),
    );
    try {
      await api.setNotePin(vaultId, { path: relPath, pinned: nextPinned });
      emitVaultTreeChanged({ hostId: endpoint.id, vaultId, pinChanged: true });
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not update note pin.');
      await loadTree();
    }
  };

  handleToggleNotePinRef.current = handleToggleNotePin;

  const handleToggleNoteStar = async (relPath: string, nextStarred: boolean): Promise<void> => {
    setEntries((prev) =>
      prev.map((entry) =>
        entry.path === relPath
          ? { ...entry, ...(nextStarred ? { starred: true } : { starred: undefined }) }
          : entry,
      ),
    );
    try {
      await api.setNoteStar(vaultId, { path: relPath, starred: nextStarred });
      emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not update note star.');
      await loadTree();
    }
  };

  const handleRestoreTrash = async (versionId: string): Promise<void> => {
    const res = await api.restoreDocWorkspaceTrash(vaultId, versionId);
    await loadTree();
    emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
    setTrashOpen(false);
    if (res.relPath) {
      await openNoteDirect(res.relPath, { mode: 'permanent' });
    }
  };

  const handleDeleteTrashItem = async (versionId: string): Promise<void> => {
    try {
      await api.deleteDocWorkspaceTrashItem(vaultId, versionId);
      await loadTree();
      emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not delete item from trash.');
      throw err;
    }
  };

  const handleEmptyTrash = async (): Promise<void> => {
    try {
      await api.emptyDocWorkspaceTrash(vaultId);
      await loadTree();
      emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not empty trash.');
      throw err;
    }
  };

  const handleUploadAttachment = async (file: File, dir: string): Promise<void> => {
    try {
      const uploaded = await api.uploadDocWorkspaceFile(vaultId, file, { dir });
      await loadTree();
      await openNoteDirect(uploaded.path, { mode: 'permanent' });
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not upload file.');
    }
  };

  const handleArticleMouseDown = (e: React.MouseEvent<HTMLElement>): void => {
    if (e.button !== 1) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('[data-note-path]')) {
      // Prevent browser autoscroll when middle-clicking an internal note link.
      e.preventDefault();
    }
  };

  const handleArticleAuxClick = (e: React.MouseEvent<HTMLElement>): void => {
    if (e.button !== 1) return;
    const target = e.target as HTMLElement | null;
    const noteLink = target?.closest<HTMLElement>('[data-note-path]');
    if (!noteLink) return;
    e.preventDefault();
    const targetPath = noteLink.getAttribute('data-note-path');
    const heading = noteLink.getAttribute('data-note-heading');
    if (targetPath) {
      void handleLinkNavigation(targetPath, heading, { newTab: true });
    }
  };

  const handleArticleClick = (e: React.MouseEvent<HTMLElement>): void => {
    if (pencilShouldSuppressClickRef.current()) return;
    handleCodeBlockClick(e);
    const target = e.target as HTMLElement | null;
    if (!target) return;

    const noteLink = target.closest<HTMLElement>('[data-note-path]');
    if (noteLink) {
      e.preventDefault();
      const targetPath = noteLink.getAttribute('data-note-path');
      const heading = noteLink.getAttribute('data-note-heading');
      if (targetPath) {
        void handleLinkNavigation(targetPath, heading, {
          newTab: e.metaKey || e.ctrlKey,
        });
      }
      return;
    }

    const tagChip = target.closest<HTMLElement>('[data-note-tag]');
    if (tagChip) {
      e.preventDefault();
      const rawTag = tagChip.getAttribute('data-note-tag') ?? '';
      if (rawTag) void handleSelectTag(rawTag);
      return;
    }

    const createLink = target.closest<HTMLElement>('[data-note-create]');
    if (createLink && vault) {
      e.preventDefault();
      const rawTarget = createLink.getAttribute('data-note-create') ?? '';
      if (!rawTarget) return;
      const newPath = resolveNewNotePath(rawTarget, vault.obsidianConfig, notePath ?? null);
      const title = stripMarkdownExtension(newPath.split('/').pop() ?? rawTarget);
      void handleCreateNote(newPath, `# ${title}\n\n`).catch((err) => {
        onApiError(err);
        setNoteError(err instanceof ApiError ? err.message : 'Could not create note.');
      });
      return;
    }

    noteAnnotations.handleMarkClick(e);
  };

  const handleRescanVault = async (): Promise<void> => {
    setRescanning(true);
    try {
      const res = await api.rescanVault(vaultId);
      setWatcherStatus(res.watcherStatus);
      setVault((prev) => (prev ? { ...prev, watcherStatus: res.watcherStatus } : prev));
      await loadTree();
      await syncActiveNoteWithDisk();
    } catch (err) {
      onApiError(err);
      setTreeError(err instanceof ApiError ? err.message : 'Could not rescan vault.');
    } finally {
      setRescanning(false);
    }
  };

  const handleToggleCompare = (): void => {
    if (!notePath) return;
    if (compareOpen) {
      setCompareOpen(false);
      return;
    }
    setCompareOpen(true);
    void fetchCompareDiskContent(notePath);
  };

  const handleRecreateDeletedNote = async (): Promise<void> => {
    if (!notePath) return;
    setSaveState('saving');
    setSaveError(null);
    try {
      const created = await api.createNote(vaultId, { path: notePath, content: draftRef.current });
      if (activePathRef.current !== notePath) return;
      setDoc(created);
      savedContentRef.current = created.content;
      versionRef.current = created.version;
      setConflict(null);
      setCompareOpen(false);
      setDeletedNotice(null);
      setSaveState('saved');
      scheduleTreeRefresh();
    } catch (err) {
      onApiError(err);
      setSaveError(err instanceof ApiError ? err.message : 'Could not recreate note.');
      setSaveState('error');
    }
  };

  const handleSaveRenamedToNew = async (toPath: string, baseVersion: string): Promise<void> => {
    setSaveState('saving');
    setSaveError(null);
    const prevPath = activePathRef.current;
    try {
      const res = await api.saveNote(vaultId, {
        path: toPath,
        content: draftRef.current,
        baseVersion,
      });
      activePathRef.current = toPath;
      skipNextLoadPathRef.current = toPath;
      if (prevPath) {
        applyNoteTabsAction({ type: 'renamePath', fromPath: prevPath, toPath, isDir: false });
        updatePhoneNavHistory((prev) => rewriteHistoryPaths(prev, prevPath, toPath, false));
      }
      savedContentRef.current = draftRef.current;
      versionRef.current = res.version;
      setDoc((prev) =>
        prev
          ? {
              ...prev,
              path: toPath,
              name: toPath.split('/').pop() ?? prev.name,
              content: draftRef.current,
              version: res.version,
              size: res.size,
              mtimeMs: res.mtimeMs,
            }
          : prev,
      );
      setConflict(null);
      setCompareOpen(false);
      setSaveState('saved');
      navigateInternalPath(toPath);
      scheduleTreeRefresh();
    } catch (err) {
      onApiError(err);
      setSaveError(err instanceof ApiError ? err.message : 'Could not save to renamed path.');
      setSaveState('error');
    }
  };

  const handleSaveRenamedAtOld = async (fromPath: string): Promise<void> => {
    setSaveState('saving');
    setSaveError(null);
    try {
      const created = await api.createNote(vaultId, { path: fromPath, content: draftRef.current });
      if (activePathRef.current !== fromPath) return;
      setDoc(created);
      savedContentRef.current = created.content;
      versionRef.current = created.version;
      setConflict(null);
      setCompareOpen(false);
      setSaveState('saved');
      scheduleTreeRefresh();
    } catch (err) {
      onApiError(err);
      setSaveError(err instanceof ApiError ? err.message : 'Could not save at original path.');
      setSaveState('error');
    }
  };

  const handleToggleAutoApproveEdits = async (): Promise<void> => {
    if (!vault || !vault.versionStoreAvailable || togglingAutoApprove) return;
    setTogglingAutoApprove(true);
    setActionsMenuOpen(false);
    try {
      const updated = await api.updateVault(vault.id, {
        autoApproveEdits: !vault.autoApproveEdits,
      });
      setVault(updated);
    } catch (err) {
      onApiError(err);
      setNoteError(err instanceof ApiError ? err.message : 'Could not update auto-approve setting.');
    } finally {
      setTogglingAutoApprove(false);
    }
  };

  const handleChatTurnComplete = useCallback(() => {
    scheduleTreeRefresh();
    refreshAnnotationsRef.current();
    if (watcherStatus?.state === 'degraded') {
      void syncActiveNoteWithDisk();
    }
  }, [scheduleTreeRefresh, watcherStatus?.state, syncActiveNoteWithDisk]);

  const handleChatUndoCompleted = useCallback(() => {
    scheduleTreeRefresh();
    refreshAnnotationsRef.current();
    void syncActiveNoteWithDisk();
  }, [scheduleTreeRefresh, syncActiveNoteWithDisk]);

  const handleOpenNoteFromChat = useCallback(
    (targetPath: string, heading?: string | null) => {
      void openNoteDirect(targetPath, {
        mode: 'permanent',
        ...(heading ? { heading } : {}),
      });
      if (!isDesktop) {
        setChatPanelOpen(false);
      }
    },
    [isDesktop, setChatPanelOpen, notePath, doc],
  );

  const vaultFilePaths = useMemo(() => {
    const files = entries.filter((e) => !e.isDir).map((e) => e.path);
    files.sort((a, b) => {
      const aMd = isMarkdownPath(a) ? 0 : 1;
      const bMd = isMarkdownPath(b) ? 0 : 1;
      if (aMd !== bMd) return aMd - bMd;
      return a.localeCompare(b);
    });
    return files;
  }, [entries]);

  const activeNoteContext = useMemo<ActiveNoteContext>(
    () => ({
      notePath: notePath ?? null,
      includeNotePath: Boolean(notePath) && !noteChipDismissed,
      selection: noteSelection,
      includeSelection: Boolean(noteSelection) && !selectionChipDismissed,
      selectionAnchor: noteSelectionAnchor,
      notebookPage: notebookPageContext,
    }),
    [
      notePath,
      noteChipDismissed,
      noteSelection,
      selectionChipDismissed,
      noteSelectionAnchor,
      notebookPageContext,
    ],
  );

  // PA-297: Resolve `#/notes/<vaultId>?date=today` when no explicit note path is given
  useEffect(() => {
    if (!initialDate || notePath) return;
    const key = `${vaultId}|${initialDate}`;
    if (deepLinkResolvedRef.current === key) return;
    deepLinkResolvedRef.current = key;
    const dateArg = initialDate === 'today' ? undefined : initialDate;
    void api
      .getInkNotebookDailyLinks(vaultId, dateArg)
      .then((res) => {
        const firstPlanner = res.plannerMatches[0];
        if (firstPlanner) {
          setPendingNotebookJump({
            notebookPath: firstPlanner.notebookPath,
            page: firstPlanner.page,
            date: firstPlanner.date,
            seq: ++notebookJumpSeqRef.current,
          });
          onSelectNote(firstPlanner.notebookPath);
        } else if (res.dailyNoteExists && res.dailyNotePath) {
          onSelectNote(res.dailyNotePath);
        }
      })
      .catch(() => {});
  }, [api, vaultId, initialDate, notePath, onSelectNote]);

  // PA-297: When viewing a dated markdown note (`YYYY-MM-DD`), resolve matching planner pages
  const activeNoteDayIso = useMemo(() => {
    if (!notePath || isInkNotebookPath(notePath)) return null;
    const m = /\b(\d{4}-\d{2}-\d{2})\b/.exec(notePath);
    return m?.[1] ?? null;
  }, [notePath]);

  useEffect(() => {
    if (!activeNoteDayIso) {
      setDailyPlannerLinks(null);
      return;
    }
    const ac = new AbortController();
    void api
      .getInkNotebookDailyLinks(vaultId, activeNoteDayIso, ac.signal)
      .then((res) => {
        if (!ac.signal.aborted) setDailyPlannerLinks(res);
      })
      .catch(() => {});
    return () => ac.abort();
  }, [api, vaultId, activeNoteDayIso]);

  // Reset text sticker tray and page context on switching away from current note
  useEffect(() => {
    setTextStickerTrayOpen(false);
    if (!notePath || !isInkNotebookPath(notePath)) {
      setNotebookPageContext(null);
    }
  }, [notePath]);

  const handleInsertStickerInTextNote = useCallback(
    (embedText: string) => {
      if (cmEditorRef.current) {
        const cur = draftRef.current ?? '';
        const sel = cmEditorRef.current.getSelection();
        const insertAt = Math.max(0, Math.min(cur.length, sel.end));
        const nextContent = cur.slice(0, sel.start) + embedText + cur.slice(insertAt);
        const caret = sel.start + embedText.length;
        cmEditorRef.current.applyExternalContent(
          nextContent,
          { start: caret, end: caret },
          cmEditorRef.current.getScrollTop(),
          true,
        );
        handleDraftChange(nextContent);
        return;
      }
      if (editorTextareaRef.current) {
        const ta = editorTextareaRef.current;
        const cur = ta.value;
        const s = ta.selectionStart ?? cur.length;
        const end = ta.selectionEnd ?? s;
        const nextContent = cur.slice(0, s) + embedText + cur.slice(end);
        handleDraftChange(nextContent);
        return;
      }
      const cur = draftRef.current ?? savedContentRef.current ?? '';
      const sep = cur && !cur.endsWith('\n') ? '\n' : '';
      handleDraftChange(`${cur}${sep}${embedText}\n`);
    },
    [],
  );

  const handleNewPocketChatHere = async (): Promise<void> => {
    if (!vault) return;
    setActionsMenuOpen(false);
    try {
      const workspacesRes = await api.listPlannerWorkspaces();
      const defaultAgent =
        workspacesRes.workspaces.find((w) => w.isDefault) ?? workspacesRes.workspaces[0];
      const chat = await api.createPlannerChat({
        ...(defaultAgent ? { workspaceId: defaultAgent.id } : {}),
        docWorkspaceId: vault.id,
      });
      onOpenPlannerChat(chat.id);
    } catch (err) {
      onApiError(err);
      setNoteError(err instanceof ApiError ? err.message : 'Could not create Pocket Agent chat.');
    }
  };

  const handleSyncNow = async (): Promise<void> => {
    if (syncingNow) return;
    setSyncingNow(true);
    setSyncActionError(null);
    try {
      const res = await api.syncVaultNow(vaultId);
      setSyncStatus(res.syncStatus);
      setVault((prev) => (prev ? { ...prev, syncStatus: res.syncStatus } : prev));
    } catch (err) {
      onApiError(err);
      setSyncActionError(err instanceof ApiError ? err.message : 'Could not sync vault.');
    } finally {
      setSyncingNow(false);
    }
  };

  const handleTogglePauseSync = async (): Promise<void> => {
    const nextPaused = !(syncStatus?.paused ?? false);
    setSyncActionError(null);
    try {
      const updated = await api.updateVault(vaultId, { syncPaused: nextPaused });
      setVault(updated);
      if (updated.syncStatus) setSyncStatus(updated.syncStatus);
    } catch (err) {
      onApiError(err);
      setSyncActionError(err instanceof ApiError ? err.message : 'Could not update sync pause state.');
    }
  };

  const handleIntervalChange = async (seconds: number): Promise<void> => {
    setSyncActionError(null);
    try {
      const updated = await api.updateVault(vaultId, { syncIntervalSeconds: seconds });
      setVault(updated);
      if (updated.syncStatus) setSyncStatus(updated.syncStatus);
    } catch (err) {
      onApiError(err);
      setSyncActionError(err instanceof ApiError ? err.message : 'Could not update sync interval.');
    }
  };

  const handleDiscardWorktree = async (branch: string): Promise<void> => {
    setSyncActionError(null);
    try {
      await api.discardVaultWorktree(vaultId, { branch });
      setConfirmDiscardBranch(null);
      await loadWorktrees();
    } catch (err) {
      onApiError(err);
      setSyncActionError(err instanceof ApiError ? err.message : 'Could not discard worktree.');
    }
  };

  const handleAskAgentResolvePocket = async (prompt: string): Promise<void> => {
    if (!vault) return;
    setConflictDialogOpen(false);
    void navigator.clipboard?.writeText(prompt).catch(() => undefined);
    await handleNewPocketChatHere();
  };

  const handleAskAgentResolveCoding = (cwd: string, prompt: string): void => {
    setConflictDialogOpen(false);
    void navigator.clipboard?.writeText(prompt).catch(() => undefined);
    onComposeInVault(cwd);
  };

  const syncBadge = describeVaultSyncBadge(syncStatus);

  const aliasesByPath = useMemo(() => {
    const map = new Map<string, readonly string[]>();
    for (const item of indexNotes) {
      if (item.aliases.length > 0) {
        map.set(item.path, item.aliases);
      }
    }
    return map;
  }, [indexNotes]);

  // Debounce live preview rendering slightly while typing in Split view so
  // heavy markdown/Mermaid/annotation re-renders stay silky smooth without
  // waiting for the 800ms disk autosave. In non-split mode `previewSource`
  // reads `markdownSource` directly, so skip updating `debouncedPreviewSource`
  // on every keystroke (which previously triggered a redundant second full
  // NotesVaultPage re-render per character typed).
  const [debouncedPreviewSource, setDebouncedPreviewSource] = useState(markdownSource);
  const lastPreviewDocPathRef = useRef<string | null>(doc?.path ?? null);
  const wasSplitActiveRef = useRef<boolean>(isSplitActive);
  useEffect(() => {
    const curPath = doc?.path ?? null;
    if (!isSplitActive) {
      lastPreviewDocPathRef.current = curPath;
      wasSplitActiveRef.current = false;
      return;
    }
    const enteredSplit = !wasSplitActiveRef.current;
    wasSplitActiveRef.current = true;
    if (enteredSplit || lastPreviewDocPathRef.current !== curPath) {
      lastPreviewDocPathRef.current = curPath;
      setDebouncedPreviewSource(markdownSource);
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedPreviewSource(markdownSource);
    }, PREVIEW_RENDER_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [isSplitActive, doc?.path, markdownSource]);

  const previewSource = isSplitActive ? debouncedPreviewSource : markdownSource;
  const parsedFrontmatter = useMemo(() => parseFrontmatter(previewSource), [previewSource]);
  const bodyStartLine = useMemo(() => frontmatterBodyStartLine(previewSource), [previewSource]);

  const matchedNoteView = useMemo(() => {
    if (!doc) return null;
    return defaultNoteViewRegistry.matchNoteView(doc.path, parsedFrontmatter);
  }, [doc, parsedFrontmatter]);

  const renderNoteMarkdownHtml = useCallback(
    (markdown: string, sourceLineOffset?: number) => {
      if (!doc) return '';
      return renderMarkdown(markdown, null, {
        entries,
        sourcePath: doc.path,
        resolveDownloadUrl: (relPath, inline) => api.docWorkspaceFileDownloadUrl(vaultId, relPath, inline),
        embeddedNotes,
        aliasesByPath,
        ...(sourceLineOffset !== undefined ? { sourceLineOffset } : {}),
      });
    },
    [doc, entries, api, vaultId, embeddedNotes, aliasesByPath],
  );

  const renderedHtml = useMemo(() => {
    if (!doc || !hasReadPane) return '';
    return renderNoteMarkdownHtml(parsedFrontmatter.body, bodyStartLine);
  }, [doc, hasReadPane, parsedFrontmatter.body, bodyStartLine, renderNoteMarkdownHtml]);

  const annotationNoteRenderContext = useMemo(() => {
    if (!doc) return null;
    return {
      entries,
      sourcePath: doc.path,
      resolveDownloadUrl: (relPath: string, inline?: boolean) =>
        api.docWorkspaceFileDownloadUrl(vaultId, relPath, inline),
      embeddedNotes,
      aliasesByPath,
    };
  }, [doc, entries, api, vaultId, embeddedNotes, aliasesByPath]);

  const buildRenderedPlainTextIndex = useCallback(
    (markdown: string): PlainTextIndex | null => {
      if (!doc || typeof document === 'undefined') return null;
      const parsed = parseFrontmatter(markdown);
      const startLine = frontmatterBodyStartLine(markdown);
      const html = renderNoteMarkdownHtml(parsed.body, startLine);
      if (!html) return null;
      const div = document.createElement('div');
      div.innerHTML = html;
      return buildPlainTextIndex(div);
    },
    [doc, renderNoteMarkdownHtml],
  );

  const getEditorAnnotationRect = useCallback(
    (annId: string) => cmEditorRef.current?.getAnnotationRect(annId) ?? null,
    [],
  );

  const handleEditorFocusAnnotation = useCallback(
    (annId: string) => cmEditorRef.current?.focusAnnotation(annId) ?? null,
    [],
  );

  const matchedVirtualView = useMemo(
    () => (notePath ? defaultNoteViewRegistry.matchVirtualView(notePath) : null),
    [notePath],
  );
  const isMarkdownReadView = Boolean(doc && (!matchedNoteView || customViewBypass));
  // Standalone Read mode and Split view mount `<article>` at different tree positions
  // (direct vs. inside `<NoteSplitView>`). Changing `isSplitActive` / `loadingNote` /
  // `matchedVirtualView` replaces the `<article>` DOM node even when `hasReadPane`
  // stays true and `renderedHtml` is unchanged, so DOM hydrators must key on this.
  const readPaneHydrationEnabled = Boolean(
    hasReadPane && isMarkdownReadView && !loadingNote && !matchedVirtualView,
  );
  const readPaneInstanceKey = `${isSplitActive ? 'split' : 'single'}:${loadingNote ? '1' : '0'}:${matchedVirtualView ? '1' : '0'}`;
  const noteAnnotations = useNoteAnnotations({
    api,
    hostId: storageHostId,
    vaultId,
    notePath: doc?.path ?? null,
    mode: annotationMode,
    readPaneMounted: hasReadPane,
    readPaneInstanceKey,
    isMarkdownReadView,
    isDesktop,
    renderedHtml,
    articleRef,
    editorResolution: editorAnnotationResolution,
    getEditorAnnotationRect,
    onEditorFocusAnnotation: handleEditorFocusAnnotation,
    onApiError,
  });
  refreshAnnotationsRef.current = noteAnnotations.refreshAnnotations;

  // PA-283: Clear editor selection snapshot and cancel stale write-back timers on note switch / unmount.
  useEffect(() => {
    setEditorSelectionSnapshot(null);
    setEditorAnnotationResolution(null);
    setTranslateRequest(null);
    annotationWriteBackSchedulerRef.current.cancel();
  }, [vaultId, doc?.path]);

  useEffect(() => {
    const scheduler = annotationWriteBackSchedulerRef.current;
    return () => {
      scheduler.cancel();
    };
  }, []);

  const batchUpdateAnchorsRef = useRef(noteAnnotations.batchUpdateAnchors);
  batchUpdateAnchorsRef.current = noteAnnotations.batchUpdateAnchors;

  scheduleAnnotationWriteBackRef.current = async (
    targetPath: string,
    savedContent: string,
    opts: { immediate: boolean },
  ): Promise<void> => {
    if (!isDesktopRef.current || !hasEditorPaneRef.current) return;
    if (activePathRef.current !== targetPath) return;
    const editor = cmEditorRef.current;
    if (!editor) return;

    const runWriteBack = async (): Promise<void> => {
      if (unmountedRef.current || activePathRef.current !== targetPath) return;
      const liveEditor = cmEditorRef.current;
      if (!liveEditor) return;
      const batch = liveEditor.collectAnchorWriteBackUpdates(savedContent);
      if (batch.updates.length === 0) return;
      const res = await batchUpdateAnchorsRef.current(batch.updates, batch.baseAnchorsById);
      if (res && !unmountedRef.current && activePathRef.current === targetPath) {
        cmEditorRef.current?.markAnnotationsSynced(res.annotations, {
          syncedEditSeq: batch.editSeq,
          updatedIds: res.updatedIds,
        });
      }
    };

    if (opts.immediate) {
      await annotationWriteBackSchedulerRef.current.flushNow(runWriteBack);
    } else {
      annotationWriteBackSchedulerRef.current.schedule(runWriteBack, ANNOTATION_WRITEBACK_IDLE_MS);
    }
  };

  const handleAskAiFromSelection = useCallback(
    (anchor: NoteSelectionAnchor) => {
      const extracted = locateSelectionLinesInMarkdown(draftRef.current, anchor.exact, anchor.notePath);
      if (extracted) {
        setNoteSelection(extracted);
        setSelectionChipDismissed(false);
      } else {
        setNoteSelection({
          notePath: anchor.notePath,
          text: anchor.exact,
          startLine: null,
          endLine: null,
        });
        setSelectionChipDismissed(false);
      }
      setNoteSelectionAnchor(anchor);
      setChatPanelOpen(true);
    },
    [],
  );

  const handleAskAiFromAnnotation = useCallback(
    (ann: NoteAnnotation) => {
      const targetPath = doc?.path;
      if (!targetPath) return;
      noteAnnotations.closePopover();
      const extracted = locateSelectionLinesInMarkdown(draftRef.current, ann.quote.exact, targetPath);
      if (extracted) {
        setNoteSelection(extracted);
        setSelectionChipDismissed(false);
      } else if (ann.quote.exact) {
        setNoteSelection({
          notePath: targetPath,
          text: ann.quote.exact,
          startLine: null,
          endLine: null,
        });
        setSelectionChipDismissed(false);
      }
      if (ann.quote.exact) {
        setNoteSelectionAnchor({
          vaultId,
          notePath: targetPath,
          noteTitle: doc?.name ?? targetPath,
          exact: ann.quote.exact,
          prefix: ann.quote.prefix,
          suffix: ann.quote.suffix,
          startOffset: ann.startOffset,
          endOffset: ann.endOffset,
          headingAnchor: ann.headingAnchor,
          headingLabel: null,
        });
      }
      setChatPanelOpen(true);
    },
    [doc?.path, doc?.name, noteAnnotations, vaultId],
  );

  const handleFocusAnnotationFromChat = useCallback(
    (ann: NoteAnnotation) => {
      if (!isDesktop) {
        setChatPanelOpen(false);
        if (mode !== 'read') {
          void handleSelectMode('read');
        }
      } else if (ann.kind === 'ink' && !hasReadPane) {
        void handleSelectMode('read');
      }
      noteAnnotations.focusAnnotation(ann);
    },
    [isDesktop, mode, hasReadPane, handleSelectMode, noteAnnotations, setChatPanelOpen],
  );

  // PA-285: Apple Pencil swipe-to-highlight & Freehand Ink (diagram markup, sketch cards, page ink).
  const [inkPaletteOpen, setInkPaletteOpen] = useState(false);
  const [inkTool, setInkTool] = useState<PencilPaletteTool>('pen');
  const [inkColor, setInkColor] = useState<string>('#2563eb');
  const [inkWidthPreset, setInkWidthPreset] = useState<InkWidthPreset>('M');
  const [inkPencilOnly, setInkPencilOnly] = useState(false);
  const inkPencilOnlyManualRef = useRef(false);
  const [pageInkActive, setPageInkActive] = useState(false);
  const [activeDiagramTargetRef, setActiveDiagramTargetRef] = useState<string | null>(null);
  const [diagramTargets, setDiagramTargets] = useState<
    Array<EligibleDiagramImage & { rect: DiagramInkBoxRect }>
  >([]);
  const [inkLayoutTick, setInkLayoutTick] = useState(0);
  const [inkHistoryState, setInkHistoryState] = useState<InkCanvasHistoryState>({
    canUndo: false,
    canRedo: false,
  });
  const [inkUndoRedoSignal, setInkUndoRedoSignal] = useState<{
    type: 'undo' | 'redo';
    seq: number;
  } | null>(null);
  const [orphanedProseIds, setOrphanedProseIds] = useState<string[]>([]);
  const [pendingInkImage, setPendingInkImage] = useState<PendingInlineImageAttachment | null>(null);
  const pendingInkImageSeqRef = useRef(0);

  // Browser Context & Audio Bridge (CoderPad.io live context + detected spoken questions)
  const browserContext = useBrowserContext({ enabled: active, onApiError });
  const [pendingQuestionPrompt, setPendingQuestionPrompt] =
    useState<PendingQuestionPrompt | null>(null);
  const pendingQuestionSeqRef = useRef(0);

  const handlePenDetected = useCallback(() => {
    if (!inkPencilOnlyManualRef.current) {
      setInkPencilOnly(true);
    }
  }, []);

  // Reset active drawing modes when switching notes or leaving Read mode.
  useEffect(() => {
    setActiveDiagramTargetRef(null);
    setPageInkActive(false);
    setInkPaletteOpen(false);
    setOrphanedProseIds([]);
    setInkHistoryState({ canUndo: false, canRedo: false });
  }, [doc?.path]);

  useEffect(() => {
    if (!hasReadPane || !isMarkdownReadView) {
      setActiveDiagramTargetRef(null);
      setPageInkActive(false);
      setInkPaletteOpen(false);
      setDiagramTargets([]);
      setOrphanedProseIds([]);
    }
  }, [hasReadPane, isMarkdownReadView]);

  const pencil = usePencilHighlight({
    bodyRef: articleRef,
    disabled:
      !hasReadPane ||
      !isMarkdownReadView ||
      noteAnnotations.sidecarState === 'invalid' ||
      pageInkActive ||
      activeDiagramTargetRef !== null ||
      Boolean(noteAnnotations.reattachingAnnotation),
    vaultId,
    notePath: doc?.path ?? null,
    noteTitle: doc?.name ?? '',
    onPenDetected: handlePenDetected,
    onCommitHighlight: (color, anchor) => noteAnnotations.createHighlight(color, anchor),
  });
  pencilShouldSuppressClickRef.current = pencil.shouldSuppressClick;

  // Measure eligible vault images inside Read-mode article for DiagramInkOverlay.
  const measureDiagramTargets = useCallback(() => {
    const articleEl = articleRef.current;
    if (!articleEl || !hasReadPane || !isMarkdownReadView) {
      setDiagramTargets([]);
      return;
    }
    const eligible = findEligibleVaultImages(articleEl);
    if (eligible.length === 0) {
      setDiagramTargets([]);
      return;
    }
    const baseRect = articleEl.getBoundingClientRect();
    const measured: Array<EligibleDiagramImage & { rect: DiagramInkBoxRect }> = [];
    for (const item of eligible) {
      const r = item.img.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      measured.push({
        ...item,
        rect: {
          top: Math.round(r.top - baseRect.top),
          left: Math.round(r.left - baseRect.left),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
      });
    }
    setDiagramTargets(measured);
  }, [hasReadPane, isMarkdownReadView]);

  useEffect(() => {
    if (!hasReadPane || !isMarkdownReadView || !doc) {
      setDiagramTargets([]);
      return;
    }
    const articleEl = articleRef.current;
    if (!articleEl) return;

    const onLayout = (): void => {
      measureDiagramTargets();
      setInkLayoutTick((n) => n + 1);
    };

    onLayout();
    const imgs = Array.from(articleEl.querySelectorAll('img'));
    for (const img of imgs) {
      img.addEventListener('load', onLayout);
    }
    window.addEventListener('resize', onLayout);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(onLayout);
      ro.observe(articleEl);
      if (readerScrollRef.current) ro.observe(readerScrollRef.current);
    }
    return () => {
      for (const img of imgs) {
        img.removeEventListener('load', onLayout);
      }
      window.removeEventListener('resize', onLayout);
      ro?.disconnect();
    };
  }, [mode, hasReadPane, isSplitActive, isMarkdownReadView, loadingNote, doc, renderedHtml, noteAnnotations.inlineHosts.length, measureDiagramTargets]);

  const activeInkCanvasTool: InkCanvasTool = inkTool === 'text_highlighter' ? 'pen' : inkTool;
  const activeInkStrokeWidth =
    INK_WIDTH_PRESETS[activeInkCanvasTool === 'ink_highlighter' ? 'highlighter' : 'pen'][
      inkWidthPreset
    ];

  const diagramAnnotationByTargetRef = useMemo(() => {
    const map = new Map<string, NoteAnnotation>();
    for (const ann of noteAnnotations.annotations) {
      if (ann.kind === 'ink' && ann.inkData?.mode === 'diagram_overlay' && ann.targetRef) {
        map.set(ann.targetRef, ann);
      }
    }
    return map;
  }, [noteAnnotations.annotations]);

  const handleActivateDiagramMarkup = useCallback(
    (targetRef: string) => {
      noteAnnotations.closePopover();
      setPageInkActive(false);
      setActiveDiagramTargetRef(targetRef);
      setInkPaletteOpen(true);
      setInkTool((cur) => (cur === 'text_highlighter' ? 'pen' : cur));
    },
    [noteAnnotations],
  );

  const handleDeactivateDiagramMarkup = useCallback(() => {
    setActiveDiagramTargetRef(null);
    setInkHistoryState({ canUndo: false, canRedo: false });
  }, []);

  const handleDiagramInkChange = useCallback(
    (
      targetRef: string,
      nextInk: NoteAnnotationInkData,
      meta: { alt: string; headingAnchor: string | null },
    ) => {
      const existing = diagramAnnotationByTargetRef.get(targetRef) ?? null;
      noteAnnotations.upsertInkAnnotation({
        existing,
        key: `diagram:${targetRef}`,
        anchorType: 'image',
        targetRef,
        quoteExact: meta.alt || targetRef,
        headingAnchor: meta.headingAnchor,
        inkData: nextInk,
      });
    },
    [diagramAnnotationByTargetRef, noteAnnotations],
  );

  const handleCreateSketchFromAnchor = useCallback(
    (anchor: NoteSelectionAnchor) => {
      setPageInkActive(false);
      setActiveDiagramTargetRef(null);
      setInkPaletteOpen(true);
      setInkTool((cur) => (cur === 'text_highlighter' ? 'pen' : cur));
      noteAnnotations.upsertInkAnnotation({
        existing: null,
        key: `sketch:${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        anchorType: 'text',
        targetRef: null,
        quoteExact: anchor.exact,
        quotePrefix: anchor.prefix,
        quoteSuffix: anchor.suffix,
        startOffset: anchor.startOffset,
        endOffset: anchor.endOffset,
        headingAnchor: anchor.headingAnchor,
        inkData: createEmptyInkData('sketch_card', 640, 220),
        focusOnCreate: true,
      });
    },
    [noteAnnotations],
  );

  const handleInsertSketchCard = useCallback(() => {
    const articleEl = articleRef.current;
    if (!articleEl) return;
    const blocks = collectArticleBlockElements(articleEl);
    if (blocks.length === 0) return;

    const scrollRect = readerScrollRef.current?.getBoundingClientRect() ?? null;
    const viewportTop = scrollRect ? scrollRect.top + 24 : 80;
    let targetBlock: HTMLElement = blocks[0]!;
    for (const blk of blocks) {
      const r = blk.getBoundingClientRect();
      if (r.height > 0 && r.bottom >= viewportTop) {
        targetBlock = blk;
        break;
      }
    }

    const targetRef = computeElementBlockFingerprint(articleEl, targetBlock);
    const headingAnchor = findNearestHeadingAnchorForElement(articleEl, targetBlock);
    const quoteExact = (targetBlock.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);

    setPageInkActive(false);
    setActiveDiagramTargetRef(null);
    setInkTool((cur) => (cur === 'text_highlighter' ? 'pen' : cur));
    noteAnnotations.upsertInkAnnotation({
      existing: null,
      key: `sketch:${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      anchorType: 'block',
      targetRef,
      quoteExact: quoteExact || 'Sketch',
      headingAnchor,
      inkData: createEmptyInkData('sketch_card', 640, 220),
      focusOnCreate: true,
    });
  }, [noteAnnotations]);

  const handleSketchInkChange = useCallback(
    (ann: NoteAnnotation, nextInk: NoteAnnotationInkData) => {
      noteAnnotations.upsertInkAnnotation({
        existing: ann,
        key: `id:${ann.id}`,
        anchorType: ann.anchorType,
        targetRef: ann.targetRef,
        quoteExact: ann.quote.exact,
        quotePrefix: ann.quote.prefix,
        quoteSuffix: ann.quote.suffix,
        startOffset: ann.startOffset,
        endOffset: ann.endOffset,
        headingAnchor: ann.headingAnchor,
        inkData: nextInk,
      });
    },
    [noteAnnotations],
  );

  const handleSaveBlockInk = useCallback(
    (payload: {
      existing: NoteAnnotation | null;
      targetRef: string;
      headingAnchor: string | null;
      quoteExcerpt: string;
      inkData: NoteAnnotationInkData;
    }) => {
      noteAnnotations.upsertInkAnnotation({
        existing: payload.existing,
        key: `prose:${payload.targetRef}`,
        anchorType: 'block',
        targetRef: payload.targetRef,
        quoteExact: payload.quoteExcerpt,
        headingAnchor: payload.headingAnchor,
        inkData: payload.inkData,
      });
    },
    [noteAnnotations],
  );

  const handleSelectPaletteTool = useCallback(
    (nextTool: PencilPaletteTool) => {
      setInkTool(nextTool);
      if (nextTool === 'text_highlighter') {
        setPageInkActive(false);
        setActiveDiagramTargetRef(null);
        pencil.setPencilEnabled(true);
      }
    },
    [pencil],
  );

  const handleSelectPaletteColor = useCallback(
    (hex: string) => {
      setInkColor(hex);
      if (inkTool === 'text_highlighter') {
        const mapped: Record<string, NoteAnnotationColor> = {
          '#eab308': 'yellow',
          '#16a34a': 'green',
          '#2563eb': 'blue',
          '#dc2626': 'pink',
          '#7c3aed': 'purple',
        };
        const hlColor = mapped[hex.toLowerCase()];
        if (hlColor) pencil.setActiveColor(hlColor);
      }
    },
    [inkTool, pencil],
  );

  const handleTogglePageInk = useCallback(() => {
    noteAnnotations.closePopover();
    setPageInkActive((activeNow) => {
      const next = !activeNow;
      if (next) {
        setActiveDiagramTargetRef(null);
        setInkPaletteOpen(true);
        setInkTool((cur) => (cur === 'text_highlighter' ? 'pen' : cur));
      } else {
        setInkHistoryState({ canUndo: false, canRedo: false });
      }
      return next;
    });
  }, [noteAnnotations]);

  const handleTogglePencilOnly = useCallback(() => {
    inkPencilOnlyManualRef.current = true;
    setInkPencilOnly((v) => !v);
  }, []);

  const handleInkUndo = useCallback(() => {
    setInkUndoRedoSignal((prev) => ({ type: 'undo', seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  const handleInkRedo = useCallback(() => {
    setInkUndoRedoSignal((prev) => ({ type: 'redo', seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  const handleReaderPointerDownCapture = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (e.pointerType === 'pen') {
        handlePenDetected();
      }
      if (
        e.pointerType === 'pen' &&
        hasReadPane &&
        !pageInkActive &&
        activeDiagramTargetRef === null &&
        noteAnnotations.sidecarState !== 'invalid'
      ) {
        const imgEl = (e.target as HTMLElement | null)?.closest?.('img');
        if (imgEl) {
          const match = diagramTargets.find((t) => t.img === imgEl);
          if (match) {
            handleActivateDiagramMarkup(match.targetRef);
          }
        }
      }
    },
    [
      handlePenDetected,
      hasReadPane,
      pageInkActive,
      activeDiagramTargetRef,
      noteAnnotations.sidecarState,
      diagramTargets,
      handleActivateDiagramMarkup,
    ],
  );

  const handleAskAiWithImage = useCallback((file: File, promptHint: string) => {
    pendingInkImageSeqRef.current += 1;
    setPendingInkImage({
      seq: pendingInkImageSeqRef.current,
      file,
      promptHint,
    });
    setChatPanelOpen(true);
  }, []);

  const handleOpenPdfNativeInk = useCallback(
    (relPath: string) => {
      if (!nativeBridge.capabilities.pdfInk) return;

      void (async () => {
        try {
          // Verify any existing same-stem / suffixed `.ink.md` manifest actually has
          // `background.kind === 'pdf'` pointing to this exact PDF (using its exact
          // on-disk path casing) before seeding or passing `notebookPath`.
          const lookup = await findVerifiedStandalonePdfCompanion(api, {
            vaultId,
            pdfRelPath: relPath,
            entries,
          });
          const { companion, verifiedNotebookPath } = lookup;
          const pdfUrl = api.docWorkspaceFileDownloadUrl(vaultId, companion.cleanPdfPath, true);

          // Pre-seed page 1 best-effort ONLY when a verified PDF-backed companion exists.
          let inlineSeeds;
          if (verifiedNotebookPath) {
            try {
              const p1 = await api.readInkNotebookPage(vaultId, verifiedNotebookPath, 1);
              if (p1.state === 'ok' && p1.exists && p1.data && p1.data.strokes.length > 0) {
                inlineSeeds = [
                  inkNotebookPageToNativePdfSeed(
                    1,
                    p1.data.widthPt,
                    p1.data.heightPt,
                    p1.data.strokes,
                  ),
                ];
              }
            } catch {
              // Non-fatal: NativePdfInkView will fetch page seeds lazily and merge safely.
            }
          }

          const result = await nativeBridge.openNativePdfInk({
            pdfUrl,
            title: companion.title,
            initialPage: 1,
            drawingPolicy: 'pencilOnly',
            allowAnnotations: true,
            vaultId,
            ...(hubHostId ? { hostId: hubHostId } : {}),
            ...(verifiedNotebookPath
              ? { notebookPath: verifiedNotebookPath, notePath: verifiedNotebookPath }
              : {}),
            ...(inlineSeeds ? { pages: inlineSeeds } : {}),
          });

          if (result.status !== 'done') {
            const msg = describeNativePdfInkCancelReason(result.reason);
            if (msg) setNoteError(msg);
            return;
          }

          const needsSidecar =
            result.pages.length > 0 || result.action?.kind === 'highlight-annotate';
          let notebookPath: string | null = verifiedNotebookPath;
          if (needsSidecar && !notebookPath) {
            try {
              const ensured = await ensureVerifiedStandalonePdfCompanion(api, {
                vaultId,
                lookup,
              });
              notebookPath = ensured.notebookPath;
              scheduleTreeRefresh();
            } catch (err) {
              onApiError(err);
              const detail =
                err instanceof Error
                  ? err.message
                  : 'Could not create non-destructive ink sidecar for PDF.';
              setNoteError(
                `${detail} Your annotations from this session were not saved.`,
              );
              nativeBridge.haptic('error');
              return;
            }
          }

          let savedPageCount = 0;
          const failureMessages: string[] = [];

          if (notebookPath && result.pages.length > 0) {
            const saveRes = await saveNativePdfPagesToNotebook(api, {
              vaultId,
              notebookPath,
              pages: result.pages,
              idFactory: generateUlid,
            });
            savedPageCount = saveRes.savedPages.length;
            for (const f of saveRes.failedPages) {
              failureMessages.push(`Page ${f.page} (unsaved): ${f.error}`);
            }
          }

          let highlightSaved = false;
          if (notebookPath && result.action?.kind === 'highlight-annotate') {
            try {
              await saveNativePdfResultToAnnotations(api, {
                vaultId,
                notePath: notebookPath,
                highlightAction: result.action,
              });
              highlightSaved = true;
            } catch (err) {
              onApiError(err);
              failureMessages.push(
                err instanceof Error
                  ? `Annotation (unsaved): ${err.message}`
                  : 'Annotation (unsaved): failed to save highlight.',
              );
            }
          }

          if (failureMessages.length > 0) {
            const summary = `Could not save some PDF annotations — ${failureMessages.join('; ')}`;
            setNoteError(summary);
            nativeBridge.haptic('error');
            const totalAttempted =
              result.pages.length + (result.action?.kind === 'highlight-annotate' ? 1 : 0);
            const totalSucceeded = savedPageCount + (highlightSaved ? 1 : 0);
            if (totalSucceeded > 0) {
              nativeBridge.showToast({
                kind: 'info',
                message: `Saved ${totalSucceeded} of ${totalAttempted} PDF items (${failureMessages.length} failed)`,
              });
            }
          } else if (savedPageCount > 0 || highlightSaved) {
            const detail =
              savedPageCount > 0
                ? `${savedPageCount} ${savedPageCount === 1 ? 'page' : 'pages'}`
                : `page ${result.action?.page ?? 1} highlight`;
            nativeBridge.showToast({
              kind: 'success',
              message: `Saved PDF annotations (${detail})`,
            });
          }

          if (result.action?.kind === 'ask-ai-region') {
            const cropFile = nativePdfCropToPngFile(result.action, companion.title);
            if (cropFile) {
              handleAskAiWithImage(
                cropFile,
                buildNativePdfAskAiPrompt(result.action, companion.title),
              );
            }
          } else if (
            result.action?.kind === 'fast-translate' &&
            result.action.selectedText?.trim()
          ) {
            setTranslateRequest({
              text: result.action.selectedText.trim(),
              context: {
                articleTitle: companion.title,
                sectionHeading: `Page ${result.action.page}`,
              },
            });
          }
        } catch (err) {
          onApiError(err);
          const detail = err instanceof Error ? err.message : 'Failed to save PDF annotations.';
          setNoteError(`${detail} Your annotations from this session were not saved.`);
          nativeBridge.haptic('error');
        }
      })();
    },
    [
      api,
      entries,
      handleAskAiWithImage,
      hubHostId,
      onApiError,
      scheduleTreeRefresh,
      vaultId,
    ],
  );

  const handleConsumePendingInkImage = useCallback((seq: number) => {
    setPendingInkImage((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  const handleAnswerDetectedQuestion = useCallback(
    (question: DetectedBrowserQuestion) => {
      flushDirtyDraftForChat();
      const hasOpenNote = Boolean(doc?.path);
      if (hasOpenNote) {
        // Ensure the currently open note is attached when answering a detected question.
        setNoteChipDismissed(false);
      }
      pendingQuestionSeqRef.current += 1;
      setPendingQuestionPrompt({
        seq: pendingQuestionSeqRef.current,
        questionId: question.id,
        prompt: buildDetectedQuestionAnswerPrompt(question, {
          hasOpenNote,
          coderpad: browserContext.coderpad,
        }),
      });
      setChatPanelOpen(true);
      void browserContext.dismissQuestion(question.id);
    },
    [flushDirtyDraftForChat, doc?.path, browserContext, setChatPanelOpen],
  );

  const handleDismissDetectedQuestion = useCallback(
    (questionId: string) => {
      void browserContext.dismissQuestion(questionId);
    },
    [browserContext],
  );

  const handleConsumePendingQuestionPrompt = useCallback((seq: number) => {
    setPendingQuestionPrompt((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);

  useEffect(() => {
    if (!active) return;
    const req = browserContext.pendingAnswerRequest;
    if (!req) return;
    browserContext.consumePendingAnswerRequest(req.seq);
    handleAnswerDetectedQuestion(req.question);
  }, [active, browserContext, handleAnswerDetectedQuestion]);

  const handleOpenInkInReadMode = useCallback(
    (ann: NoteAnnotation) => {
      if (!hasReadPane) {
        void handleSelectMode('read');
      }
      noteAnnotations.focusAnnotation(ann);
    },
    [hasReadPane, handleSelectMode, noteAnnotations],
  );

  const handleFocusAnnotationAnyMode = useCallback(
    (ann: NoteAnnotation) => {
      if (ann.kind === 'ink' && !hasReadPane) {
        void handleSelectMode('read');
      }
      noteAnnotations.focusAnnotation(ann);
    },
    [hasReadPane, handleSelectMode, noteAnnotations],
  );

  const handleEditAnnotationAnyMode = useCallback(
    (ann: NoteAnnotation) => {
      if (ann.kind === 'ink') {
        if (!hasReadPane) {
          void handleSelectMode('read');
        }
        setInkPaletteOpen(true);
        setInkTool((cur) => (cur === 'text_highlighter' ? 'pen' : cur));
        if (ann.inkData?.mode === 'diagram_overlay' && ann.targetRef) {
          setPageInkActive(false);
          setActiveDiagramTargetRef(ann.targetRef);
        } else if (ann.inkData?.mode === 'prose_overlay') {
          setActiveDiagramTargetRef(null);
          setPageInkActive(true);
        }
        noteAnnotations.focusAnnotation(ann);
        return;
      }
      noteAnnotations.editAnnotation(ann);
    },
    [hasReadPane, handleSelectMode, noteAnnotations],
  );

  const combinedOrphaned = useMemo(() => {
    const byId = new Map<string, NoteAnnotation>();
    for (const ann of noteAnnotations.orphaned) {
      byId.set(ann.id, ann);
    }
    if (hasReadPane && isMarkdownReadView && !loadingNote) {
      const orphanedProseSet = new Set(orphanedProseIds);
      const diagramRefSet = new Set(diagramTargets.map((d) => d.targetRef));
      for (const ann of noteAnnotations.annotations) {
        if (ann.kind !== 'ink') continue;
        if (ann.inkData?.mode === 'prose_overlay' && orphanedProseSet.has(ann.id)) {
          byId.set(ann.id, ann);
        } else if (
          ann.inkData?.mode === 'diagram_overlay' &&
          ann.targetRef &&
          !diagramRefSet.has(ann.targetRef)
        ) {
          byId.set(ann.id, ann);
        }
      }
    }
    return Array.from(byId.values());
  }, [
    noteAnnotations.orphaned,
    noteAnnotations.annotations,
    hasReadPane,
    isMarkdownReadView,
    loadingNote,
    orphanedProseIds,
    diagramTargets,
  ]);

  useEffect(() => subscribeCodeWrapPref(setCodeBlockWrap), []);

  useEffect(() => {
    if (!readPaneHydrationEnabled) return;
    enhanceCodeBlocks(articleRef.current, { wrapToggle: true, wrapped: codeBlockWrap });
  }, [renderedHtml, readPaneHydrationEnabled, readPaneInstanceKey, codeBlockWrap]);

  useMermaidHydration(
    articleRef,
    [renderedHtml, readPaneHydrationEnabled, readPaneInstanceKey],
    { enabled: readPaneHydrationEnabled },
  );
  useExcalidrawEmbedHydration(
    articleRef,
    [renderedHtml, readPaneHydrationEnabled, readPaneInstanceKey],
    {
      enabled: readPaneHydrationEnabled,
      entries,
      embeddedNotes,
      resolveDownloadUrl: resolveVaultDownloadUrl,
    },
  );

  // PA-256: Restore Read-pane scroll position after switching from Live, Source, Phone Edit, or entering Split.
  useLayoutEffect(() => {
    if (!hasReadPane || !doc || loadingNote) return;
    if (!pendingModeRestore || pendingModeRestore.notePath !== doc.path) return;
    if (appliedNonCmRestoreSeqRef.current === pendingModeRestore.seq) return;
    const container = readerScrollRef.current;
    const article = articleRef.current;
    if (!container || !article) return;

    const restore = pendingModeRestore;
    appliedNonCmRestoreSeqRef.current = restore.seq;
    const totalLines = countSourceLines(draftRef.current);

    const applyReadScroll = (): void => {
      const blocks = collectReadModeBlockAnchors(article, container, 'content');
      const targetTop = computeReadScrollTopForAnchor(blocks, restore.anchor, {
        viewportHeight: container.clientHeight,
        scrollHeight: container.scrollHeight,
        totalLines,
      });
      container.scrollTop = targetTop;
      lastAppliedReadScrollTopRef.current = container.scrollTop;
    };

    applyReadScroll();

    let aborted = false;
    let rafId: number | null = null;
    const cleanup = (): void => {
      container.removeEventListener('wheel', abort);
      container.removeEventListener('touchstart', abort);
      container.removeEventListener('pointerdown', abort);
    };
    const abort = (): void => {
      aborted = true;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      cleanup();
      setPendingModeRestore((prev) => (prev?.seq === restore.seq ? null : prev));
    };
    container.addEventListener('wheel', abort, { passive: true });
    container.addEventListener('touchstart', abort, { passive: true });
    container.addEventListener('pointerdown', abort, { passive: true });
    // Refine once after `enhanceCodeBlocks` and Mermaid/Excalidraw hydration settle.
    rafId = requestAnimationFrame(() => {
      rafId = null;
      cleanup();
      if (!aborted && hasReadPaneRef.current && activePathRef.current === restore.notePath) {
        applyReadScroll();
      }
      if (!isSplitActiveRef.current) {
        setPendingModeRestore((prev) => (prev?.seq === restore.seq ? null : prev));
      }
    });

    return () => {
      aborted = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      cleanup();
    };
  }, [hasReadPane, doc?.path, loadingNote, renderedHtml, pendingModeRestore]);

  // PA-256: Restore Phone `<textarea>` selection and scroll after switching Read → Edit.
  useLayoutEffect(() => {
    if (!hasEditorPane || isDesktop || !doc || loadingNote) return;
    if (!pendingModeRestore || pendingModeRestore.notePath !== doc.path) return;
    if (appliedNonCmRestoreSeqRef.current === pendingModeRestore.seq) return;
    const ta = editorTextareaRef.current;
    if (!ta) return;

    const restore = pendingModeRestore;
    appliedNonCmRestoreSeqRef.current = restore.seq;

    const applyTextareaPosition = (applySelection: boolean): void => {
      if (applySelection && restore.selection) {
        const start = Math.min(restore.selection.anchor, restore.selection.head);
        const end = Math.max(restore.selection.anchor, restore.selection.head);
        const dir: 'forward' | 'backward' | 'none' =
          restore.selection.anchor > restore.selection.head ? 'backward' : 'forward';
        ta.setSelectionRange(start, end, dir);
      }
      const metrics = measureTextareaScrollMetrics(ta);
      ta.scrollTop = anchorToTextareaScrollTop(ta.value, restore.anchor, metrics);
    };

    applyTextareaPosition(true);
    if (restore.restoreFocus && document.activeElement !== ta) {
      ta.focus({ preventScroll: true });
      applyTextareaPosition(false);
    }

    let aborted = false;
    let rafId: number | null = null;
    const cleanup = (): void => {
      ta.removeEventListener('wheel', abort);
      ta.removeEventListener('touchstart', abort);
      ta.removeEventListener('pointerdown', abort);
    };
    const abort = (): void => {
      aborted = true;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      cleanup();
      setPendingModeRestore((prev) => (prev?.seq === restore.seq ? null : prev));
    };
    ta.addEventListener('wheel', abort, { passive: true });
    ta.addEventListener('touchstart', abort, { passive: true });
    ta.addEventListener('pointerdown', abort, { passive: true });
    rafId = requestAnimationFrame(() => {
      rafId = null;
      cleanup();
      if (!aborted && modeRef.current !== 'read' && activePathRef.current === restore.notePath) {
        applyTextareaPosition(false);
      }
      setPendingModeRestore((prev) => (prev?.seq === restore.seq ? null : prev));
    });

    return () => {
      aborted = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      cleanup();
    };
  }, [mode, isDesktop, doc?.path, loadingNote, pendingModeRestore]);

  // PA-204: Extract outline headings immediately when opening/switching notes, and debounce live while typing.
  useEffect(() => {
    if (!doc) {
      lastOutlineDocPathRef.current = null;
      setOutlineState({ path: '', headings: [] });
      setActiveHeadingId(null);
      return;
    }
    if (lastOutlineDocPathRef.current !== doc.path) {
      lastOutlineDocPathRef.current = doc.path;
      const next = extractOutlineHeadings(draft);
      setOutlineState({ path: doc.path, headings: next });
      setActiveHeadingId(next[0]?.id ?? null);
      return;
    }
    const currentPath = doc.path;
    const timer = setTimeout(() => {
      const next = extractOutlineHeadings(draft);
      setOutlineState({ path: currentPath, headings: next });
      setActiveHeadingId((prev) => {
        if (prev && next.some((h) => h.id === prev)) return prev;
        return next[0]?.id ?? null;
      });
    }, OUTLINE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [doc?.path, draft]);

  // PA-204 + Split View: Track heading in view while scrolling Read pane, and sync
  // Preview -> Editor scroll when Split View scroll-sync is enabled.
  useEffect(() => {
    if (!hasReadPane || !doc || loadingNote) return;
    const container = readerScrollRef.current;
    const article = articleRef.current;
    if (!container || !article) return;

    let rafId: number | null = null;
    const syncOnReadScroll = (fromUserScroll: boolean): void => {
      rafId = null;
      const now = Date.now();
      const lock = scrollSyncLockRef.current;
      const lockedByEditor = Boolean(lock && lock.source === 'editor' && now < lock.until);

      if (fromUserScroll && isSplitActiveRef.current && splitPrefRef.current.scrollSync && !lockedByEditor) {
        const cm = cmEditorRef.current;
        if (cm) {
          const totalLines = countSourceLines(draftRef.current);
          const blocks = collectReadModeBlockAnchors(article, container, 'viewport');
          const targetLine =
            container.scrollTop <= 1
              ? 1
              : (findTopVisibleRenderedBlock(blocks, { totalLines })?.line ?? 1);
          scrollSyncLockRef.current = { source: 'preview', until: now + 180 };
          cm.scrollToLine(targetLine);
        }
      }

      if (now < outlineClickLockUntilRef.current) return;
      if (isSplitActiveRef.current && lockedByEditor) return;
      const headings = outlineHeadingsRef.current;
      if (headings.length === 0) return;
      const containerRect = container.getBoundingClientRect();
      const tops: number[] = [];
      const matchedHeadings: OutlineHeading[] = [];
      for (let i = 0; i < headings.length; i++) {
        const el = findReadModeHeadingElement(article, headings[i]!, i);
        if (!el) continue;
        tops.push(el.getBoundingClientRect().top - containerRect.top);
        matchedHeadings.push(headings[i]!);
      }
      const activeIdx = findActiveHeadingIndexByOffsets(tops, 48);
      if (activeIdx >= 0 && matchedHeadings[activeIdx]) {
        setActiveHeadingId(matchedHeadings[activeIdx]!.id);
      }
    };

    const onScroll = (): void => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => syncOnReadScroll(true));
    };
    const releaseClickLock = (): void => {
      outlineClickLockUntilRef.current = 0;
    };

    if (!isSplitActive) {
      syncOnReadScroll(false);
    }
    container.addEventListener('scroll', onScroll, { passive: true });
    container.addEventListener('wheel', releaseClickLock, { passive: true });
    container.addEventListener('touchstart', releaseClickLock, { passive: true });
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      container.removeEventListener('scroll', onScroll);
      container.removeEventListener('wheel', releaseClickLock);
      container.removeEventListener('touchstart', releaseClickLock);
    };
  }, [hasReadPane, isSplitActive, doc?.path, renderedHtml, outlineHeadings, loadingNote]);

  // PA-204 + Split View: Track heading in view while scrolling CodeMirror 6 and
  // sync Editor -> Preview scroll when Split View scroll-sync is enabled.
  const handleCmScrollTopLineChange = useCallback((topLine: number) => {
    const now = Date.now();
    const lock = scrollSyncLockRef.current;
    const lockedByPreview = Boolean(lock && lock.source === 'preview' && now < lock.until);

    if (isSplitActiveRef.current && splitPrefRef.current.scrollSync && !lockedByPreview) {
      const container = readerScrollRef.current;
      const article = articleRef.current;
      if (container && article) {
        const totalLines = countSourceLines(draftRef.current);
        const blocks = collectReadModeBlockAnchors(article, container, 'content');
        const targetTop = computeReadScrollTopForAnchor(
          blocks,
          { line: topLine, offsetPx: 0, atTop: topLine <= 1 },
          {
            viewportHeight: container.clientHeight,
            scrollHeight: container.scrollHeight,
            totalLines,
          },
        );
        if (Math.abs(container.scrollTop - targetTop) > 2) {
          scrollSyncLockRef.current = { source: 'editor', until: now + 180 };
          container.scrollTop = targetTop;
          lastAppliedReadScrollTopRef.current = container.scrollTop;
        }
      }
    }

    if (now < outlineClickLockUntilRef.current) return;
    const headings = outlineHeadingsRef.current;
    const idx = findActiveHeadingIndexByLine(headings, topLine);
    if (idx >= 0 && headings[idx]) {
      setActiveHeadingId(headings[idx]!.id);
    }
  }, []);

  // PA-204: Sync active heading when switching into Live/Source/Split mode or when headings refresh.
  useEffect(() => {
    if (!hasEditorPane || !doc || loadingNote || outlineHeadings.length === 0) return;
    if (isDesktop && cmEditorRef.current) {
      const topLine = cmEditorRef.current.getTopVisibleLine();
      const idx = findActiveHeadingIndexByLine(outlineHeadings, topLine);
      if (idx >= 0 && outlineHeadings[idx]) {
        setActiveHeadingId(outlineHeadings[idx]!.id);
      }
    }
  }, [hasEditorPane, effectiveEditorMode, isDesktop, doc?.path, loadingNote, outlineHeadings]);

  // PA-204: Track heading in view while scrolling in Phone plain-textarea Edit mode.
  const handlePlainTextareaScroll = useCallback(() => {
    if (Date.now() < outlineClickLockUntilRef.current) return;
    const ta = editorTextareaRef.current;
    const headings = outlineHeadingsRef.current;
    if (!ta || headings.length === 0) return;
    const topLine = textareaScrollTopToAnchor(ta.value, measureTextareaScrollMetrics(ta)).line;
    const idx = findActiveHeadingIndexByLine(headings, topLine);
    if (idx >= 0 && headings[idx]) {
      setActiveHeadingId(headings[idx]!.id);
    }
  }, []);

  // PA-204: Jump to clicked outline heading in Read, Live, Source, Split, or Phone textarea modes.
  const handleSelectOutlineHeading = useCallback((heading: OutlineHeading) => {
    setActiveHeadingId(heading.id);
    outlineClickLockUntilRef.current = Date.now() + 700;
    const headings = outlineHeadingsRef.current;
    const idx = headings.findIndex((h) => h.id === heading.id);

    if (hasReadPaneRef.current) {
      const container = readerScrollRef.current;
      const article = articleRef.current;
      if (container && article) {
        const targetEl = findReadModeHeadingElement(article, heading, Math.max(0, idx));
        if (targetEl) {
          lastAppliedReadScrollTopRef.current = null;
          scrollSyncLockRef.current = { source: 'editor', until: Date.now() + 250 };
          const containerRect = container.getBoundingClientRect();
          const targetRect = targetEl.getBoundingClientRect();
          const targetTop = Math.max(0, container.scrollTop + (targetRect.top - containerRect.top) - 16);
          container.scrollTo({ top: targetTop });
        }
      }
      if (!hasEditorPaneRef.current) return;
    }

    if (isDesktopRef.current && cmEditorRef.current) {
      cmEditorRef.current.scrollToLine(heading.lineNumber);
      return;
    }

    const ta = editorTextareaRef.current;
    if (ta) {
      ta.focus();
      ta.setSelectionRange(heading.from, heading.from);
      const lineHeight = parseFloat(getComputedStyle(ta).lineHeight) || 22;
      ta.scrollTop = Math.max(0, (heading.lineNumber - 1) * lineHeight - 16);
    }
  }, []);

  const scrollPlainTextareaToOffset = useCallback((offset: number) => {
    const ta = editorTextareaRef.current;
    if (!ta) return;
    const textBefore = ta.value.slice(0, Math.max(0, Math.min(offset, ta.value.length)));
    const lineIndex = textBefore.split('\n').length - 1;
    const lineHeight = parseFloat(getComputedStyle(ta).lineHeight) || 22;
    const targetTop = Math.max(0, lineIndex * lineHeight - ta.clientHeight * 0.35);
    ta.scrollTop = targetTop;
  }, []);

  // Reset in-note search and replace state when switching to a different note tab.
  useEffect(() => {
    setNoteFindQuery('');
    setNoteFindMatchCount(0);
    setNoteFindActiveIndex(-1);
    setNoteReplaceOpen(false);
    setNoteReplaceText('');
    setNoteReplaceStatus(null);
    lastFindQueryRef.current = '';
  }, [doc?.path]);

  // Read pane: highlight matches in the rendered article DOM after annotations paint.
  // In Split view, CodeMirror owns the toolbar count/index so raw vs. rendered counts never flicker.
  useEffect(() => {
    const article = articleRef.current;
    if (!hasReadPane || !isMarkdownReadView || !doc || loadingNote || !article) {
      return;
    }
    const count = applyReadModeFindHighlights(article, noteFindQuery);
    if (!isSplitActive) {
      setNoteFindMatchCount(count);
      const queryChanged = lastFindQueryRef.current !== noteFindQuery;
      lastFindQueryRef.current = noteFindQuery;
      if (count === 0) {
        setNoteFindActiveIndex(-1);
      } else {
        const prev = noteFindActiveIndexRef.current;
        const next = queryChanged || prev < 0 ? 0 : Math.min(prev, count - 1);
        setNoteFindActiveIndex(next);
        if (queryChanged) {
          lastAppliedReadScrollTopRef.current = null;
        }
        setActiveReadModeFindMatch(article, next, {
          scrollContainer: readerScrollRef.current,
          scroll: queryChanged,
        });
      }
    }
    return () => {
      clearReadModeFindHighlights(article);
    };
  }, [
    hasReadPane,
    isSplitActive,
    isMarkdownReadView,
    doc?.path,
    renderedHtml,
    loadingNote,
    noteFindQuery,
    noteAnnotations.annotations,
    noteAnnotations.annotationsVisible,
  ]);

  // Desktop Live/Source/Split mode: when the query changes, jump to the first match once CM6 updates.
  useEffect(() => {
    if (!hasEditorPane || !isDesktop || !doc || loadingNote) return;
    const queryChanged = lastFindQueryRef.current !== noteFindQuery;
    lastFindQueryRef.current = noteFindQuery;
    if (!noteFindQuery.trim()) {
      setNoteFindMatchCount(0);
      setNoteFindActiveIndex(-1);
      return;
    }
    if (queryChanged) {
      const raf = requestAnimationFrame(() => {
        cmEditorRef.current?.scrollToFindMatch(0);
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [hasEditorPane, effectiveEditorMode, isDesktop, doc?.path, loadingNote, noteFindQuery]);

  // Phone plain-textarea edit mode: keep match count and active index in sync.
  useEffect(() => {
    if (!hasEditorPane || isDesktop || !doc || loadingNote) return;
    const matches = findTextMatches(draft, noteFindQuery);
    setNoteFindMatchCount(matches.length);
    const queryChanged = lastFindQueryRef.current !== noteFindQuery;
    lastFindQueryRef.current = noteFindQuery;
    if (matches.length === 0) {
      setNoteFindActiveIndex(-1);
      return;
    }
    const prev = noteFindActiveIndexRef.current;
    const next = queryChanged || prev < 0 ? 0 : Math.min(prev, matches.length - 1);
    setNoteFindActiveIndex(next);
    if (queryChanged && matches[next]) {
      scrollPlainTextareaToOffset(matches[next]!.from);
    }
  }, [mode, isDesktop, doc?.path, loadingNote, draft, noteFindQuery, scrollPlainTextareaToOffset]);

  const handleCmFindMatchesChange = useCallback((count: number) => {
    setNoteFindMatchCount(count);
    setNoteFindActiveIndex((prev) => {
      if (count === 0) return -1;
      if (prev < 0) return 0;
      return Math.min(prev, count - 1);
    });
  }, []);

  const handleNoteFindQueryChange = useCallback((nextQuery: string) => {
    setNoteFindQuery(nextQuery);
    setNoteReplaceStatus(null);
    if (!nextQuery.trim()) {
      setNoteFindMatchCount(0);
      setNoteFindActiveIndex(-1);
    } else {
      setNoteFindActiveIndex(0);
    }
  }, []);

  const handleNoteFindClear = useCallback(() => {
    setNoteFindQuery('');
    setNoteFindMatchCount(0);
    setNoteFindActiveIndex(-1);
    setNoteReplaceStatus(null);
  }, []);

  const handleNoteFindStep = useCallback(
    (delta: 1 | -1) => {
      const count = noteFindMatchCountRef.current;
      const next = stepFindMatchIndex(noteFindActiveIndexRef.current, count, delta);
      if (next < 0) return;
      setNoteFindActiveIndex(next);

      if (!hasEditorPaneRef.current && hasReadPaneRef.current) {
        const article = articleRef.current;
        if (!article) return;
        lastAppliedReadScrollTopRef.current = null;
        setActiveReadModeFindMatch(article, next, {
          scrollContainer: readerScrollRef.current,
          scroll: true,
        });
        return;
      }

      if (isDesktopRef.current && cmEditorRef.current) {
        cmEditorRef.current.scrollToFindMatch(next);
        return;
      }

      const matches = findTextMatches(draftRef.current, noteFindQueryRef.current);
      const hit = matches[next];
      if (hit) {
        scrollPlainTextareaToOffset(hit.from);
      }
    },
    [scrollPlainTextareaToOffset],
  );

  const handleNoteFindNext = useCallback(() => handleNoteFindStep(1), [handleNoteFindStep]);
  const handleNoteFindPrev = useCallback(() => handleNoteFindStep(-1), [handleNoteFindStep]);

  const flashNoteReplaceStatus = useCallback((message: string) => {
    if (noteReplaceStatusTimerRef.current !== null) {
      clearTimeout(noteReplaceStatusTimerRef.current);
    }
    setNoteReplaceStatus(message);
    noteReplaceStatusTimerRef.current = setTimeout(() => {
      noteReplaceStatusTimerRef.current = null;
      setNoteReplaceStatus(null);
    }, 2600);
  }, []);

  const openNoteReplace = useCallback(() => {
    if (!canReplaceNoteRef.current) return;
    setNoteReplaceOpen(true);
    setNoteReplaceStatus(null);
    // Replacing requires an editable surface so match offsets match raw Markdown
    // 1:1 and CodeMirror undo/redo stays intact. Passing no `fromKeyboard` keeps
    // focus on the toolbar input instead of stealing it into the editor.
    if (!hasEditorPaneRef.current && doc && isEditableNotePath(doc.path)) {
      void handleSelectMode(lastEditModeRef.current);
    }
    requestAnimationFrame(() => {
      const targetInput = noteFindQueryRef.current.trim()
        ? noteReplaceInputRef.current
        : noteFindInputRef.current;
      if (targetInput) {
        targetInput.focus();
        targetInput.select();
      }
    });
  }, [doc, handleSelectMode]);
  openNoteReplaceRef.current = openNoteReplace;

  const handleCloseNoteReplace = useCallback(() => {
    setNoteReplaceOpen(false);
    setNoteReplaceStatus(null);
    if (isDesktopRef.current && cmEditorRef.current) {
      cmEditorRef.current.focus();
    } else if (editorTextareaRef.current) {
      editorTextareaRef.current.focus();
    }
  }, []);

  const handleToggleNoteReplace = useCallback(() => {
    if (noteReplaceOpenRef.current) {
      handleCloseNoteReplace();
    } else {
      openNoteReplace();
    }
  }, [handleCloseNoteReplace, openNoteReplace]);

  const handleNoteReplaceTextChange = useCallback((nextValue: string) => {
    setNoteReplaceText(nextValue);
    setNoteReplaceStatus(null);
  }, []);

  const handleNoteReplaceOne = useCallback(() => {
    if (!canReplaceNoteRef.current) return;
    const query = noteFindQueryRef.current;
    if (!query.trim()) return;
    const replacement = noteReplaceTextRef.current;

    if (isDesktopRef.current && cmEditorRef.current) {
      const res = cmEditorRef.current.replaceFindMatch(noteFindActiveIndexRef.current, replacement);
      setNoteFindMatchCount(res.nextMatchCount);
      setNoteFindActiveIndex(res.nextActiveIndex);
      if (res.replaced) {
        flashNoteReplaceStatus('Replaced 1');
      }
      return;
    }

    const res = replaceFindMatchAt(
      draftRef.current,
      query,
      noteFindActiveIndexRef.current,
      replacement,
    );
    if (!res.replaced) return;
    handleDraftChange(res.text);
    setNoteFindMatchCount(res.nextMatchCount);
    setNoteFindActiveIndex(res.nextActiveIndex);
    const nextMatches = findTextMatches(res.text, query);
    const nextHit = res.nextActiveIndex >= 0 ? nextMatches[res.nextActiveIndex] : null;
    scrollPlainTextareaToOffset(nextHit ? nextHit.from : res.replacedEnd);
    flashNoteReplaceStatus('Replaced 1');
  }, [flashNoteReplaceStatus, scrollPlainTextareaToOffset]);

  const handleNoteReplaceAll = useCallback(() => {
    if (!canReplaceNoteRef.current) return;
    const query = noteFindQueryRef.current;
    if (!query.trim()) return;
    const replacement = noteReplaceTextRef.current;

    if (isDesktopRef.current && cmEditorRef.current) {
      const replacedCount = cmEditorRef.current.replaceAllFindMatches(query, replacement);
      if (replacedCount > 0) {
        flashNoteReplaceStatus(`Replaced ${replacedCount}`);
      }
      return;
    }

    const res = replaceAllFindMatches(draftRef.current, query, replacement);
    if (res.replacedCount === 0) return;
    handleDraftChange(res.text);
    const remaining = findTextMatches(res.text, query);
    setNoteFindMatchCount(remaining.length);
    setNoteFindActiveIndex(remaining.length > 0 ? 0 : -1);
    flashNoteReplaceStatus(`Replaced ${res.replacedCount}`);
  }, [flashNoteReplaceStatus]);

  const handleChangeOutlineMode = useCallback(
    (nextMode: OutlineDockMode) => {
      updateOutlinePref((prev) => ({
        ...prev,
        mode: nextMode,
        collapsed: nextMode === 'docked' ? false : prev.collapsed,
      }));
      if (nextMode === 'docked') {
        setRightDockTab('outline');
      }
    },
    [updateOutlinePref],
  );

  const handleChangeOutlineCollapsed = useCallback(
    (collapsed: boolean) => {
      updateOutlinePref((prev) => ({ ...prev, collapsed }));
    },
    [updateOutlinePref],
  );

  const handleMoveFloatingOutline = useCallback(
    (x: number, y: number) => {
      updateOutlinePref((prev) => ({ ...prev, x, y }));
    },
    [updateOutlinePref],
  );

  const handleResizeRightDock = useCallback(
    (width: number) => {
      updateOutlinePref((prev) => ({ ...prev, width }));
    },
    [updateOutlinePref],
  );

  // PA-201: On desktop, the vault's Files/Tags explorer lives inside the main
  // left sidebar (`NotesSection` -> `VaultSidebarExplorer`), so normal
  // `NotesVaultPage` only renders its inline tree pane on mobile (`!isDesktop && !notePath`).
  // PA-255: Breakout mode has no DesktopShell, so it owns its own collapsible
  // desktop tree sidebar and phone tree sheet.
  const isInkZen = inkBreakout && breakoutLayout.zen;
  const showDesktopBreakoutTree =
    breakout && !inkBreakout && isDesktop && !breakoutLayout.zen && !breakoutLayout.treeCollapsed;
  const showDesktopBreakoutChat = breakout && isDesktop && isChatPanelVisible && Boolean(vault);
  const showTreePane = !breakout && !isDesktop && !notePath;
  const showContentPane = isDesktop || breakout || Boolean(notePath);
  const showDesktopDockedOutline = isDesktop && Boolean(doc) && outlinePref.open && outlinePref.mode === 'docked';
  const showDesktopFloatingOutline =
    isDesktop && active && Boolean(doc) && outlinePref.open && outlinePref.mode === 'floating';
  const handleOpenIconPickerForEntry = useCallback(
    (entry: DocFileEntry) => {
      setIconPickerTarget({
        path: entry.path,
        label: entry.isDir ? entry.name : stripMarkdownExtension(entry.name),
        isDir: entry.isDir,
        currentIcon: iconsData?.icons[entry.path] ?? null,
      });
    },
    [iconsData],
  );

  const handleOpenCurrentNoteIconPicker = useCallback(() => {
    if (!notePath) return;
    const baseName = notePath.split('/').pop() ?? notePath;
    setIconPickerTarget({
      path: notePath,
      label: stripMarkdownExtension(baseName),
      isDir: false,
      currentIcon: iconsData?.icons[notePath] ?? null,
    });
  }, [notePath, iconsData]);

  const handleApplyIconPicker = useCallback(
    async (icon: string | null, color: string | null): Promise<void> => {
      if (!iconPickerTarget) return;
      if (iconPickerTarget.isDir) {
        const cfg = await api.getVaultConfig(vaultId);
        const nextVal = icon ? (color ? { icon, color } : { icon }) : null;
        const updated = await api.patchVaultConfig(vaultId, {
          baseVersion: cfg.version,
          patch: { folderIcons: { [iconPickerTarget.path]: nextVal } },
        });
        setVaultConfig(updated);
      } else if (
        iconPickerTarget.path === activePathRef.current &&
        isMarkdownPath(iconPickerTarget.path) &&
        draftRef.current !== savedContentRef.current
      ) {
        // Active note has unsaved edits: splice frontmatter directly into the live draft
        // so zero unsaved edits are lost and autosave persists cleanly.
        const nextDraft = spliceFrontmatterIcon(
          draftRef.current,
          { icon, color },
          iconsData?.frontmatterFields,
        );
        handleDraftChange(nextDraft);
      } else {
        await api.setVaultFileIcon(vaultId, {
          path: iconPickerTarget.path,
          icon,
          color,
        });
        if (iconPickerTarget.path === activePathRef.current) {
          await reloadActiveNoteInPlace(iconPickerTarget.path, true);
        }
      }
      await refreshIcons();
      emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
    },
    [api, endpoint.id, handleDraftChange, iconPickerTarget, iconsData?.frontmatterFields, refreshIcons, reloadActiveNoteInPlace, vaultId],
  );

  // PA-255: Keep `document.title` set to the active note name (falling back to
  // vault name) inside breakout windows so the OS window switcher reads clearly.
  useEffect(() => {
    if (!breakout) return;
    const originalTitle = document.title || 'PocketAgent';
    return () => {
      document.title = originalTitle;
    };
  }, [breakout]);

  useEffect(() => {
    if (!breakout) return;
    document.title = breakoutDocumentTitle({
      notePath: notePath ?? null,
      vaultName: vault?.name ?? null,
      virtualLabel: matchedVirtualView?.label ?? null,
    });
  }, [breakout, notePath, vault?.name, matchedVirtualView?.label]);

  // PA-350: Report active note/vault title for iPad Stage Manager / App Switcher
  // window titles (strict no-op in regular browsers).
  useEffect(() => {
    const scopeKey = `notes:${vaultId}`;
    const label = breakoutDocumentTitle({
      notePath: notePath ?? null,
      vaultName: vault?.name ?? null,
      virtualLabel: matchedVirtualView?.label ?? null,
    });
    const subtitle = vault?.name && vault.name !== label ? vault.name : null;
    reportActiveWindowContextTitle({
      scopeKey,
      title: label,
      subtitle,
    });
    return () => {
      clearActiveWindowContextTitle(scopeKey);
    };
  }, [vaultId, notePath, vault?.name, matchedVirtualView?.label]);
  const canNavigateBack = canGoBack(activeTrail);
  const canNavigateForward = canGoForward(activeTrail);
  const backTargetPath = peekBackPath(activeTrail);
  const forwardTargetPath = peekForwardPath(activeTrail);
  const backTargetLabel = backTargetPath
    ? formatNoteNavLabel(backTargetPath, resolveVirtualNavLabel)
    : null;
  const forwardTargetLabel = forwardTargetPath
    ? formatNoteNavLabel(forwardTargetPath, resolveVirtualNavLabel)
    : null;
  const navBreadcrumbs = useMemo(() => {
    const items = buildNoteBreadcrumbs(activeTrail, {
      maxVisible: isDesktop ? 5 : 4,
      resolveVirtualLabel: resolveVirtualNavLabel,
    });
    if (items.length === 0 && notePath) {
      return [
        {
          kind: 'entry' as const,
          index: 0,
          path: notePath,
          label: formatNoteNavLabel(notePath, resolveVirtualNavLabel),
          current: true,
        },
      ];
    }
    return items;
  }, [activeTrail, isDesktop, notePath]);

  const noteTabsForBar = useMemo<Tab[]>(() => {
    if (!noteTabsEnabled) return [];
    const baseLabelCounts = new Map<string, number>();
    for (const tab of noteTabsState.tabs) {
      const label = formatNoteNavLabel(tab.path, resolveVirtualNavLabel);
      baseLabelCounts.set(label, (baseLabelCounts.get(label) ?? 0) + 1);
    }
    return noteTabsState.tabs.map((tab) => {
      const virtualView = defaultNoteViewRegistry.matchVirtualView(tab.path);
      const isVirtual = Boolean(virtualView);
      const baseLabel = formatNoteNavLabel(tab.path, resolveVirtualNavLabel);
      let title = baseLabel;
      if (!isVirtual && (baseLabelCounts.get(baseLabel) ?? 0) > 1) {
        const parts = tab.path.split('/');
        if (parts.length > 1) {
          title = `${parts[parts.length - 2]}/${baseLabel}`;
        }
      }
      return {
        id: tab.id,
        title,
        status: null,
        preview: Boolean(tab.preview),
        pinned: Boolean(tab.pinned),
        icon: virtualView ? (
          <Icon name={virtualView.icon ?? 'calendar'} size={14} className="tab-note-icon" />
        ) : (
          <VaultIcon
            icon={iconsData?.icons[tab.path]}
            svgs={iconsData?.svgs}
            fallback={isInkNotebookPath(tab.path) ? 'notebook' : isImagePath(tab.path) ? 'attach' : 'file'}
            size={14}
            className="tab-note-icon"
          />
        ),
      };
    });
  }, [noteTabsEnabled, noteTabsState.tabs, iconsData]);

  const inkBreakoutTabs = useMemo<InkBreakoutTabItem[]>(() => {
    if (!inkBreakout) return [];
    const dirtyId =
      saveState === 'dirty' || saveState === 'saving' || saveState === 'conflict' || saveState === 'error'
        ? noteTabsState.activeTabId
        : null;
    const baseLabelCounts = new Map<string, number>();
    for (const tab of noteTabsState.tabs) {
      const label = formatNoteNavLabel(tab.path, resolveVirtualNavLabel);
      baseLabelCounts.set(label, (baseLabelCounts.get(label) ?? 0) + 1);
    }
    return noteTabsState.tabs.map((tab) => {
      const virtualView = defaultNoteViewRegistry.matchVirtualView(tab.path);
      const baseLabel = formatNoteNavLabel(tab.path, resolveVirtualNavLabel);
      let label = baseLabel;
      if (!virtualView && (baseLabelCounts.get(baseLabel) ?? 0) > 1) {
        const parts = tab.path.split('/');
        if (parts.length > 1) {
          label = `${parts[parts.length - 2]}/${baseLabel}`;
        }
      }
      return {
        id: tab.id,
        path: tab.path,
        label,
        title: virtualView ? virtualView.label : tab.path,
        dirty: tab.id === dirtyId,
        pinned: Boolean(tab.pinned),
        preview: Boolean(tab.preview),
      };
    });
  }, [inkBreakout, noteTabsState.tabs, noteTabsState.activeTabId, saveState]);

  const inkBreakoutSyncIndicator = useMemo<InkBreakoutSyncIndicator | null>(() => {
    if (!inkBreakout || !vault?.isGitRepo || !syncBadge) return null;
    if (syncStatus?.state === 'no_remote') return null;
    if (syncStatus?.state === 'conflict') {
      const count = syncStatus.conflict?.files.length ?? 0;
      return {
        tone: 'danger',
        title: `Git sync conflict in ${count} ${count === 1 ? 'file' : 'files'} — click to resolve`,
        ariaLabel: 'Git sync conflict',
      };
    }
    if (syncStatus?.state === 'error') {
      return {
        tone: 'danger',
        title: syncStatus.lastError ?? syncBadge.title,
        ariaLabel: 'Git sync error',
      };
    }
    if (syncStatus?.state === 'syncing' || syncingNow) {
      return {
        tone: 'syncing',
        title: 'Syncing vault…',
        ariaLabel: 'Syncing vault',
      };
    }
    if (
      syncStatus?.paused ||
      (syncStatus?.dirtyCount ?? 0) > 0 ||
      (syncStatus?.ahead ?? 0) > 0 ||
      (syncStatus?.behind ?? 0) > 0
    ) {
      return {
        tone: 'dirty',
        title: syncBadge.title,
        ariaLabel: `Git sync: ${syncBadge.label}`,
      };
    }
    return {
      tone: 'idle',
      title: syncBadge.title,
      ariaLabel: `Git sync: ${syncBadge.label}`,
    };
  }, [inkBreakout, vault?.isGitRepo, syncBadge, syncStatus, syncingNow]);

  const statusBarAlertTone =
    syncStatus?.state === 'conflict' || syncStatus?.state === 'error'
      ? 'danger'
      : watcherStatus?.state === 'degraded'
        ? 'warning'
        : 'normal';
  const showDesktopDockedBacklinks =
    isDesktop && Boolean(notePath) && !matchedVirtualView && !loadingNote && backlinksOpen;
  const showDesktopDockedAnnotations =
    isDesktop && Boolean(doc) && !matchedVirtualView && !loadingNote && annotationsOpen;
  const showDesktopDockedStudy =
    isDesktop && knowledgeEnabled && Boolean(doc) && !matchedVirtualView && !loadingNote && studyOpen;
  const rightDockOpen =
    showDesktopDockedOutline ||
    showDesktopDockedBacklinks ||
    showDesktopDockedAnnotations ||
    showDesktopDockedStudy;
  const rightDockOverlay = isDesktop && !isWidePane;
  const rightDockWidth = rightDockOpen && !rightDockOverlay ? outlinePref.width : 0;

  useEffect(() => {
    if (!knowledgeEnabled || !doc || matchedVirtualView) {
      setLearningNoteContext(null);
      return;
    }
    void loadLearningNoteContext(doc.path);
  }, [knowledgeEnabled, doc?.path, doc?.version, matchedVirtualView, virtualRefreshNonce, loadLearningNoteContext]);

  const showLessonHeader = Boolean(
    knowledgeEnabled &&
      doc &&
      !matchedVirtualView &&
      learningNoteContext &&
      shouldShowLessonHeaderStrip(parsedFrontmatter, learningNoteContext),
  );

  const handleTriggerKnowledgeChatPrompt = useCallback(
    (
      prompt: string,
      opts?: { mode?: 'send' | 'prefill'; kind?: 'pocket' | 'coding'; cwd?: string },
    ) => {
      setChatPanelOpen(true);
      const seq = ++pendingQuestionSeqRef.current;
      setPendingQuestionPrompt({
        seq,
        questionId: `knowledge:${seq}`,
        prompt,
        mode: opts?.mode ?? 'prefill',
        ...(opts?.kind ? { targetKind: opts.kind } : {}),
        ...(opts?.cwd ? { targetCwd: opts.cwd } : {}),
      });
    },
    [],
  );

  const handledInitialIngestKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!initialIngest || !notePath || !active || breakout) return;
    const key = `${vaultId}:${notePath}`;
    if (handledInitialIngestKeyRef.current === key) return;
    handledInitialIngestKeyRef.current = key;
    handleTriggerKnowledgeChatPrompt(
      buildIngestRawFilePrompt(notePath, knowledgeConfig.folders),
      { mode: 'prefill', kind: 'pocket' },
    );
    // Strip `?ingest=1` from the hash so browser reloads don't re-prefill.
    onSelectNote(notePath);
  }, [
    initialIngest,
    notePath,
    active,
    breakout,
    vaultId,
    knowledgeConfig.folders,
    handleTriggerKnowledgeChatPrompt,
    onSelectNote,
  ]);

  const handleStartWorktreeLint = useCallback(
    async (opts?: { branchName?: string; prompt?: string }): Promise<void> => {
      if (!vault?.isGitRepo) return;
      const branchName = opts?.branchName || buildWorktreeLintBranchName();
      const prompt = opts?.prompt || buildWorktreeLintPrompt(branchName, knowledgeConfig.folders);
      const existing = worktrees.find((wt) => wt.branch === branchName);
      const targetWorktree =
        existing ?? (await api.createVaultWorktree(vaultId, { branchName }));
      await loadWorktrees();
      // PA-332: Route worktree lint strictly to a structured coding-agent
      // session rooted at the worktree `cwd` (Pocket Agent file tools refuse
      // `.worktrees/` paths as protected metadata).
      handleTriggerKnowledgeChatPrompt(prompt, {
        mode: 'prefill',
        kind: 'coding',
        cwd: targetWorktree.cwd,
      });
    },
    [
      api,
      vaultId,
      vault?.isGitRepo,
      worktrees,
      loadWorktrees,
      knowledgeConfig.folders,
      handleTriggerKnowledgeChatPrompt,
    ],
  );

  const isActiveNoteDirty = Boolean(
    doc &&
      (draft !== savedContentRef.current || saveState === 'dirty' || saveState === 'saving'),
  );

  /**
   * PA-332: Flushes any pending unsaved edits on the active note before
   * `PATCH /learning/mastery` runs so a mastery click never overwrites or
   * discards user typing. Refuses when an unresolved conflict exists or if
   * saving fails.
   */
  const flushActiveNoteBeforeMastery = useCallback(async (): Promise<
    { ok: true; version: string | null } | { ok: false; reason: string }
  > => {
    const targetPath = activePathRef.current;
    if (!targetPath) {
      return { ok: true, version: versionRef.current };
    }
    if (conflictRef.current) {
      return {
        ok: false,
        reason: 'Resolve the save conflict on this note before updating mastery.',
      };
    }
    if (draftRef.current !== savedContentRef.current || inFlightSaveRef.current !== null) {
      cancelDebounce();
      const saved = await runSave();
      if (!saved) {
        return {
          ok: false,
          reason: conflictRef.current
            ? 'This note changed on disk. Resolve the conflict before updating mastery.'
            : 'Could not save your unsaved edits before updating mastery.',
        };
      }
      // If the user typed more characters while the save was in flight, flush once more.
      if (draftRef.current !== savedContentRef.current) {
        const savedAgain = await runSave();
        if (!savedAgain || draftRef.current !== savedContentRef.current) {
          return {
            ok: false,
            reason: 'Save your latest edits before updating mastery.',
          };
        }
      }
    }
    return { ok: true, version: versionRef.current };
  }, [cancelDebounce, runSave]);

  const handleSafeReloadForStudy = useCallback(async (): Promise<boolean> => {
    const targetPath = activePathRef.current;
    if (!targetPath) return true;
    // Never force-reload over unsaved typing or an unresolved editor conflict.
    if (
      draftRef.current !== savedContentRef.current ||
      inFlightSaveRef.current !== null ||
      conflictRef.current
    ) {
      return false;
    }
    await reloadActiveNoteInPlace(targetPath, false);
    return true;
  }, [reloadActiveNoteInPlace]);

  const handleMasteryUpdated = useCallback(
    async (res: UpdateNoteMasteryResponse): Promise<void> => {
      // Never pass `force = true`: if the user started typing mid-PATCH,
      // `reloadActiveNoteInPlace(..., false)` preserves their draft and raises
      // the compare/conflict banner instead of clobbering their edits.
      await reloadActiveNoteInPlace(res.path, false);
      setVirtualRefreshNonce((n) => n + 1);
      await loadLearningNoteContext(res.path);
    },
    [reloadActiveNoteInPlace, loadLearningNoteContext],
  );

  useEffect(() => {
    const unsubTree = subscribeVaultTreeChanged((notice) => {
      if (notice.hostId === endpoint.id && notice.vaultId === vaultId) {
        scheduleTreeRefresh();
        void loadVaultConfig();
      }
    });
    const unsubConfig = subscribeVaultConfigChanged((notice) => {
      if (notice.hostId === endpoint.id && notice.vaultId === vaultId) {
        void loadVaultConfig();
      }
    });
    return () => {
      unsubTree();
      unsubConfig();
    };
  }, [endpoint.id, vaultId, scheduleTreeRefresh, loadVaultConfig]);

  const showBreakoutTabs =
    breakout && !inkBreakout && isDesktop && !breakoutLayout.zen && noteTabsForBar.length > 0;
  const showNestedTabs = !breakout && isDesktop && noteTabsForBar.length > 0;
  const showNoteToolbar = Boolean(
    !inkBreakout && doc && !loadingNote && !matchedVirtualView && (hasEditorPane || isMarkdownReadView),
  );
  showNoteToolbarRef.current = showNoteToolbar;
  const canReplaceNote = Boolean(showNoteToolbar && doc && isEditableNotePath(doc.path));
  canReplaceNoteRef.current = canReplaceNote;
  const dictationVaultNoteNames = useMemo(
    () => indexNotes.map((n) => n.title || n.path),
    [indexNotes],
  );
  const dictationVaultTags = useMemo(
    () => vaultTags.map((t) => t.tag),
    [vaultTags],
  );
  const noteDictation = useNoteDictation({
    api,
    endpoint,
    vaultId,
    vaultCleanupOverride: vault?.noteDictationCleanupMode ?? 'inherit',
    notePath: doc?.path ?? null,
    noteName: doc?.name ?? '',
    isEditable: canReplaceNote,
    isDesktop,
    mode,
    isSplitActive,
    draftRef,
    outlineHeadings,
    activeHeadingId,
    vaultNoteNames: dictationVaultNoteNames,
    vaultTags: dictationVaultTags,
    cmEditorRef,
    textareaRef: editorTextareaRef,
    onDraftChange: handleDraftChange,
    onSwitchToLiveMode: (target) => {
      const activeDocPath = activePathRef.current;
      if (!activeDocPath) return;
      const nextEditMode: NoteViewMode = isDesktopRef.current ? 'live' : 'source';
      setPendingModeRestore({
        seq: ++modeRestoreSeqRef.current,
        notePath: activeDocPath,
        anchor: {
          line: target.lineNumber,
          offsetPx: 16,
          atTop: target.lineNumber <= 1,
        },
        selection: { anchor: target.offset, head: target.offset },
        restoreFocus: true,
      });
      lastEditModeRef.current = nextEditMode;
      setMode(nextEditMode);
    },
  });
  stopNoteDictationRef.current = noteDictation.stopDictation;
  const showStatusBar = inkBreakout
    ? Boolean(notePath || watcherStatus)
    : !(breakout && isDesktop && breakoutLayout.zen) &&
      Boolean(notePath || watcherStatus || (!breakout && vault?.isGitRepo && syncBadge));
  const customStatusBarLeftActive = Boolean(
    doc &&
      !loadingNote &&
      !matchedVirtualView &&
      hasReadPane &&
      matchedNoteView?.ownsStatusBarLeft &&
      !customViewBypass,
  );

  const renderNoteTabBar = (): JSX.Element => (
    <TabBar
      tabs={noteTabsForBar}
      activeId={noteTabsState.activeTabId}
      className="tab-bar--nested"
      ariaLabel="Open notes"
      testId="notes-tab-bar"
      scrollOverflow
      closeOnMiddleClick
      onSelect={(id) => void handleSelectNoteTab(id)}
      onDoubleClickTab={handleDoubleClickNoteTab}
      onClose={(id) => void handleCloseNoteTab(id)}
      onReorder={handleReorderNoteTabs}
      onTogglePin={handleTogglePinNoteTab}
      onCloseAll={handleCloseAllNoteTabs}
      onCloseOthers={handleCloseOtherNoteTabs}
      onCloseToRight={handleCloseNoteTabsToRight}
      onRevealInTree={handleRevealNoteTabInTree}
      canRevealTab={(id) => {
        const target = noteTabsState.tabs.find((t) => t.id === id);
        return Boolean(target && !defaultNoteViewRegistry.matchVirtualView(target.path));
      }}
    />
  );

  const renderSyncPopover = (isUp: boolean): JSX.Element | null => {
    if (!syncPopoverOpen || !syncStatus || !syncBadge) return null;
    return (
      <>
        <div
          className="menu-backdrop"
          onClick={() => setSyncPopoverOpen(false)}
          role="presentation"
        />
        <div
          className={`notes-sync-popover${isUp ? ' notes-sync-popover--up' : ''}`}
          role="dialog"
          aria-label="Git sync status"
        >
          <div className="notes-sync-popover-head">
            <strong>Git sync</strong>
            <span className={`notes-sync-badge tone-${syncBadge.tone}`}>
              {syncBadge.label}
            </span>
          </div>
          <dl className="notes-sync-meta">
            <div>
              <dt>Last sync</dt>
              <dd>{formatRelativeSyncTime(syncStatus.lastSyncAt)}</dd>
            </div>
            <div>
              <dt>Ahead / behind</dt>
              <dd>{formatAheadBehind(syncStatus.ahead, syncStatus.behind) ?? 'In sync'}</dd>
            </div>
            {syncStatus.upstreamRef && (
              <div>
                <dt>Upstream</dt>
                <dd>
                  <code>{syncStatus.upstreamRef}</code>
                </dd>
              </div>
            )}
            {syncStatus.dirtyCount > 0 && (
              <div>
                <dt>Local changes</dt>
                <dd>{syncStatus.dirtyCount} uncommitted</dd>
              </div>
            )}
          </dl>

          {syncStatus.lastError && (
            <div className="notes-sync-error-box" role="alert">
              {syncStatus.lastError}
            </div>
          )}

          <div className="notes-sync-popover-controls">
            <button
              type="button"
              className="notes-btn small primary"
              disabled={syncingNow || syncStatus.state === 'syncing'}
              onClick={() => void handleSyncNow()}
            >
              <Icon name="rotate" size={14} />
              <span>{syncingNow || syncStatus.state === 'syncing' ? 'Syncing…' : 'Sync now'}</span>
            </button>
            <button
              type="button"
              className="notes-btn small"
              onClick={() => void handleTogglePauseSync()}
            >
              <Icon name={syncStatus.paused ? 'play' : 'stop'} size={13} />
              <span>{syncStatus.paused ? 'Resume sync' : 'Pause sync'}</span>
            </button>
            {syncStatus.state === 'conflict' && (
              <button
                type="button"
                className="notes-btn small danger"
                onClick={() => {
                  setSyncPopoverOpen(false);
                  setConflictDialogOpen(true);
                }}
              >
                Resolve conflicts…
              </button>
            )}
          </div>

          <label className="notes-sync-interval-field">
            <span>Auto-sync interval</span>
            <select
              value={syncStatus.intervalSeconds}
              onChange={(e) => void handleIntervalChange(Number(e.target.value))}
            >
              {SYNC_INTERVAL_OPTIONS.map((opt) => (
                <option key={opt.seconds} value={opt.seconds}>
                  {opt.label}
                </option>
              ))}
              {!SYNC_INTERVAL_OPTIONS.some((o) => o.seconds === syncStatus.intervalSeconds) && (
                <option value={syncStatus.intervalSeconds}>
                  Every {syncStatus.intervalSeconds}s
                </option>
              )}
            </select>
          </label>
        </div>
      </>
    );
  };

  const renderSyncStatusControl = (placement: 'up' | 'down'): JSX.Element | null => {
    if (!vault?.isGitRepo || !syncBadge) return null;
    // In the slim breakout head, omit the passive "Local only" badge when there
    // is no remote configured so the note title keeps room; keep real sync
    // states (synced, syncing, paused, error, conflict) immediately visible.
    if (placement === 'down' && syncStatus?.state === 'no_remote') return null;
    const isUp = placement === 'up';
    const testId = isUp ? 'notes-status-sync' : 'notes-head-sync';
    return (
      <div className={`notes-sync-anchor${isUp ? ' notes-sync-anchor--up' : ''}`}>
        {syncStatus?.state === 'conflict' ? (
          <div className="notes-status-sync-group">
            <button
              type="button"
              className="notes-status-item notes-status-sync tone-danger is-prominent"
              data-testid={testId}
              role="alert"
              onClick={() => setConflictDialogOpen(true)}
              title={`Git sync paused — conflict in ${syncStatus.conflict?.files.length ?? 0} ${(syncStatus.conflict?.files.length ?? 0) === 1 ? 'file' : 'files'}. Click to resolve.`}
            >
              <Icon name="info" size={13} />
              <span>
                Sync conflict ({syncStatus.conflict?.files.length ?? 0}) · Resolve…
              </span>
            </button>
            <button
              type="button"
              className="notes-status-item notes-status-sync-caret tone-danger"
              onClick={() => setSyncPopoverOpen((v) => !v)}
              aria-expanded={syncPopoverOpen}
              aria-label="Git sync details"
              title="Git sync details"
            >
              <Icon name="chevron-down" size={12} />
            </button>
          </div>
        ) : syncStatus?.state === 'error' ? (
          <div className="notes-status-sync-group">
            <button
              type="button"
              className="notes-status-item notes-status-sync tone-danger is-prominent"
              data-testid={testId}
              role="alert"
              onClick={() => setSyncPopoverOpen((v) => !v)}
              aria-expanded={syncPopoverOpen}
              title={syncStatus.lastError ?? syncBadge.title}
            >
              <Icon name="rotate" size={13} className={syncingNow ? 'spin' : undefined} />
              <span>{syncingNow ? 'Syncing…' : 'Sync failed'}</span>
            </button>
            <button
              type="button"
              className="notes-status-item notes-status-sync-retry tone-danger"
              disabled={syncingNow}
              onClick={() => void handleSyncNow()}
              title="Retry Git sync"
            >
              Retry
            </button>
          </div>
        ) : (
          <button
            type="button"
            className={`notes-status-item notes-status-sync tone-${syncBadge.tone}`}
            data-testid={testId}
            onClick={() => setSyncPopoverOpen((v) => !v)}
            aria-expanded={syncPopoverOpen}
            title={syncBadge.title}
          >
            <Icon
              name="rotate"
              size={13}
              className={syncStatus?.state === 'syncing' || syncingNow ? 'spin' : undefined}
            />
            <span>{syncBadge.label}</span>
            {syncBadge.aheadBehind && (
              <span className="notes-sync-ab">{syncBadge.aheadBehind}</span>
            )}
          </button>
        )}

        {renderSyncPopover(isUp)}
      </div>
    );
  };

  const renderTreeExplorer = (opts: {
    phoneStyle: boolean;
    closeSheetOnSelect: boolean;
    compactBreakout?: boolean;
  }): JSX.Element => {
    const closeSheet = (): void => {
      if (opts.closeSheetOnSelect) {
        setPhoneTreeSheetOpen(false);
        setInkLibraryOpen(false);
      }
    };
    if (loadingTree) {
      return <div className="spinner">Loading vault…</div>;
    }
    if (!vault) return <></>;
    const compact = opts.compactBreakout === true;
    return (
      <div className="notes-breakout-tree-body">
        <div className="vault-sidebar-tabs" role="tablist" aria-label="Vault sidebar">
          <button
            type="button"
            role="tab"
            aria-selected={sidebarTab === 'files'}
            className={`vault-sidebar-tab${sidebarTab === 'files' ? ' active' : ''}`}
            onClick={() => {
              if (sidebarTab !== 'files') nativeBridge.haptic('selection');
              setSidebarTab('files');
            }}
          >
            <Icon name="folder" size={14} />
            <span>Files</span>
            {activeTag && <span className="vault-sidebar-tag-dot" title={`Filtered by #${activeTag}`} />}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sidebarTab === 'search'}
            data-testid="vault-sidebar-tab-search"
            className={`vault-sidebar-tab${sidebarTab === 'search' ? ' active' : ''}`}
            onClick={() => {
              if (sidebarTab !== 'search') nativeBridge.haptic('selection');
              setSidebarTab('search');
            }}
          >
            <Icon name="search" size={14} />
            <span>Search</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sidebarTab === 'tags'}
            className={`vault-sidebar-tab${sidebarTab === 'tags' ? ' active' : ''}`}
            onClick={() => {
              if (sidebarTab !== 'tags') nativeBridge.haptic('selection');
              setSidebarTab('tags');
              void loadLinkIndexData();
            }}
          >
            <span>#</span>
            <span>Tags</span>
            {vaultTags.length > 0 && <span className="project-count">{vaultTags.length}</span>}
          </button>
        </div>

        {compact && sidebarTab === 'files' && (
          <div className="notes-breakout-tree-actions">
            <button
              type="button"
              className="notes-btn small"
              onClick={() => breakoutTreeRef.current?.openNewNote()}
              title="New note"
              aria-label="New note"
            >
              <Icon name="plus" size={14} />
              <span>New note</span>
            </button>
            <button
              type="button"
              className="notes-nav-btn"
              onClick={() => breakoutTreeRef.current?.openNewNotebook()}
              title="New notebook"
              aria-label="New notebook"
            >
              <Icon name="notebook" size={14} />
            </button>
            <button
              type="button"
              className="notes-nav-btn"
              onClick={() => breakoutTreeRef.current?.openNewFolder()}
              title="New folder"
              aria-label="New folder"
            >
              <Icon name="folder" size={14} />
            </button>
            <button
              type="button"
              className="notes-nav-btn"
              onClick={() => breakoutTreeRef.current?.triggerUpload()}
              title="Upload attachment"
              aria-label="Upload attachment"
            >
              <Icon name="upload" size={14} />
            </button>
            <span className="spacer" />
            <button
              type="button"
              className={`notes-nav-btn${trashOpen ? ' active' : ''}`}
              onClick={() => setTrashOpen((v) => !v)}
              title="Trash (restorable deleted files)"
              aria-label="Trash"
              aria-pressed={trashOpen}
            >
              <Icon name="trash" size={14} />
            </button>
          </div>
        )}

        <VaultPinnedDashboards
          vaultId={vaultId}
          vaultConfig={vaultConfig}
          iconsData={iconsData}
          selectedPath={notePath ?? null}
          phone={opts.phoneStyle}
          onSelectDashboard={(p) => {
            closeSheet();
            void openNoteDirect(p, { mode: 'permanent' });
          }}
          onVaultConfigUpdated={setVaultConfig}
          onRefreshIcons={refreshIcons}
          onApiError={onApiError}
        />

        <button
          type="button"
          className={`vault-virtual-entry${opts.phoneStyle ? ' phone' : ''}${notePath === CALENDAR_VIRTUAL_PATH ? ' active' : ''}`}
          data-virtual-entry="calendar"
          onClick={() => {
            closeSheet();
            void openNoteDirect(CALENDAR_VIRTUAL_PATH, { mode: 'permanent' });
          }}
        >
          <Icon name="calendar" size={15} className="vault-virtual-entry-icon" />
          <span>Calendar</span>
        </button>

        {knowledgeEnabled && (
          <button
            type="button"
            className={`vault-virtual-entry${opts.phoneStyle ? ' phone' : ''}${notePath === KNOWLEDGE_HUB_VIRTUAL_PATH ? ' active' : ''}`}
            data-virtual-entry="knowledge"
            onClick={() => {
              closeSheet();
              void openNoteDirect(KNOWLEDGE_HUB_VIRTUAL_PATH, { mode: 'permanent' });
            }}
          >
            <Icon name="brain" size={15} className="vault-virtual-entry-icon" />
            <span>Knowledge Hub</span>
          </button>
        )}

        {sidebarTab === 'search' ? (
          <VaultSearchPanel
            vaultId={vaultId}
            vaultName={vault.name}
            iconsData={iconsData}
            onSelectHit={(hit) => {
              closeSheet();
              if (hit.inkMatch?.page) {
                setPendingNotebookJump({
                  notebookPath: hit.path,
                  page: hit.inkMatch.page,
                  ...(hit.inkMatch.date ? { date: hit.inkMatch.date } : {}),
                  ...(hit.inkMatch.groupId ? { highlightGroupId: hit.inkMatch.groupId } : {}),
                  seq: ++notebookJumpSeqRef.current,
                });
              }
              void openNoteDirect(hit.path, { mode: 'permanent' });
            }}
            onApiError={onApiError}
          />
        ) : sidebarTab === 'tags' ? (
          <VaultTagsView
            tags={vaultTags}
            loading={loadingTags}
            activeTag={activeTag}
            onSelectTag={(tag) => void handleSelectTag(tag)}
            onClearTag={handleClearTagFilter}
          />
        ) : (
          <VaultFileTree
            ref={breakout ? breakoutTreeRef : undefined}
            hostId={storageHostId}
            vaultId={vaultId}
            storageScope={storageScope}
            embedded={compact}
            showFilter={compact}
            entries={entries}
            obsidianConfig={vault.obsidianConfig}
            selectedPath={notePath ?? null}
            trashEntries={trashEntries}
            trashOpen={trashOpen}
            activeTag={activeTag}
            tagMatchingPaths={tagMatchingPaths}
            onClearTagFilter={handleClearTagFilter}
            truncated={treeTruncated}
            truncationReason={treeTruncationReason}
            maxEntries={treeMaxEntries}
            onToggleTrash={() => setTrashOpen((v) => !v)}
            onSelectFile={(p) => {
              closeSheet();
              void openNoteDirect(p, { mode: 'preview' });
            }}
            onOpenFilePermanent={(p) => {
              closeSheet();
              void openNoteDirect(p, { mode: 'permanent' });
            }}
            onCreateNote={async (p) => {
              closeSheet();
              await handleCreateNote(p, `# ${stripMarkdownExtension(p.split('/').pop() ?? 'Untitled')}\n\n`);
            }}
            onCreateNotebook={async (payload) => {
              closeSheet();
              await handleCreateNotebook(payload);
            }}
            onCreateBoard={async (p) => {
              closeSheet();
              await handleCreateBoard(p);
            }}
            onCreateDrawing={async (p) => {
              closeSheet();
              await handleCreateDrawing(p);
            }}
            excalidrawConfig={vault.excalidrawConfig}
            onCreateCanvas={async (p) => {
              closeSheet();
              await handleCreateCanvas(p);
            }}
            onCreateDashboard={async (p) => {
              closeSheet();
              await handleCreateDashboard(p);
            }}
            onCreateFolder={handleCreateFolder}
            onPreviewRename={handlePreviewRename}
            onRenameEntry={handleRenameEntry}
            onDeleteEntry={handleDeleteEntry}
            onRestoreTrash={async (vid) => {
              closeSheet();
              await handleRestoreTrash(vid);
            }}
            onDeleteTrashItem={handleDeleteTrashItem}
            onEmptyTrash={handleEmptyTrash}
            onUploadAttachment={async (file, dir) => {
              closeSheet();
              await handleUploadAttachment(file, dir);
            }}
            iconsData={iconsData}
            onChangeIcon={handleOpenIconPickerForEntry}
            onTogglePin={handleToggleNotePin}
            onToggleStar={handleToggleNoteStar}
          />
        )}
      </div>
    );
  };

  const isActiveInkNotebook = Boolean(notePath && isInkNotebookPath(notePath));
  const isViewingInkMarkdownOrSource = Boolean(
    inkBreakout && doc && isActiveInkNotebook && (mode !== 'read' || customViewBypass),
  );

  return (
    <div
      className={[
        'app',
        'notes-vault-page',
        breakout ? 'notes-vault-page--breakout' : '',
        inkBreakout ? 'notes-vault-page--ink-breakout' : '',
        breakout && isDesktop ? 'notes-vault-page--breakout-desktop' : '',
        breakout && !isDesktop ? 'notes-vault-page--breakout-phone' : '',
        (inkBreakout && breakoutLayout.zen) || (breakout && !inkBreakout && isDesktop && breakoutLayout.zen)
          ? 'notes-vault-page--zen'
          : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-testid={inkBreakout ? 'ink-breakout-page' : breakout ? 'notes-breakout-page' : undefined}
      data-breakout={breakout ? '1' : undefined}
      data-ink-breakout={inkBreakout ? '1' : undefined}
      data-zen={
        inkBreakout
          ? breakoutLayout.zen
            ? '1'
            : '0'
          : breakout && isDesktop
            ? breakoutLayout.zen
              ? '1'
              : '0'
            : undefined
      }
    >
      {showDesktopBreakoutTree && (
        <aside
          className="notes-tree-pane notes-breakout-tree"
          data-testid="notes-breakout-tree"
          style={{ width: `min(${breakoutLayout.treeWidth}px, 45vw)` }}
        >
          <div className="notes-breakout-tree-head">
            <span className="notes-breakout-tree-brand" title={vault?.path}>
              <Icon name="book" size={15} />
              <strong>{vault?.name ?? 'Notes'}</strong>
            </span>
            <button
              type="button"
              className="notes-nav-btn"
              onClick={handleToggleBreakoutTree}
              aria-label="Hide file tree"
              title="Hide file tree (Ctrl/Cmd+\)"
            >
              <Icon name="dock-left" size={15} />
            </button>
          </div>
          {renderTreeExplorer({ phoneStyle: false, closeSheetOnSelect: false, compactBreakout: true })}
          <div
            className={`sidebar-resizer notes-breakout-tree-resizer${isResizingBreakoutTree ? ' resizing' : ''}`}
            data-testid="notes-breakout-tree-resizer"
            onMouseDown={handleBreakoutResizerMouseDown}
            onDoubleClick={handleBreakoutResizerDoubleClick}
            onKeyDown={handleBreakoutResizerKeyDown}
            tabIndex={0}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize file tree"
            aria-valuenow={breakoutLayout.treeWidth}
            aria-valuemin={MIN_BREAKOUT_TREE_WIDTH}
            aria-valuemax={MAX_BREAKOUT_TREE_WIDTH}
            title="Drag to resize file tree (double-click or Home to reset)"
          />
        </aside>
      )}

      <div className={breakout ? 'notes-breakout-main' : 'notes-vault-main-shell'}>
        {inkBreakout && !isInkZen && (
          <InkBreakoutTopBar
            libraryOpen={inkLibraryOpen}
            onToggleLibrary={() => setInkLibraryOpen((v) => !v)}
            showPagesToggle={isActiveInkNotebook && !isViewingInkMarkdownOrSource}
            pagesPanelOpen={inkPagesPanelOpen}
            onTogglePagesPanel={() => setInkPagesPanelOpen((v) => !v)}
            tabs={inkBreakoutTabs}
            activeTabId={noteTabsState.activeTabId}
            onSelectTab={(id) => void handleSelectNoteTab(id)}
            onCloseTab={(id) => void handleCloseNoteTab(id)}
            onDoubleClickTab={handleDoubleClickNoteTab}
            onNewNotebook={() => setInkNewNotebookMode('paper')}
            onImportPdf={() => setInkNewNotebookMode('upload')}
            onQuickOpen={() => {
              void loadLinkIndexData();
              setQuickSwitcherOpen(true);
            }}
            chatOpen={isChatPanelVisible}
            chatDot={vaultChatDot}
            onToggleChat={handleToggleChatPanel}
            syncIndicator={inkBreakoutSyncIndicator}
            syncPopoverOpen={syncPopoverOpen}
            syncPopoverNode={renderSyncPopover(false)}
            onClickSync={() => {
              if (syncStatus?.state === 'conflict') {
                setConflictDialogOpen(true);
                return;
              }
              setSyncPopoverOpen((v) => !v);
            }}
            zen={breakoutLayout.zen}
            onToggleZen={handleToggleBreakoutZen}
            isActiveInkNotebook={isActiveInkNotebook}
            isViewingMarkdownOrSource={isViewingInkMarkdownOrSource}
            onOpenInFullApp={handleOpenInFullApp}
            onOpenClassicBreakout={handleOpenClassicBreakout}
            onToggleMarkdownOrSource={() => {
              if (isViewingInkMarkdownOrSource) {
                setCustomViewBypass(false);
                if (mode !== 'read') void handleSelectMode('read');
              } else {
                void handleSelectMode('source');
              }
            }}
            onOpenStickersAndSettings={() => setInkStickersModalOpen(true)}
            onManagePdfPages={() => setInkPagesPanelOpen(true)}
          />
        )}

        {inkBreakout && isInkZen && (
          <button
            type="button"
            className="ink-breakout-exit-zen-btn"
            data-testid="ink-breakout-exit-zen-btn"
            onClick={handleToggleBreakoutZen}
            aria-label="Exit Zen mode"
            title="Exit Zen mode (Esc or Ctrl/Cmd+Shift+\)"
          >
            <Icon name="minimize" size={14} />
            <span>Exit Zen</span>
          </button>
        )}

        {showBreakoutTabs && renderNoteTabBar()}

      {!inkBreakout && (
      <header
        className={`topbar notes-topbar${breakout ? ' notes-topbar--breakout' : ''}${isDesktop && !isWidePane ? ' notes-topbar--compact' : ''}`}
      >
        {breakout ? (
          isDesktop ? (
            <button
              type="button"
              className={`notes-nav-btn notes-breakout-tree-toggle${showDesktopBreakoutTree ? ' active' : ''}`}
              data-testid="notes-breakout-tree-toggle"
              onClick={handleToggleBreakoutTree}
              aria-pressed={showDesktopBreakoutTree}
              aria-label={showDesktopBreakoutTree ? 'Hide file tree' : 'Show file tree'}
              title={showDesktopBreakoutTree ? 'Hide file tree (Ctrl/Cmd+\\)' : 'Show file tree (Ctrl/Cmd+\\)'}
            >
              <Icon name="dock-left" size={15} />
            </button>
          ) : (
            <button
              type="button"
              className="round-btn plain"
              data-testid="notes-breakout-menu-btn"
              onClick={() => setPhoneTreeSheetOpen((v) => !v)}
              aria-label="Open file tree"
              aria-expanded={phoneTreeSheetOpen}
              title="Open file tree"
            >
              <Icon name="menu" size={20} />
            </button>
          )
        ) : isDesktop ? null : notePath ? (
          <button
            type="button"
            className="round-btn plain"
            onClick={() => {
              void guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
                onSelectNote(undefined);
              });
            }}
            aria-label="Back to files"
          >
            <Icon name="chevron-left" size={20} />
          </button>
        ) : (
          <button
            type="button"
            className="round-btn plain"
            onClick={() => {
              void guardBeforeLeavingNote('Discard unsaved conflict edits?', () => {
                onBack();
              });
            }}
            aria-label="Back"
          >
            <Icon name="chevron-left" size={20} />
          </button>
        )}

        <div className="notes-topbar-title">
          {matchedVirtualView ? (
            <>
              <Icon name={matchedVirtualView.icon ?? 'calendar'} size={16} />
              {!isDesktop || breakout ? (
                <strong>{matchedVirtualView.label}</strong>
              ) : (
                <>
                  <strong>{vault?.name ?? 'Notes'}</strong>
                  <span className="notes-topbar-path">{matchedVirtualView.label}</span>
                </>
              )}
            </>
          ) : (
            <>
              {notePath ? (
                <button
                  type="button"
                  className="notes-header-icon-btn"
                  onClick={handleOpenCurrentNoteIconPicker}
                  title={iconsData?.icons[notePath] ? `Change icon (${iconsData.icons[notePath]!.icon})` : 'Add icon to note'}
                  aria-label="Change note icon"
                >
                  <VaultIcon
                    icon={iconsData?.icons[notePath]}
                    svgs={iconsData?.svgs}
                    fallback={isImagePath(notePath) ? 'attach' : 'file'}
                    size={16}
                  />
                </button>
              ) : breakout ? (
                <Icon name="book" size={16} />
              ) : null}
              {breakout && notePath ? (
                <>
                  <strong title={notePath}>{formatNoteNavLabel(notePath, resolveVirtualNavLabel)}</strong>
                  {isDesktop && <span className="notes-topbar-path">{notePath}</span>}
                </>
              ) : !isDesktop && notePath ? (
                <strong title={notePath}>{notePath.split('/').pop() ?? notePath}</strong>
              ) : (
                <>
                  <strong>{vault?.name ?? 'Notes'}</strong>
                  {notePath && <span className="notes-topbar-path">{notePath}</span>}
                </>
              )}
            </>
          )}
        </div>

        {!breakout && <span className="spacer" />}

        {isDesktop &&
          (notePath && !matchedVirtualView ? (
            (() => {
              const activeEntry = entries.find((e) => !e.isDir && e.path === notePath) ?? null;
              const isStarred = Boolean(activeEntry?.starred);
              const isPinned = Boolean(activeEntry?.pinned);
              return (
                <div className="notes-topbar-note-marks" role="group" aria-label="Note actions">
                  <button
                    type="button"
                    className={`notes-nav-btn notes-nav-btn--star${isStarred ? ' starred' : ''}`}
                    onClick={() => void handleToggleNoteStar(notePath, !isStarred)}
                    aria-label={isStarred ? 'Unstar note' : 'Star note'}
                    aria-pressed={isStarred}
                    title={isStarred ? 'Starred — click to unstar' : 'Star note'}
                    data-note-action="star"
                  >
                    <Icon name="star" size={14} />
                  </button>
                  <button
                    type="button"
                    className={`notes-nav-btn notes-nav-btn--pin${isPinned ? ' pinned' : ''}`}
                    onClick={() => void handleToggleNotePin(notePath, !isPinned)}
                    aria-label={isPinned ? 'Unpin note' : 'Pin note'}
                    aria-pressed={isPinned}
                    title={isPinned ? 'Pinned — click to unpin' : 'Pin note'}
                    data-note-action="pin"
                  >
                    <Icon name="pin" size={14} />
                  </button>
                  {!breakout && (
                    <button
                      type="button"
                      className="notes-nav-btn notes-nav-btn--breakout"
                      onClick={(e) =>
                        handleOpenBreakout({ newTab: e.shiftKey || e.metaKey || e.ctrlKey })
                      }
                      onMouseDown={(e) => {
                        if (e.button === 1) e.preventDefault();
                      }}
                      onAuxClick={(e) => {
                        if (e.button === 1) {
                          e.preventDefault();
                          handleOpenBreakout({ newTab: true });
                        }
                      }}
                      aria-label="Breakout (open in focused window)"
                      title="Breakout (open in focused window)"
                      data-note-action="breakout"
                    >
                      <Icon name="external-link" size={14} />
                    </button>
                  )}
                </div>
              );
            })()
          ) : !breakout && vault ? (
            <div className="notes-topbar-note-marks" role="group" aria-label="Note actions">
              <button
                type="button"
                className="notes-nav-btn notes-nav-btn--breakout"
                onClick={(e) =>
                  handleOpenBreakout({ newTab: e.shiftKey || e.metaKey || e.ctrlKey })
                }
                onMouseDown={(e) => {
                  if (e.button === 1) e.preventDefault();
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    handleOpenBreakout({ newTab: true });
                  }
                }}
                aria-label="Breakout (open in focused window)"
                title="Breakout (open in focused window)"
                data-note-action="breakout"
              >
                <Icon name="external-link" size={14} />
              </button>
            </div>
          ) : null)}

        {doc && (
          <>
            {(showToolbarLabels || (breakout && isDesktop) || saveState !== 'saved') && (
              <span className={`notes-save-pill state-${saveState}`} aria-live="polite">
                {saveState === 'saving'
                  ? 'Saving…'
                  : saveState === 'dirty'
                    ? 'Unsaved'
                    : saveState === 'conflict'
                      ? 'Conflict'
                      : saveState === 'error'
                        ? 'Save error'
                        : 'Saved'}
              </span>
            )}
            {breakout && renderSyncStatusControl('down')}
            {isDesktop ? (
              <>
                {!isSplitActive && (
                  <div className="notes-mode-switch" role="group" aria-label="Editor mode">
                    <button
                      type="button"
                      className={`notes-mode-btn${mode === 'read' ? ' active' : ''}`}
                      aria-pressed={mode === 'read'}
                      data-note-mode="read"
                      onClick={() => void handleSelectMode('read')}
                      title="Read mode (Ctrl/Cmd+E)"
                    >
                      <Icon name="eye" size={14} />
                      <span>Read</span>
                    </button>
                    <button
                      type="button"
                      className={`notes-mode-btn${mode === 'live' ? ' active' : ''}`}
                      aria-pressed={mode === 'live'}
                      data-note-mode="live"
                      onClick={() => void handleSelectMode('live')}
                      title="Live preview editor (Ctrl/Cmd+E)"
                    >
                      <Icon name="edit" size={14} />
                      <span>Live</span>
                    </button>
                    <button
                      type="button"
                      className={`notes-mode-btn${mode === 'source' ? ' active' : ''}`}
                      aria-pressed={mode === 'source'}
                      data-note-mode="source"
                      onClick={() => void handleSelectMode('source')}
                      title="Source mode (raw markdown)"
                    >
                      <Icon name="code" size={14} />
                      <span>Source</span>
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  className={`notes-btn small notes-split-toggle-btn${isSplitActive ? ' primary' : ''}`}
                  aria-pressed={isSplitActive}
                  disabled={!isSplitActive && isNarrowSplitFallback}
                  data-testid="notes-split-toggle-btn"
                  onClick={() => handleToggleSplit()}
                  title={
                    isNarrowSplitFallback
                      ? 'Widen the notes pane to use Split view'
                      : isSplitActive
                        ? 'Close split view (Ctrl/Cmd+Shift+E)'
                        : 'Split view: edit and preview side-by-side (Ctrl/Cmd+Shift+E)'
                  }
                >
                  <Icon name="columns" size={14} />
                  {(showToolbarLabels || isSplitActive || breakout) && <span>Split</span>}
                </button>
              </>
            ) : (
              <button
                type="button"
                className={`notes-btn small${mode !== 'read' ? ' primary' : ''}`}
                onClick={() => void handleToggleMode()}
                title={mode === 'read' ? 'Switch to Edit mode (Ctrl/Cmd+E)' : 'Switch to Read mode (Ctrl/Cmd+E)'}
              >
                <Icon name={mode === 'read' ? 'edit' : 'eye'} size={15} />
                <span>{mode === 'read' ? 'Edit' : 'Read'}</span>
              </button>
            )}
          </>
        )}

        {!doc && breakout && renderSyncStatusControl('down')}

        {vault && (
          <button
            type="button"
            className="notes-btn small"
            onClick={() => {
              void loadLinkIndexData();
              setQuickSwitcherOpen(true);
            }}
            title="Quick switcher (Ctrl/Cmd+O)"
            aria-label="Quick switcher"
          >
            <Icon name="search" size={14} />
            {showToolbarLabels && <span>Quick open</span>}
          </button>
        )}

        {doc && (
          <button
            type="button"
            className={`notes-btn small${outlinePref.open ? ' primary' : ''}`}
            onClick={toggleOutline}
            aria-expanded={outlinePref.open}
            aria-label="Toggle outline"
            title="Toggle outline (Ctrl/Cmd+Shift+O)"
          >
            <Icon name="outline" size={14} />
            {showToolbarLabels && <span>Outline</span>}
            {isDesktop && outlineHeadings.length > 0 && (
              <span className="notes-topbar-count">{outlineHeadings.length}</span>
            )}
          </button>
        )}

        {notePath && !(breakout && !isDesktop) && (
          <button
            type="button"
            className={`notes-btn small${backlinksOpen ? ' primary' : ''}`}
            onClick={toggleBacklinks}
            aria-expanded={backlinksOpen}
            aria-label="Toggle backlinks"
            title="Toggle Backlinks panel"
          >
            <Icon name="link" size={14} />
            {showToolbarLabels && <span>Backlinks</span>}
            {isDesktop && backlinks && backlinks.linkedCount > 0 && (
              <span className="notes-topbar-count">{backlinks.linkedCount}</span>
            )}
          </button>
        )}

        {doc && hasReadPane && isMarkdownReadView && pencil.pencilDetected && (
          <button
            type="button"
            className={`notes-btn small pa-pencil-mode-pill${pencil.pencilEnabled ? ' primary' : ''}`}
            data-testid="notes-pencil-mode-pill"
            aria-pressed={pencil.pencilEnabled}
            onClick={() => pencil.setPencilEnabled(!pencil.pencilEnabled)}
            title={
              pencil.pencilEnabled
                ? 'Apple Pencil swipe-to-highlight is ON — click to pause'
                : 'Apple Pencil swipe-to-highlight is OFF — click to enable'
            }
          >
            <Icon name="pen" size={14} />
            <span>{pencil.pencilEnabled ? 'Pencil: Highlight' : 'Pencil: Off'}</span>
          </button>
        )}

        {doc && hasReadPane && isMarkdownReadView && (
          <button
            type="button"
            className={`notes-btn small${inkPaletteOpen || pageInkActive || activeDiagramTargetRef ? ' primary' : ''}`}
            data-testid="notes-ink-palette-toggle-btn"
            aria-expanded={inkPaletteOpen}
            aria-label="Toggle Ink and Pencil toolbar"
            title="Freehand ink, diagram markup, and sketch cards"
            onClick={() => {
              setInkPaletteOpen((open) => {
                const next = !open;
                if (!next) {
                  setPageInkActive(false);
                  setActiveDiagramTargetRef(null);
                  setInkHistoryState({ canUndo: false, canRedo: false });
                }
                return next;
              });
            }}
          >
            <Icon name="pen-tool" size={14} />
            {showToolbarLabels && <span>Ink</span>}
          </button>
        )}

        {doc && (
          <button
            type="button"
            className={`notes-btn small${annotationsOpen ? ' primary' : ''}`}
            data-testid="notes-annotations-toggle-btn"
            onClick={toggleAnnotations}
            aria-expanded={annotationsOpen}
            aria-label="Toggle annotations"
            title="Toggle Annotations panel"
          >
            <Icon name="highlighter" size={14} />
            {showToolbarLabels && <span>Annotations</span>}
            {noteAnnotations.annotations.length > 0 && (
              <span className="notes-topbar-count">{noteAnnotations.annotations.length}</span>
            )}
          </button>
        )}

        {knowledgeEnabled && doc && !matchedVirtualView && (
          <button
            type="button"
            className={`notes-btn small${studyOpen ? ' primary' : ''}`}
            data-testid="notes-study-toggle-btn"
            onClick={toggleStudy}
            aria-expanded={studyOpen}
            aria-label="Toggle Study panel"
            title="Toggle Study panel"
          >
            <Icon name="brain" size={14} />
            {showToolbarLabels && <span>Study</span>}
            {learningNoteContext?.mastery !== null && learningNoteContext?.mastery !== undefined && (
              <span className="notes-topbar-count">
                {masteryMeta(learningNoteContext.mastery).badge}
              </span>
            )}
          </button>
        )}

        {vault && (
          <button
            type="button"
            className={`notes-btn small notes-chat-toggle-btn${isChatPanelVisible ? ' primary' : ''}`}
            data-testid="notes-chat-toggle-btn"
            onClick={handleToggleChatPanel}
            aria-expanded={isChatPanelVisible}
            aria-label="Toggle AI chat"
            title={
              isChatPanelVisible
                ? 'Hide AI chat panel (Ctrl/Cmd+Shift+L)'
                : 'Open AI chat panel (Ctrl/Cmd+Shift+L)'
            }
          >
            <Icon name="agents" size={15} />
            {showToolbarLabels && <span>AI Chat</span>}
            {vaultChatDot && <ChatStatusDot state={vaultChatDot} />}
          </button>
        )}

        {breakout && isDesktop && (
          <button
            type="button"
            className={`notes-btn small notes-breakout-zen-btn${breakoutLayout.zen ? ' primary active' : ''}`}
            data-testid="notes-breakout-zen-btn"
            onClick={handleToggleBreakoutZen}
            aria-pressed={breakoutLayout.zen}
            aria-label={breakoutLayout.zen ? 'Exit Zen mode' : 'Zen mode'}
            title={
              breakoutLayout.zen
                ? 'Exit Zen mode (Ctrl/Cmd+Shift+\\)'
                : 'Zen mode — hide tree, tabs & chat (Ctrl/Cmd+Shift+\\)'
            }
          >
            <Icon name="expand" size={14} />
            {!showDesktopBreakoutTree && isWidePane && <span>Zen</span>}
          </button>
        )}

        {breakout && (
          <button
            type="button"
            className="notes-btn small notes-breakout-full-app-btn"
            data-testid="notes-breakout-full-app-btn"
            onClick={handleOpenInFullApp}
            aria-label="Open in full app"
            title="Open in full app"
          >
            <Icon name="external-link" size={14} />
            {isDesktop && !showDesktopBreakoutTree && isWidePane && <span>Full app</span>}
          </button>
        )}

        {vault && (
          <div className="notes-menu-anchor">
            <button
              type="button"
              className="round-btn plain"
              onClick={() => setActionsMenuOpen((v) => !v)}
              aria-label="Vault actions"
              aria-expanded={actionsMenuOpen}
            >
              <Icon name="ellipsis" size={18} />
            </button>
            {actionsMenuOpen && (
              <>
                <div className="menu-backdrop" onClick={() => setActionsMenuOpen(false)} role="presentation" />
                <VaultActionsMenu
                  vault={vault}
                  syncPaused={Boolean(syncStatus?.paused)}
                  togglingAutoApprove={togglingAutoApprove}
                  breakout={breakout}
                  {...(breakout ? { onOpenInFullApp: handleOpenInFullApp } : {})}
                  {...(!breakout && !isDesktop && (onOpenBreakoutInPlace || onOpenInkBreakoutInPlace)
                    ? { onOpenBreakout: () => handleOpenBreakout() }
                    : {})}
                  onClose={() => setActionsMenuOpen(false)}
                  onNewCodingChat={() => openChatPanelForNew('coding', vault.path)}
                  onNewPocketChat={() => openChatPanelForNew('pocket')}
                  onOpenFullComposer={() => onComposeInVault(vault.path)}
                  onToggleAutoApprove={() => void handleToggleAutoApproveEdits()}
                  onOpenSearchIndex={() =>
                    void openNoteDirect(VAULT_SETTINGS_VIRTUAL_PATH, { mode: 'permanent' })
                  }
                  onOpenVaultSettings={() =>
                    void openNoteDirect(VAULT_SETTINGS_VIRTUAL_PATH, { mode: 'permanent' })
                  }
                  onSyncNow={() => void handleSyncNow()}
                  onTogglePauseSync={() => void handleTogglePauseSync()}
                  onOpenCreateWorktree={() => setCreateWorktreeOpen(true)}
                  onRefreshTree={() => void loadTree()}
                />
              </>
            )}
          </div>
        )}
      </header>
      )}

      {isViewingInkMarkdownOrSource && (
        <div className="ink-breakout-source-banner" data-testid="ink-breakout-source-banner">
          <span>Viewing {mode === 'source' ? 'Markdown source' : 'Markdown preview'} for this notebook</span>
          <button
            type="button"
            className="notes-btn small primary"
            data-testid="ink-breakout-back-to-ink-btn"
            onClick={() => {
              setCustomViewBypass(false);
              if (mode !== 'read') void handleSelectMode('read');
            }}
          >
            <Icon name="notebook" size={14} />
            <span>Back to Ink Notebook</span>
          </button>
        </div>
      )}

      {syncActionError && (
        <div className="notes-sync-banner error" role="alert">
          <div className="notes-sync-banner-text">
            <span>{syncActionError}</span>
          </div>
          <button
            type="button"
            className="round-btn plain"
            onClick={() => setSyncActionError(null)}
            aria-label="Dismiss error"
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      )}

      {!breakout && worktrees.length > 0 && (
        <div className="notes-worktree-bar" role="region" aria-label="Vault reorganization worktrees">
          <span className="notes-worktree-bar-label">
            <Icon name="branch" size={14} />
            <span>Reorganization worktrees (local only, never auto-pushed):</span>
          </span>
          <div className="notes-worktree-bar-list">
            {worktrees.map((wt) => (
              <div key={wt.branch} className="notes-worktree-chip">
                <code>{wt.branch}</code>
                <span className="notes-worktree-meta">
                  +{wt.aheadOfMain} {wt.aheadOfMain === 1 ? 'commit' : 'commits'}
                  {wt.dirtyCount > 0 ? ` · ${wt.dirtyCount} uncommitted` : ''}
                </span>
                <button
                  type="button"
                  className="notes-btn small primary"
                  onClick={() => setMergeBranch(wt.branch)}
                >
                  Review &amp; merge…
                </button>
                <button
                  type="button"
                  className="notes-btn small"
                  onClick={() => onComposeInVault(wt.cwd)}
                >
                  Open chat
                </button>
                <button
                  type="button"
                  className="notes-btn small danger"
                  onClick={() => setConfirmDiscardBranch(wt.branch)}
                  title="Discard worktree and delete local branch"
                >
                  Discard
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {lastRenameUndo && (
        <div className="notes-watcher-banner notes-rename-undo-banner" role="status">
          <div className="notes-watcher-banner-text">
            <strong>
              {lastRenameUndo.partiallyApplied ? 'Rename partially applied: ' : 'Renamed '}
              <code>{lastRenameUndo.fromPath}</code> → <code>{lastRenameUndo.toPath}</code>
            </strong>
            <span>
              {lastRenameUndo.partiallyApplied && lastRenameUndo.partialDetail
                ? lastRenameUndo.partialDetail
                : lastRenameUndo.linkCount > 0
                  ? `Updated ${lastRenameUndo.linkCount} ${lastRenameUndo.linkCount === 1 ? 'link' : 'links'} across ${lastRenameUndo.affectedCount} ${lastRenameUndo.affectedCount === 1 ? 'note' : 'notes'}.`
                  : 'No inbound links needed updating.'}
            </span>
          </div>
          <div className="notes-sync-banner-actions">
            <button
              type="button"
              className="notes-btn small primary"
              disabled={undoingRename}
              onClick={() => void handleUndoLastRename(false)}
            >
              <Icon name="rotate" size={14} />
              <span>{undoingRename ? 'Undoing…' : lastRenameUndo.partiallyApplied ? 'Undo remaining' : 'Undo'}</span>
            </button>
            {(lastRenameUndo.skippedConflicts?.length ?? 0) > 0 && (
              <button
                type="button"
                className="notes-btn small danger"
                disabled={undoingRename}
                onClick={() => setConfirmForceUndoOpen(true)}
              >
                <span>Force undo…</span>
              </button>
            )}
            <button
              type="button"
              className="round-btn plain"
              onClick={() => {
                setConfirmForceUndoOpen(false);
                setLastRenameUndo(null);
              }}
              aria-label="Dismiss rename notice"
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        </div>
      )}

      {treeError && (
        <div className="error-box" role="alert">
          {treeError}
        </div>
      )}

      <div className={`notes-vault-body${isDesktop ? ' desktop' : ' phone'}`}>
        {showTreePane && (
          <aside className="notes-tree-pane">
            {renderTreeExplorer({ phoneStyle: true, closeSheetOnSelect: false })}
          </aside>
        )}

        {showContentPane && (
          <section ref={contentPaneRef} className="notes-content-pane">
            {showNestedTabs && renderNoteTabBar()}
            {showNoteToolbar && (
              <NoteContentToolbar
                headings={outlineHeadings}
                activeHeadingId={activeHeadingId}
                headingDepth={toolbarHeadingDepth}
                onChangeHeadingDepth={handleChangeToolbarHeadingDepth}
                onSelectHeading={handleSelectOutlineHeading}
                findQuery={noteFindQuery}
                findMatchCount={noteFindMatchCount}
                findActiveIndex={noteFindActiveIndex}
                onFindQueryChange={handleNoteFindQueryChange}
                onFindNext={handleNoteFindNext}
                onFindPrev={handleNoteFindPrev}
                onFindClear={handleNoteFindClear}
                findInputRef={noteFindInputRef}
                canReplace={canReplaceNote}
                replaceOpen={noteReplaceOpen}
                replaceText={noteReplaceText}
                replaceStatus={noteReplaceStatus}
                onToggleReplace={handleToggleNoteReplace}
                onCloseReplace={handleCloseNoteReplace}
                onReplaceTextChange={handleNoteReplaceTextChange}
                onReplaceOne={handleNoteReplaceOne}
                onReplaceAll={handleNoteReplaceAll}
                replaceInputRef={noteReplaceInputRef}
                stickerTrayOpen={textStickerTrayOpen}
                onToggleStickerTray={
                  doc && !isInkNotebookPath(doc.path)
                    ? () => setTextStickerTrayOpen((v) => !v)
                    : undefined
                }
                dictation={noteDictation.toolbarProps}
              />
            )}
            {doc && !isInkNotebookPath(doc.path) && (
              <StickerTray
                api={api}
                vaultId={vaultId}
                mode="text-note"
                open={textStickerTrayOpen}
                onClose={() => setTextStickerTrayOpen(false)}
                onInsertInTextNote={(embedText) => handleInsertStickerInTextNote(embedText)}
              />
            )}
            {doc && !isInkNotebookPath(doc.path) && dailyPlannerLinks && dailyPlannerLinks.plannerMatches.length > 0 && (
              <div className="notes-daily-planner-links" data-testid="daily-note-planner-links">
                <Icon name="calendar" size={13} />
                <span>Planner:</span>
                {dailyPlannerLinks.plannerMatches.map((m) => (
                  <button
                    key={`${m.notebookPath}:${m.page}`}
                    type="button"
                    className="notes-btn small"
                    onClick={() => {
                      setPendingNotebookJump({
                        notebookPath: m.notebookPath,
                        page: m.page,
                        date: m.date,
                        seq: ++notebookJumpSeqRef.current,
                      });
                      onSelectNote(m.notebookPath);
                    }}
                  >
                    {m.notebookTitle} p.{m.page}
                  </button>
                ))}
              </div>
            )}
            <VaultConfigStatusBanner vaultConfig={vaultConfig} />
            {conflict && conflict.kind === 'modified' && (
              <div className="notes-conflict-banner" role="alert">
                <div className="notes-conflict-text">
                  <strong>
                    {conflict.detail
                      ? `Changed by ${conflict.detail.actorLabel} at ${formatTime(conflict.detail.changedAt)}`
                      : 'Changed on disk'}
                  </strong>
                  <span>
                    Your unsaved edits are preserved in the editor. Choose Reload, Keep mine, or Compare.
                  </span>
                </div>
                <div className="notes-conflict-actions">
                  <button
                    type="button"
                    className="notes-btn small"
                    onClick={() => notePath && void reloadActiveNoteInPlace(notePath, true)}
                  >
                    Reload
                  </button>
                  <button
                    type="button"
                    className={`notes-btn small${compareOpen ? ' primary' : ''}`}
                    onClick={handleToggleCompare}
                  >
                    {compareOpen ? 'Hide compare' : 'Compare'}
                  </button>
                  {conflict.detail?.currentVersion && (
                    <button
                      type="button"
                      className="notes-btn small primary"
                      onClick={() => void runSave(conflict.detail!.currentVersion)}
                    >
                      Keep mine
                    </button>
                  )}
                </div>
              </div>
            )}

            {conflict && conflict.kind === 'modified' && compareOpen && (
              <NoteCompareView
                diskContent={compareDiskContent ?? ''}
                draftContent={draft}
                actorLabel={conflict.detail?.actorLabel ?? 'external'}
                changedAtLabel={
                  conflict.detail ? formatTime(conflict.detail.changedAt) : 'recently'
                }
                loading={compareLoading && compareDiskContent === null}
                onReload={() => notePath && void reloadActiveNoteInPlace(notePath, true)}
                onKeepMine={() =>
                  conflict.detail?.currentVersion &&
                  void runSave(conflict.detail.currentVersion)
                }
                onClose={() => setCompareOpen(false)}
              />
            )}

            {conflict && conflict.kind === 'deleted' && (
              <div className="notes-conflict-banner" role="alert">
                <div className="notes-conflict-text">
                  <strong>
                    Deleted by {conflict.actorLabel} at {formatTime(conflict.changedAt)}
                  </strong>
                  <span>
                    This note was removed on disk, but your unsaved edits are still in the editor.
                  </span>
                </div>
                <div className="notes-conflict-actions">
                  <button
                    type="button"
                    className="notes-btn small primary"
                    onClick={() => void handleRecreateDeletedNote()}
                  >
                    Keep mine
                  </button>
                  <button
                    type="button"
                    className="notes-btn small"
                    onClick={() => {
                      savedContentRef.current = '';
                      conflictRef.current = false;
                      setConflict(null);
                      if (isDesktopRef.current && noteTabsStateRef.current.activeTabId) {
                        const next = applyNoteTabsAction({
                          type: 'close',
                          id: noteTabsStateRef.current.activeTabId,
                        });
                        const nextActive = getActiveNoteTab(next);
                        if (nextActive) {
                          navigateInternalPath(nextActive.path);
                        } else {
                          clearActiveFileState();
                          navigateInternalPath(null);
                        }
                      } else {
                        clearActiveFileState();
                        navigateInternalPath(null);
                      }
                    }}
                  >
                    Discard
                  </button>
                </div>
              </div>
            )}

            {conflict && conflict.kind === 'renamed' && (
              <div className="notes-conflict-banner" role="alert">
                <div className="notes-conflict-text">
                  <strong>
                    Renamed to {conflict.toPath} by {conflict.detail.actorLabel} at{' '}
                    {formatTime(conflict.detail.changedAt)}
                  </strong>
                  <span>
                    Your unsaved edits are preserved. Save to the new path, recreate the old path, or reload.
                  </span>
                </div>
                <div className="notes-conflict-actions">
                  <button
                    type="button"
                    className="notes-btn small primary"
                    onClick={() =>
                      void handleSaveRenamedToNew(conflict.toPath, conflict.detail.currentVersion)
                    }
                  >
                    Keep mine at new path
                  </button>
                  <button
                    type="button"
                    className="notes-btn small"
                    onClick={() => void handleSaveRenamedAtOld(conflict.fromPath)}
                  >
                    Save at old path
                  </button>
                  <button
                    type="button"
                    className="notes-btn small"
                    onClick={() => {
                      applyNoteTabsAction({
                        type: 'renamePath',
                        fromPath: conflict.fromPath,
                        toPath: conflict.toPath,
                        isDir: false,
                      });
                      updatePhoneNavHistory((prev) =>
                        rewriteHistoryPaths(prev, conflict.fromPath, conflict.toPath, false),
                      );
                      conflictRef.current = false;
                      setConflict(null);
                      navigateInternalPath(conflict.toPath);
                    }}
                  >
                    Reload new path
                  </button>
                </div>
              </div>
            )}

            {deletedNotice && !conflict && (
              <div className="notes-watcher-banner" role="status">
                <div className="notes-watcher-banner-text">
                  <strong>
                    Deleted by {deletedNotice.actorLabel} at {formatTime(deletedNotice.changedAt)}
                  </strong>
                  <span>
                    This note was removed on disk. You can restore it from Trash in the sidebar.
                  </span>
                </div>
                <button
                  type="button"
                  className="notes-btn small"
                  onClick={() => {
                    setDeletedNotice(null);
                    onSelectNote(undefined);
                  }}
                >
                  Close
                </button>
              </div>
            )}

            {saveError && (
              <div className="error-box" role="alert">
                {saveError}
              </div>
            )}

            {noteError && (
              <div className="error-box" role="alert">
                {noteError}
              </div>
            )}

            {matchedVirtualView ? (
              <RegisteredVirtualViewHost
                registry={defaultNoteViewRegistry}
                registration={matchedVirtualView}
                viewProps={{
                  vaultId,
                  vault,
                  entries,
                  vaultConfig,
                  refreshNonce: virtualRefreshNonce,
                  worktrees,
                  onVaultConfigUpdated: (nextCfg) => {
                    setVaultConfig(nextCfg);
                    emitVaultConfigChanged({ hostId: endpoint.id, vaultId });
                  },
                  onVaultUpdated: (nextVault) => {
                    setVault(nextVault);
                    if (nextVault.syncStatus !== undefined) {
                      setSyncStatus(nextVault.syncStatus);
                    }
                  },
                  onOpenConflictDialog: () => setConflictDialogOpen(true),
                  onTriggerChatPrompt: handleTriggerKnowledgeChatPrompt,
                  onStartWorktreeLint: handleStartWorktreeLint,
                  onOpenWorktreeMerge: (branch) => setMergeBranch(branch),
                  onNavigateNote: (target, heading, opts) => void handleLinkNavigation(target, heading, opts),
                  onRefreshTree: async () => {
                    await loadTree();
                    emitVaultTreeChanged({ hostId: endpoint.id, vaultId });
                  },
                  onApiError,
                }}
              />
            ) : loadingNote ? (
              <div className="spinner">Loading note…</div>
            ) : !notePath ? (
              <div className="notes-empty-pane">
                <Icon name={inkBreakout ? 'notebook' : 'book'} size={32} />
                <h3>{vault?.name ?? 'Notes vault'}</h3>
                <p>
                  {inkBreakout
                    ? 'Open a notebook from your Library or create a new one.'
                    : 'Select a note from the file tree or create a new one.'}
                </p>
                {inkBreakout ? (
                  <div className="ink-breakout-empty-actions">
                    <button
                      type="button"
                      className="notes-btn primary"
                      onClick={() => setInkLibraryOpen(true)}
                    >
                      <Icon name="book" size={15} />
                      <span>Open Library</span>
                    </button>
                    <button
                      type="button"
                      className="notes-btn"
                      onClick={() => setInkNewNotebookMode('paper')}
                    >
                      <Icon name="plus" size={15} />
                      <span>New Notebook</span>
                    </button>
                  </div>
                ) : (
                  breakout &&
                  !isDesktop && (
                    <button
                      type="button"
                      className="notes-btn primary"
                      onClick={() => setPhoneTreeSheetOpen(true)}
                    >
                      <Icon name="menu" size={15} />
                      <span>Browse files</span>
                    </button>
                  )
                )}
                {vault && (
                  <p className="notes-vault-meta">
                    <span>{vault.workspaceLabel}</span>
                    {vault.gitBranch && <span> · {vault.gitBranch}</span>}
                    <span> · link style: {vault.obsidianConfig.linkStyle}</span>
                    {watcherStatus && (
                      <span>
                        {' · '}
                        {watcherStatus.state === 'degraded'
                          ? `polling (${Math.round(watcherStatus.rescanIntervalMs / 1000)}s)`
                          : watcherStatus.state === 'watching'
                            ? 'live watch'
                            : 'watcher stopped'}
                      </span>
                    )}
                  </p>
                )}
              </div>
            ) : doc ? (
              <>
                {(() => {
                  const isFullBleedCustomView = Boolean(matchedNoteView?.fullBleed && !customViewBypass);
                  const readPane = hasReadPane ? (
                <div
                  ref={readerScrollRef}
                  className={`notes-reader-scroll${isFullBleedCustomView ? ' notes-reader-scroll--fullbleed' : ''}`}
                >
                  {matchedNoteView && !customViewBypass ? (
                    <RegisteredNoteViewHost
                      registry={defaultNoteViewRegistry}
                      registration={matchedNoteView}
                      viewProps={{
                        vaultId,
                        path: doc.path,
                        content: previewSource,
                        version: versionRef.current ?? doc.version,
                        frontmatter: parsedFrontmatter,
                        entries,
                        vaultConfig,
                        vault,
                        onChangeContent: handleDraftChange,
                        onNoteSaved: handleCustomViewNoteSaved,
                        onReloadNote: async () => {
                          await reloadActiveNoteInPlace(doc.path, true);
                        },
                        onNavigateNote: (target, heading, opts) => void handleLinkNavigation(target, heading, opts),
                        initialDate:
                          pendingNotebookJump && pendingNotebookJump.notebookPath === doc.path
                            ? pendingNotebookJump.date
                            : initialDate,
                        initialPage:
                          pendingNotebookJump && pendingNotebookJump.notebookPath === doc.path
                            ? pendingNotebookJump.page
                            : initialPage,
                        initialHighlightGroupId:
                          pendingNotebookJump && pendingNotebookJump.notebookPath === doc.path
                            ? pendingNotebookJump.highlightGroupId
                            : initialHighlightGroupId,
                        notebookJumpSeq:
                          pendingNotebookJump && pendingNotebookJump.notebookPath === doc.path
                            ? pendingNotebookJump.seq
                            : undefined,
                        onNotebookPageContextChange: setNotebookPageContext,
                        onAskAiWithImage: handleAskAiWithImage,
                        onTranslateText: (text, opts) => {
                          setTranslateRequest({
                            text,
                            context: {
                              articleTitle: opts?.title ?? doc.path,
                              sectionHeading: opts?.heading ?? null,
                            },
                          });
                        },
                        statusBarLeftSlot:
                          customStatusBarLeftActive && showStatusBar ? statusBarLeftSlot : null,
                        ...(inkBreakout
                          ? {
                              pagesPanelOpen: inkPagesPanelOpen,
                              onPagesPanelOpenChange: setInkPagesPanelOpen,
                              hideToolbarPagesToggle: !isInkZen,
                            }
                          : {}),
                      }}
                      fallbackMarkdownHtml={renderedHtml}
                      onShowMarkdown={() => setCustomViewBypass(true)}
                      onShowSource={() => void handleSelectMode('source')}
                    />
                  ) : (
                    <>
                      {matchedNoteView && customViewBypass && (
                        <div className="notes-custom-view-bar">
                          <span className="notes-custom-view-label">Markdown</span>
                          <div className="notes-custom-view-actions" role="group" aria-label="View mode">
                            <button
                              type="button"
                              className="notes-btn small"
                              onClick={() => setCustomViewBypass(false)}
                            >
                              {matchedNoteView.label}
                            </button>
                            <button type="button" className="notes-btn small active" aria-pressed="true">
                              Markdown
                            </button>
                            {!isSplitActive && (
                              <button
                                type="button"
                                className="notes-btn small"
                                onClick={() => void handleSelectMode('source')}
                              >
                                Source
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                      {noteAnnotations.sidecarState === 'invalid' && (
                        <div
                          className="pa-ann-invalid-banner pa-ann-note-banner"
                          role="alert"
                          data-testid="pa-ann-note-invalid-banner"
                        >
                          <Icon name="alert-triangle" size={14} />
                          <div className="pa-ann-invalid-banner-text">
                            <strong>Annotations file can&apos;t be read; not modified.</strong>
                            {noteAnnotations.sidecarError && <span>{noteAnnotations.sidecarError}</span>}
                          </div>
                        </div>
                      )}
                      {noteAnnotations.error && (
                        <div
                          className="pa-ann-error-banner pa-ann-note-banner"
                          role="alert"
                          data-testid="pa-ann-note-error-banner"
                        >
                          <span>{noteAnnotations.error}</span>
                          <button
                            type="button"
                            className="pa-ann-icon-btn"
                            aria-label="Dismiss annotation error"
                            onClick={noteAnnotations.dismissError}
                          >
                            <Icon name="close" size={13} />
                          </button>
                        </div>
                      )}
                      {noteAnnotations.inkNotice && (
                        <div
                          className="pa-ann-ink-notice-banner pa-ann-note-banner"
                          role="status"
                          data-testid="pa-ann-ink-limit-notice"
                        >
                          <Icon name="alert-triangle" size={14} />
                          <span>{noteAnnotations.inkNotice}</span>
                          <button
                            type="button"
                            className="pa-ann-icon-btn"
                            aria-label="Dismiss ink limit notice"
                            onClick={noteAnnotations.dismissInkNotice}
                          >
                            <Icon name="close" size={13} />
                          </button>
                        </div>
                      )}
                      {noteAnnotations.reattachingAnnotation && (
                        <div
                          className="pa-ann-reattach-banner pa-ann-note-banner"
                          role="status"
                          data-testid="pa-ann-note-reattach-banner"
                        >
                          <span>
                            Select text in this note to re-attach “
                            {noteAnnotations.reattachingAnnotation.title ||
                              noteAnnotations.reattachingAnnotation.quote.exact.slice(0, 60)}
                            ”.
                          </span>
                          <button
                            type="button"
                            className="pa-ann-link-btn"
                            onClick={noteAnnotations.cancelReattach}
                          >
                            Cancel
                          </button>
                        </div>
                      )}
                      {showLessonHeader && learningNoteContext && (
                        <LessonHeaderStrip
                          noteContext={learningNoteContext}
                          studyOpen={studyOpen}
                          onNavigateNote={(target) => void handleLinkNavigation(target)}
                          onToggleStudy={toggleStudy}
                        />
                      )}
                      {parsedFrontmatter.properties.length > 0 && (
                        <FrontmatterPropertiesCard
                          properties={parsedFrontmatter.properties}
                          open={propertiesOpen}
                          onToggle={() => setPropertiesOpen((v) => !v)}
                          onSelectTag={(tag) => void handleSelectTag(tag)}
                        />
                      )}
                      <div
                        className="pa-reader-stage"
                        onPointerDownCapture={handleReaderPointerDownCapture}
                      >
                        <NoteReadContent
                          registry={defaultNoteViewRegistry}
                          vaultId={vaultId}
                          path={doc.path}
                          markdownBody={parsedFrontmatter.body}
                          bodyStartLine={bodyStartLine}
                          renderedFullHtml={renderedHtml}
                          renderMarkdownHtml={renderNoteMarkdownHtml}
                          vaultConfig={vaultConfig}
                          entries={entries}
                          articleRef={articleRef}
                          onArticleClick={handleArticleClick}
                          onArticleAuxClick={handleArticleAuxClick}
                          onArticleMouseDown={handleArticleMouseDown}
                          onArticleKeyDown={noteAnnotations.handleMarkKeyDown}
                          onArticlePointerOver={noteAnnotations.handleMarkPointerOver}
                          onArticlePointerOut={noteAnnotations.handleMarkPointerOut}
                          onMouseUp={captureArticleSelection}
                          onKeyUp={captureArticleSelection}
                          onNavigateNote={(target, heading, opts) => void handleLinkNavigation(target, heading, opts)}
                        />
                        {diagramTargets.map((target) => {
                          const diagramAnn = diagramAnnotationByTargetRef.get(target.targetRef) ?? null;
                          return (
                            <DiagramInkOverlay
                              key={target.targetRef}
                              targetRef={target.targetRef}
                              alt={target.alt}
                              headingAnchor={target.headingAnchor}
                              rect={target.rect}
                              imgEl={target.img}
                              annotation={diagramAnn}
                              editing={activeDiagramTargetRef === target.targetRef}
                              readOnly={noteAnnotations.sidecarState === 'invalid'}
                              annotationsVisible={noteAnnotations.annotationsVisible}
                              focused={Boolean(
                                diagramAnn && noteAnnotations.focusedInkId === diagramAnn.id,
                              )}
                              tool={activeInkCanvasTool}
                              color={inkColor}
                              strokeWidth={activeInkStrokeWidth}
                              pencilOnly={inkPencilOnly}
                              undoRedoSignal={
                                activeDiagramTargetRef === target.targetRef
                                  ? inkUndoRedoSignal
                                  : null
                              }
                              onActivateMarkup={handleActivateDiagramMarkup}
                              onDeactivateMarkup={handleDeactivateDiagramMarkup}
                              onChangeInkData={handleDiagramInkChange}
                              onDeleteAnnotation={(ann) => void noteAnnotations.deleteAnnotation(ann)}
                              onAskAiWithImage={handleAskAiWithImage}
                              onPenDetected={handlePenDetected}
                              onHistoryStateChange={
                                activeDiagramTargetRef === target.targetRef
                                  ? setInkHistoryState
                                  : undefined
                              }
                            />
                          );
                        })}
                        <ProseInkOverlay
                          bodyRef={articleRef}
                          annotations={noteAnnotations.annotations}
                          annotationsVisible={noteAnnotations.annotationsVisible}
                          pageInkActive={pageInkActive}
                          readOnly={noteAnnotations.sidecarState === 'invalid'}
                          focusedAnnotationId={noteAnnotations.focusedInkId}
                          tool={activeInkCanvasTool}
                          color={inkColor}
                          strokeWidth={activeInkStrokeWidth}
                          pencilOnly={inkPencilOnly}
                          undoRedoSignal={pageInkActive ? inkUndoRedoSignal : null}
                          layoutTick={inkLayoutTick}
                          onPenDetected={handlePenDetected}
                          onSaveBlockInk={handleSaveBlockInk}
                          onDeleteAnnotation={(ann) => void noteAnnotations.deleteAnnotation(ann)}
                          onHistoryStateChange={pageInkActive ? setInkHistoryState : undefined}
                          onOrphanedChange={setOrphanedProseIds}
                        />
                      </div>
                      {noteAnnotations.inlineHosts.map((host) => {
                        const latestAnn =
                          noteAnnotations.annotations.find((a) => a.id === host.annotationId) ??
                          host.annotation;
                        if (latestAnn.kind === 'ink' && latestAnn.inkData?.mode === 'sketch_card') {
                          return (
                            <SketchCalloutCard
                              key={host.annotationId}
                              annotation={latestAnn}
                              hostEl={host.hostEl}
                              busy={noteAnnotations.busy}
                              readOnly={noteAnnotations.sidecarState === 'invalid'}
                              focused={noteAnnotations.focusedInkId === latestAnn.id}
                              tool={activeInkCanvasTool}
                              color={inkColor}
                              widthPreset={inkWidthPreset}
                              pencilOnly={inkPencilOnly}
                              onSelectTool={(t) => setInkTool(t)}
                              onPenDetected={handlePenDetected}
                              onChangeInkData={handleSketchInkChange}
                              onChangeTitle={noteAnnotations.updateInkTitle}
                              onDelete={(ann) => void noteAnnotations.deleteAnnotation(ann)}
                              onAskAiWithImage={handleAskAiWithImage}
                            />
                          );
                        }
                        return (
                          <InlineCalloutCard
                            key={`${host.annotationId}-${latestAnn.updatedAt}`}
                            annotation={latestAnn}
                            hostEl={host.hostEl}
                            busy={noteAnnotations.busy}
                            readOnly={noteAnnotations.sidecarState === 'invalid'}
                            noteRenderContext={annotationNoteRenderContext}
                            onSwitchToPopover={(ann) => void noteAnnotations.toggleDisplayMode(ann)}
                            onEdit={noteAnnotations.editAnnotation}
                            onDelete={(ann) => void noteAnnotations.deleteAnnotation(ann)}
                          />
                        );
                      })}
                      <AnnotationSelectionBar
                        containerRef={articleRef}
                        vaultId={vaultId}
                        notePath={doc.path}
                        noteTitle={doc.name}
                        readOnly={noteAnnotations.sidecarState === 'invalid'}
                        reattachingAnnotation={noteAnnotations.reattachingAnnotation}
                        onQuickHighlight={(color, anchor) => void noteAnnotations.createHighlight(color, anchor)}
                        onStartCompose={noteAnnotations.startCompose}
                        onStartSketch={handleCreateSketchFromAnchor}
                        onAskAi={handleAskAiFromSelection}
                        onTranslate={setTranslateRequest}
                        onConfirmReattach={(ann, anchor) => void noteAnnotations.confirmReattach(ann, anchor)}
                        onCancelReattach={noteAnnotations.cancelReattach}
                      />
                      <PencilHighlightOverlay
                        previewRects={pencil.previewRects}
                        activeColor={pencil.activeColor}
                        postHighlight={pencil.postHighlight}
                        onRecolor={(color) => {
                          pencil.updatePostHighlightColor(color);
                          const id = pencil.postHighlight?.annotationId;
                          const ann = id
                            ? noteAnnotations.annotations.find((a) => a.id === id)
                            : undefined;
                          if (ann) void noteAnnotations.recolorAnnotation(ann, color);
                        }}
                        onConvertToRemark={() => {
                          const post = pencil.postHighlight;
                          if (!post) return;
                          pencil.dismissPostHighlight();
                          const ann = post.annotationId
                            ? noteAnnotations.annotations.find((a) => a.id === post.annotationId)
                            : undefined;
                          if (ann) {
                            noteAnnotations.editAnnotation(ann, 'remark');
                          } else {
                            noteAnnotations.startCompose('remark', post.anchor);
                          }
                        }}
                        onConvertToCallout={() => {
                          const post = pencil.postHighlight;
                          if (!post) return;
                          pencil.dismissPostHighlight();
                          const ann = post.annotationId
                            ? noteAnnotations.annotations.find((a) => a.id === post.annotationId)
                            : undefined;
                          if (ann) {
                            noteAnnotations.editAnnotation(ann, 'callout');
                          } else {
                            noteAnnotations.startCompose('callout', post.anchor);
                          }
                        }}
                        onAskAi={() => {
                          const post = pencil.postHighlight;
                          if (!post) return;
                          pencil.dismissPostHighlight();
                          handleAskAiFromSelection(post.anchor);
                        }}
                        onTranslate={() => {
                          const post = pencil.postHighlight;
                          if (!post) return;
                          pencil.dismissPostHighlight();
                          const surrounding = `${post.anchor.prefix}${post.anchor.exact}${post.anchor.suffix}`
                            .replace(/\s+/g, ' ')
                            .trim();
                          setTranslateRequest({
                            text: post.anchor.exact,
                            anchorRect: {
                              top: post.top,
                              left: post.left,
                              bottom: post.top + 32,
                            },
                            anchor: post.anchor,
                            context: {
                              articleTitle: doc.name || null,
                              sectionHeading: post.anchor.headingLabel ?? null,
                              surroundingText: surrounding || null,
                            },
                          });
                        }}
                        onUndo={() => {
                          const post = pencil.postHighlight;
                          if (!post) return;
                          pencil.dismissPostHighlight();
                          const ann = post.annotationId
                            ? noteAnnotations.annotations.find((a) => a.id === post.annotationId)
                            : undefined;
                          if (ann) void noteAnnotations.deleteAnnotation(ann);
                        }}
                        onDismiss={pencil.dismissPostHighlight}
                      />
                      <PencilPalette
                        open={inkPaletteOpen}
                        tool={inkTool}
                        color={inkColor}
                        widthPreset={inkWidthPreset}
                        pencilOnly={inkPencilOnly}
                        pageInkActive={pageInkActive}
                        canUndo={inkHistoryState.canUndo}
                        canRedo={inkHistoryState.canRedo}
                        readOnly={noteAnnotations.sidecarState === 'invalid'}
                        onSelectTool={handleSelectPaletteTool}
                        onSelectColor={handleSelectPaletteColor}
                        onSelectWidth={setInkWidthPreset}
                        onTogglePencilOnly={handleTogglePencilOnly}
                        onUndo={handleInkUndo}
                        onRedo={handleInkRedo}
                        onInsertSketchCard={handleInsertSketchCard}
                        onTogglePageInk={handleTogglePageInk}
                        onClose={() => {
                          setInkPaletteOpen(false);
                          setPageInkActive(false);
                          setActiveDiagramTargetRef(null);
                          setInkHistoryState({ canUndo: false, canRedo: false });
                        }}
                      />
                    </>
                  )}
                </div>
                  ) : null;

                  const desktopEditorPane =
                    hasEditorPane && isDesktop ? (
                <div className="notes-editor-wrap notes-cm-wrap">
                  {noteAnnotations.sidecarState === 'invalid' && (
                    <div
                      className="pa-ann-invalid-banner pa-ann-note-banner"
                      role="alert"
                      data-testid="pa-ann-note-invalid-banner"
                    >
                      <Icon name="alert-triangle" size={14} />
                      <div className="pa-ann-invalid-banner-text">
                        <strong>Annotations file can&apos;t be read; not modified.</strong>
                        {noteAnnotations.sidecarError && <span>{noteAnnotations.sidecarError}</span>}
                      </div>
                    </div>
                  )}
                  {noteAnnotations.error && (
                    <div
                      className="pa-ann-error-banner pa-ann-note-banner"
                      role="alert"
                      data-testid="pa-ann-note-error-banner"
                    >
                      <span>{noteAnnotations.error}</span>
                      <button
                        type="button"
                        className="pa-ann-icon-btn"
                        aria-label="Dismiss annotation error"
                        onClick={noteAnnotations.dismissError}
                      >
                        <Icon name="close" size={13} />
                      </button>
                    </div>
                  )}
                  {noteAnnotations.reattachingAnnotation && (
                    <div
                      className="pa-ann-reattach-banner pa-ann-note-banner"
                      role="status"
                      data-testid="pa-ann-note-reattach-banner"
                    >
                      <span>
                        Select text in this note to re-attach “
                        {noteAnnotations.reattachingAnnotation.title ||
                          noteAnnotations.reattachingAnnotation.quote.exact.slice(0, 60)}
                        ”.
                      </span>
                      <button
                        type="button"
                        className="pa-ann-link-btn"
                        onClick={noteAnnotations.cancelReattach}
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                  {showLessonHeader && learningNoteContext && (
                    <LessonHeaderStrip
                      noteContext={learningNoteContext}
                      studyOpen={studyOpen}
                      onNavigateNote={(target) => void handleLinkNavigation(target)}
                      onToggleStudy={toggleStudy}
                    />
                  )}
                  <Suspense fallback={<div className="spinner">Loading editor…</div>}>
                    <CodeMirrorNoteEditor
                      ref={cmEditorRef}
                      vaultId={vaultId}
                      vaultNoteAutocompleteMode={vault?.noteAutocompleteMode ?? 'inherit'}
                      notePath={doc.path}
                      noteName={doc.name}
                      content={draft}
                      mode={effectiveEditorMode}
                      entries={entries}
                      indexNotes={indexNotes}
                      vaultTags={vaultTags}
                      aliasesByPath={aliasesByPath}
                      embeddedNotes={embeddedNotes}
                      resolveDownloadUrl={resolveVaultDownloadUrl}
                      onChange={handleDraftChange}
                      onSelectionChange={(sel) => {
                        setNoteSelection(sel);
                        if (sel) setSelectionChipDismissed(false);
                      }}
                      onNavigateNote={(target, heading, opts) =>
                        void handleLinkNavigation(target, heading, {
                          preserveMode: true,
                          ...(opts?.newTab ? { newTab: true } : {}),
                        })
                      }
                      onCreateNote={handleCreateNoteFromLink}
                      onSelectTag={(tag) => void handleSelectTag(tag)}
                      onUploadImage={handleUploadPastedImage}
                      onUploadError={(msg) => setNoteError(msg)}
                      onQuickSwitcher={() => {
                        setQuickSwitcherOpen((v) => {
                          const next = !v;
                          if (next) void loadLinkIndexData();
                          return next;
                        });
                      }}
                      onToggleReadMode={() => void handleToggleMode({ fromKeyboard: true })}
                      onSaveNow={() => {
                        cancelDebounce();
                        void runSave();
                      }}
                      onToggleChatPanel={handleToggleChatPanel}
                      {...(breakout
                        ? {
                            onToggleTree: handleToggleBreakoutTree,
                            onToggleZen: handleToggleBreakoutZen,
                          }
                        : {})}
                      onToggleOutline={toggleOutline}
                      onFindInNote={focusNoteFindInput}
                      onReplaceInNote={openNoteReplace}
                      findQuery={noteFindQuery}
                      findActiveIndex={noteFindActiveIndex}
                      onFindMatchesChange={handleCmFindMatchesChange}
                      onNavigateBack={() => void handleHistoryStep(-1)}
                      onNavigateForward={() => void handleHistoryStep(1)}
                      onCloseNoteTab={handleCloseActiveNoteTab}
                      onPrevNoteTab={() => handleCycleNoteTab(-1)}
                      onNextNoteTab={() => handleCycleNoteTab(1)}
                      onScrollTopLineChange={handleCmScrollTopLineChange}
                      restoreTarget={pendingModeRestore}
                      onRestoreApplied={(seq) =>
                        setPendingModeRestore((prev) => (prev?.seq === seq ? null : prev))
                      }
                      annotations={noteAnnotations.annotations}
                      annotationsVisible={noteAnnotations.annotationsVisible}
                      annotationsBusy={noteAnnotations.busy}
                      annotationsReadOnly={noteAnnotations.sidecarState === 'invalid'}
                      annotationNoteRenderContext={annotationNoteRenderContext}
                      onEditorAnnotationsChange={setEditorAnnotationResolution}
                      onEditorSelectionSnapshot={setEditorSelectionSnapshot}
                      onOpenAnnotationPopover={noteAnnotations.openPopoverAtRect}
                      onHoverLeaveAnnotation={noteAnnotations.scheduleHoverClose}
                      onCloseAnnotationPopover={noteAnnotations.closePopover}
                      onSwitchAnnotationToPopover={(ann) => void noteAnnotations.toggleDisplayMode(ann)}
                      onEditAnnotation={handleEditAnnotationAnyMode}
                      onDeleteAnnotation={(ann) => void noteAnnotations.deleteAnnotation(ann)}
                      onOpenInkAnnotationInReadMode={handleOpenInkInReadMode}
                      buildRenderedPlainTextIndex={buildRenderedPlainTextIndex}
                      onEditorReady={noteDictation.notifyEditorReady}
                    />
                  </Suspense>
                  <AnnotationSelectionBar
                    containerRef={articleRef}
                    vaultId={vaultId}
                    notePath={doc.path}
                    noteTitle={doc.name}
                    readOnly={noteAnnotations.sidecarState === 'invalid'}
                    reattachingAnnotation={noteAnnotations.reattachingAnnotation}
                    externalSnapshot={editorSelectionSnapshot}
                    onDismissExternalSnapshot={() => cmEditorRef.current?.clearSelectionBar()}
                    onQuickHighlight={(color, anchor) => void noteAnnotations.createHighlight(color, anchor)}
                    onStartCompose={noteAnnotations.startCompose}
                    onAskAi={handleAskAiFromSelection}
                    onTranslate={setTranslateRequest}
                    onConfirmReattach={(ann, anchor) => void noteAnnotations.confirmReattach(ann, anchor)}
                    onCancelReattach={noteAnnotations.cancelReattach}
                  />
                </div>
                    ) : null;

                  if (isSplitActive) {
                    return (
                      <NoteSplitView
                        editorMode={splitPref.editorMode}
                        editorSide={splitPref.editorSide}
                        ratio={splitPref.ratio}
                        scrollSync={splitPref.scrollSync}
                        previewLabel={
                          matchedNoteView && !customViewBypass
                            ? `${matchedNoteView.label} Preview`
                            : 'Read Preview'
                        }
                        onChangeEditorMode={handleChangeSplitEditorMode}
                        onToggleScrollSync={handleToggleSplitScrollSync}
                        onSwapSides={handleSwapSplitSides}
                        onCloseSplit={handleCloseSplit}
                        onChangeRatio={handleSplitRatioChange}
                        onCommitRatio={handleSplitRatioCommit}
                        editorPane={desktopEditorPane}
                        previewPane={readPane}
                      />
                    );
                  }
                  if (mode === 'read') return readPane;
                  if (isDesktop) return desktopEditorPane;
                  return (
                <div className="notes-editor-wrap">
                  {showLessonHeader && learningNoteContext && (
                    <LessonHeaderStrip
                      noteContext={learningNoteContext}
                      studyOpen={studyOpen}
                      onNavigateNote={(target) => void handleLinkNavigation(target)}
                      onToggleStudy={toggleStudy}
                    />
                  )}
                  <textarea
                    ref={editorTextareaRef}
                    className="notes-plain-editor"
                    value={draft}
                    onChange={(e) => handleDraftChange(e.target.value)}
                    onSelect={captureEditorSelection}
                    onMouseUp={captureEditorSelection}
                    onKeyUp={captureEditorSelection}
                    onScroll={handlePlainTextareaScroll}
                    aria-label={`Edit ${doc.name}`}
                    spellCheck
                  />
                </div>
                  );
                })()}
              {doc && noteAnnotations.popoverState && (
                <AnnotationPopover
                  annotations={noteAnnotations.popoverState.annIds
                    .map((id) => noteAnnotations.annotations.find((a) => a.id === id))
                    .filter((a): a is NoteAnnotation => Boolean(a))}
                  activeId={noteAnnotations.popoverState.activeId}
                  mode={noteAnnotations.popoverState.mode}
                  isSecondary={noteAnnotations.popoverState.isSecondary}
                  anchorRect={noteAnnotations.popoverState.anchorRect}
                  busy={noteAnnotations.busy}
                  readOnly={noteAnnotations.sidecarState === 'invalid'}
                  noteRenderContext={annotationNoteRenderContext}
                  onSelectAnnotation={noteAnnotations.selectPopoverAnnotation}
                  onRecolor={(ann, color) => void noteAnnotations.recolorAnnotation(ann, color)}
                  onToggleDisplayMode={(ann) => void noteAnnotations.toggleDisplayMode(ann)}
                  onEdit={noteAnnotations.editAnnotation}
                  onAskAi={handleAskAiFromAnnotation}
                  onDelete={(ann) => void noteAnnotations.deleteAnnotation(ann)}
                  onClose={noteAnnotations.closePopover}
                  onPointerEnterPopover={noteAnnotations.onPointerEnterPopover}
                  onPointerLeavePopover={noteAnnotations.onPointerLeavePopover}
                />
              )}
              {doc && noteAnnotations.composerState && (
                <AnnotationComposer
                  mode={noteAnnotations.composerState.mode}
                  initialKind={noteAnnotations.composerState.initialKind}
                  quoteExact={noteAnnotations.composerState.quoteExact}
                  anchor={noteAnnotations.composerState.anchor}
                  existing={noteAnnotations.composerState.existing}
                  initialBody={noteAnnotations.composerState.initialBody}
                  anchorRect={noteAnnotations.composerState.anchorRect}
                  busy={noteAnnotations.busy}
                  error={noteAnnotations.composerState.error}
                  onSubmit={noteAnnotations.submitComposer}
                  onCancel={noteAnnotations.cancelComposer}
                />
              )}
            </>
          ) : isImagePath(notePath) ? (
              <div className="notes-attachment-view">
                <img
                  src={api.docWorkspaceFileDownloadUrl(vaultId, notePath, true)}
                  alt={notePath}
                  className="notes-attachment-image"
                />
                <div className="notes-attachment-actions">
                  {nativeBridge.capabilities.quickLook && inferQuickLookMimeType(notePath) && (
                    <button
                      type="button"
                      className="notes-btn small"
                      onClick={() => handleOpenAttachmentQuickLook(notePath)}
                    >
                      <Icon name="eye" size={14} />
                      <span>Open in Quick Look</span>
                    </button>
                  )}
                  <a
                    href={api.docWorkspaceFileDownloadUrl(vaultId, notePath, false)}
                    className="notes-btn small"
                    download
                  >
                    <Icon name="download" size={14} />
                    <span>Download</span>
                  </a>
                </div>
              </div>
            ) : attachmentPreview ? (
              <div className="notes-attachment-view">
                {attachmentPreview.previewKind === 'pdf' ? (
                  <iframe
                    src={api.docWorkspaceFileDownloadUrl(vaultId, notePath, true)}
                    title={notePath}
                    className="notes-attachment-pdf"
                  />
                ) : attachmentPreview.text ? (
                  <pre className="notes-attachment-text">{attachmentPreview.text}</pre>
                ) : (
                  <p className="project-empty">Preview not available for this file type.</p>
                )}
                <div className="notes-attachment-actions">
                  {attachmentPreview.previewKind === 'pdf' && nativeBridge.capabilities.pdfInk && (
                    <button
                      type="button"
                      className="notes-btn small primary"
                      data-testid="notes-pdf-native-ink-btn"
                      onClick={() => handleOpenPdfNativeInk(notePath)}
                    >
                      <Icon name="pen-tool" size={14} />
                      <span>Annotate PDF (Apple Pencil)</span>
                    </button>
                  )}
                  {attachmentPreview.previewKind === 'pdf' && nativeBridge.capabilities.pdfAnnotator && (
                    <button
                      type="button"
                      className="notes-btn small primary"
                      onClick={() => {
                        void nativeBridge
                          .openPdfAnnotator({
                            vaultId,
                            pdfPath: notePath,
                            ...(hubHostId ? { hostId: hubHostId } : {}),
                            title: attachmentPreview.name || notePath,
                            drawingPolicy: 'pencilOnly',
                          })
                          .then((res) => {
                            if (res.status === 'done' && res.notebookPath) {
                              void openNoteDirect(res.notebookPath, { mode: 'permanent' });
                            }
                          });
                      }}
                    >
                      <Icon name="pen-tool" size={14} />
                      <span>Annotate PDF (Native Ink)</span>
                    </button>
                  )}
                  {nativeBridge.capabilities.quickLook &&
                    inferQuickLookMimeType(
                      attachmentPreview.name || notePath,
                      attachmentPreview.previewKind === 'pdf' ? 'application/pdf' : null,
                    ) && (
                      <button
                        type="button"
                        className="notes-btn small"
                        onClick={() =>
                          handleOpenAttachmentQuickLook(
                            notePath,
                            attachmentPreview.previewKind === 'pdf' ? 'application/pdf' : null,
                          )
                        }
                      >
                        <Icon name="eye" size={14} />
                        <span>Open in Quick Look</span>
                      </button>
                    )}
                  <a
                    href={api.docWorkspaceFileDownloadUrl(vaultId, notePath, false)}
                    className="notes-btn small"
                    download
                  >
                    <Icon name="download" size={14} />
                    <span>Download {attachmentPreview.name}</span>
                  </a>
                </div>
              </div>
            ) : null}

            {translateRequest && (
              <TranslatePopover
                vaultId={vaultId}
                request={translateRequest}
                readOnly={!doc || noteAnnotations.sidecarState === 'invalid'}
                onSaveAnnotation={
                  doc
                    ? (kind, anchor, body, anchorRect) => {
                        noteAnnotations.startCompose(kind, anchor, anchorRect ?? undefined, body);
                      }
                    : undefined
                }
                onClose={() => setTranslateRequest(null)}
              />
            )}

            {!isDesktop && notePath && !loadingNote && (
              <VaultBacklinksPanel
                backlinks={backlinks}
                loading={loadingBacklinks}
                error={backlinksError}
                open={backlinksOpen}
                iconsData={iconsData}
                onToggleOpen={() => setBacklinksOpen((v) => !v)}
                onOpenNote={(target) => void openNoteDirect(target, { mode: 'permanent' })}
              />
            )}
          </section>
        )}

        {isDesktop && (
          <NotesRightDock
            showOutline={showDesktopDockedOutline}
            showBacklinks={showDesktopDockedBacklinks}
            showAnnotations={showDesktopDockedAnnotations}
            showStudy={showDesktopDockedStudy}
            activeTab={rightDockTab}
            onSelectTab={setRightDockTab}
            width={outlinePref.width}
            onResizeWidth={handleResizeRightDock}
            outlineCount={outlineHeadings.length}
            backlinksCount={(backlinks?.linkedCount ?? 0) + (backlinks?.unlinkedCount ?? 0)}
            annotationsCount={noteAnnotations.annotations.length}
            studyBadge={
              learningNoteContext?.mastery !== null && learningNoteContext?.mastery !== undefined
                ? masteryMeta(learningNoteContext.mastery).badge
                : null
            }
            overlay={rightDockOverlay}
            onDismissOverlay={() => {
              if (showDesktopDockedOutline) updateOutlinePref((prev) => ({ ...prev, open: false }));
              if (showDesktopDockedBacklinks) setBacklinksOpen(false);
              if (showDesktopDockedAnnotations) setAnnotationsOpen(false);
              if (showDesktopDockedStudy) setStudyOpen(false);
            }}
            renderOutline={(inTabbedDock) => (
              <NoteOutlinePanel
                variant="docked"
                headings={outlineState.headings}
                activeHeadingId={activeHeadingId}
                noteKey={outlineState.path}
                pref={outlinePref}
                levelPref={outlineLevelPref}
                inTabbedDock={inTabbedDock}
                onSelectHeading={handleSelectOutlineHeading}
                onChangeLevelPref={handleChangeOutlineLevelPref}
                onChangeMode={handleChangeOutlineMode}
                onClose={() => updateOutlinePref((prev) => ({ ...prev, open: false }))}
              />
            )}
            renderBacklinks={(inTabbedDock) => (
              <VaultBacklinksPanel
                backlinks={backlinks}
                loading={loadingBacklinks}
                error={backlinksError}
                open
                docked
                inTabbedDock={inTabbedDock}
                iconsData={iconsData}
                onToggleOpen={() => setBacklinksOpen(false)}
                onOpenNote={(target) => void openNoteDirect(target, { mode: 'permanent' })}
              />
            )}
            renderAnnotations={(inTabbedDock) => (
              <AnnotationsPanel
                variant="docked"
                inTabbedDock={inTabbedDock}
                annotations={noteAnnotations.annotations}
                resolved={noteAnnotations.resolved}
                orphaned={combinedOrphaned}
                annotationsVisible={noteAnnotations.annotationsVisible}
                sidecarState={noteAnnotations.sidecarState}
                sidecarError={noteAnnotations.sidecarError}
                error={noteAnnotations.error}
                loading={noteAnnotations.loading}
                busy={noteAnnotations.busy}
                reattachingAnnotation={noteAnnotations.reattachingAnnotation}
                onToggleAnnotationsVisible={noteAnnotations.toggleAnnotationsVisible}
                onFocusAnnotation={handleFocusAnnotationAnyMode}
                onEditAnnotation={handleEditAnnotationAnyMode}
                onDeleteAnnotation={(ann) => void noteAnnotations.deleteAnnotation(ann)}
                onStartReattach={(ann) => {
                  noteAnnotations.startReattach(ann);
                }}
                onCancelReattach={noteAnnotations.cancelReattach}
                onDismissError={noteAnnotations.dismissError}
                onClose={() => setAnnotationsOpen(false)}
              />
            )}
            renderStudy={
              knowledgeEnabled && doc
                ? (inTabbedDock) => (
                    <Suspense fallback={<div className="spinner">Loading Study…</div>}>
                      <LazyVaultStudyPanel
                        variant="docked"
                        inTabbedDock={inTabbedDock}
                        vaultId={vaultId}
                        notePath={doc.path}
                        noteTitle={doc.name}
                        noteVersion={versionRef.current ?? doc.version}
                        noteContent={previewSource}
                        entries={entries}
                        labsFolder={knowledgeConfig.folders.labs}
                        noteContext={learningNoteContext}
                        loading={loadingLearningContext}
                        annotationsCount={noteAnnotations.annotations.length}
                        hasUnsavedEdits={isActiveNoteDirty}
                        hasNoteConflict={Boolean(conflict)}
                        onEnsureSavedBeforeMastery={flushActiveNoteBeforeMastery}
                        onMasteryUpdated={handleMasteryUpdated}
                        onReloadNote={handleSafeReloadForStudy}
                        onRefreshLearning={() => loadLearningNoteContext(doc.path)}
                        onNavigateNote={(target) => void handleLinkNavigation(target)}
                        onOpenAnnotations={() => {
                          setAnnotationsOpen(true);
                          setRightDockTab('annotations');
                        }}
                        onTriggerChatPrompt={(prompt) =>
                          handleTriggerKnowledgeChatPrompt(prompt, { mode: 'prefill', kind: 'pocket' })
                        }
                        onClose={() => setStudyOpen(false)}
                        onApiError={onApiError}
                      />
                    </Suspense>
                  )
                : undefined
            }
          />
        )}

        {showDesktopBreakoutChat && vault && (
          <>
            <div
              className={`notes-chat-resizer${isResizingBreakoutChat ? ' resizing' : ''}`}
              data-testid="notes-breakout-chat-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize AI chat panel"
              aria-valuenow={breakoutLayout.chatWidth}
              aria-valuemin={MIN_BREAKOUT_CHAT_WIDTH}
              aria-valuemax={MAX_BREAKOUT_CHAT_WIDTH}
              tabIndex={0}
              title="Drag to resize AI chat panel (double-click or Home to reset)"
              onPointerDown={handleBreakoutChatResizerPointerDown}
              onDoubleClick={handleBreakoutChatResizerDoubleClick}
              onKeyDown={handleBreakoutChatResizerKeyDown}
            />
            <aside
              className="notes-chat-panel notes-breakout-chat-panel"
              data-testid="notes-breakout-chat-panel"
              style={{ width: `min(${breakoutLayout.chatWidth}px, max(280px, calc(100% - 280px)))` }}
              role="region"
              aria-label="Vault AI chat"
              onFocus={flushDirtyDraftForChat}
            >
              <VaultChatPanel
                vault={vault}
                vaultFiles={vaultFilePaths}
                noteContext={activeNoteContext}
                onDismissNoteChip={() => setNoteChipDismissed(true)}
                onDismissSelectionChip={() => setSelectionChipDismissed(true)}
                onRestoreNoteChip={() => setNoteChipDismissed(false)}
                onPromptSent={handleChatPromptSent}
                panelVisible={active && isChatPanelVisible}
                launchRequest={chatLaunchRequest}
                {...(breakoutActiveChatStore ? { activeChatStore: breakoutActiveChatStore } : {})}
                onVaultUpdated={setVault}
                onOpenNote={handleOpenNoteFromChat}
                onOpenDiff={setDiffTarget}
                activeNotePath={doc?.path ?? null}
                onAnnotationsChanged={noteAnnotations.refreshAnnotations}
                onFocusAnnotation={handleFocusAnnotationFromChat}
                pendingInlineImage={pendingInkImage}
                onConsumePendingInlineImage={handleConsumePendingInkImage}
                coderpadContext={browserContext.coderpad}
                detectedQuestions={browserContext.questions}
                onAnswerDetectedQuestion={handleAnswerDetectedQuestion}
                onDismissDetectedQuestion={handleDismissDetectedQuestion}
                pendingQuestionPrompt={pendingQuestionPrompt}
                onConsumePendingQuestionPrompt={handleConsumePendingQuestionPrompt}
                knowledgeEnabled={knowledgeEnabled}
                knowledgeFolders={knowledgeConfig.folders}
                onStartWorktreeLint={handleStartWorktreeLint}
                onOpenFullSession={handlePromoteSession}
                onOpenFullPlannerChat={handlePromotePlannerChat}
                onChatRemoved={onChatRemoved}
                onClose={() => setChatPanelOpen(false)}
                onTurnComplete={handleChatTurnComplete}
                onUndoTurnCompleted={handleChatUndoCompleted}
                onDotStateChange={setVaultChatDot}
                onApiError={onApiError}
              />
            </aside>
          </>
        )}
      </div>

      {showStatusBar && (
        <footer
          className={[
            'notes-status-bar',
            statusBarAlertTone === 'danger' ? 'notes-status-bar--danger' : '',
            statusBarAlertTone === 'warning' ? 'notes-status-bar--warning' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          data-testid="notes-status-bar"
          aria-label="Note status bar"
        >
          <div className="notes-status-bar-left">
            {customStatusBarLeftActive ? (
              <div
                ref={setStatusBarLeftSlot}
                className="notes-status-bar-custom-left"
                data-testid="notes-status-bar-custom-left"
              />
            ) : (
              notePath && (
                <>
                  <div className="notes-nav-controls" role="group" aria-label="Note history">
                    <button
                      type="button"
                      className="notes-nav-btn"
                      disabled={!canNavigateBack}
                      onClick={() => void handleHistoryStep(-1)}
                      aria-label={backTargetLabel ? `Back to ${backTargetLabel}` : 'Back'}
                      title={backTargetLabel ? `Back to ${backTargetLabel}` : 'No previous note'}
                      data-note-nav="back"
                    >
                      <Icon name="arrow-left" size={14} />
                    </button>
                    <button
                      type="button"
                      className="notes-nav-btn"
                      disabled={!canNavigateForward}
                      onClick={() => void handleHistoryStep(1)}
                      aria-label={forwardTargetLabel ? `Forward to ${forwardTargetLabel}` : 'Forward'}
                      title={forwardTargetLabel ? `Forward to ${forwardTargetLabel}` : 'No next note'}
                      data-note-nav="forward"
                    >
                      <Icon name="arrow-right" size={14} />
                    </button>
                  </div>

                  <nav
                    ref={breadcrumbsNavRef}
                    className="notes-breadcrumbs"
                    aria-label="Note navigation trail"
                  >
                    <ol className="notes-breadcrumbs-list">
                      {navBreadcrumbs.map((item, idx) => (
                        <li
                          key={item.kind === 'ellipsis' ? 'ellipsis' : `${item.index}:${item.path}`}
                          className="notes-breadcrumb-item"
                        >
                          {idx > 0 && (
                            <Icon name="chevron-right" size={12} className="notes-breadcrumb-sep" />
                          )}
                          {item.kind === 'ellipsis' ? (
                            <span
                              className="notes-breadcrumb-ellipsis"
                              title={`${item.hiddenCount} earlier ${item.hiddenCount === 1 ? 'note' : 'notes'}: ${item.hiddenPaths.map((p) => formatNoteNavLabel(p, resolveVirtualNavLabel)).join(' › ')}`}
                              aria-label={`${item.hiddenCount} earlier notes`}
                            >
                              …
                            </span>
                          ) : item.current ? (
                            <span
                              className="notes-breadcrumb-current"
                              aria-current="page"
                              title={matchedVirtualView ? matchedVirtualView.label : item.path}
                            >
                              {item.label}
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="notes-breadcrumb-link"
                              onClick={() => void handleHistoryJump(item.index)}
                              title={resolveVirtualNavLabel(item.path) ?? item.path}
                              data-note-crumb-path={item.path}
                            >
                              {item.label}
                            </button>
                          )}
                        </li>
                      ))}
                    </ol>
                  </nav>
                </>
              )
            )}
          </div>

          <div className="notes-status-bar-right">
            {watcherStatus &&
              (watcherStatus.state === 'degraded' ? (
                <button
                  type="button"
                  className="notes-status-item notes-status-watcher is-warning"
                  data-testid="notes-status-watcher"
                  onClick={() => void handleRescanVault()}
                  disabled={rescanning}
                  role="status"
                  title={
                    watcherStatus.message ??
                    `Live file watcher degraded — polling every ${Math.round(watcherStatus.rescanIntervalMs / 1000)}s. Click to scan and retry.`
                  }
                >
                  <Icon name="info" size={13} />
                  <span>
                    {rescanning ? 'Scanning…' : isDesktop ? 'Watcher degraded · Scan & retry' : 'Polling · Retry'}
                  </span>
                </button>
              ) : watcherStatus.state === 'watching' ? (
                <button
                  type="button"
                  className="notes-status-item notes-status-watcher is-ok"
                  data-testid="notes-status-watcher"
                  onClick={() => void handleRescanVault()}
                  disabled={rescanning}
                  title="Live file watcher active — click to rescan vault"
                >
                  <span className="notes-status-dot is-ok" aria-hidden="true" />
                  <span>{rescanning ? 'Scanning…' : 'Live watch'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="notes-status-item notes-status-watcher"
                  data-testid="notes-status-watcher"
                  onClick={() => void handleRescanVault()}
                  disabled={rescanning}
                  title="File watcher stopped — click to rescan vault"
                >
                  <Icon name="info" size={13} />
                  <span>{rescanning ? 'Scanning…' : 'Watcher stopped'}</span>
                </button>
              ))}

            {!breakout && renderSyncStatusControl('up')}
          </div>
        </footer>
      )}
      </div>

      {breakout && !inkBreakout && !isDesktop && phoneTreeSheetOpen && (
        <div
          className="notes-breakout-sheet-backdrop"
          role="presentation"
          onClick={() => setPhoneTreeSheetOpen(false)}
        >
          <aside
            className="notes-breakout-sheet"
            data-testid="notes-breakout-tree-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={`${vault?.name ?? 'Vault'} files`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="notes-breakout-tree-head">
              <span className="notes-breakout-tree-brand" title={vault?.path}>
                <Icon name="book" size={15} />
                <strong>{vault?.name ?? 'Notes'}</strong>
              </span>
              <button
                type="button"
                className="round-btn plain"
                onClick={() => setPhoneTreeSheetOpen(false)}
                aria-label="Close file tree"
              >
                <Icon name="close" size={18} />
              </button>
            </div>
            {renderTreeExplorer({ phoneStyle: true, closeSheetOnSelect: true, compactBreakout: true })}
          </aside>
        </div>
      )}

      {showDesktopFloatingOutline && doc && (
        <NoteOutlinePanel
          variant="floating"
          headings={outlineState.headings}
          activeHeadingId={activeHeadingId}
          noteKey={outlineState.path}
          pref={outlinePref}
          levelPref={outlineLevelPref}
          rightInset={rightDockWidth + (showDesktopBreakoutChat ? breakoutLayout.chatWidth : 0)}
          onSelectHeading={handleSelectOutlineHeading}
          onChangeLevelPref={handleChangeOutlineLevelPref}
          onChangeMode={handleChangeOutlineMode}
          onChangeCollapsed={handleChangeOutlineCollapsed}
          onMoveFloating={handleMoveFloatingOutline}
          onClose={() => updateOutlinePref((prev) => ({ ...prev, open: false }))}
        />
      )}

      {!isDesktop && doc && outlinePref.open && (
        <NoteOutlinePanel
          variant="sheet"
          headings={outlineState.headings}
          activeHeadingId={activeHeadingId}
          noteKey={outlineState.path}
          pref={outlinePref}
          levelPref={outlineLevelPref}
          onSelectHeading={handleSelectOutlineHeading}
          onChangeLevelPref={handleChangeOutlineLevelPref}
          onClose={() => updateOutlinePref((prev) => ({ ...prev, open: false }))}
        />
      )}

      {!isDesktop && doc && annotationsOpen && (
        <AnnotationsPanel
          variant="sheet"
          annotations={noteAnnotations.annotations}
          resolved={noteAnnotations.resolved}
          orphaned={combinedOrphaned}
          annotationsVisible={noteAnnotations.annotationsVisible}
          sidecarState={noteAnnotations.sidecarState}
          sidecarError={noteAnnotations.sidecarError}
          error={noteAnnotations.error}
          loading={noteAnnotations.loading}
          busy={noteAnnotations.busy}
          reattachingAnnotation={noteAnnotations.reattachingAnnotation}
          onToggleAnnotationsVisible={noteAnnotations.toggleAnnotationsVisible}
          onFocusAnnotation={(ann) => {
            setAnnotationsOpen(false);
            handleFocusAnnotationAnyMode(ann);
          }}
          onEditAnnotation={(ann) => {
            setAnnotationsOpen(false);
            handleEditAnnotationAnyMode(ann);
          }}
          onDeleteAnnotation={(ann) => void noteAnnotations.deleteAnnotation(ann)}
          onStartReattach={(ann) => {
            setAnnotationsOpen(false);
            if (!hasReadPane) void handleSelectMode('read');
            noteAnnotations.startReattach(ann);
          }}
          onCancelReattach={noteAnnotations.cancelReattach}
          onDismissError={noteAnnotations.dismissError}
          onClose={() => setAnnotationsOpen(false)}
        />
      )}

      {!isDesktop && knowledgeEnabled && doc && studyOpen && (
        <Suspense fallback={<div className="spinner">Loading Study…</div>}>
          <LazyVaultStudyPanel
            variant="sheet"
            vaultId={vaultId}
            notePath={doc.path}
            noteTitle={doc.name}
            noteVersion={versionRef.current ?? doc.version}
            noteContent={previewSource}
            entries={entries}
            labsFolder={knowledgeConfig.folders.labs}
            noteContext={learningNoteContext}
            loading={loadingLearningContext}
            annotationsCount={noteAnnotations.annotations.length}
            hasUnsavedEdits={isActiveNoteDirty}
            hasNoteConflict={Boolean(conflict)}
            onEnsureSavedBeforeMastery={flushActiveNoteBeforeMastery}
            onMasteryUpdated={handleMasteryUpdated}
            onReloadNote={handleSafeReloadForStudy}
            onRefreshLearning={() => loadLearningNoteContext(doc.path)}
            onNavigateNote={(target) => {
              setStudyOpen(false);
              void handleLinkNavigation(target);
            }}
            onOpenAnnotations={() => {
              setStudyOpen(false);
              setAnnotationsOpen(true);
            }}
            onTriggerChatPrompt={(prompt) => {
              setStudyOpen(false);
              handleTriggerKnowledgeChatPrompt(prompt, { mode: 'prefill', kind: 'pocket' });
            }}
            onClose={() => setStudyOpen(false)}
            onApiError={onApiError}
          />
        </Suspense>
      )}

      {!breakout && isDesktop && active && vault && (
        <FloatingVaultChatPanel
          open={chatPanelOpen}
          dotState={vaultChatDot}
          rightInset={rightDockWidth}
          onOpenChange={setChatPanelOpen}
          onFocusPanel={flushDirtyDraftForChat}
          vault={vault}
          vaultFiles={vaultFilePaths}
          noteContext={activeNoteContext}
          onDismissNoteChip={() => setNoteChipDismissed(true)}
          onDismissSelectionChip={() => setSelectionChipDismissed(true)}
          onRestoreNoteChip={() => setNoteChipDismissed(false)}
          onPromptSent={handleChatPromptSent}
          panelVisible={active && chatPanelOpen}
          launchRequest={chatLaunchRequest}
          onVaultUpdated={setVault}
          onOpenNote={handleOpenNoteFromChat}
          onOpenDiff={setDiffTarget}
          activeNotePath={doc?.path ?? null}
          onAnnotationsChanged={noteAnnotations.refreshAnnotations}
          onFocusAnnotation={handleFocusAnnotationFromChat}
          pendingInlineImage={pendingInkImage}
          onConsumePendingInlineImage={handleConsumePendingInkImage}
          coderpadContext={browserContext.coderpad}
          detectedQuestions={browserContext.questions}
          onAnswerDetectedQuestion={handleAnswerDetectedQuestion}
          onDismissDetectedQuestion={handleDismissDetectedQuestion}
          pendingQuestionPrompt={pendingQuestionPrompt}
          onConsumePendingQuestionPrompt={handleConsumePendingQuestionPrompt}
          knowledgeEnabled={knowledgeEnabled}
          knowledgeFolders={knowledgeConfig.folders}
          onStartWorktreeLint={handleStartWorktreeLint}
          onOpenFullSession={onOpenSession}
          onOpenFullPlannerChat={onOpenPlannerChat}
          onChatRemoved={onChatRemoved}
          onTurnComplete={handleChatTurnComplete}
          onUndoTurnCompleted={handleChatUndoCompleted}
          onDotStateChange={setVaultChatDot}
          onApiError={onApiError}
        />
      )}

      {(breakout || !isDesktop) &&
        !isChatPanelVisible &&
        active &&
        vault &&
        browserContext.questions.length > 0 && (
          <DetectedQuestionChips
            questions={browserContext.questions}
            coderpad={browserContext.coderpad}
            hasOpenNote={Boolean(activeNoteContext.notePath && activeNoteContext.includeNotePath)}
            variant="floating"
            onAnswer={handleAnswerDetectedQuestion}
            onDismiss={handleDismissDetectedQuestion}
          />
        )}

      {!isDesktop && isChatPanelVisible && vault && (
        <div
          className="notes-chat-sheet"
          data-testid="notes-chat-sheet"
          role="dialog"
          aria-modal="true"
          aria-label="Vault AI chat"
          onFocus={flushDirtyDraftForChat}
        >
          <VaultChatPanel
            vault={vault}
            vaultFiles={vaultFilePaths}
            noteContext={activeNoteContext}
            onDismissNoteChip={() => setNoteChipDismissed(true)}
            onDismissSelectionChip={() => setSelectionChipDismissed(true)}
            onRestoreNoteChip={() => setNoteChipDismissed(false)}
            onPromptSent={handleChatPromptSent}
            panelVisible={active && isChatPanelVisible}
            launchRequest={chatLaunchRequest}
            {...(breakoutActiveChatStore ? { activeChatStore: breakoutActiveChatStore } : {})}
            onVaultUpdated={setVault}
            onOpenNote={handleOpenNoteFromChat}
            onOpenDiff={setDiffTarget}
            activeNotePath={doc?.path ?? null}
            onAnnotationsChanged={noteAnnotations.refreshAnnotations}
            onFocusAnnotation={handleFocusAnnotationFromChat}
            pendingInlineImage={pendingInkImage}
            onConsumePendingInlineImage={handleConsumePendingInkImage}
            coderpadContext={browserContext.coderpad}
            detectedQuestions={browserContext.questions}
            onAnswerDetectedQuestion={handleAnswerDetectedQuestion}
            onDismissDetectedQuestion={handleDismissDetectedQuestion}
            pendingQuestionPrompt={pendingQuestionPrompt}
            onConsumePendingQuestionPrompt={handleConsumePendingQuestionPrompt}
            knowledgeEnabled={knowledgeEnabled}
            knowledgeFolders={knowledgeConfig.folders}
            onStartWorktreeLint={handleStartWorktreeLint}
            onOpenFullSession={breakout ? handlePromoteSession : onOpenSession}
            onOpenFullPlannerChat={breakout ? handlePromotePlannerChat : onOpenPlannerChat}
            onChatRemoved={onChatRemoved}
            onClose={() => setChatPanelOpen(false)}
            onTurnComplete={handleChatTurnComplete}
            onUndoTurnCompleted={handleChatUndoCompleted}
            onDotStateChange={setVaultChatDot}
            onApiError={onApiError}
          />
        </div>
      )}

      {pendingLeaveAction && (
        <ConfirmDialog
          title={pendingLeaveAction.title}
          body={pendingLeaveAction.body}
          confirmLabel="Discard & leave"
          danger
          onCancel={() => setPendingLeaveAction(null)}
          onConfirm={() => {
            const action = pendingLeaveAction;
            setPendingLeaveAction(null);
            clearStashedDraft(vaultId, activePathRef.current);
            conflictRef.current = false;
            saveErrorRef.current = null;
            setConflict(null);
            setSaveError(null);
            savedContentRef.current = draftRef.current;
            setSaveState('saved');
            void action.run();
          }}
        />
      )}

      {quickSwitcherOpen && vault && (
        <VaultQuickSwitcher
          vaultName={vault.name}
          notes={indexNotes}
          loading={loadingIndexNotes}
          recentPaths={recentNotePaths}
          obsidianConfig={vault.obsidianConfig}
          currentNotePath={notePath ?? null}
          iconsData={iconsData}
          onSelectNote={(p) => void openNoteDirect(p, { mode: 'permanent' })}
          onCreateNote={(relPath) => {
            const title = stripMarkdownExtension(relPath.split('/').pop() ?? 'Untitled');
            void handleCreateNote(relPath, `# ${title}\n\n`).catch((err) => {
              onApiError(err);
              setNoteError(err instanceof ApiError ? err.message : 'Could not create note.');
            });
          }}
          onClose={() => setQuickSwitcherOpen(false)}
        />
      )}

      {iconPickerTarget && (
        <VaultIconPickerDialog
          vaultId={vaultId}
          target={iconPickerTarget}
          iconsData={iconsData}
          onSelect={handleApplyIconPicker}
          onCustomIconsChanged={async () => {
            await refreshIcons();
          }}
          onClose={() => setIconPickerTarget(null)}
        />
      )}

      {diffTarget && vault && (
        <NoteDiffDialog
          vaultId={vault.id}
          target={diffTarget}
          onOpenNote={handleOpenNoteFromChat}
          onClose={() => setDiffTarget(null)}
        />
      )}

      {conflictDialogOpen && vault && (
        <VaultConflictDialog
          vaultId={vault.id}
          vaultName={vault.name}
          vaultPath={vault.path}
          onResolved={(status) => {
            setSyncStatus(status);
            setVault((prev) => (prev ? { ...prev, syncStatus: status } : prev));
            setConflictDialogOpen(false);
            scheduleTreeRefresh();
            void syncActiveNoteWithDisk();
          }}
          {...(!breakout
            ? {
                onAskCodingAgent: handleAskAgentResolveCoding,
                onAskPocketAgent: (prompt: string) => void handleAskAgentResolvePocket(prompt),
              }
            : {})}
          onClose={() => setConflictDialogOpen(false)}
          onApiError={onApiError}
        />
      )}

      {createWorktreeOpen && vault && (
        <CreateVaultWorktreeDialog
          vaultId={vault.id}
          vaultName={vault.name}
          onCreated={(wt, openChat) => {
            setCreateWorktreeOpen(false);
            void loadWorktrees();
            if (openChat) {
              onComposeInVault(wt.cwd);
            }
          }}
          onClose={() => setCreateWorktreeOpen(false)}
          onApiError={onApiError}
        />
      )}

      {mergeBranch && vault && (
        <VaultWorktreeMergeDialog
          vaultId={vault.id}
          branch={mergeBranch}
          onMerged={(res) => {
            setMergeBranch(null);
            setSyncStatus(res.syncStatus);
            setVault((prev) => (prev ? { ...prev, syncStatus: res.syncStatus } : prev));
            void loadWorktrees();
            scheduleTreeRefresh();
            void syncActiveNoteWithDisk();
          }}
          onClose={() => setMergeBranch(null)}
          onApiError={onApiError}
        />
      )}

      {confirmForceUndoOpen && lastRenameUndo && (
        <ConfirmDialog
          title="Force undo conflicting files?"
          body={
            `Continuing will restore the pre-rename state for ${lastRenameUndo.fromPath} → ${lastRenameUndo.toPath}. ` +
            `Any concurrently modified or displaced regular files will be snapshotted into version history first so nothing is lost ` +
            `(directories or non-files at the original path are still refused):\n\n` +
            (lastRenameUndo.skippedConflicts ?? []).map((c) => `• ${c.relPath}: ${c.reason}`).join('\n')
          }
          confirmLabel={undoingRename ? 'Undoing…' : 'Snapshot & force undo'}
          danger
          busy={undoingRename}
          onConfirm={() => void handleUndoLastRename(true)}
          onCancel={() => setConfirmForceUndoOpen(false)}
        />
      )}

      {inkBreakout && (
        <InkLibraryDrawer
          open={inkLibraryOpen}
          vaultName={vault?.name ?? 'Notebooks'}
          {...(vault?.path ? { vaultPath: vault.path } : {})}
          entries={entries}
          selectedPath={notePath ?? null}
          onClose={() => setInkLibraryOpen(false)}
          onSelectNotebook={(targetPath) => {
            void openNoteDirect(targetPath, { mode: 'permanent' });
          }}
          onNewNotebook={() => setInkNewNotebookMode('paper')}
          onImportPdf={() => setInkNewNotebookMode('upload')}
          renderAllVaultFiles={() =>
            renderTreeExplorer({
              phoneStyle: !isDesktop,
              closeSheetOnSelect: true,
              compactBreakout: true,
            })
          }
        />
      )}

      {inkBreakout && inkNewNotebookMode && (
        <NewNotebookDialog
          initialFolder=""
          entries={entries}
          initialMode={inkNewNotebookMode}
          onClose={() => setInkNewNotebookMode(null)}
          onSubmit={async (payload) => {
            await handleCreateNotebook(payload);
            setInkNewNotebookMode(null);
          }}
        />
      )}

      {inkBreakout && inkStickersModalOpen && (
        <div
          className="modal-backdrop"
          data-testid="ink-stickers-settings-modal"
          role="presentation"
          onClick={() => setInkStickersModalOpen(false)}
        >
          <div
            className="modal-card ink-stickers-settings-card"
            role="dialog"
            aria-modal="true"
            aria-label="Stickers and Settings"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <h3>Stickers &amp; Settings</h3>
              <button
                type="button"
                className="round-btn plain"
                onClick={() => setInkStickersModalOpen(false)}
                aria-label="Close"
              >
                <Icon name="close" size={18} />
              </button>
            </div>
            <div className="ink-stickers-settings-body">
              <StickerTray mode="manager" variant="manager" open={true} />
            </div>
            <div className="modal-foot ink-stickers-settings-foot">
              <button
                type="button"
                className="notes-btn small"
                onClick={() => {
                  setInkStickersModalOpen(false);
                  void openNoteDirect(VAULT_SETTINGS_VIRTUAL_PATH, { mode: 'permanent' });
                }}
              >
                <Icon name="settings" size={14} />
                <span>Vault Settings</span>
              </button>
              <button
                type="button"
                className="notes-btn small primary"
                onClick={() => setInkStickersModalOpen(false)}
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {nativeDropCapture && vault && (
        <Suspense fallback={null}>
          <LazyNotesQuickCaptureSheet
            vaults={[vault]}
            initialVaultId={vaultId}
            initialTarget={nativeDropCapture.target}
            initialClipUrl={nativeDropCapture.clipUrl}
            initialText={nativeDropCapture.text}
            initialFiles={nativeDropCapture.files}
            onClose={() => setNativeDropCapture(null)}
            onCaptured={() => {
              setNativeDropCapture(null);
              scheduleTreeRefresh();
            }}
            onClipped={() => {
              setNativeDropCapture(null);
              scheduleTreeRefresh();
            }}
            onOpenNote={(_targetVaultId, targetPath) => {
              setNativeDropCapture(null);
              void openNoteDirect(targetPath, { mode: 'permanent' });
            }}
            onApiError={onApiError}
          />
        </Suspense>
      )}

      {confirmDiscardBranch && (
        <ConfirmDialog
          title={`Discard worktree "${confirmDiscardBranch}"?`}
          body={`This permanently removes .worktrees/${confirmDiscardBranch.replace(/\//g, '-')} and deletes its local branch. Any unmerged commits on that branch will be lost.`}
          confirmLabel="Discard worktree"
          danger
          onCancel={() => setConfirmDiscardBranch(null)}
          onConfirm={() => void handleDiscardWorktree(confirmDiscardBranch)}
        />
      )}
    </div>
  );
}

function FrontmatterPropertiesCard({
  properties,
  open,
  onToggle,
  onSelectTag,
}: {
  properties: readonly FrontmatterProperty[];
  open: boolean;
  onToggle: () => void;
  onSelectTag?: (tag: string) => void;
}): JSX.Element {
  return (
    <div className="notes-properties-card">
      <button type="button" className="notes-properties-toggle" onClick={onToggle} aria-expanded={open}>
        <Icon name="chevron-down" size={14} className={`project-caret${open ? '' : ' closed'}`} />
        <span>Properties</span>
        <span className="project-count">{properties.length}</span>
      </button>
      {open && (
        <dl className="notes-properties-grid">
          {properties.map((prop) => {
            const isTagKey = prop.key.toLowerCase() === 'tags' || prop.key.toLowerCase() === 'tag';
            return (
              <div key={prop.key} className="notes-property-row">
                <dt className="notes-property-key">{prop.key}</dt>
                <dd className="notes-property-val">
                  {prop.value.kind === 'list' ? (
                    <span className="notes-property-pills">
                      {prop.value.items.map((item, idx) =>
                        isTagKey && onSelectTag ? (
                          <button
                            key={`${prop.key}-${idx}`}
                            type="button"
                            className="note-tag note-tag-btn"
                            onClick={() => onSelectTag(item)}
                            title={`Filter vault by ${item.startsWith('#') ? item : `#${item}`}`}
                          >
                            {item.startsWith('#') ? item : `#${item}`}
                          </button>
                        ) : (
                          <span
                            key={`${prop.key}-${idx}`}
                            className={isTagKey ? 'note-tag' : 'notes-property-pill'}
                          >
                            {isTagKey ? (item.startsWith('#') ? item : `#${item}`) : item}
                          </span>
                        ),
                      )}
                    </span>
                  ) : prop.value.kind === 'boolean' ? (
                    <span className="notes-property-bool">{prop.value.value ? 'true' : 'false'}</span>
                  ) : prop.value.kind === 'null' ? (
                    <span className="notes-property-null">—</span>
                  ) : (
                    <span>{String(prop.value.value)}</span>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
    </div>
  );
}
