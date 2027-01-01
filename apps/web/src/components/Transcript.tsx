import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react';
import {
  cleanCompactionErrorMessage,
  extractSpokenSummary,
  stripSpokenSummary,
  type DocTurnChangedFile,
  type NoteAnnotation,
  type NoteSelectionAnchor,
} from '@pocketagent/protocol';
import {
  getLayoutModePref,
  resolveIsDesktop,
  subscribeLayoutModePref,
} from '../agent/layout-mode-pref.js';
import { DESKTOP_QUERY } from '../hooks/useMediaQuery.js';
import type { TranscriptItem, TranscriptState, TurnNode } from '../agent/transcript.js';
import { groupIntoTurns } from '../agent/transcript.js';
import {
  HEADLINE_SEPARATOR,
  promptHeadlineParts,
  type PromptHeadlineParts,
} from '../agent/prompt-headline.js';
import { renderMarkdown } from '../agent/markdown.js';
import { useMermaidHydration } from '../notes/useMermaidHydration.js';
import { enhanceCodeBlocks, handleCodeBlockClick } from '../agent/code-blocks.js';
import { copyText } from '../agent/clipboard.js';
import {
  extractCodingTurnChangedFiles,
  type ChangedFileDiffTarget,
  type DerivedTurnChangedFile,
} from '../notes/turn-changed-files.js';
import { ToolCard } from './ToolCard.js';
import { CopyButton } from './CopyButton.js';
import { FollowUpChips } from './FollowUpChips.js';
import { Icon } from './Icon.js';
import {
  ArtifactHrefContext,
  SentFileChips,
  SentNoteContextChips,
  SessionImageHrefContext,
} from './FileChips.js';
import { formatExcerpt, type AnchoredRect } from './annotations/helpers.js';
import {
  resolveTurnSelectionAnchor,
  type ResolvedTurnSelectionAnchor,
} from './annotations/ask-ai-helpers.js';

/**
 * Only the most recent turns' prompts stay pinned at the top as their output
 * scrolls past — older ones scroll away like ordinary content instead of
 * stacking forever. By the time turn N+4 exists you're not scrolling back
 * through turn N's output looking for its prompt anyway.
 */
const STICKY_WINDOW = 3;

/** Below this visible viewport height (px), pinned headers steal too much of
    the screen — covers every phone in landscape (~320–440px), phones with the
    soft keyboard open (~340–460px), and very short desktop windows. */
export const MIN_VIEWPORT_HEIGHT_FOR_STICKY = 520;

/** Below this `.transcript` scroll-container height (px), even a single pinned
    pill (~60px with glass framing) leaves too little room to read replies —
    covers phone landscape/keyboard layouts, short floating chat panels, and
    panes squeezed by Pinned Notes. */
export const MIN_TRANSCRIPT_HEIGHT_FOR_STICKY = 340;

/** Visual gap between two stacked pinned headers. Baked into the JS-computed
    `top` offsets rather than left to CSS margin — see the comment on
    `.turn-header.pinned` in styles.css for why margin alone isn't reliable
    here. */
const STICKY_GAP = 8;

/** Extra offset added to every pinned header's own `top`, on top of the
    JS-computed stacking offset — gives the topmost docked pill breathing room
    inside `.transcript-glass-panel`. Uniform across all stacked headers so
    the relative spacing between them stays governed purely by STICKY_GAP. */
const TOP_INSET = 10;

/** Bottom breathing room below the lowest docked pill inside
    `.transcript-glass-panel`, matching `TOP_INSET` for balanced framing. */
const PANEL_BOTTOM_PAD = 10;

/** Maximum consecutive `stickySignature`-driven layout re-syncs allowed per
    content/scroll change before freezing `sticky` to guarantee React #185
    (`Maximum update depth exceeded`) can never trigger on boundary layouts. */
const MAX_STICKY_LAYOUT_PASSES = 3;

/** Stable empty fallback so omitting `history` (e.g. Pocket Agent chats)
    never allocates a fresh `[]` per render and retriggers layout effects. */
const EMPTY_HISTORY: TranscriptItem[] = [];

/** Duration of the jump-to-turn highlight pulse before auto-clearing (matches CSS animation). */
export const JUMP_HIGHLIGHT_DURATION_MS = 3000;

export interface TranscriptJumpTarget {
  turnIndex?: number;
  eventId?: string;
  /** Optional monotonic token so jumping to the same turn twice still scrolls and pulses. */
  nonce?: number;
}

export function turnMatchesEventId(turn: TurnNode, rawEventId: string): boolean {
  const id = rawEventId.trim();
  if (!id) return false;
  if (turn.prompt && (turn.prompt.key === id || turn.prompt.key === `u_${id}`)) {
    return true;
  }
  for (const leaf of turn.leaves) {
    if (leaf.key === id) return true;
    switch (leaf.type) {
      case 'text':
        if (leaf.key === `t_${id}`) return true;
        break;
      case 'tool':
        if (leaf.toolUseId === id || leaf.key === `x_${id}`) return true;
        break;
      case 'thinking':
        if (leaf.key === `k_${id}`) return true;
        break;
      case 'turn':
        if (leaf.turnId === id) return true;
        break;
      case 'compaction':
        if (leaf.key === `cc_${id}`) return true;
        break;
      case 'command_output':
        if (leaf.key === `co_${id}`) return true;
        break;
      case 'page_delta':
        if (leaf.key === `pd_${id}`) return true;
        break;
    }
  }
  return false;
}

function turnHasSearchableContent(turn: TurnNode): boolean {
  if (
    turn.prompt &&
    (turn.prompt.text.trim().length > 0 ||
      Boolean(turn.prompt.image) ||
      (turn.prompt.files?.length ?? 0) > 0)
  ) {
    return true;
  }
  return turn.leaves.some(
    (leaf) =>
      (leaf.type === 'text' && leaf.text.trim().length > 0) ||
      leaf.type === 'tool',
  );
}

/**
 * Resolves a search hit's `eventId` / `turnIndex` to an index inside
 * `Transcript`'s combined `allTurns` list.
 *
 * Matches `eventId` first so a history window sliced around an early turn
 * still lands on the exact matched turn even though relative indices shifted.
 * Falls back to `turnIndex` aligned with `chunker.ts`'s searchable turn
 * numbering, then to raw turn index as a last resort.
 */
export function findJumpTargetTurnIndex(
  turns: readonly { key: string; turn: TurnNode }[],
  target: TranscriptJumpTarget | null | undefined,
): number {
  if (!target) return -1;
  const hasEvent = typeof target.eventId === 'string' && target.eventId.trim().length > 0;
  const hasTurn =
    typeof target.turnIndex === 'number' &&
    Number.isInteger(target.turnIndex) &&
    target.turnIndex >= 0;
  if (!hasEvent && !hasTurn) return -1;

  if (hasEvent) {
    const byEvent = turns.findIndex((entry) => turnMatchesEventId(entry.turn, target.eventId!));
    if (byEvent !== -1) return byEvent;
  }

  if (hasTurn) {
    let searchableIdx = 0;
    for (let i = 0; i < turns.length; i++) {
      if (turnHasSearchableContent(turns[i]!.turn)) {
        if (searchableIdx === target.turnIndex) return i;
        searchableIdx += 1;
      }
    }
    if (target.turnIndex! < turns.length) {
      return target.turnIndex!;
    }
  }

  return -1;
}

