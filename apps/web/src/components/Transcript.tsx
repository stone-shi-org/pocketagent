import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  cleanCompactionErrorMessage,
  extractSpokenSummary,
  stripSpokenSummary,
  type DocTurnChangedFile,
} from '@pocketagent/protocol';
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

/**
 * Only the most recent turns' prompts stay pinned at the top as their output
 * scrolls past — older ones scroll away like ordinary content instead of
 * stacking forever. By the time turn N+4 exists you're not scrolling back
 * through turn N's output looking for its prompt anyway.
 */
const STICKY_WINDOW = 3;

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

export function Transcript({
  state,
  history,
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
  busy,
}: {
  state: TranscriptState;
  /** Messages from the conversation being resumed, shown above this session. */
  history?: TranscriptItem[];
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
  /** Disables interactive turn controls (e.g. follow-up chips) while a send is in flight. */
  busy?: boolean;
}): JSX.Element {
  const effectiveBusy = Boolean(busy || state.busy);
  const endRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const [scrollTop, setScrollTop] = useState(0);
  const [copiedExport, setCopiedExport] = useState(false);

  // Follow the tail, but stop fighting the user the moment they scroll up.
  useEffect(() => {
    if (pinned) {
      endRef.current?.scrollIntoView({ block: 'end' });
      const el = scrollRef.current;
      if (el) setScrollTop(el.scrollTop);
    }
  }, [state.items.length, history?.length, pinned]);

  const onScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    setScrollTop(el.scrollTop);
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    setPinned(atBottom);
  };

  const past = history ?? [];
  const historyTurns = useMemo(() => groupIntoTurns(past), [past]);
  const liveTurns = useMemo(() => groupIntoTurns(state.items), [state.items]);

  const allTurns = useMemo(() => {
    return [
      ...historyTurns.map((t) => ({ key: `h_${t.key}`, turn: t })),
      ...liveTurns.map((t) => ({ key: t.key, turn: t })),
    ];
  }, [historyTurns, liveTurns]);

  const promptTurnIndices = useMemo(() => {
    const indices: number[] = [];
    allTurns.forEach((t, i) => {
      if (t.turn.prompt) indices.push(i);
    });
    return indices;
  }, [allTurns]);

  const allKeys = useMemo(() => allTurns.map((t) => t.key), [allTurns]);
  const { tops, heights, setHeaderRef, turnAnchorsRef, recompute } = useStackedOffsets(allKeys);

  // Determine which turns are currently sticky/pinned based on scroll position:
  // Find turns where the header has reached or scrolled past its stacked top offset.
  // The most recent `STICKY_WINDOW` turns among those that have reached the top are pinned.
  const stickyTurnIndices = useMemo(() => {
    const container = scrollRef.current;
    if (!container || promptTurnIndices.length === 0) {
      // Default: last STICKY_WINDOW prompt turns if not yet scrolled or before measurement
      return new Set(promptTurnIndices.slice(-STICKY_WINDOW));
    }
    const containerRect = container.getBoundingClientRect();
    const passed: number[] = [];
    promptTurnIndices.forEach((turnIdx) => {
      const anchorEl = turnAnchorsRef.current[turnIdx];
      if (anchorEl) {
        const anchorRect = anchorEl.getBoundingClientRect();
        // The anchor's position relative to the scroll container's top
        const relTop = anchorRect.top - containerRect.top;
        // If anchor has scrolled past or reached its stacking top offset
        if (relTop <= (tops[turnIdx] ?? 0) + TOP_INSET + 2) {
          passed.push(turnIdx);
        }
      }
    });
    // Keep at most the newest STICKY_WINDOW passed turns pinned
    const active = passed.slice(-STICKY_WINDOW);
    // If no turns have passed yet (e.g. at the very top of a short transcript),
    // default to the last STICKY_WINDOW so headers behave correctly
    if (active.length === 0) {
      return new Set(promptTurnIndices.slice(-STICKY_WINDOW));
    }
    return new Set(active);
  }, [promptTurnIndices, allTurns, tops, turnAnchorsRef, scrollTop]);

  // Compute stacking offsets for the currently active sticky turns
  const activeStickyTops = useMemo(() => {
    const map = new Map<number, number>();
    let sum = 0;
    promptTurnIndices.forEach((turnIdx) => {
      if (stickyTurnIndices.has(turnIdx)) {
        map.set(turnIdx, sum);
        const h = heights[turnIdx] ?? 0;
        if (h > 0) sum += h + STICKY_GAP;
      }
    });
    return map;
  }, [promptTurnIndices, stickyTurnIndices, heights]);

  // Measure which sticky turns are actually docked at the top of the scrollport
  // (as opposed to still floating down in normal flow) so `.transcript-glass-panel`
  // wraps only docked pills (up to STICKY_WINDOW) and disappears when none are docked.
  const [dockState, setDockState] = useState<{ docked: ReadonlySet<number>; panelHeight: number }>({
    docked: new Set(),
    panelHeight: 0,
  });

  useLayoutEffect(() => {
    const container = scrollRef.current;
    const nextDocked = new Set<number>();
    let maxBottom = 0;

    if (container && container.scrollTop > 1 && stickyTurnIndices.size > 0) {
      const containerRect = container.getBoundingClientRect();
      for (const turnIdx of promptTurnIndices) {
        if (!stickyTurnIndices.has(turnIdx)) continue;
        const el = turnAnchorsRef.current[turnIdx];
        if (!el) continue;
        const stickyTop = (activeStickyTops.get(turnIdx) ?? 0) + TOP_INSET;
        const rect = el.getBoundingClientRect();
        const relTop = rect.top - containerRect.top;
        if (relTop <= stickyTop + 2) {
          nextDocked.add(turnIdx);
          const measuredHeight = heights[turnIdx] || rect.height;
          const bottom = stickyTop + measuredHeight;
          if (bottom > maxBottom) maxBottom = bottom;
        }
      }
    }

    const nextHeight = maxBottom > 0 ? Math.round(maxBottom + PANEL_BOTTOM_PAD) : 0;
    setDockState((prev) => {
      if (
        prev.panelHeight === nextHeight &&
        prev.docked.size === nextDocked.size &&
        Array.from(prev.docked).every((idx) => nextDocked.has(idx))
      ) {
        return prev;
      }
      return { docked: nextDocked, panelHeight: nextHeight };
    });
  }, [promptTurnIndices, stickyTurnIndices, activeStickyTops, heights, turnAnchorsRef, scrollTop]);

  const panelStyle = useMemo<CSSProperties>(
    () => ({ '--prompt-dock-height': `${dockState.panelHeight}px` }) as CSSProperties,
    [dockState.panelHeight],
  );

  return (
    <div
      className="transcript"
      ref={scrollRef}
      onScroll={onScroll}
      role="log"
      aria-label="Conversation transcript"
    >
      <div
        className={`transcript-glass-panel${dockState.panelHeight > 0 ? ' visible' : ''}`}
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
        const sticky = stickyTurnIndices.has(turnIdx);
        return (
          <TurnPanel
            key={`h_${turn.key}`}
            turn={turn}
            sticky={sticky}
            docked={dockState.docked.has(turnIdx)}
            top={sticky ? activeStickyTops.get(turnIdx) : undefined}
            setHeaderRef={setHeaderRef(turnIdx)}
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
        const sticky = stickyTurnIndices.has(turnIdx);
        return (
          <TurnPanel
            key={turn.key}
            turn={turn}
            sticky={sticky}
            docked={dockState.docked.has(turnIdx)}
            top={sticky ? activeStickyTops.get(turnIdx) : undefined}
            setHeaderRef={setHeaderRef(turnIdx)}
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
            busy={effectiveBusy}
            isLatestTurn={i === liveTurns.length - 1}
          />
        );
      })}
      {state.busy && <Working />}
      <div ref={endRef} />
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
              setPinned(true);
              endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
            }}
          >
            ↓ Latest
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Cumulative `top` offset for each currently-pinned header, so header N
 * stacks directly below header N-1 rather than both sticking to `top: 0`
 * and overlapping. Plain `getBoundingClientRect` measurement of the actual
 * rendered header, not a guessed constant — a prompt's height depends on how
 * many lines it wraps to or whether it is expanded.
 */