export function Transcript({
  state,
  history,
  jumpTarget,
  starterPrompts,
  onSelectPrompt,
  onUndoTurn,
  undoingTurnId,
  onOpenChangedFileCompare,
  vaultRootPath,
  sessionCwd,
  onOpenChangedFileNote,
  onOpenChangedFileDiff,
  pinnedNoteKey,
  onPinNotes,
  activeVaultId,
  activeNotePath,
  getLiveTurnSelectionAnchor,
  annotatedByItemKey,
  onAnnotateReply,
  onClickAnnotatedReply,
  busy,
}: {
  state: TranscriptState;
  /** Messages from the conversation being resumed, shown above this session. */
  history?: TranscriptItem[];
  /** PA-323: Optional turn/event deep-link target from Chat Transcript Search. */
  jumpTarget?: TranscriptJumpTarget | null;
  /** Clickable prompt chips shown when the conversation is empty. The chip
      shows `label`; tapping it sends `prompt`, which may be much longer. */
  starterPrompts?: readonly { label: string; prompt: string }[];
  /** Called when a starter prompt chip or follow-up suggestion is picked. */
  onSelectPrompt?: (prompt: string) => void;
  /** PA-143: called when the user clicks "Undo this turn" on a turn that changed workspace files. */
  onUndoTurn?: (turnId: string) => void;
  /** PA-143: turnId currently being undone. */
  undoingTurnId?: string | null;
  /** PA-145: called when the user clicks a changed file to open its compare view in the workspace panel. */
  onOpenChangedFileCompare?: (file: { workspaceId?: string; relPath: string; versionId?: string }) => void;
  /** PA-191: canonical vault root path so coding-agent turns derive per-turn changed-file chips. */
  vaultRootPath?: string;
  /** PA-191: live or saved session cwd (may be a linked worktree or symlink alias of the vault). */
  sessionCwd?: string;
  /** PA-191: open a vault note directly from a changed-files chip or sent note-context chip. */
  onOpenChangedFileNote?: (relPath: string) => void;
  /** PA-191: open the diff viewer for a vault file modified in a Pocket Agent or coding-agent turn. */
  onOpenChangedFileDiff?: (target: ChangedFileDiffTarget) => void;
  /** Transcript item key currently pinned in the Pinned Notes pane. */
  pinnedNoteKey?: string | null;
  /** Called when the user clicks "Pin notes" / "Pinned" on an assistant reply. */
  onPinNotes?: (payload: { key: string; markdown: string }) => void;
  /** PA-284: active vault id and open note path for Ask AI → Annotate follow-up resolution. */
  activeVaultId?: string | null;
  activeNotePath?: string | null;
  /** PA-284: optional live-session selection anchor lookup for coding-agent chats. */
  getLiveTurnSelectionAnchor?: (turn: TurnNode) => NoteSelectionAnchor | null;
  /** PA-284: assistant reply keys already annotated during this view, mapping to saved annotation + anchor. */
  annotatedByItemKey?: Readonly<Record<string, { annotation: NoteAnnotation; anchor: NoteSelectionAnchor }>>;
  /** PA-284: called when the user clicks "Annotate" on an assistant reply. */
  onAnnotateReply?: (payload: {
    itemKey: string;
    text: string;
    resolved: ResolvedTurnSelectionAnchor;
    anchorRect: AnchoredRect;
  }) => void;
  /** PA-284: called when the user clicks "✓ Annotated" on an already-annotated reply. */
  onClickAnnotatedReply?: (entry: { annotation: NoteAnnotation; anchor: NoteSelectionAnchor }) => void;
  /** Disables interactive turn controls (e.g. follow-up chips) while a send is in flight. */
  busy?: boolean;
}): JSX.Element {
  const effectiveBusy = Boolean(busy || state.busy);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const pinnedRef = useRef(true);
  const scrollRafRef = useRef<number | null>(null);
  const [copiedExport, setCopiedExport] = useState(false);

  const past = history ?? EMPTY_HISTORY;
  const historyTurns = useMemo(() => groupIntoTurns(past), [past]);
  // Reuse previous TurnNode references for turns whose prompt and leaves are
  // referentially unchanged so `memo(TurnPanel)` skips re-rendering older turns
  // on every streaming token.
  const prevLiveTurnsRef = useRef<TurnNode[]>([]);
  const liveTurns = useMemo(() => {
    const raw = groupIntoTurns(state.items);
    const prevByKey = new Map<string, TurnNode>();
    for (const prev of prevLiveTurnsRef.current) {
      prevByKey.set(prev.key, prev);
    }
    const stabilized = raw.map((next) => {
      const prev = prevByKey.get(next.key);
      if (
        prev &&
        prev.prompt === next.prompt &&
        prev.leaves.length === next.leaves.length &&
        prev.leaves.every((leaf, idx) => leaf === next.leaves[idx])
      ) {
        return prev;
      }
      return next;
    });
    prevLiveTurnsRef.current = stabilized;
    return stabilized;
  }, [state.items]);

  const allTurns = useMemo(() => {
    return [
      ...historyTurns.map((t) => ({ key: `h_${t.key}`, turn: t, isHistory: true })),
      ...liveTurns.map((t) => ({ key: t.key, turn: t, isHistory: false })),
    ];
  }, [historyTurns, liveTurns]);

  const resolvedTurnAnchors = useMemo(() => {
    if (!onAnnotateReply) return null;
    const flatTurns = allTurns.map((entry) => entry.turn);
    return allTurns.map((_entry, idx) =>
      resolveTurnSelectionAnchor(flatTurns, idx, {
        activeVaultId,
        activeNotePath,
        getAnchor: (turn, i) => {
          if (allTurns[i]?.isHistory) return null;
          return getLiveTurnSelectionAnchor ? getLiveTurnSelectionAnchor(turn) : null;
        },
      }),
    );
  }, [allTurns, onAnnotateReply, activeVaultId, activeNotePath, getLiveTurnSelectionAnchor]);

  const promptTurnIndices = useMemo(() => {
    const indices: number[] = [];
    allTurns.forEach((t, i) => {
      if (t.turn.prompt) indices.push(i);
    });
    return indices;
  }, [allTurns]);

  const allKeys = useMemo(() => allTurns.map((t) => t.key), [allTurns]);
  const { heights, getHeaderRef, headerElementsRef, recompute } = useStackedOffsets(allKeys, scrollRef);

  // Per-turn `.turn-body` element map used by both search jump-to-turn (even
  // for turns without a user prompt header) and docked sticky-pill jump-to-reply.
  const bodyElementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const bodyCallbacksRef = useRef<Map<string, (el: HTMLElement | null) => void>>(new Map());

  const getBodyRef = useCallback((turnKey: string) => {
    let cb = bodyCallbacksRef.current.get(turnKey);
    if (!cb) {
      cb = (el: HTMLElement | null) => {
        if (el) {
          bodyElementsRef.current.set(turnKey, el);
        } else {
          bodyElementsRef.current.delete(turnKey);
        }
      };
      bodyCallbacksRef.current.set(turnKey, cb);
    }
    return cb;
  }, []);

  const jumpSignature =
    jumpTarget &&
    ((typeof jumpTarget.eventId === 'string' && jumpTarget.eventId.trim().length > 0) ||
      (typeof jumpTarget.turnIndex === 'number' &&
        Number.isInteger(jumpTarget.turnIndex) &&
        jumpTarget.turnIndex >= 0))
      ? `${jumpTarget.eventId?.trim() ?? ''}::${jumpTarget.turnIndex ?? ''}::${jumpTarget.nonce ?? 0}`
      : null;
  const appliedJumpSigRef = useRef<string | null>(null);
  const [highlightedTurnKey, setHighlightedTurnKey] = useState<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearHighlight = useCallback(() => {
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    setHighlightedTurnKey(null);
  }, []);

  const hasPendingJump = jumpSignature !== null && appliedJumpSigRef.current !== jumpSignature;
  // Fall back to live header geometry on any transient render where state
  // hasn't caught up yet so sticky pills can never collapse onto `top: 0`.
  const resolvedHeights = useMemo(() => {
    return allKeys.map((key, i) => {
      const measured = heights[i] ?? 0;
      if (measured > 0) return measured;
      return headerElementsRef.current.get(key)?.getBoundingClientRect().height ?? 0;
    });
  }, [allKeys, heights, headerElementsRef]);

  // Initial window ceiling for SSR / first paint before container height is
  // measured, so phone landscape mounts with 0 pinned pills on the first frame.
  const initialStickyWindow = useMemo(
    () => computeEffectiveStickyWindow(readStickyViewportMetrics(null, readIsPhoneViewport())),
    [],
  );

  // Unified sticky + docked overlay state updated via rAF on scroll instead of
  // storing raw `scrollTop` in React state (which previously forced a full
  // Transcript re-render on every scroll pixel and caused iOS momentum-scroll
  // desyncs/jumps). `sticky === null` before initial measurement falls back to
  // the last `initialStickyWindow` turns for SSR / first paint.
  const [scrollOverlay, setScrollOverlay] = useState<{
    sticky: ReadonlySet<number> | null;
    docked: ReadonlySet<number>;
    panelHeight: number;
  }>({
    sticky: null,
    docked: new Set(),
    panelHeight: 0,
  });
  const scrollOverlayRef = useRef(scrollOverlay);
  scrollOverlayRef.current = scrollOverlay;
  const stickyLayoutPassesRef = useRef(0);
  const prevLayoutInputsRef = useRef<{
    allKeysSignature: string;
    promptTurnsSignature: string;
    heightsSignature: string;
  } | null>(null);

  const latestLayoutRef = useRef({
    allKeys,
    promptTurnIndices,
    resolvedHeights,
  });
  latestLayoutRef.current = { allKeys, promptTurnIndices, resolvedHeights };

  const syncScrollOverlay = useCallback((options?: { freezeSticky?: boolean }): void => {
    const container = scrollRef.current;
    if (!container) return;
    const containerRect = container.getBoundingClientRect();
    // Skip while hidden (`display: none` in an inactive DesktopShell tab) so
    // a 0px height measurement never clears sticky state behind the user's back.
    if (containerRect.width === 0 && containerRect.height === 0) return;

    const { allKeys: keys, promptTurnIndices: promptIndices, resolvedHeights: curHeights } =
      latestLayoutRef.current;
    const effectiveStickyWindow = computeEffectiveStickyWindow(
      readStickyViewportMetrics(containerRect.height, readIsPhoneViewport()),
    );
    const relTops = new Map<number, number>();
    const liveHeights = curHeights.slice();

    for (const turnIdx of promptIndices) {
      const turnKey = keys[turnIdx];
      const el = turnKey ? headerElementsRef.current.get(turnKey) : undefined;
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      relTops.set(turnIdx, rect.top - containerRect.top);
      if ((liveHeights[turnIdx] ?? 0) <= 0 && rect.height > 0) {
        liveHeights[turnIdx] = rect.height;
      }
    }

    const current = scrollOverlayRef.current;
    const nextSticky =
      effectiveStickyWindow <= 0
        ? new Set<number>()
        : options?.freezeSticky
          ? new Set(
              tailSlice(
                current.sticky ? Array.from(current.sticky) : promptIndices,
                effectiveStickyWindow,
              ),
            )
          : computeStickyTurnIndices(promptIndices, relTops, liveHeights, effectiveStickyWindow);
    const nextTops = computeActiveStickyTops(promptIndices, nextSticky, liveHeights);
    const nextDocked = new Set<number>();
    let maxBottom = 0;

    if (container.scrollTop > 1 && nextSticky.size > 0) {
      for (const turnIdx of promptIndices) {
        if (!nextSticky.has(turnIdx)) continue;
        const relTop = relTops.get(turnIdx);
        if (relTop === undefined) continue;
        const stickyTop = (nextTops.get(turnIdx) ?? 0) + TOP_INSET;
        if (relTop <= stickyTop + 2) {
          nextDocked.add(turnIdx);
          const measuredHeight = liveHeights[turnIdx] ?? 0;
          const bottom = stickyTop + measuredHeight;
          if (bottom > maxBottom) maxBottom = bottom;
        }
      }
    }

    const nextHeight = maxBottom > 0 ? Math.round(maxBottom + PANEL_BOTTOM_PAD) : 0;
    // Skip `setScrollOverlay` entirely when nothing changed: in React 18,
    // calling a state setter inside `useLayoutEffect` while `alternate.lanes`
    // is still non-zero from the previous synchronous commit skips the eager
    // bailout even if the updater returns `prev`, which would schedule another
    // nested commit and risk hitting error #185.
    if (
      current.panelHeight === nextHeight &&
      current.sticky !== null &&
      setsEqual(current.sticky, nextSticky) &&
      setsEqual(current.docked, nextDocked)
    ) {
      return;
    }
    const nextOverlay = { sticky: nextSticky, docked: nextDocked, panelHeight: nextHeight };
    scrollOverlayRef.current = nextOverlay;
    setScrollOverlay((prev) => {
      if (
        prev.panelHeight === nextHeight &&
        prev.sticky !== null &&
        setsEqual(prev.sticky, nextSticky) &&
        setsEqual(prev.docked, nextDocked)
      ) {
        return prev;
      }
      return nextOverlay;
    });
  }, [headerElementsRef]);

  const jumpToTurnReply = useCallback(
    (turnIdx: number): void => {
      const container = scrollRef.current;
      if (!container) return;
      const containerRect = container.getBoundingClientRect();
      if (containerRect.width === 0 && containerRect.height === 0) return;

      const { allKeys: keys, promptTurnIndices: promptIndices, resolvedHeights: curHeights } =
        latestLayoutRef.current;
      const turnKey = keys[turnIdx];
      if (!turnKey) return;
      const bodyEl = bodyElementsRef.current.get(turnKey);
      if (!bodyEl) return;

      const liveHeights = curHeights.slice();
      for (const idx of promptIndices) {
        if ((liveHeights[idx] ?? 0) <= 0) {
          const k = keys[idx];
          const h = k ? (headerElementsRef.current.get(k)?.getBoundingClientRect().height ?? 0) : 0;
          if (h > 0) liveHeights[idx] = h;
        }
      }

      const effectiveStickyWindow = computeEffectiveStickyWindow(
        readStickyViewportMetrics(containerRect.height, readIsPhoneViewport()),
      );
      const bodyRect = bodyEl.getBoundingClientRect();
      const bodyTopInScroll = container.scrollTop + (bodyRect.top - containerRect.top);
      const targetScrollTop = computeJumpToReplyScrollTop(
        turnIdx,
        bodyTopInScroll,
        promptIndices,
        liveHeights,
        effectiveStickyWindow,
      );

      // Update tail-follow state immediately so a streaming token arriving
      // mid-smooth-scroll cannot yank the viewport back down to the bottom.
      const targetAtBottom = container.scrollHeight - targetScrollTop - container.clientHeight < 80;
      pinnedRef.current = targetAtBottom;
      setPinned((prev) => (prev === targetAtBottom ? prev : targetAtBottom));

      const prefersReducedMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (typeof container.scrollTo === 'function') {
        container.scrollTo({
          top: targetScrollTop,
          behavior: prefersReducedMotion ? 'auto' : 'smooth',
        });
      } else {
        container.scrollTop = targetScrollTop;
      }
    },
    [headerElementsRef],
  );

  const stickyTurnIndices = useMemo(
    () => scrollOverlay.sticky ?? new Set(tailSlice(promptTurnIndices, initialStickyWindow)),
    [scrollOverlay.sticky, promptTurnIndices, initialStickyWindow],
  );

  // Compute stacking offsets for the currently active sticky turns
  const activeStickyTops = useMemo(
    () => computeActiveStickyTops(promptTurnIndices, stickyTurnIndices, resolvedHeights),
    [promptTurnIndices, stickyTurnIndices, resolvedHeights],
  );

  const allKeysSignature = allKeys.join('|');
  const promptTurnsSignature = promptTurnIndices.join(',');
  const heightsSignature = resolvedHeights.join(',');
  const stickySignature = useMemo(() => Array.from(stickyTurnIndices).join(','), [stickyTurnIndices]);

  // Re-sync after commits that change turns, header heights, or the sticky set
  // (e.g. once newly pinned pills receive their updated `top`, dock state
  // settles synchronously before paint with zero flicker). Cap consecutive
  // `stickySignature`-only re-syncs so oscillating sticky geometry can never
  // spin synchronously into React #185.
  useLayoutEffect(() => {
    const liveKeys = new Set(latestLayoutRef.current.allKeys);
    for (const key of bodyCallbacksRef.current.keys()) {
      if (!liveKeys.has(key)) bodyCallbacksRef.current.delete(key);
    }
    const prev = prevLayoutInputsRef.current;
    const inputsChanged =
      prev === null ||
      prev.allKeysSignature !== allKeysSignature ||
      prev.promptTurnsSignature !== promptTurnsSignature ||
      prev.heightsSignature !== heightsSignature;
    if (inputsChanged) {
      prevLayoutInputsRef.current = {
        allKeysSignature,
        promptTurnsSignature,
        heightsSignature,
      };
      stickyLayoutPassesRef.current = 0;
    }
    const freezeSticky = stickyLayoutPassesRef.current >= MAX_STICKY_LAYOUT_PASSES;
    stickyLayoutPassesRef.current += 1;
    syncScrollOverlay(freezeSticky ? { freezeSticky: true } : undefined);
  }, [allKeysSignature, promptTurnsSignature, heightsSignature, stickySignature, syncScrollOverlay]);

  // Re-evaluate sticky window whenever viewport height/orientation, iOS soft
  // keyboard (visualViewport), container height (e.g. Pinned Notes or resized
  // floating pane), or desktop/mobile layout mode changes.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onViewportChange = (): void => {
      if (typeof requestAnimationFrame === 'function') {
        if (scrollRafRef.current === null) {
          scrollRafRef.current = requestAnimationFrame(() => {
            scrollRafRef.current = null;
            stickyLayoutPassesRef.current = 0;
            syncScrollOverlay();
          });
        }
      } else {
        stickyLayoutPassesRef.current = 0;
        syncScrollOverlay();
      }
    };

    window.addEventListener?.('resize', onViewportChange);
    window.addEventListener?.('orientationchange', onViewportChange);
    const vv = window.visualViewport;
    vv?.addEventListener?.('resize', onViewportChange);

    const mql =
      typeof window.matchMedia === 'function' ? window.matchMedia(DESKTOP_QUERY) : null;
    mql?.addEventListener?.('change', onViewportChange);
    const unsubscribeLayoutMode = subscribeLayoutModePref(onViewportChange);

    let observer: ResizeObserver | null = null;
    const container = scrollRef.current;
    if (container && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => onViewportChange());
      observer.observe(container);
    }

    return () => {
      window.removeEventListener?.('resize', onViewportChange);
      window.removeEventListener?.('orientationchange', onViewportChange);
      vv?.removeEventListener?.('resize', onViewportChange);
      mql?.removeEventListener?.('change', onViewportChange);
      unsubscribeLayoutMode();
      observer?.disconnect();
    };
  }, [syncScrollOverlay]);

  // Follow the tail when new items/history arrive, without hijacking manual
  // scrolls near the bottom (never depend on `pinned`, and set `scrollTop`
  // directly instead of `scrollIntoView` which also scrolls outer iOS viewports).
  // Suppressed while a jump-to-turn target is pending so opening a search hit
  // never snaps to the bottom before the target turn arrives.
  useEffect(() => {
    if (!pinnedRef.current || hasPendingJump) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stickyLayoutPassesRef.current = 0;
    syncScrollOverlay();
  }, [state.items.length, history?.length, hasPendingJump, syncScrollOverlay]);

  // PA-323: Scroll smoothly to the matched turn/event when opened from Chat
  // Transcript Search and apply a temporary highlight pulse cleared after the
  // animation or on user interaction.
  useEffect(() => {
    if (!jumpSignature) {
      appliedJumpSigRef.current = null;
      return;
    }
    if (appliedJumpSigRef.current === jumpSignature) return;
    if (allTurns.length === 0) return;

    const targetIdx = findJumpTargetTurnIndex(allTurns, jumpTarget);
    if (targetIdx === -1) return;

    const targetEntry = allTurns[targetIdx]!;
    appliedJumpSigRef.current = jumpSignature;
    pinnedRef.current = false;
    setPinned(false);

    const container = scrollRef.current;
    const targetEl =
      headerElementsRef.current.get(targetEntry.key) ??
      bodyElementsRef.current.get(targetEntry.key);

    if (container && targetEl) {
      const containerRect = container.getBoundingClientRect();
      const targetRect = targetEl.getBoundingClientRect();
      const hasMeasuredRects = containerRect.height > 0 || targetRect.height > 0;
      const relativeTop = hasMeasuredRects
        ? targetRect.top - containerRect.top + container.scrollTop
        : targetEl.offsetTop;
      const desiredTop = Math.max(0, Math.round(relativeTop - 72));
      if (typeof container.scrollTo === 'function') {
        container.scrollTo({ top: desiredTop, behavior: 'smooth' });
      } else {
        container.scrollTop = desiredTop;
      }
      stickyLayoutPassesRef.current = 0;
      syncScrollOverlay();
    } else if (targetEl && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
    setHighlightedTurnKey(targetEntry.key);
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedTurnKey(null);
    }, JUMP_HIGHLIGHT_DURATION_MS);
  }, [jumpSignature, jumpTarget, allTurns, headerElementsRef, syncScrollOverlay]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRafRef.current);
      }
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);

  const onScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    pinnedRef.current = atBottom;
    setPinned((prev) => (prev === atBottom ? prev : atBottom));
    if (typeof requestAnimationFrame === 'function') {
      if (scrollRafRef.current === null) {
        scrollRafRef.current = requestAnimationFrame(() => {
          scrollRafRef.current = null;
          stickyLayoutPassesRef.current = 0;
          syncScrollOverlay();
        });
      }
    } else {
      stickyLayoutPassesRef.current = 0;
      syncScrollOverlay();
    }
  };

  const panelStyle = useMemo<CSSProperties>(
    () => ({ '--prompt-dock-height': `${scrollOverlay.panelHeight}px` }) as CSSProperties,
    [scrollOverlay.panelHeight],
  );

  return (
    <div
      className="transcript"
      ref={scrollRef}
      onScroll={onScroll}
      onPointerDown={highlightedTurnKey ? clearHighlight : undefined}
      onWheel={highlightedTurnKey ? clearHighlight : undefined}
      onTouchStart={highlightedTurnKey ? clearHighlight : undefined}
      onKeyDown={highlightedTurnKey ? clearHighlight : undefined}
      role="log"
      aria-label="Conversation transcript"
    >
      <div
        className={`transcript-glass-panel${scrollOverlay.panelHeight > 0 ? ' visible' : ''}`}
        style={panelStyle}
        aria-hidden="true"
      />
      {past.length === 0 && state.items.length === 0 && (
        <div className="empty">
          <p className="empty-prompt-hint">Send a prompt to start the conversation.</p>
          {starterPrompts && starterPrompts.length > 0 && onSelectPrompt && (
            <div className="starter-prompts" aria-label="Starter prompts">
              {starterPrompts.map((starter, i) => (
                <button
                  key={`${i}:${starter.label}`}
                  type="button"
                  className="starter-prompt-chip"
                  title={starter.prompt === starter.label ? undefined : starter.prompt}
                  onClick={() => onSelectPrompt(starter.prompt)}
                >
                  {starter.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {historyTurns.map((turn, i) => {
        const turnIdx = i;
        const turnKey = `h_${turn.key}`;
        const sticky = stickyTurnIndices.has(turnIdx);
        return (
          <TurnPanel
            key={turnKey}
            turnKey={turnKey}
            turnIdx={turnIdx}
            turn={turn}
            sticky={sticky}
            docked={scrollOverlay.docked.has(turnIdx)}
            top={sticky ? activeStickyTops.get(turnIdx) : undefined}
            setHeaderRef={getHeaderRef(turnKey)}
            setBodyRef={getBodyRef(turnKey)}
            jumpHighlighted={highlightedTurnKey === turnKey}
            onJumpToReply={jumpToTurnReply}
            onHeightChange={recompute}
            onSelectPrompt={onSelectPrompt}
            onUndoTurn={onUndoTurn}
            undoingTurnId={undoingTurnId}
            onOpenChangedFileCompare={onOpenChangedFileCompare}
            vaultRootPath={vaultRootPath}
            sessionCwd={sessionCwd}
            transcriptCwd={state.cwd ?? undefined}
            onOpenChangedFileNote={onOpenChangedFileNote}
            onOpenChangedFileDiff={onOpenChangedFileDiff}
            pinnedNoteKey={pinnedNoteKey}
            onPinNotes={onPinNotes}
            resolvedTurnAnchor={resolvedTurnAnchors?.[turnIdx] ?? null}
            annotatedByItemKey={annotatedByItemKey}
            onAnnotateReply={onAnnotateReply}
            onClickAnnotatedReply={onClickAnnotatedReply}
            busy={effectiveBusy}
            isLatestTurn={liveTurns.length === 0 && i === historyTurns.length - 1}
          />
        );
      })}
      {past.length > 0 && (
        <div className="history-divider">
          <span>Resumed here</span>
        </div>
      )}

      {liveTurns.map((turn, i) => {
        const turnIdx = historyTurns.length + i;
        const turnKey = turn.key;
        const sticky = stickyTurnIndices.has(turnIdx);
        return (
          <TurnPanel
            key={turnKey}
            turnKey={turnKey}
            turnIdx={turnIdx}
            turn={turn}
            sticky={sticky}
            docked={scrollOverlay.docked.has(turnIdx)}
            top={sticky ? activeStickyTops.get(turnIdx) : undefined}
            setHeaderRef={getHeaderRef(turnKey)}
            setBodyRef={getBodyRef(turnKey)}
            jumpHighlighted={highlightedTurnKey === turnKey}
            onJumpToReply={jumpToTurnReply}
            onHeightChange={recompute}
            onSelectPrompt={onSelectPrompt}
            onUndoTurn={onUndoTurn}
            undoingTurnId={undoingTurnId}
            onOpenChangedFileCompare={onOpenChangedFileCompare}
            vaultRootPath={vaultRootPath}
            sessionCwd={sessionCwd}
            transcriptCwd={state.cwd ?? undefined}
            onOpenChangedFileNote={onOpenChangedFileNote}
            onOpenChangedFileDiff={onOpenChangedFileDiff}
            pinnedNoteKey={pinnedNoteKey}
            onPinNotes={onPinNotes}
            resolvedTurnAnchor={resolvedTurnAnchors?.[turnIdx] ?? null}
            annotatedByItemKey={annotatedByItemKey}
            onAnnotateReply={onAnnotateReply}
            onClickAnnotatedReply={onClickAnnotatedReply}
            busy={effectiveBusy}
            isLatestTurn={i === liveTurns.length - 1}
          />
        );
      })}
      {state.busy && <Working />}
      <div className="transcript-floating-actions">
        {allTurns.length > 0 && (
          <button
            type="button"
            className="export-transcript-btn"
            onClick={() => {
              const md = transcriptToMarkdown(historyTurns, liveTurns);
              void copyText(md).then((ok) => {
                if (ok) {
                  setCopiedExport(true);
                  setTimeout(() => setCopiedExport(false), 2000);
                }
              });
            }}
            title="Copy conversation transcript as Markdown"
            aria-label="Copy conversation transcript as Markdown"
          >
            <Icon name={copiedExport ? 'check' : 'copy'} size={13} />
            <span>{copiedExport ? 'Copied' : 'Export'}</span>
          </button>
        )}
        {!pinned && (
          <button
            type="button"
            className="jump-latest"
            onClick={() => {
              pinnedRef.current = true;
              setPinned(true);
              const el = scrollRef.current;
              if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
            }}
          >
            ↓ Latest
          </button>
        )}
      </div>
    </div>
  );
}

function setsEqual(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) {
    if (!b.has(v)) return false;
  }
  return true;
}

function arraysEqual(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function tailSlice<T>(items: readonly T[], count: number): T[] {
  if (count <= 0) return [];
  return items.slice(-count);
}

export interface StickyViewportMetrics {
  /** Effective visible window height (min of `innerHeight` and unzoomed `visualViewport.height`), or `null` when unavailable (e.g. SSR). */
  viewportHeight: number | null;
  /** Visible viewport width (`innerWidth` / `visualViewport.width`), or `null` when unavailable. */
  viewportWidth: number | null;
  /** Rendered height of `.transcript`, or `null` when unavailable / hidden. */
  containerHeight: number | null;
  /** True when running in the phone/mobile UI (not desktop/iPad). Always `false` in SSR when `matchMedia` is absent. */
  isPhone: boolean;
  /** Maximum pinned prompt count ceiling (defaults to `STICKY_WINDOW = 3`). */
  maxWindow?: number;
}

function readIsPhoneViewport(): boolean {
  const override = getLayoutModePref();
  if (override === 'mobile') return true;
  if (override === 'desktop') return false;
  // Treat SSR / non-browser test environments without `matchMedia` as non-phone
  // so initial server markup and unit tests without DOM media mocks keep
  // standard desktop pinning until client layout measures the viewport.
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return !resolveIsDesktop(override, window.matchMedia(DESKTOP_QUERY).matches);
}

export function readStickyViewportMetrics(
  containerHeight: number | null,
  isPhone: boolean,
): StickyViewportMetrics {
  if (typeof window === 'undefined') {
    return {
      viewportHeight: null,
      viewportWidth: null,
      containerHeight,
      isPhone,
    };
  }
  const innerHeight =
    typeof window.innerHeight === 'number' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
      ? window.innerHeight
      : null;
  const innerWidth =
    typeof window.innerWidth === 'number' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
      ? window.innerWidth
      : null;
  const vv = window.visualViewport;
  // Ignore pinch-zoomed viewports where visualViewport shrinks due to zoom
  // rather than an on-screen keyboard (matches `computeVisualViewportBox`).
  const unzoomedVv =
    vv && (typeof vv.scale !== 'number' || Math.abs(vv.scale - 1) <= 0.05) ? vv : null;
  const vvHeight =
    unzoomedVv && Number.isFinite(unzoomedVv.height) && unzoomedVv.height > 0
      ? unzoomedVv.height
      : null;
  const vvWidth =
    unzoomedVv && Number.isFinite(unzoomedVv.width) && unzoomedVv.width > 0
      ? unzoomedVv.width
      : null;

  const viewportHeight =
    vvHeight !== null && innerHeight !== null
      ? Math.min(vvHeight, innerHeight)
      : (vvHeight ?? innerHeight);
  const viewportWidth = innerWidth ?? vvWidth;

  return {
    viewportHeight,
    viewportWidth,
    containerHeight,
    isPhone,
  };
}

/**
 * Compute how many prompt headers may pin at the top of `.transcript` given
 * the current window/container height and phone/desktop layout:
 * - Phone UI in landscape, short viewports (< 520px, including phone soft
 *   keyboard up), or short transcript panes (< 340px): `0` (no pinning).
 * - Phone UI in portrait: scales to `1` on compact phones (< 680px) or at most
 *   `2` on taller phones so docked pills never overwhelm the chat area.
 * - Desktop / iPad: scales from `1` to `3` with available transcript height,
 *   keeping the full `3` pills on normal desktop/iPad windows.
 */
export function computeEffectiveStickyWindow({
  viewportHeight,
  viewportWidth,
  containerHeight,
  isPhone,
  maxWindow = STICKY_WINDOW,
}: StickyViewportMetrics): number {
  if (maxWindow <= 0) return 0;

  const hasViewportHeight =
    viewportHeight !== null && Number.isFinite(viewportHeight) && viewportHeight > 0;
  const hasViewportWidth =
    viewportWidth !== null && Number.isFinite(viewportWidth) && viewportWidth > 0;
  const hasContainerHeight =
    containerHeight !== null && Number.isFinite(containerHeight) && containerHeight > 0;

  const isLandscape = hasViewportHeight && hasViewportWidth && viewportWidth > viewportHeight;
  // Every phone in landscape has height well under 600px (~320–440px), while
  // guarding `< 600` avoids disabling pinning on landscape iPad Mini in Safari
  // (~650px) or a wide desktop monitor previewing mobile layout mode.
  if (isPhone && isLandscape && viewportHeight < 600) return 0;

  if (hasViewportHeight && viewportHeight < MIN_VIEWPORT_HEIGHT_FOR_STICKY) return 0;
  if (hasContainerHeight && containerHeight < MIN_TRANSCRIPT_HEIGHT_FOR_STICKY) return 0;

  let limit = maxWindow;

  if (isPhone) {
    limit = Math.min(limit, hasViewportHeight && viewportHeight < 680 ? 1 : 2);
  }

  // Keep docked glass height (~60px for 1 pill, ~108px for 2, ~156px for 3)
  // comfortably under ~30% of the visible transcript pane.
  if (hasContainerHeight) {
    if (containerHeight < 450) {
      limit = Math.min(limit, 1);
    } else if (containerHeight < 560) {
      limit = Math.min(limit, 2);
    }
  } else if (hasViewportHeight) {
    if (viewportHeight < 640) {
      limit = Math.min(limit, 1);
    } else if (viewportHeight < 740) {
      limit = Math.min(limit, 2);
    }
  }

  return Math.max(0, limit);
}

/**
 * Compute the `scrollTop` that aligns `targetTurnIdx`'s `.turn-body` directly
 * below the docked prompt stack that will settle at `targetTurnIdx` (up to
 * `stickyWindow` prompt headers ending at `targetTurnIdx`, rather than
 * whichever turns happen to be docked at the current scroll offset).
 */
export function computeJumpToReplyScrollTop(
  targetTurnIdx: number,
  bodyTopInScroll: number,
  promptTurnIndices: readonly number[],
  heights: readonly number[],
  stickyWindow = STICKY_WINDOW,
  stickyGap = STICKY_GAP,
  topInset = TOP_INSET,
  panelBottomPad = PANEL_BOTTOM_PAD,
): number {
  const pos = promptTurnIndices.indexOf(targetTurnIdx);
  if (pos === -1 || stickyWindow <= 0) {
    return Math.max(0, Math.round(bodyTopInScroll - topInset));
  }
  const stackIndices = promptTurnIndices.slice(Math.max(0, pos - stickyWindow + 1), pos + 1);
  let stackHeight = 0;
  for (const idx of stackIndices) {
    const h = heights[idx] ?? 0;
    if (h > 0) {
      if (stackHeight > 0) stackHeight += stickyGap;
      stackHeight += h;
    }
  }
  const dockOffset = stackHeight > 0 ? topInset + stackHeight + panelBottomPad : topInset;
  const raw = bodyTopInScroll - dockOffset;
  // Snap tiny residual offsets (e.g. Turn 0's 2px margin difference) to 0 so
  // jumping to the first turn cleanly dissolves the top glass dock.
  return raw <= 4 ? 0 : Math.round(raw);
}

/**
 * Choose up to `stickyWindow` most-recent prompt turns whose headers have
 * reached or scrolled past the top stacking zone.
 *
 * Uses the cumulative height of only the active sliding window (`stickyWindow`
 * pills), never the cumulative height of all historical turns — on long
 * conversations the latter grows past the viewport height and falsely treats
 * turns near the bottom as "passed", evicting the turns actually docked at top.
 */
export function computeStickyTurnIndices(
  promptTurnIndices: readonly number[],
  relTops: ReadonlyMap<number, number>,
  heights: readonly number[],
  stickyWindow = STICKY_WINDOW,
  stickyGap = STICKY_GAP,
  topInset = TOP_INSET,
): Set<number> {
  if (stickyWindow <= 0 || promptTurnIndices.length === 0) return new Set();
  if (relTops.size === 0) {
    return new Set(tailSlice(promptTurnIndices, stickyWindow));
  }

  const passed: number[] = [];
  for (const turnIdx of promptTurnIndices) {
    const relTop = relTops.get(turnIdx);
    if (relTop === undefined) continue;
    const windowAbove = tailSlice(passed, stickyWindow);
    let stackOffset = 0;
    for (const prevIdx of windowAbove) {
      const h = heights[prevIdx] ?? 0;
      if (h > 0) stackOffset += h + stickyGap;
    }
    if (relTop <= stackOffset + topInset + 2) {
      passed.push(turnIdx);
    }
  }

  // Only return the passed turns (up to stickyWindow). Returning the trailing
  // turns when `passed` is empty (e.g. at scrollTop <= 0 or during iOS top
  // rubber-band bounce) would needlessly flip the bottom turns to `.pinned`.
  return new Set(tailSlice(passed, stickyWindow));
}

/**
 * Cumulative `top` offset for each currently-pinned header, so header N
 * stacks directly below header N-1 rather than both sticking to `top: 0`
 * and overlapping.
 */
export function computeActiveStickyTops(
  promptTurnIndices: readonly number[],
  stickyTurnIndices: ReadonlySet<number>,
  heights: readonly number[],
  stickyGap = STICKY_GAP,
): Map<number, number> {
  const map = new Map<number, number>();
  let sum = 0;
  for (const turnIdx of promptTurnIndices) {
    if (stickyTurnIndices.has(turnIdx)) {
      map.set(turnIdx, sum);
      const h = heights[turnIdx] ?? 0;
      if (h > 0) sum += h + stickyGap;
    }
  }
  return map;
}

/**
 * Measure each turn header's rendered height keyed by stable turn key so
 * pinned headers stack cleanly without overlapping.
 *
 * Per-key ref callbacks are cached so React never detaches and nulls out
 * sibling header refs during unrelated re-renders — previously an inline
 * `(el) => { refs.current[i] = el }` per render caused React's mutation phase
 * to wipe every header ref to `null`, so an earlier TurnPanel's `useLayoutEffect`
 * (`onHeightChange` after `isOverflowing` flipped) called `recompute()` before
 * later siblings re-attached, locking their heights to 0 and collapsing all
 * three sticky pills onto the same `top`.
 */
export function useStackedOffsets(
  keys: readonly string[],
  containerRef?: React.RefObject<HTMLElement | null>,
): {
  heights: number[];
  getHeaderRef: (turnKey: string) => (el: HTMLElement | null) => void;
  headerElementsRef: React.MutableRefObject<Map<string, HTMLElement>>;
  recompute: () => void;
} {
  const elementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const callbacksRef = useRef<Map<string, (el: HTMLElement | null) => void>>(new Map());
  const keysRef = useRef<readonly string[]>(keys);
  keysRef.current = keys;

  const [heights, setHeights] = useState<number[]>([]);
  const heightsRef = useRef<number[]>(heights);
  heightsRef.current = heights;

  // Stable across renders (reads keysRef and elementsRef fresh each call) so
  // passing it as a prop never trips a consumer's own effect dependency array —
  // a fresh closure here every render turned TurnPanel's onHeightChange
  // effect into an infinite recompute -> setState -> re-render loop.
  const recompute = useCallback((): void => {
    const container = containerRef?.current;
    if (container) {
      const rect = container.getBoundingClientRect();
      // Skip measuring while hidden (e.g. `display: none` in an inactive
      // DesktopShell tab) so existing measurements are not wiped to 0;
      // ResizeObserver re-measures as soon as the container becomes visible.
      if (rect.width === 0 && rect.height === 0) return;
    }
    const nextHeights = keysRef.current.map(
      (key) => elementsRef.current.get(key)?.getBoundingClientRect().height ?? 0,
    );
    if (arraysEqual(heightsRef.current, nextHeights)) return;
    heightsRef.current = nextHeights;
    setHeights((prev) => (arraysEqual(prev, nextHeights) ? prev : nextHeights));
  }, [containerRef]);

  const keySignature = keys.join('|');
  useLayoutEffect(() => {
    const liveKeys = new Set(keysRef.current);
    for (const key of callbacksRef.current.keys()) {
      if (!liveKeys.has(key)) callbacksRef.current.delete(key);
    }
    recompute();
  }, [keySignature, recompute]);

  useEffect(() => {
    window.addEventListener('resize', recompute);
    let observer: ResizeObserver | null = null;
    const container = containerRef?.current;
    if (container && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => recompute());
      observer.observe(container);
    }
    return () => {
      window.removeEventListener('resize', recompute);
      observer?.disconnect();
    };
  }, [containerRef, recompute]);

  const getHeaderRef = useCallback((turnKey: string) => {
    let cb = callbacksRef.current.get(turnKey);
    if (!cb) {
      cb = (el: HTMLElement | null) => {
        if (el) {
          elementsRef.current.set(turnKey, el);
        } else {
          elementsRef.current.delete(turnKey);
        }
      };
      callbacksRef.current.set(turnKey, cb);
    }
    return cb;
  }, []);

  return { heights, getHeaderRef, headerElementsRef: elementsRef, recompute };
}

export function promptHasHiddenContent(
  prompt: NonNullable<TurnNode['prompt']>,
  headline: PromptHeadlineParts | null,
): boolean {
  const promptText = prompt.text ?? '';
  const fullPromptText = prompt.rawText ?? promptText;
  if (prompt.noteContext) return true;
  if (fullPromptText.includes('\n')) return true;
  if (!promptText || !headline) return false;
  const collapsed = headline.change
    ? `${headline.lead}${HEADLINE_SEPARATOR}${headline.change}`
    : headline.lead;
  return fullPromptText.trim() !== collapsed;
}

function isTextNodeClipped(el: HTMLElement): boolean {
  const elRect = el.getBoundingClientRect();
  if (elRect.width <= 0) return false;
  if (el.scrollWidth > el.clientWidth + 1) return true;
  if (
    el.childNodes.length === 1 &&
    el.firstChild?.nodeType === 3 &&
    typeof document.createRange === 'function'
  ) {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getBoundingClientRect().width > elRect.width + 0.5;
  }
  for (let i = 0; i < el.children.length; i++) {
    const child = el.children[i] as HTMLElement;
    if (isTextNodeClipped(child)) return true;
  }
  return false;
}

const TurnPanel = memo(function TurnPanel({
  turnKey,
  turnIdx,
  turn,
  sticky,
  docked,
  top,
  setHeaderRef,
  setBodyRef,
  jumpHighlighted = false,
  onJumpToReply,
  onHeightChange,
  onSelectPrompt,
  onUndoTurn,
  undoingTurnId,
  onOpenChangedFileCompare,
  vaultRootPath,
  sessionCwd,
  transcriptCwd,
  onOpenChangedFileNote,
  onOpenChangedFileDiff,
  pinnedNoteKey,
  onPinNotes,
  resolvedTurnAnchor,
  annotatedByItemKey,
  onAnnotateReply,
  onClickAnnotatedReply,
  busy,
  isLatestTurn,
}: {
  turnKey: string;
  turnIdx: number;
  turn: TurnNode;
  sticky: boolean;
  docked: boolean;
  top: number | undefined;
  setHeaderRef: ((el: HTMLElement | null) => void) | undefined;
  setBodyRef: ((el: HTMLElement | null) => void) | undefined;
  jumpHighlighted?: boolean;
  onJumpToReply?: (turnIdx: number) => void;
  onHeightChange?: () => void;
  onSelectPrompt?: (prompt: string) => void;
  onUndoTurn?: (turnId: string) => void;
  undoingTurnId?: string | null;
  onOpenChangedFileCompare?: (file: { workspaceId?: string; relPath: string; versionId?: string }) => void;
  vaultRootPath?: string;
  sessionCwd?: string;
  transcriptCwd?: string;
  onOpenChangedFileNote?: (relPath: string) => void;
  onOpenChangedFileDiff?: (target: ChangedFileDiffTarget) => void;
  pinnedNoteKey?: string | null;
  onPinNotes?: (payload: { key: string; markdown: string }) => void;
  resolvedTurnAnchor?: ResolvedTurnSelectionAnchor | null;
  annotatedByItemKey?: Readonly<Record<string, { annotation: NoteAnnotation; anchor: NoteSelectionAnchor }>>;
  onAnnotateReply?: (payload: {
    itemKey: string;
    text: string;
    resolved: ResolvedTurnSelectionAnchor;
    anchorRect: AnchoredRect;
  }) => void;
  onClickAnnotatedReply?: (entry: { annotation: NoteAnnotation; anchor: NoteSelectionAnchor }) => void;
  busy?: boolean;
  isLatestTurn?: boolean;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const [isOverflowing, setIsOverflowing] = useState(false);
  const promptTextRef = useRef<HTMLDivElement | null>(null);
  const promptText = turn.prompt?.text ?? '';
  const fullPromptText = turn.prompt?.rawText ?? promptText;
  const headline = useMemo(() => (promptText ? promptHeadlineParts(promptText) : null), [promptText]);
  const hasHiddenContent = turn.prompt ? promptHasHiddenContent(turn.prompt, headline) : false;
  const canExpand = hasHiddenContent || expanded || isOverflowing;
  const derivedCodingFiles = useMemo(
    () =>
      vaultRootPath
        ? extractCodingTurnChangedFiles(turn.leaves, vaultRootPath, {
            sessionCwd,
            extraRootPaths: transcriptCwd ? [transcriptCwd] : undefined,
          })
        : [],
    [turn.leaves, vaultRootPath, sessionCwd, transcriptCwd],
  );
  const hasTurnFooter = useMemo(() => turn.leaves.some((leaf) => leaf.type === 'turn'), [turn.leaves]);

  const toggleExpand = (): void => {
    setExpanded((v) => !v);
  };

  const hasPrompt = Boolean(turn.prompt);

  const measureOverflow = useCallback((): void => {
    const el = promptTextRef.current;
    if (!el || !hasPrompt || expanded || hasHiddenContent) {
      if (hasHiddenContent) setIsOverflowing(false);
      return;
    }
    const next = isTextNodeClipped(el);
    setIsOverflowing((prev) => (prev === next ? prev : next));
  }, [hasPrompt, expanded, hasHiddenContent]);

  useLayoutEffect(() => {
    measureOverflow();
  }, [measureOverflow, promptText, fullPromptText]);

  useEffect(() => {
    const el = promptTextRef.current;
    if (!el || !hasPrompt || expanded || hasHiddenContent) return;
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measureOverflow);
      return () => window.removeEventListener('resize', measureOverflow);
    }
    const observer = new ResizeObserver(() => measureOverflow());
    observer.observe(el);
    return () => observer.disconnect();
  }, [measureOverflow, hasPrompt, expanded, hasHiddenContent]);

  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    onHeightChange?.();
  }, [expanded, canExpand, onHeightChange]);

  const canJumpToReply = Boolean(sticky && docked && onJumpToReply);
  const promptJumpLabel = useMemo(() => {
    if (!canJumpToReply) return undefined;
    const summary = (headline?.lead ?? promptText).trim();
    return summary ? `Jump to top of reply: ${summary.slice(0, 80)}` : 'Jump to top of reply';
  }, [canJumpToReply, headline, promptText]);

  const handleHeaderClick = (e: MouseEvent<HTMLElement>): void => {
    if (!canJumpToReply) return;
    const rawTarget = e.target as Node | null;
    const targetEl =
      rawTarget && typeof (rawTarget as Element).closest === 'function'
        ? (rawTarget as Element)
        : (rawTarget?.parentElement ?? null);
    if (targetEl?.closest('button, a, input, textarea, select')) {
      return;
    }
    const selection = typeof window !== 'undefined' ? window.getSelection?.() : null;
    if (
      selection &&
      selection.toString().length > 0 &&
      selection.anchorNode &&
      e.currentTarget.contains(selection.anchorNode)
    ) {
      return;
    }
    onJumpToReply?.(turnIdx);
  };

  const handlePromptKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!canJumpToReply) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onJumpToReply?.(turnIdx);
    }
  };

  return (
    <>
      {turn.prompt && (
        <header
          ref={setHeaderRef}
          className={`turn-header${sticky ? ' pinned' : ''}${sticky && docked ? ' docked' : ''}${expanded ? ' expanded' : ''}${jumpHighlighted ? ' jump-highlight' : ''}`}
          data-turn-key={turnKey}
          data-turn-index={String(turnIdx)}
          data-jump-highlighted={jumpHighlighted ? 'true' : undefined}
          style={sticky ? { top: (top ?? 0) + TOP_INSET } : undefined}
          onClick={canJumpToReply ? handleHeaderClick : undefined}
          title={canJumpToReply ? 'Jump to top of reply' : undefined}
        >
          <div
            ref={promptTextRef}
            className={`prompt-text${expanded ? ' expanded' : ''}${!expanded && headline?.change ? ' has-change' : ''}`}
            role={canJumpToReply ? 'button' : undefined}
            tabIndex={canJumpToReply ? 0 : undefined}
            aria-label={promptJumpLabel}
            onKeyDown={canJumpToReply ? handlePromptKeyDown : undefined}
          >
            {turn.prompt.text
              ? expanded
                ? fullPromptText
                : headline?.change
                  ? (
                    // Two spans so the summary is what ellipsizes on a narrow
                    // screen and "— Ada approved" stays readable (PA-114).
                    <>
                      <span className="prompt-lead">{headline.lead}</span>
                      <span className="prompt-change">{HEADLINE_SEPARATOR}{headline.change}</span>
                    </>
                  )
                  : (headline?.lead ?? '')
              : turn.prompt.image
                ? 'Sent an image'
                : turn.prompt.files?.length
                  ? turn.prompt.files.length === 1
                    ? `Sent ${turn.prompt.files[0]!.name}`
                    : `Sent ${turn.prompt.files.length} files`
                  : turn.prompt.noteContext?.notePath
                    ? `About ${turn.prompt.noteContext.notePath}`
                    : ''}
          </div>
          {fullPromptText && <CopyButton text={fullPromptText} label="Copy prompt" />}
          {canExpand && (
            <button
              type="button"
              className="prompt-expand-btn"
              onClick={toggleExpand}
              aria-expanded={expanded}
              aria-label={expanded ? 'Collapse prompt' : 'Expand prompt'}
              title={expanded ? 'Collapse prompt' : 'Expand prompt'}
            >
              <span className="chev" aria-hidden="true">
                {expanded ? '▾' : '▸'}
              </span>
            </button>
          )}
        </header>
      )}
      {turn.prompt?.image && (
        <div className="prompt-image-row">
          <img
            className="prompt-image"
            src={`data:${turn.prompt.image.mediaType};base64,${turn.prompt.image.data}`}
            alt="Attached screenshot"
          />
        </div>
      )}
      {turn.prompt?.files && turn.prompt.files.length > 0 && <SentFileChips files={turn.prompt.files} />}
      {turn.prompt?.noteContext && (
        <SentNoteContextChips context={turn.prompt.noteContext} onOpenNote={onOpenChangedFileNote} />
      )}
      <div
        ref={setBodyRef}
        className={`turn-body${jumpHighlighted ? ' jump-highlight' : ''}`}
        data-turn-key={turnKey}
        data-turn-index={String(turnIdx)}
        data-jump-highlighted={jumpHighlighted ? 'true' : undefined}
      >
        {turn.leaves.map((leaf) => (
          <Item
            key={leaf.key}
            item={leaf}
            onSelectPrompt={onSelectPrompt}
            onUndoTurn={onUndoTurn}
            undoingTurnId={undoingTurnId}
            onOpenChangedFileCompare={onOpenChangedFileCompare}
            derivedCodingFiles={derivedCodingFiles}
            onOpenChangedFileNote={onOpenChangedFileNote}
            onOpenChangedFileDiff={onOpenChangedFileDiff}
            pinnedNoteKey={pinnedNoteKey}
            onPinNotes={onPinNotes}
            resolvedTurnAnchor={resolvedTurnAnchor}
            annotatedEntry={annotatedByItemKey?.[leaf.key] ?? null}
            onAnnotateReply={onAnnotateReply}
            onClickAnnotatedReply={onClickAnnotatedReply}
            busy={busy}
            isLatestTurn={isLatestTurn}
          />
        ))}
        {/* Replayed disk transcripts omit TurnCompleteEvent; still surface
            derived changed-files chips for vault coding-agent turns. */}
        {!hasTurnFooter && derivedCodingFiles.length > 0 && (
          <ChangedFilesBox
            derivedCodingFiles={derivedCodingFiles}
            onOpenChangedFileNote={onOpenChangedFileNote}
            onOpenChangedFileDiff={onOpenChangedFileDiff}
          />
        )}
      </div>
    </>
  );
});

function Item({
  item,
  onSelectPrompt,
  onUndoTurn,
  undoingTurnId,
  onOpenChangedFileCompare,
  derivedCodingFiles,
  onOpenChangedFileNote,
  onOpenChangedFileDiff,
  pinnedNoteKey,
  onPinNotes,
  resolvedTurnAnchor,
  annotatedEntry,
  onAnnotateReply,
  onClickAnnotatedReply,
  busy,
  isLatestTurn,
}: {
  item: TranscriptItem;
  onSelectPrompt?: (prompt: string) => void;
  onUndoTurn?: (turnId: string) => void;
  undoingTurnId?: string | null;
  onOpenChangedFileCompare?: (file: { workspaceId?: string; relPath: string; versionId?: string }) => void;
  derivedCodingFiles?: readonly DerivedTurnChangedFile[];
  onOpenChangedFileNote?: (relPath: string) => void;
  onOpenChangedFileDiff?: (target: ChangedFileDiffTarget) => void;
  pinnedNoteKey?: string | null;
  onPinNotes?: (payload: { key: string; markdown: string }) => void;
  resolvedTurnAnchor?: ResolvedTurnSelectionAnchor | null;
  annotatedEntry?: { annotation: NoteAnnotation; anchor: NoteSelectionAnchor } | null;
  onAnnotateReply?: (payload: {
    itemKey: string;
    text: string;
    resolved: ResolvedTurnSelectionAnchor;
    anchorRect: AnchoredRect;
  }) => void;
  onClickAnnotatedReply?: (entry: { annotation: NoteAnnotation; anchor: NoteSelectionAnchor }) => void;
  busy?: boolean;
  isLatestTurn?: boolean;
}): JSX.Element | null {
  switch (item.type) {
    case 'text':
      // A user-role text item is always a turn's `prompt` — groupIntoTurns
      // pulls it out of the leaves list, so it renders via TurnPanel's
      // header, never through here.
      return (
        <AssistantText
          item={item}
          pinnedNoteKey={pinnedNoteKey}
          onPinNotes={onPinNotes}
          resolvedTurnAnchor={resolvedTurnAnchor}
          annotatedEntry={annotatedEntry}
          onAnnotateReply={onAnnotateReply}
          onClickAnnotatedReply={onClickAnnotatedReply}
        />
      );
    case 'thinking':
      return <Thinking text={item.text} streaming={item.streaming} />;
    case 'tool':
      return <ToolCard item={item} />;
    case 'notice':
      return <div className={`notice inline ${item.level}`}>{item.text}</div>;
    case 'command_output':
      return <div className="command-output">{item.text}</div>;
    case 'compaction':
      return <CompactionDivider item={item} />;
    case 'page_delta':
      return <PageDeltaCard item={item} />;
    case 'turn':
      return (
        <TurnFooter
          item={item}
          onSelectPrompt={onSelectPrompt}
          onUndoTurn={onUndoTurn}
          undoingTurnId={undoingTurnId}
          onOpenChangedFileCompare={onOpenChangedFileCompare}
          derivedCodingFiles={derivedCodingFiles}
          onOpenChangedFileNote={onOpenChangedFileNote}
          onOpenChangedFileDiff={onOpenChangedFileDiff}
          busy={busy}
          isLatestTurn={isLatestTurn}
        />
      );
    default:
      return null;
  }
}