function useStackedOffsets(keys: string[]): {
  tops: number[];
  heights: number[];
  setHeaderRef: (position: number) => (el: HTMLDivElement | null) => void;
  turnAnchorsRef: React.MutableRefObject<(HTMLDivElement | null)[]>;
  recompute: () => void;
} {
  const refs = useRef<(HTMLDivElement | null)[]>([]);
  const [tops, setTops] = useState<number[]>([]);
  const [heights, setHeights] = useState<number[]>([]);

  // Stable across renders (reads refs.current fresh each call) so passing
  // it as a prop never trips a consumer's own effect dependency array —
  // a fresh closure here every render turned TurnPanel's onHeightChange
  // effect into an infinite recompute -> setState -> re-render loop.
  const recompute = useCallback((): void => {
    const nextTops: number[] = [];
    const nextHeights: number[] = [];
    let sum = 0;
    for (const el of refs.current) {
      nextTops.push(sum);
      const height = el?.getBoundingClientRect().height ?? 0;
      nextHeights.push(height);
      if (height > 0) sum += height + STICKY_GAP;
    }
    setTops(nextTops);
    setHeights(nextHeights);
  }, []);

  const keySignature = keys.join('|');
  useLayoutEffect(() => {
    recompute();
  }, [keySignature]);

  useEffect(() => {
    window.addEventListener('resize', recompute);
    return () => window.removeEventListener('resize', recompute);
  }, []);

  const setHeaderRef = (position: number) => (el: HTMLDivElement | null) => {
    refs.current[position] = el;
  };

  return { tops, heights, setHeaderRef, turnAnchorsRef: refs, recompute };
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

function TurnPanel({
  turn,
  sticky,
  docked,
  top,
  setHeaderRef,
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
  busy,
  isLatestTurn,
}: {
  turn: TurnNode;
  sticky: boolean;
  docked: boolean;
  top: number | undefined;
  setHeaderRef: ((el: HTMLDivElement | null) => void) | undefined;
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

  useLayoutEffect(() => {
    onHeightChange?.();
  }, [expanded, canExpand, onHeightChange]);

  return (
    <>
      {turn.prompt && (
        <header
          ref={setHeaderRef}
          className={`turn-header${sticky ? ' pinned' : ''}${sticky && docked ? ' docked' : ''}${expanded ? ' expanded' : ''}`}
          style={sticky ? { top: (top ?? 0) + TOP_INSET } : undefined}
        >
          <div
            ref={promptTextRef}
            className={`prompt-text${expanded ? ' expanded' : ''}${!expanded && headline?.change ? ' has-change' : ''}`}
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
      <div className="turn-body">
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
}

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
  busy?: boolean;
  isLatestTurn?: boolean;
}): JSX.Element | null {
  switch (item.type) {
    case 'text':
      // A user-role text item is always a turn's `prompt` — groupIntoTurns
      // pulls it out of the leaves list, so it renders via TurnPanel's
      // header, never through here.
      return <AssistantText item={item} pinnedNoteKey={pinnedNoteKey} onPinNotes={onPinNotes} />;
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
}: {
  item: TranscriptItem & { type: 'text' };
  pinnedNoteKey?: string | null;
  onPinNotes?: (payload: { key: string; markdown: string }) => void;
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