/**
 * PA-121: where a Pocket Agent chat was compacted. Collapsed by default — the
 * summary is for the model, and a human who wants it can open it — and
 * plain text rather than markdown, because it is exactly the string the
 * model is sent.
 */
function CompactionDivider({ item }: { item: TranscriptItem & { type: 'compaction' } }): JSX.Element {
  const why =
    item.reason === 'manual' ? 'on request' : item.reason === 'overflow' ? 'after the model ran out of room' : 'to fit the context window';
  return (
    <details className="compaction-divider">
      <summary>
        Earlier conversation summarized {why} (about {item.tokensBefore.toLocaleString()} →{' '}
        {item.tokensAfter.toLocaleString()} tokens)
      </summary>
      <div className="compaction-summary">{item.summary}</div>
    </details>
  );
}

/**
 * PA-215: collapsible "Page changed" card for `page_delta` events. Collapsed by
 * default so answers dominate the narrow side panel, and rendered strictly as
 * plain text (never markdown/HTML) because page content is untrusted.
 */
function PageDeltaCard({ item }: { item: TranscriptItem & { type: 'page_delta' } }): JSX.Element {
  const sourceLabel =
    item.source === 'tab-audio'
      ? item.speaker === 'user'
        ? 'Tab audio · You'
        : 'Tab audio · Other'
      : item.source === 'mic'
        ? item.speaker === 'other'
          ? 'Mic · Other'
          : 'Mic · You'
        : 'Page changed';
  const counts: string[] = [];
  if (item.added.length > 0) counts.push(`+${item.added.length} added`);
  if (item.updated.length > 0) counts.push(`${item.updated.length} updated`);
  if (item.removedKeys.length > 0) counts.push(`-${item.removedKeys.length} removed`);
  if (counts.length === 0 && item.text) counts.push('transcript');

  let hostLabel = '';
  try {
    hostLabel = new URL(item.url).hostname;
  } catch {
    hostLabel = item.url.slice(0, 40);
  }
  const cleanTitle = (item.title ?? '').trim().slice(0, 48);
  const tabLabel = cleanTitle ? `Tab #${item.tabId} · ${cleanTitle}` : `Tab #${item.tabId}`;

  return (
    <details
      className="page-delta-card"
      data-page-delta-source={item.source}
      data-page-delta-speaker={item.speaker ?? (item.source === 'tab-audio' ? 'other' : item.source === 'mic' ? 'user' : '')}
      data-page-delta-tab-id={String(item.tabId)}
      data-page-delta-region={item.regionLabel ?? ''}
    >
      <summary>
        <span className="page-delta-badge">{sourceLabel}</span>
        <span className="page-delta-tab">{tabLabel}</span>
        {item.regionLabel && <span className="page-delta-region">{item.regionLabel}</span>}
        {counts.length > 0 && <span className="page-delta-counts">{counts.join(', ')}</span>}
        {hostLabel && <span className="page-delta-host">{hostLabel}</span>}
      </summary>
      <div className="page-delta-body">
        {item.url && <div className="page-delta-url">{item.url}</div>}
        {item.added.map((block) => (
          <div key={`add_${block.key}`} className="page-delta-block page-delta-added">
            <span className="page-delta-key">+ [{block.tag}]</span> {block.text}
          </div>
        ))}
        {item.updated.map((block) => (
          <div key={`upd_${block.key}`} className="page-delta-block page-delta-updated">
            <span className="page-delta-key">~ [{block.tag}]</span> {block.text}
          </div>
        ))}
        {item.text && <div className="page-delta-block">{item.text}</div>}
      </div>
    </details>
  );
}

/**
 * PA-84: an assistant reply with its `<speak>` block removed.
 *
 * The spoken paraphrase is for the speaker only — the ask was that the chat
 * keeps showing the normal written reply untouched — and the tag genuinely
 * reaches this component, because it is the model's own output and lands in
 * the agent's own transcript, which this app never rewrites.
 *
 * Stripped at render rather than in the reducer on purpose: `text_delta`
 * accumulates (`prev.text + event.text`), so stripping on the way in would
 * drop a half-arrived `<spea` and then concatenate its `k>` onto
 * already-stripped text, corrupting the reply for the rest of the turn.
 * `stripSpokenSummary` is safe on a partial reply, so the raw text stays in
 * `TranscriptState` and only the view hides it. The copy action uses the same
 * text, so what you copy is what you saw.
 */
function AssistantText({
  item,
  pinnedNoteKey,
  onPinNotes,
  resolvedTurnAnchor,
  annotatedEntry,
  onAnnotateReply,
  onClickAnnotatedReply,
}: {
  item: TranscriptItem & { type: 'text' };
  pinnedNoteKey?: string | null;
  onPinNotes?: (payload: { key: string; markdown: string }) => void;
  resolvedTurnAnchor?: ResolvedTurnSelectionAnchor | null;
  annotatedEntry?: { annotation: NoteAnnotation; anchor: NoteSelectionAnchor } | null;
  onAnnotateReply?: (payload: {
    itemKey: string;
    text: string;
    resolved: ResolvedTurnSelectionAnchor;
    anchorRect: AnchoredRect;
  }) => void;
  onClickAnnotatedReply?: (entry: { annotation: NoteAnnotation; anchor: NoteSelectionAnchor }) => void;
}): JSX.Element {
  // `streaming` matters for a finished reply: a `<speak>` the model opened and
  // never closed is hidden only while it may still close, and shown after.
  const cleanedText = useMemo(() => cleanCompactionErrorMessage(item.text), [item.text]);
  const shown = useMemo(
    () => stripSpokenSummary(cleanedText, { streaming: item.streaming }),
    [cleanedText, item.streaming],
  );
  const spoken = useMemo(() => extractSpokenSummary(cleanedText), [cleanedText]);
  const [spokenOpen, setSpokenOpen] = useState(false);

  // Offered only when there is something the disclosure would actually add.
  // A model that wrapped its *whole* reply in the tag has already had that
  // content shown by `stripSpokenSummary`'s own empty-bubble guard, so a
  // toggle there would expand to a duplicate of the message above it.
  const hasSpoken = spoken !== null && spoken !== shown;
  const isPinned = pinnedNoteKey !== undefined && pinnedNoteKey !== null && pinnedNoteKey === item.key;

  return (
    <div
      className="message assistant"
      aria-live={item.streaming ? 'polite' : undefined}
      aria-atomic={item.streaming ? 'false' : undefined}
    >
      <Markdown text={shown} streaming={item.streaming} />
      {/* Nothing to copy until the block has stopped growing. */}
      {!item.streaming && (
        <div className="message-actions">
          {hasSpoken && (
            <button
              type="button"
              className={`copy-btn spoken-btn${spokenOpen ? ' open' : ''}`}
              onClick={() => setSpokenOpen((open) => !open)}
              aria-expanded={spokenOpen}
              aria-label="Spoken summary"
              title={spokenOpen ? 'Hide what was read aloud' : 'Show what was read aloud'}
            >
              <Icon name="speaker" size={15} />
            </button>
          )}
          <CopyButton text={shown} label="Copy answer" />
          {annotatedEntry && onClickAnnotatedReply ? (
            <button
              type="button"
              className="copy-btn ask-ai-annotated-btn"
              data-testid="ask-ai-annotated-btn"
              onClick={() => onClickAnnotatedReply(annotatedEntry)}
              title={`Jump to saved annotation on “${formatExcerpt(annotatedEntry.anchor.exact, 50)}”`}
            >
              <Icon name="check" size={14} />
              <span className="copy-label">✓ Annotated</span>
            </button>
          ) : (
            resolvedTurnAnchor &&
            onAnnotateReply &&
            shown.trim().length > 0 && (
              <button
                type="button"
                className="copy-btn ask-ai-annotate-btn"
                data-testid="ask-ai-annotate-btn"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  onAnnotateReply({
                    itemKey: item.key,
                    text: shown,
                    resolved: resolvedTurnAnchor,
                    anchorRect: {
                      top: rect.top,
                      left: rect.left,
                      bottom: rect.bottom,
                      width: rect.width,
                      height: rect.height,
                    },
                  });
                }}
                title={
                  resolvedTurnAnchor.isFollowUp
                    ? `Attach to “${formatExcerpt(resolvedTurnAnchor.anchor.exact, 50)}” from earlier`
                    : `Annotate “${formatExcerpt(resolvedTurnAnchor.anchor.exact, 50)}” with this reply`
                }
              >
                <Icon name="highlighter" size={14} />
                <span className="copy-label">Annotate</span>
              </button>
            )
          )}
          {onPinNotes && shown.trim().length > 0 && (
            <button
              type="button"
              className={`copy-btn pin-notes-btn${isPinned ? ' pinned' : ''}`}
              onClick={() => onPinNotes({ key: item.key, markdown: shown })}
              aria-pressed={isPinned}
              aria-label={isPinned ? 'Unpin notes' : 'Pin as notes'}
              title={
                isPinned
                  ? 'Unpin from Pinned Notes pane'
                  : 'Keep visible in Pinned Notes pane while chat continues'
              }
            >
              <Icon name="pin" size={14} />
              <span className="copy-label">{isPinned ? 'Pinned' : 'Pin notes'}</span>
            </button>
          )}
        </div>
      )}
      {/* Plain text, never markdown: this is the string handed to the
          synthesizer, so rendering it as anything else would show something
          other than what was said. */}
      {hasSpoken && spokenOpen && !item.streaming && (
        <div className="spoken-summary">
          <span className="spoken-summary-label">Spoken</span>
          {spoken}
        </div>
      )}
    </div>
  );
}

export function Markdown({ text, streaming }: { text: string; streaming: boolean }): JSX.Element {
  const resolveArtifact = useContext(ArtifactHrefContext);
  const resolveSessionImage = useContext(SessionImageHrefContext);
  const html = useMemo(
    () => renderMarkdown(text, resolveArtifact, null, resolveSessionImage),
    [text, resolveArtifact, resolveSessionImage],
  );
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    enhanceCodeBlocks(containerRef.current);
  }, [html]);

  useMermaidHydration(containerRef, [html], { enabled: !streaming });

  return (
    <div
      ref={containerRef}
      className={`answer ${streaming ? 'streaming' : ''}`}
      data-streaming={streaming ? 'true' : undefined}
      onClick={handleCodeBlockClick}
    >
      {/* Sanitized in renderMarkdown; the agent's output is untrusted content. */}
      <div dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
}

function Thinking({ text, streaming }: { text: string; streaming?: boolean }): JSX.Element {
  const [open, setOpen] = useState(false);
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  return (
    <div className={`thinking${streaming ? ' streaming' : ''}`}>
      <button type="button" className="thinking-head" onClick={() => setOpen((v) => !v)}>
        <span className="chev">{open ? '▾' : '▸'}</span> {streaming ? 'Thinking…' : 'Thought for'} {words} {words === 1 ? 'word' : 'words'}
      </button>
      {open && <div className="thinking-body">{text}</div>}
    </div>
  );
}

function Working(): JSX.Element {
  return (
    <div className="working" role="status">
      <span className="dot" />
      <span className="dot" />
      <span className="dot" />
    </div>
  );
}

function ChangedFilesBox({
  docFiles,
  derivedCodingFiles,
  turnId,
  undone,
  onUndoTurn,
  undoingTurnId,
  onOpenChangedFileCompare,
  onOpenChangedFileNote,
  onOpenChangedFileDiff,
  busy,
}: {
  docFiles?: readonly DocTurnChangedFile[];
  derivedCodingFiles?: readonly DerivedTurnChangedFile[];
  turnId?: string;
  undone?: boolean;
  onUndoTurn?: (turnId: string) => void;
  undoingTurnId?: string | null;
  onOpenChangedFileCompare?: (file: { workspaceId?: string; relPath: string; versionId?: string }) => void;
  onOpenChangedFileNote?: (relPath: string) => void;
  onOpenChangedFileDiff?: (target: ChangedFileDiffTarget) => void;
  busy?: boolean;
}): JSX.Element | null {
  const [filesOpen, setFilesOpen] = useState(true);
  const useDocFiles = Boolean(docFiles && docFiles.length > 0);
  const count = useDocFiles ? docFiles!.length : (derivedCodingFiles?.length ?? 0);
  if (count === 0) return null;

  const isUndoing = Boolean(turnId && undoingTurnId === turnId);
  const vaultDualActions = Boolean(onOpenChangedFileNote || onOpenChangedFileDiff);

  return (
    <div className="turn-changed-files-box">
      <div className="turn-changed-files-chip">
        <button
          type="button"
          className="turn-changed-files-toggle"
          onClick={() => setFilesOpen((v) => !v)}
          aria-expanded={filesOpen}
        >
          <Icon name="file" size={13} />
          <span>
            Changed {count} file{count === 1 ? '' : 's'}
          </span>
          <span className="chev">{filesOpen ? '▾' : '▸'}</span>
        </button>
        {useDocFiles && (
          undone ? (
            <span className="turn-undone-badge">Undone</span>
          ) : (
            onUndoTurn &&
            turnId && (
              <button
                type="button"
                className="turn-undo-btn"
                disabled={Boolean(busy) || isUndoing}
                onClick={() => onUndoTurn(turnId)}
                title="Restore every workspace file touched by this turn to its state before the turn"
              >
                <Icon name="rotate" size={12} />
                <span>{isUndoing ? 'Undoing…' : 'Undo this turn'}</span>
              </button>
            )
          )
        )}
      </div>
      {filesOpen && (
        <ul className="turn-changed-files-list">
          {useDocFiles
            ? docFiles!.map((f) => (
                <li key={`${f.workspaceId}:${f.relPath}:${f.versionId}`} className={vaultDualActions ? 'turn-changed-file-row' : undefined}>
                  {vaultDualActions ? (
                    <>
                      {onOpenChangedFileNote && !f.tombstone ? (
                        <button
                          type="button"
                          className="turn-changed-file-link"
                          onClick={() => onOpenChangedFileNote(f.relPath)}
                          title={`Open ${f.relPath} in note viewer`}
                        >
                          <code>{f.relPath}</code>
                          {f.summary ? <span className="turn-changed-file-summary"> — {f.summary}</span> : null}
                        </button>
                      ) : (
                        <span className="turn-changed-file-static">
                          <code>{f.relPath}</code>
                          {f.tombstone ? <span className="turn-changed-file-summary"> (deleted)</span> : null}
                          {f.summary ? <span className="turn-changed-file-summary"> — {f.summary}</span> : null}
                        </span>
                      )}
                      {onOpenChangedFileDiff && (
                        <button
                          type="button"
                          className="turn-changed-file-diff-btn"
                          onClick={() =>
                            onOpenChangedFileDiff({
                              relPath: f.relPath,
                              versionId: f.versionId,
                              summary: f.summary,
                            })
                          }
                          title={`View diff for ${f.relPath}`}
                        >
                          Diff
                        </button>
                      )}
                    </>
                  ) : onOpenChangedFileCompare ? (
                    <button
                      type="button"
                      className="turn-changed-file-link"
                      onClick={() => onOpenChangedFileCompare(f)}
                      title={`Compare changes for ${f.relPath} in workspace panel`}
                    >
                      <code>{f.relPath}</code>
                      {f.summary ? <span className="turn-changed-file-summary"> — {f.summary}</span> : null}
                    </button>
                  ) : (
                    <>
                      <code>{f.relPath}</code>
                      {f.summary ? <span className="turn-changed-file-summary"> — {f.summary}</span> : null}
                    </>
                  )}
                </li>
              ))
            : derivedCodingFiles!.map((f) => (
                <li key={`${f.inWorktree ? 'wt:' : 'main:'}${f.relPath}`} className="turn-changed-file-row">
                  {onOpenChangedFileNote && !f.inWorktree ? (
                    <button
                      type="button"
                      className="turn-changed-file-link"
                      onClick={() => onOpenChangedFileNote(f.relPath)}
                      title={`Open ${f.relPath} in note viewer`}
                    >
                      <code>{f.relPath}</code>
                      <span className="turn-changed-file-summary"> — {f.summary}</span>
                    </button>
                  ) : (
                    <span
                      className="turn-changed-file-static"
                      title={
                        f.inWorktree
                          ? `Edited inside worktree${f.worktreeBranch ? ` (${f.worktreeBranch})` : ''} — not yet in main vault checkout`
                          : undefined
                      }
                    >
                      <code>{f.relPath}</code>
                      {f.inWorktree ? (
                        <span className="turn-changed-file-summary">
                          {' '}
                          (worktree{f.worktreeBranch ? `: ${f.worktreeBranch}` : ''}) — {f.summary}
                        </span>
                      ) : (
                        <span className="turn-changed-file-summary"> — {f.summary}</span>
                      )}
                    </span>
                  )}
                  {onOpenChangedFileDiff && (!f.inWorktree || f.inlineDiffs.length > 0) && (
                    <button
                      type="button"
                      className="turn-changed-file-diff-btn"
                      onClick={() =>
                        onOpenChangedFileDiff({
                          relPath: f.relPath,
                          inlineDiffs: f.inlineDiffs,
                          hasFullWrite: f.hasFullWrite,
                          summary: f.summary,
                          ...(f.inWorktree ? { inWorktree: true } : {}),
                          ...(f.worktreeBranch ? { worktreeBranch: f.worktreeBranch } : {}),
                        })
                      }
                      title={`View diff for ${f.relPath}`}
                    >
                      Diff
                    </button>
                  )}
                </li>
              ))}
        </ul>
      )}
    </div>
  );
}

function TurnFooter({
  item,
  onSelectPrompt,
  onUndoTurn,
  undoingTurnId,
  onOpenChangedFileCompare,
  derivedCodingFiles,
  onOpenChangedFileNote,
  onOpenChangedFileDiff,
  busy,
  isLatestTurn,
}: {
  item: Extract<TranscriptItem, { type: 'turn' }>;
  onSelectPrompt?: (prompt: string) => void;
  onUndoTurn?: (turnId: string) => void;
  undoingTurnId?: string | null;
  onOpenChangedFileCompare?: (file: { workspaceId?: string; relPath: string; versionId?: string }) => void;
  derivedCodingFiles?: readonly DerivedTurnChangedFile[];
  onOpenChangedFileNote?: (relPath: string) => void;
  onOpenChangedFileDiff?: (target: ChangedFileDiffTarget) => void;
  busy?: boolean;
  isLatestTurn?: boolean;
}): JSX.Element {
  const bits: string[] = [];
  if (item.durationMs !== null) bits.push(`${(item.durationMs / 1000).toFixed(1)}s`);
  if (item.inputTokens !== null || item.outputTokens !== null) {
    // PA-122: the cached share, only when the provider reported a non-zero
    // one — "0 cached" would read as caching being broken on a provider that
    // simply does not say.
    const cached = item.cacheReadTokens ? ` (${item.cacheReadTokens} cached)` : '';
    bits.push(`${item.inputTokens ?? 0}↑${cached} ${item.outputTokens ?? 0}↓`);
  }
  // Tokens/sec only means something for actual generation time, so it needs
  // both a duration and an output-token count — either missing (a backend
  // that doesn't report usage, or an instant/errored turn) just omits this
  // bit rather than showing a fabricated or divide-by-zero rate.
  if (item.durationMs !== null && item.durationMs > 0 && item.outputTokens !== null) {
    bits.push(`${(item.outputTokens / (item.durationMs / 1000)).toFixed(1)} tok/s`);
  }
  if (item.costUsd !== null) bits.push(`$${item.costUsd.toFixed(4)}`);
  if (item.isError) bits.push('error');
  // The viewer's own local time zone, via `toLocaleTimeString`'s default
  // (no explicit `timeZone` option) — never the server's.
  if (item.completedAt !== null) bits.push(new Date(item.completedAt).toLocaleTimeString());

  // Only show follow-up chips on the latest turn so historical turns stay uncluttered
  // and chips disappear cleanly once a follow-up turn starts.
  const hasChips = Boolean(isLatestTurn && item.suggestions && item.suggestions.length > 0 && onSelectPrompt);

  return (
    <div className="turn-footer-wrap">
      <ChangedFilesBox
        docFiles={item.changedFiles}
        derivedCodingFiles={derivedCodingFiles}
        turnId={item.turnId}
        undone={item.undone}
        onUndoTurn={onUndoTurn}
        undoingTurnId={undoingTurnId}
        onOpenChangedFileCompare={onOpenChangedFileCompare}
        onOpenChangedFileNote={onOpenChangedFileNote}
        onOpenChangedFileDiff={onOpenChangedFileDiff}
        busy={busy}
      />
      {bits.length === 0 ? <div className="turn-sep" /> : <div className="turn-footer">{bits.join(' · ')}</div>}
      {hasChips && (
        <FollowUpChips
          suggestions={item.suggestions!}
          onPick={onSelectPrompt!}
          disabled={busy}
        />
      )}
    </div>
  );
}

/**
 * Formats full conversation history and live turns into GitHub-flavored Markdown
 * for export or clipboard copy.
 */
export function transcriptToMarkdown(historyTurns: TurnNode[], liveTurns: TurnNode[]): string {
  const turns = [...historyTurns, ...liveTurns];
  const parts: string[] = [];
  for (const t of turns) {
    const exportedPrompt = t.prompt?.rawText ?? t.prompt?.text;
    if (exportedPrompt) {
      parts.push(`### User\n\n${exportedPrompt}`);
    }
    const assistantParts: string[] = [];
    for (const leaf of t.leaves) {
      if (leaf.type === 'text') {
        const text = stripSpokenSummary(cleanCompactionErrorMessage(leaf.text));
        if (text) assistantParts.push(text);
      } else if (leaf.type === 'tool') {
        assistantParts.push(`> **Tool:** \`${leaf.summary}\``);
      }
    }
    if (assistantParts.length > 0) {
      parts.push(`### Assistant\n\n${assistantParts.join('\n\n')}`);
    }
  }
  return parts.join('\n\n---\n\n');
}

/** Memoized wrapper so unrelated parent re-renders don't walk all historical turns. */
export const MemoTranscript = memo(Transcript);
