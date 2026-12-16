import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import {
  formatLocalIsoDate,
  parseKanbanBoard,
  spliceKanbanAddCard,
  spliceKanbanAddLane,
  spliceKanbanArchiveCard,
  spliceKanbanDeleteCard,
  spliceKanbanDeleteLane,
  spliceKanbanEditCard,
  spliceKanbanMoveCard,
  spliceKanbanRenameLane,
  spliceKanbanReorderLanes,
  spliceKanbanToggleCard,
  spliceKanbanToggleLaneCollapse,
  spliceKanbanToggleLaneComplete,
  type KanbanCard,
  type KanbanLane,
  type KanbanSpliceResult,
  type NoteCaptureResponse,
  type NoteVaultInfo,
  type TaskPriority,
} from '@pocketagent/protocol';
import { renderMarkdown, type NoteRenderContext } from '../agent/markdown.js';
import { ApiError } from '../api/client.js';
import { useHostApi } from '../hosts/HostContext.js';
import type { NoteViewComponentProps } from '../notes/view-registry.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Icon } from './Icon.js';
import { MenuItem, MenuSeparator } from './MenuItem.js';
import { NotesQuickCaptureSheet } from './NotesQuickCaptureSheet.js';
import {
  computeContextMenuPosition,
  PortalContextMenu,
  type ContextMenuPosition,
} from './PortalContextMenu.js';

/**
 * PA-206 (Notes v2 4): Obsidian Kanban (mgmeyers/obsidian-kanban v2.0.51)
 * interactive board view registered behind PA-203's view registry.
 *
 * Every mutation applies a minimal line splice and commits with `baseVersion`.
 * On a 409 version conflict, the latest file is reloaded from disk and the
 * operation is re-applied only when its semantic target unambiguously matches;
 * otherwise the conflict is reported and disk content is NEVER overwritten.
 */

interface SpliceOperation {
  label: string;
  apply: (md: string) => KanbanSpliceResult;
  /** Semantic conflict-safe re-application on freshly reloaded Markdown. */
  reapply?: (freshMd: string) => KanbanSpliceResult | null;
}

interface CardDragState {
  kind: 'card';
  fromLaneIndex: number;
  fromCardIndex: number;
}

interface LaneDragState {
  kind: 'lane';
  fromLaneIndex: number;
}

type DragState = CardDragState | LaneDragState;

interface CardMenuState {
  laneIndex: number;
  cardIndex: number;
  pos: ContextMenuPosition;
}

interface LaneMenuState {
  laneIndex: number;
  pos: ContextMenuPosition;
}

interface MoveCardModalState {
  laneIndex: number;
  cardIndex: number;
  cardPreview: string;
  targetLaneIndex: number;
}

const PRIORITY_LABELS: Record<TaskPriority, string> = {
  highest: 'Highest',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  lowest: 'Lowest',
};

function findLaneIndexByTitle(md: string, title: string): number {
  const parsed = parseKanbanBoard(md);
  const norm = title.trim().toLowerCase();
  return parsed.lanes.findIndex((l) => l.title.trim().toLowerCase() === norm);
}

function findCardBySignature(
  md: string,
  laneTitle: string,
  rawLines: readonly string[],
): { laneIndex: number; cardIndex: number } | null {
  const parsed = parseKanbanBoard(md);
  const laneIdx = findLaneIndexByTitle(md, laneTitle);
  if (laneIdx < 0) return null;
  const sig = rawLines.join('\n');
  const lane = parsed.lanes[laneIdx]!;
  const matches = lane.cards
    .map((c, idx) => ({ c, idx }))
    .filter(({ c }) => c.rawLines.join('\n') === sig);
  if (matches.length !== 1) return null;
  return { laneIndex: laneIdx, cardIndex: matches[0]!.idx };
}

/**
 * Prepares card body Markdown for display: replaces line 1 with `task.text`
 * (which already has Dataview / emoji task metadata tokens stripped so they
 * render cleanly as structured chips instead of duplicated text) while keeping
 * inline Markdown, wikilinks, tags, and all continuation lines intact.
 */
function buildCardDisplayMarkdown(card: KanbanCard): string {
  const bodyLines = card.body.split('\n');
  let firstLine = card.task ? card.task.text : (bodyLines[0] ?? '');
  // Strip Kanban native `@{YYYY-MM-DD}` / `@[[YYYY-MM-DD]]` token when shown as due chip.
  if (card.kanbanDate && !card.task?.due) {
    firstLine = firstLine
      .replace(new RegExp(`@\\{${card.kanbanDate}\\}`, 'g'), '')
      .replace(new RegExp(`@\\[\\[${card.kanbanDate}(?:\\|[^\\]]+)?\\]\\]`, 'g'), '')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }
  const rest = bodyLines.slice(1);
  return [firstLine, ...rest].join('\n').trim();
}

function classifyDueTone(due: string, checked: boolean, todayIso: string): 'done' | 'overdue' | 'today' | 'upcoming' {
  if (checked) return 'done';
  if (due < todayIso) return 'overdue';
  if (due === todayIso) return 'today';
  return 'upcoming';
}

export default function KanbanBoardView({
  vaultId,
  path,
  content,
  version,
  entries,
  vault,
  onNoteSaved,
  onReloadNote,
  onNavigateNote,
  onShowSource,
}: NoteViewComponentProps): JSX.Element {
  const api = useHostApi();

  // Keep a local mirror of content/version so optimistic/committed saves update
  // smoothly even if the parent re-renders asynchronously.
  const [localContent, setLocalContent] = useState(content);
  const [localVersion, setLocalVersion] = useState(version);
  const contentRef = useRef(localContent);
  const versionRef = useRef(localVersion);

  useEffect(() => {
    setLocalContent(content);
    setLocalVersion(version);
    contentRef.current = content;
    versionRef.current = version;
  }, [content, version, path]);

  const board = useMemo(() => parseKanbanBoard(localContent), [localContent]);
  const todayIso = useMemo(() => formatLocalIsoDate(new Date()), []);

  const [saving, setSaving] = useState(false);
  const [statusNotice, setStatusNotice] = useState<{
    tone: 'info' | 'conflict' | 'error';
    message: string;
  } | null>(null);

  // Serialized mutation queue so rapid user actions never race on `baseVersion`.
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());

  // Card composer state (per lane)
  const [addingInLane, setAddingInLane] = useState<number | null>(null);
  const [newCardText, setNewCardText] = useState('');

  // Inline card editor state
  const [editingCard, setEditingCard] = useState<{
    laneIndex: number;
    cardIndex: number;
    draft: string;
  } | null>(null);

  // Add lane composer state
  const [addingLane, setAddingLane] = useState(false);
  const [newLaneTitle, setNewLaneTitle] = useState('');
  const [newLaneComplete, setNewLaneComplete] = useState(false);

  // Inline lane rename state
  const [renamingLane, setRenamingLane] = useState<{
    laneIndex: number;
    draft: string;
  } | null>(null);

  // Context menus & dialogs
  const [cardMenu, setCardMenu] = useState<CardMenuState | null>(null);
  const [laneMenu, setLaneMenu] = useState<LaneMenuState | null>(null);
  const [moveCardModal, setMoveCardModal] = useState<MoveCardModalState | null>(null);
  const [confirmDeleteLane, setConfirmDeleteLane] = useState<KanbanLane | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);

  // Quick Task modal state ("New task" button in board view)
  const [quickTaskOpen, setQuickTaskOpen] = useState(false);
  const [quickTaskVaults, setQuickTaskVaults] = useState<NoteVaultInfo[]>(() =>
    vault ? [vault] : [],
  );

  // Desktop drag-and-drop state
  const dragRef = useRef<DragState | null>(null);
  const [cardDropTarget, setCardDropTarget] = useState<{
    laneIndex: number;
    cardIndex: number;
    edge: 'before' | 'after';
  } | null>(null);
  const [laneDropTarget, setLaneDropTarget] = useState<number | null>(null);
  const [laneReorderTarget, setLaneReorderTarget] = useState<number | null>(null);

  useEffect(() => {
    if (vault) {
      setQuickTaskVaults((prev) => (prev.some((v) => v.id === vault.id) ? prev : [vault, ...prev]));
    }
  }, [vault]);

  const noteRenderContext = useMemo<NoteRenderContext>(
    () => ({
      entries,
      sourcePath: path,
      resolveDownloadUrl: (relPath, inline) => api.docWorkspaceFileDownloadUrl(vaultId, relPath, inline),
    }),
    [api, entries, path, vaultId],
  );

  const commitSplice = useCallback(
    (op: SpliceOperation): void => {
      const run = async (): Promise<void> => {
        const curContent = contentRef.current;
        const curVersion = versionRef.current;
        const res = op.apply(curContent);
        if (!res.changed) return;

        setSaving(true);
        setStatusNotice(null);
        try {
          const saved = await api.saveNote(vaultId, {
            path,
            content: res.content,
            baseVersion: curVersion,
          });
          contentRef.current = res.content;
          versionRef.current = saved.version;
          setLocalContent(res.content);
          setLocalVersion(saved.version);
          onNoteSaved?.({ content: res.content, version: saved.version });
        } catch (err) {
          if (err instanceof ApiError && err.status === 409 && err.code === 'version_conflict') {
            // Reload the latest version from disk before deciding whether we can safely re-apply.
            try {
              const fresh = await api.readNote(vaultId, path);
              contentRef.current = fresh.content;
              versionRef.current = fresh.version;
              setLocalContent(fresh.content);
              setLocalVersion(fresh.version);
              onNoteSaved?.({ content: fresh.content, version: fresh.version });

              if (op.reapply) {
                const reapplied = op.reapply(fresh.content);
                if (reapplied && reapplied.changed) {
                  try {
                    const retrySaved = await api.saveNote(vaultId, {
                      path,
                      content: reapplied.content,
                      baseVersion: fresh.version,
                    });
                    contentRef.current = reapplied.content;
                    versionRef.current = retrySaved.version;
                    setLocalContent(reapplied.content);
                    setLocalVersion(retrySaved.version);
                    onNoteSaved?.({ content: reapplied.content, version: retrySaved.version });
                    setStatusNotice({
                      tone: 'info',
                      message: `Board updated externally — "${op.label}" was re-applied cleanly.`,
                    });
                    return;
                  } catch {
                    // Second conflict: fall through to reporting without overwriting.
                  }
                }
              }

              setStatusNotice({
                tone: 'conflict',
                message: `Board changed on disk while applying "${op.label}". Reloaded the latest board without overwriting external edits.`,
              });
            } catch (reloadErr) {
              setStatusNotice({
                tone: 'error',
                message:
                  reloadErr instanceof Error
                    ? `Version conflict and reload failed: ${reloadErr.message}`
                    : 'Board changed externally; reload the note to see the latest version.',
              });
            }
          } else {
            setStatusNotice({
              tone: 'error',
              message: err instanceof Error ? err.message : `Failed to save "${op.label}".`,
            });
          }
        } finally {
          setSaving(false);
        }
      };

      saveChainRef.current = saveChainRef.current.then(run, run);
    },
    [api, onNoteSaved, path, vaultId],
  );

  // ---- Card Actions ---------------------------------------------------------

  const handleAddCard = (laneIndex: number): void => {
    const body = newCardText.trim();
    const lane = board.lanes[laneIndex];
    if (!body || !lane) return;
    const laneTitle = lane.title;
    setNewCardText('');
    setAddingInLane(null);
    commitSplice({
      label: `add card to ${laneTitle}`,
      apply: (md) => spliceKanbanAddCard(md, laneIndex, body),
      reapply: (freshMd) => {
        const idx = findLaneIndexByTitle(freshMd, laneTitle);
        return idx >= 0 ? spliceKanbanAddCard(freshMd, idx, body) : null;
      },
    });
  };

  const handleToggleCard = (laneIndex: number, cardIndex: number): void => {
    const lane = board.lanes[laneIndex];
    const card = lane?.cards[cardIndex];
    if (!lane || !card) return;
    const laneTitle = lane.title;
    const rawLines = card.rawLines;
    const targetChar = card.checked ? ' ' : 'x';
    commitSplice({
      label: card.checked ? 'uncheck card' : 'check off card',
      apply: (md) => spliceKanbanToggleCard(md, laneIndex, cardIndex, targetChar),
      reapply: (freshMd) => {
        const found = findCardBySignature(freshMd, laneTitle, rawLines);
        return found ? spliceKanbanToggleCard(freshMd, found.laneIndex, found.cardIndex, targetChar) : null;
      },
    });
  };

  const handleSaveCardEdit = (): void => {
    if (!editingCard) return;
    const { laneIndex, cardIndex, draft } = editingCard;
    const trimmed = draft.trim();
    const lane = board.lanes[laneIndex];
    const card = lane?.cards[cardIndex];
    setEditingCard(null);
    if (!trimmed || !lane || !card || trimmed === card.body) return;
    const laneTitle = lane.title;
    const rawLines = card.rawLines;
    commitSplice({
      label: 'edit card',
      apply: (md) => spliceKanbanEditCard(md, laneIndex, cardIndex, trimmed),
      reapply: (freshMd) => {
        const found = findCardBySignature(freshMd, laneTitle, rawLines);
        return found ? spliceKanbanEditCard(freshMd, found.laneIndex, found.cardIndex, trimmed) : null;
      },
    });
  };

  const handleDeleteCard = (laneIndex: number, cardIndex: number): void => {
    const lane = board.lanes[laneIndex];
    const card = lane?.cards[cardIndex];
    if (!lane || !card) return;
    const laneTitle = lane.title;
    const rawLines = card.rawLines;
    commitSplice({
      label: 'delete card',
      apply: (md) => spliceKanbanDeleteCard(md, laneIndex, cardIndex),
      reapply: (freshMd) => {
        const found = findCardBySignature(freshMd, laneTitle, rawLines);
        return found ? spliceKanbanDeleteCard(freshMd, found.laneIndex, found.cardIndex) : null;
      },
    });
  };

  const handleArchiveCard = (laneIndex: number, cardIndex: number): void => {
    const lane = board.lanes[laneIndex];
    const card = lane?.cards[cardIndex];
    if (!lane || !card) return;
    const laneTitle = lane.title;
    const rawLines = card.rawLines;
    commitSplice({
      label: 'archive card',
      apply: (md) => spliceKanbanArchiveCard(md, laneIndex, cardIndex),
      reapply: (freshMd) => {
        const found = findCardBySignature(freshMd, laneTitle, rawLines);
        return found ? spliceKanbanArchiveCard(freshMd, found.laneIndex, found.cardIndex) : null;
      },
    });
  };

  const handleMoveCard = (
    fromLaneIndex: number,
    fromCardIndex: number,
    toLaneIndex: number,
    toCardIndex: number,
  ): void => {
    const fromLane = board.lanes[fromLaneIndex];
    const toLane = board.lanes[toLaneIndex];
    const card = fromLane?.cards[fromCardIndex];
    if (!fromLane || !toLane || !card) return;
    const fromTitle = fromLane.title;
    const toTitle = toLane.title;
    const rawLines = card.rawLines;
    commitSplice({
      label: `move card to ${toTitle}`,
      apply: (md) => spliceKanbanMoveCard(md, fromLaneIndex, fromCardIndex, toLaneIndex, toCardIndex),
      reapply: (freshMd) => {
        const found = findCardBySignature(freshMd, fromTitle, rawLines);
        const destIdx = findLaneIndexByTitle(freshMd, toTitle);
        if (!found || destIdx < 0) return null;
        const freshBoard = parseKanbanBoard(freshMd);
        const destLane = freshBoard.lanes[destIdx]!;
        const clamped = Math.min(toCardIndex, destLane.cards.length);
        return spliceKanbanMoveCard(freshMd, found.laneIndex, found.cardIndex, destIdx, clamped);
      },
    });
  };

  // ---- Lane Actions ---------------------------------------------------------

  const handleAddLane = (): void => {
    const title = newLaneTitle.trim();
    if (!title) return;
    const complete = newLaneComplete;
    setNewLaneTitle('');
    setNewLaneComplete(false);
    setAddingLane(false);
    commitSplice({
      label: `add lane "${title}"`,
      apply: (md) => spliceKanbanAddLane(md, title, { complete }),
      reapply: (freshMd) => {
        if (findLaneIndexByTitle(freshMd, title) >= 0) return null;
        return spliceKanbanAddLane(freshMd, title, { complete });
      },
    });
  };

  const handleSaveLaneRename = (): void => {
    if (!renamingLane) return;
    const { laneIndex, draft } = renamingLane;
    const nextTitle = draft.trim();
    const lane = board.lanes[laneIndex];
    setRenamingLane(null);
    if (!nextTitle || !lane || nextTitle === lane.title) return;
    const oldTitle = lane.title;
    commitSplice({
      label: `rename lane "${oldTitle}"`,
      apply: (md) => spliceKanbanRenameLane(md, laneIndex, nextTitle),
      reapply: (freshMd) => {
        const idx = findLaneIndexByTitle(freshMd, oldTitle);
        return idx >= 0 ? spliceKanbanRenameLane(freshMd, idx, nextTitle) : null;
      },
    });
  };

  const handleReorderLane = (fromLaneIndex: number, toLaneIndex: number): void => {
    const fromLane = board.lanes[fromLaneIndex];
    const toLane = board.lanes[toLaneIndex];
    if (!fromLane || !toLane || fromLaneIndex === toLaneIndex) return;
    const fromTitle = fromLane.title;
    const toTitle = toLane.title;
    commitSplice({
      label: `reorder lane "${fromTitle}"`,
      apply: (md) => spliceKanbanReorderLanes(md, fromLaneIndex, toLaneIndex),
      reapply: (freshMd) => {
        const fIdx = findLaneIndexByTitle(freshMd, fromTitle);
        const tIdx = findLaneIndexByTitle(freshMd, toTitle);
        return fIdx >= 0 && tIdx >= 0 ? spliceKanbanReorderLanes(freshMd, fIdx, tIdx) : null;
      },
    });
  };

  const handleToggleLaneComplete = (laneIndex: number): void => {
    const lane = board.lanes[laneIndex];
    if (!lane) return;
    const laneTitle = lane.title;
    commitSplice({
      label: `toggle Complete on "${laneTitle}"`,
      apply: (md) => spliceKanbanToggleLaneComplete(md, laneIndex),
      reapply: (freshMd) => {
        const idx = findLaneIndexByTitle(freshMd, laneTitle);
        return idx >= 0 ? spliceKanbanToggleLaneComplete(freshMd, idx) : null;
      },
    });
  };

  const handleToggleLaneCollapse = (laneIndex: number): void => {
    const lane = board.lanes[laneIndex];
    if (!lane) return;
    const laneTitle = lane.title;
    commitSplice({
      label: lane.collapsed ? `expand "${laneTitle}"` : `collapse "${laneTitle}"`,
      apply: (md) => spliceKanbanToggleLaneCollapse(md, laneIndex),
      reapply: (freshMd) => {
        const idx = findLaneIndexByTitle(freshMd, laneTitle);
        return idx >= 0 ? spliceKanbanToggleLaneCollapse(freshMd, idx) : null;
      },
    });
  };

  const handleDeleteLane = (lane: KanbanLane): void => {
    const laneIndex = lane.index;
    const laneTitle = lane.title;
    setConfirmDeleteLane(null);
    commitSplice({
      label: `delete lane "${laneTitle}"`,
      apply: (md) => spliceKanbanDeleteLane(md, laneIndex),
      reapply: (freshMd) => {
        const idx = findLaneIndexByTitle(freshMd, laneTitle);
        if (idx < 0) return null;
        // Refuse silent auto-delete if cards changed externally.
        const freshLane = parseKanbanBoard(freshMd).lanes[idx]!;
        if (freshLane.cards.length !== lane.cards.length) return null;
        return spliceKanbanDeleteLane(freshMd, idx);
      },
    });
  };

  // ---- Drag & Drop Handlers -------------------------------------------------

  const clearDragState = (): void => {
    dragRef.current = null;
    setCardDropTarget(null);
    setLaneDropTarget(null);
    setLaneReorderTarget(null);
  };

  const handleCardDragStart = (
    e: DragEvent<HTMLDivElement>,
    laneIndex: number,
    cardIndex: number,
  ): void => {
    dragRef.current = { kind: 'card', fromLaneIndex: laneIndex, fromCardIndex: cardIndex };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `kanban-card:${laneIndex}:${cardIndex}`);
  };

  const handleCardDragOver = (
    e: DragEvent<HTMLDivElement>,
    laneIndex: number,
    cardIndex: number,
  ): void => {
    const drag = dragRef.current;
    if (!drag || drag.kind !== 'card') return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    const rect = e.currentTarget.getBoundingClientRect();
    const edge: 'before' | 'after' = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    setLaneDropTarget(laneIndex);
    setCardDropTarget({ laneIndex, cardIndex, edge });
  };

  const handleCardDrop = (
    e: DragEvent<HTMLDivElement>,
    laneIndex: number,
    cardIndex: number,
  ): void => {
    const drag = dragRef.current;
    if (!drag || drag.kind !== 'card') return;
    e.preventDefault();
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const edge: 'before' | 'after' = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    const targetCardIdx = edge === 'before' ? cardIndex : cardIndex + 1;
    clearDragState();
    handleMoveCard(drag.fromLaneIndex, drag.fromCardIndex, laneIndex, targetCardIdx);
  };

  const handleLaneBodyDragOver = (e: DragEvent<HTMLDivElement>, laneIndex: number): void => {
    const drag = dragRef.current;
    if (!drag || drag.kind !== 'card') return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setLaneDropTarget(laneIndex);
  };

  const handleLaneBodyDrop = (e: DragEvent<HTMLDivElement>, laneIndex: number): void => {
    const drag = dragRef.current;
    if (!drag || drag.kind !== 'card') return;
    e.preventDefault();
    const destCount = board.lanes[laneIndex]?.cards.length ?? 0;
    clearDragState();
    handleMoveCard(drag.fromLaneIndex, drag.fromCardIndex, laneIndex, destCount);
  };

  const handleLaneHeaderDragStart = (e: DragEvent<HTMLElement>, laneIndex: number): void => {
    dragRef.current = { kind: 'lane', fromLaneIndex: laneIndex };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', `kanban-lane:${laneIndex}`);
  };

  const handleLaneColumnDragOver = (e: DragEvent<HTMLElement>, laneIndex: number): void => {
    const drag = dragRef.current;
    if (!drag || drag.kind !== 'lane') return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (drag.fromLaneIndex !== laneIndex) {
      setLaneReorderTarget(laneIndex);
    }
  };

  const handleLaneColumnDrop = (e: DragEvent<HTMLElement>, laneIndex: number): void => {
    const drag = dragRef.current;
    if (!drag || drag.kind !== 'lane') return;
    e.preventDefault();
    const fromIdx = drag.fromLaneIndex;
    clearDragState();
    if (fromIdx !== laneIndex) {
      handleReorderLane(fromIdx, laneIndex);
    }
  };

  // ---- Delegated Click Handler for Wikilinks inside Cards -------------------

  const handleCardBodyClick = (e: MouseEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement | null;
    const link = target?.closest<HTMLAnchorElement>('a.note-wikilink');
    if (!link) return;
    e.preventDefault();
    e.stopPropagation();
    const targetPath = link.getAttribute('data-note-path');
    const heading = link.getAttribute('data-note-heading') ?? undefined;
    if (targetPath && onNavigateNote) {
      onNavigateNote(targetPath, heading, e.metaKey || e.ctrlKey ? { newTab: true } : undefined);
    }
  };

  // ---- Quick Task Button ("New task") ---------------------------------------

  const handleOpenQuickTask = async (): Promise<void> => {
    if (quickTaskVaults.length === 0) {
      try {
        const res = await api.listVaults();
        setQuickTaskVaults(res.vaults);
      } catch {
        /* show sheet only if we have a vault */
      }
    }
    setQuickTaskOpen(true);
  };

  const handleQuickTaskCaptured = (_result: NoteCaptureResponse): void => {
    if (onReloadNote) {
      void onReloadNote();
    } else {
      void api
        .readNote(vaultId, path)
        .then((fresh) => {
          contentRef.current = fresh.content;
          versionRef.current = fresh.version;
          setLocalContent(fresh.content);
          setLocalVersion(fresh.version);
          onNoteSaved?.({ content: fresh.content, version: fresh.version });
        })
        .catch(() => undefined);
    }
  };

  const defaultTaskLane = useMemo(() => {
    const open = board.lanes.find((l) => !l.shouldMarkItemsComplete);
    return open?.title ?? board.lanes[0]?.title ?? null;
  }, [board.lanes]);

  const totalCards = useMemo(
    () => board.lanes.reduce((sum, l) => sum + l.cards.length, 0),
    [board.lanes],
  );
  const archiveCount = board.archive?.cards.length ?? 0;

  return (
    <div className="kanban-board-root" data-kanban-board-path={path}>
      <div className="kanban-toolbar">
        <div className="kanban-toolbar-summary">
          <span className="kanban-stat">
            {board.lanes.length} {board.lanes.length === 1 ? 'lane' : 'lanes'}
          </span>
          <span className="kanban-stat-dot" aria-hidden="true">·</span>
          <span className="kanban-stat">
            {totalCards} {totalCards === 1 ? 'card' : 'cards'}
          </span>
          {saving && <span className="kanban-saving-pill">Saving…</span>}
        </div>
        <div className="kanban-toolbar-actions">
          <button
            type="button"
            className="notes-btn small primary"
            onClick={() => void handleOpenQuickTask()}
            disabled={board.lanes.length === 0}
            title="Capture a quick task into this board"
          >
            <Icon name="plus" size={13} />
            <span>New task</span>
          </button>
          <button
            type="button"
            className="notes-btn small"
            onClick={() => {
              setAddingLane(true);
              setNewLaneTitle('');
              setNewLaneComplete(false);
            }}
          >
            <Icon name="plus" size={13} />
            <span>Add lane</span>
          </button>
          {archiveCount > 0 && (
            <button
              type="button"
              className={`notes-btn small${archiveOpen ? ' active' : ''}`}
              onClick={() => setArchiveOpen((v) => !v)}
              aria-expanded={archiveOpen}
            >
              <span>Archive ({archiveCount})</span>
            </button>
          )}
        </div>
      </div>

      {statusNotice && (
        <div
          className={`kanban-notice kanban-notice--${statusNotice.tone}`}
          role={statusNotice.tone === 'info' ? 'status' : 'alert'}
        >
          <span>{statusNotice.message}</span>
          <div className="kanban-notice-actions">
            {statusNotice.tone === 'conflict' && onShowSource && (
              <button type="button" className="notes-link-btn" onClick={onShowSource}>
                View source
              </button>
            )}
            <button
              type="button"
              className="notes-link-btn"
              onClick={() => setStatusNotice(null)}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {addingLane && (
        <form
          className="kanban-add-lane-bar"
          onSubmit={(e) => {
            e.preventDefault();
            handleAddLane();
          }}
        >
          <input
            type="text"
            className="kanban-input"
            value={newLaneTitle}
            onChange={(e) => setNewLaneTitle(e.target.value)}
            placeholder="Lane title (e.g. Backlog, In Review)…"
            aria-label="New lane title"
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Escape') setAddingLane(false);
            }}
          />
          <label className="kanban-checkbox-inline">
            <input
              type="checkbox"
              checked={newLaneComplete}
              onChange={(e) => setNewLaneComplete(e.target.checked)}
            />
            <span>Mark cards complete</span>
          </label>
          <div className="kanban-form-btns">
            <button
              type="button"
              className="notes-btn small"
              onClick={() => setAddingLane(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="notes-btn small primary"
              disabled={!newLaneTitle.trim()}
            >
              Add lane
            </button>
          </div>
        </form>
      )}

      {board.lanes.length === 0 ? (
        <div className="kanban-empty-board">
          <p>This board has no lanes yet.</p>
          <button
            type="button"
            className="notes-btn primary"
            onClick={() => setAddingLane(true)}
          >
            <Icon name="plus" size={14} />
            <span>Add first lane</span>
          </button>
        </div>
      ) : (
        <div className="kanban-lanes-scroll" role="list" aria-label="Kanban lanes">
          {board.lanes.map((lane) => {
            const isOverLimit = lane.maxItems > 0 && lane.cards.length > lane.maxItems;
            const isLaneDrop = laneDropTarget === lane.index;
            const isLaneReorder = laneReorderTarget === lane.index;

            return (
              <section
                key={`lane-${lane.index}-${lane.headingLine}`}
                className={`kanban-lane${lane.collapsed ? ' collapsed' : ''}${isLaneDrop ? ' drop-target' : ''}${isLaneReorder ? ' reorder-target' : ''}`}
                role="listitem"
                data-kanban-lane={lane.title}
                onDragOver={(e) => handleLaneColumnDragOver(e, lane.index)}
                onDrop={(e) => handleLaneColumnDrop(e, lane.index)}
              >
                <header className="kanban-lane-header">
                  <button
                    type="button"
                    className="kanban-lane-grip"
                    draggable
                    onDragStart={(e) => handleLaneHeaderDragStart(e, lane.index)}
                    onDragEnd={clearDragState}
                    aria-label={`Drag lane ${lane.title}`}
                    title="Drag to reorder lane"
                  >
                    <Icon name="grip" size={14} />
                  </button>

                  <button
                    type="button"
                    className="kanban-lane-collapse-btn"
                    onClick={() => handleToggleLaneCollapse(lane.index)}
                    aria-label={lane.collapsed ? `Expand ${lane.title}` : `Collapse ${lane.title}`}
                    aria-expanded={!lane.collapsed}
                  >
                    <Icon name={lane.collapsed ? 'chevron-right' : 'chevron-down'} size={13} />
                  </button>

                  {renamingLane && renamingLane.laneIndex === lane.index ? (
                    <form
                      className="kanban-lane-rename-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        handleSaveLaneRename();
                      }}
                    >
                      <input
                        type="text"
                        className="kanban-input kanban-lane-rename-input"
                        value={renamingLane.draft}
                        onChange={(e) =>
                          setRenamingLane({ laneIndex: lane.index, draft: e.target.value })
                        }
                        onBlur={handleSaveLaneRename}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setRenamingLane(null);
                        }}
                        aria-label="Rename lane"
                        autoFocus
                      />
                    </form>
                  ) : (
                    <h3
                      className="kanban-lane-title"
                      onDoubleClick={() =>
                        setRenamingLane({ laneIndex: lane.index, draft: lane.title })
                      }
                      title={lane.title}
                    >
                      {lane.title}
                    </h3>
                  )}

                  <span
                    className={`kanban-lane-count${isOverLimit ? ' over-limit' : ''}`}
                    title={
                      lane.maxItems > 0
                        ? `${lane.cards.length} of ${lane.maxItems} max items`
                        : `${lane.cards.length} cards`
                    }
                  >
                    {lane.maxItems > 0 ? `${lane.cards.length}/${lane.maxItems}` : lane.cards.length}
                  </span>

                  {lane.shouldMarkItemsComplete && (
                    <span className="kanban-lane-complete-badge" title="Cards moved here are marked complete">
                      Complete
                    </span>
                  )}

                  <button
                    type="button"
                    className="kanban-icon-btn"
                    aria-label={`Lane actions for ${lane.title}`}
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      setLaneMenu({
                        laneIndex: lane.index,
                        pos: computeContextMenuPosition(
                          rect,
                          { width: window.innerWidth, height: window.innerHeight },
                          220,
                        ),
                      });
                    }}
                  >
                    <Icon name="ellipsis" size={14} />
                  </button>
                </header>

                {!lane.collapsed && (
                  <>
                    <div
                      className="kanban-lane-cards"
                      onDragOver={(e) => handleLaneBodyDragOver(e, lane.index)}
                      onDrop={(e) => handleLaneBodyDrop(e, lane.index)}
                    >
                      {lane.cards.length === 0 && (
                        <div className="kanban-lane-empty">No cards</div>
                      )}
                      {lane.cards.map((card) => {
                        const isEditing =
                          editingCard?.laneIndex === lane.index &&
                          editingCard?.cardIndex === card.index;
                        const isDropBefore =
                          cardDropTarget?.laneIndex === lane.index &&
                          cardDropTarget?.cardIndex === card.index &&
                          cardDropTarget.edge === 'before';
                        const isDropAfter =
                          cardDropTarget?.laneIndex === lane.index &&
                          cardDropTarget?.cardIndex === card.index &&
                          cardDropTarget.edge === 'after';

                        const displayMd = buildCardDisplayMarkdown(card);
                        const cardHtml = renderMarkdown(displayMd || card.body, null, noteRenderContext);
                        const dueTone = card.effectiveDue
                          ? classifyDueTone(card.effectiveDue, card.checked, todayIso)
                          : null;

                        return (
                          <div
                            key={`card-${lane.index}-${card.index}-${card.startLine}`}
                            className={`kanban-card${card.checked ? ' checked' : ''}${isDropBefore ? ' drop-before' : ''}${isDropAfter ? ' drop-after' : ''}`}
                            draggable={!isEditing}
                            onDragStart={(e) => handleCardDragStart(e, lane.index, card.index)}
                            onDragEnd={clearDragState}
                            onDragOver={(e) => handleCardDragOver(e, lane.index, card.index)}
                            onDrop={(e) => handleCardDrop(e, lane.index, card.index)}
                            data-kanban-card-line={card.startLine + 1}
                          >
                            {isEditing ? (
                              <div className="kanban-card-editor">
                                <textarea
                                  className="kanban-textarea"
                                  value={editingCard.draft}
                                  onChange={(e) =>
                                    setEditingCard({
                                      ...editingCard,
                                      draft: e.target.value,
                                    })
                                  }
                                  onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
                                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                                      e.preventDefault();
                                      handleSaveCardEdit();
                                    } else if (e.key === 'Escape') {
                                      e.preventDefault();
                                      setEditingCard(null);
                                    }
                                  }}
                                  rows={Math.max(2, editingCard.draft.split('\n').length + 1)}
                                  aria-label="Edit card text"
                                  autoFocus
                                />
                                <div className="kanban-form-btns">
                                  <button
                                    type="button"
                                    className="notes-btn small"
                                    onClick={() => setEditingCard(null)}
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="button"
                                    className="notes-btn small primary"
                                    onClick={handleSaveCardEdit}
                                    disabled={!editingCard.draft.trim()}
                                  >
                                    Save
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <>
                                <div className="kanban-card-top">
                                  <input
                                    type="checkbox"
                                    className="kanban-card-checkbox"
                                    checked={card.checked}
                                    onChange={() => handleToggleCard(lane.index, card.index)}
                                    aria-label={`Mark "${card.task?.text || card.body}" as ${card.checked ? 'incomplete' : 'complete'}`}
                                  />
                                  <div
                                    className="kanban-card-content"
                                    onClick={handleCardBodyClick}
                                    onDoubleClick={() =>
                                      setEditingCard({
                                        laneIndex: lane.index,
                                        cardIndex: card.index,
                                        draft: card.body,
                                      })
                                    }
                                    dangerouslySetInnerHTML={{ __html: cardHtml }}
                                  />
                                  <button
                                    type="button"
                                    className="kanban-icon-btn kanban-card-menu-btn"
                                    aria-label="Card actions"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      const rect = e.currentTarget.getBoundingClientRect();
                                      setCardMenu({
                                        laneIndex: lane.index,
                                        cardIndex: card.index,
                                        pos: computeContextMenuPosition(
                                          rect,
                                          { width: window.innerWidth, height: window.innerHeight },
                                          240,
                                        ),
                                      });
                                    }}
                                  >
                                    <Icon name="ellipsis" size={14} />
                                  </button>
                                </div>

                                {(card.effectiveDue ||
                                  card.priority ||
                                  card.task?.scheduled ||
                                  card.task?.repeat) && (
                                  <div className="kanban-card-meta">
                                    {card.effectiveDue && dueTone && (
                                      <span
                                        className={`kanban-meta-pill kanban-due kanban-due--${dueTone}`}
                                        data-overdue={dueTone === 'overdue' ? 'true' : 'false'}
                                        title={
                                          dueTone === 'overdue'
                                            ? `Overdue (due ${card.effectiveDue})`
                                            : `Due ${card.effectiveDue}`
                                        }
                                      >
                                        <Icon name="clock" size={11} />
                                        <span>{card.effectiveDue}</span>
                                      </span>
                                    )}
                                    {card.priority && (
                                      <span
                                        className={`kanban-meta-pill kanban-priority kanban-priority--${card.priority}`}
                                      >
                                        {PRIORITY_LABELS[card.priority]}
                                      </span>
                                    )}
                                    {card.task?.scheduled && (
                                      <span className="kanban-meta-pill kanban-scheduled">
                                        Sched {card.task.scheduled}
                                      </span>
                                    )}
                                    {card.task?.repeat && (
                                      <span className="kanban-meta-pill kanban-repeat">
                                        ↻ {card.task.repeat}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    <div className="kanban-lane-footer">
                      {addingInLane === lane.index ? (
                        <div className="kanban-add-card-form">
                          <textarea
                            className="kanban-textarea"
                            value={newCardText}
                            onChange={(e) => setNewCardText(e.target.value)}
                            onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
                              if (e.key === 'Enter' && !e.shiftKey) {
                                e.preventDefault();
                                handleAddCard(lane.index);
                              } else if (e.key === 'Escape') {
                                e.preventDefault();
                                setAddingInLane(null);
                                setNewCardText('');
                              }
                            }}
                            placeholder="Card text (supports [[links]], #tags, [due:: YYYY-MM-DD])…"
                            aria-label={`New card in ${lane.title}`}
                            rows={2}
                            autoFocus
                          />
                          <div className="kanban-form-btns">
                            <button
                              type="button"
                              className="notes-btn small"
                              onClick={() => {
                                setAddingInLane(null);
                                setNewCardText('');
                              }}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              className="notes-btn small primary"
                              onClick={() => handleAddCard(lane.index)}
                              disabled={!newCardText.trim()}
                            >
                              Add card
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="kanban-add-card-btn"
                          onClick={() => {
                            setAddingInLane(lane.index);
                            setNewCardText('');
                          }}
                        >
                          <Icon name="plus" size={13} />
                          <span>Add card</span>
                        </button>
                      )}
                    </div>
                  </>
                )}
              </section>
            );
          })}
        </div>
      )}

      {archiveOpen && board.archive && board.archive.cards.length > 0 && (
        <section className="kanban-archive-section" aria-label="Archived cards">
          <div className="kanban-archive-header">
            <h4>Archive ({board.archive.cards.length})</h4>
            <button
              type="button"
              className="notes-link-btn"
              onClick={() => setArchiveOpen(false)}
            >
              Hide
            </button>
          </div>
          <ul className="kanban-archive-list">
            {board.archive.cards.map((card) => {
              const displayMd = buildCardDisplayMarkdown(card);
              const cardHtml = renderMarkdown(displayMd || card.body, null, noteRenderContext);
              return (
                <li key={`arch-${card.index}-${card.startLine}`} className="kanban-archive-item">
                  <span className="kanban-archive-check">{card.checked ? '✓' : '○'}</span>
                  <div
                    className="kanban-card-content"
                    onClick={handleCardBodyClick}
                    dangerouslySetInnerHTML={{ __html: cardHtml }}
                  />
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* Card actions context menu */}
      {cardMenu && (() => {
        const lane = board.lanes[cardMenu.laneIndex];
        const card = lane?.cards[cardMenu.cardIndex];
        if (!lane || !card) return null;
        return (
          <PortalContextMenu
            pos={cardMenu.pos}
            onClose={() => setCardMenu(null)}
            ariaLabel="Card actions"
          >
            <MenuItem
              label="Edit card"
              onClick={() => {
                setCardMenu(null);
                setEditingCard({
                  laneIndex: cardMenu.laneIndex,
                  cardIndex: cardMenu.cardIndex,
                  draft: card.body,
                });
              }}
            />
            <MenuItem
              label={card.checked ? 'Mark incomplete' : 'Check off'}
              onClick={() => {
                setCardMenu(null);
                handleToggleCard(cardMenu.laneIndex, cardMenu.cardIndex);
              }}
            />
            {board.lanes.length > 1 && (
              <MenuItem
                label="Move to lane…"
                onClick={() => {
                  setCardMenu(null);
                  const firstOther = board.lanes.find((l) => l.index !== cardMenu.laneIndex);
                  setMoveCardModal({
                    laneIndex: cardMenu.laneIndex,
                    cardIndex: cardMenu.cardIndex,
                    cardPreview: card.task?.text || card.body.split('\n')[0] || 'Card',
                    targetLaneIndex: firstOther?.index ?? cardMenu.laneIndex,
                  });
                }}
              />
            )}
            {cardMenu.cardIndex > 0 && (
              <MenuItem
                label="Move up"
                onClick={() => {
                  setCardMenu(null);
                  handleMoveCard(
                    cardMenu.laneIndex,
                    cardMenu.cardIndex,
                    cardMenu.laneIndex,
                    cardMenu.cardIndex - 1,
                  );
                }}
              />
            )}
            {cardMenu.cardIndex < lane.cards.length - 1 && (
              <MenuItem
                label="Move down"
                onClick={() => {
                  setCardMenu(null);
                  handleMoveCard(
                    cardMenu.laneIndex,
                    cardMenu.cardIndex,
                    cardMenu.laneIndex,
                    cardMenu.cardIndex + 2,
                  );
                }}
              />
            )}
            <MenuSeparator />
            <MenuItem
              label="Archive"
              onClick={() => {
                setCardMenu(null);
                handleArchiveCard(cardMenu.laneIndex, cardMenu.cardIndex);
              }}
            />
            <MenuItem
              label="Delete"
              danger
              onClick={() => {
                setCardMenu(null);
                handleDeleteCard(cardMenu.laneIndex, cardMenu.cardIndex);
              }}
            />
          </PortalContextMenu>
        );
      })()}

      {/* Lane actions context menu */}
      {laneMenu && (() => {
        const lane = board.lanes[laneMenu.laneIndex];
        if (!lane) return null;
        return (
          <PortalContextMenu
            pos={laneMenu.pos}
            onClose={() => setLaneMenu(null)}
            ariaLabel={`Lane actions for ${lane.title}`}
          >
            <MenuItem
              label="Add card"
              onClick={() => {
                setLaneMenu(null);
                setAddingInLane(lane.index);
                setNewCardText('');
              }}
            />
            <MenuItem
              label="Rename lane"
              onClick={() => {
                setLaneMenu(null);
                setRenamingLane({ laneIndex: lane.index, draft: lane.title });
              }}
            />
            {lane.index > 0 && (
              <MenuItem
                label="Move left"
                onClick={() => {
                  setLaneMenu(null);
                  handleReorderLane(lane.index, lane.index - 1);
                }}
              />
            )}
            {lane.index < board.lanes.length - 1 && (
              <MenuItem
                label="Move right"
                onClick={() => {
                  setLaneMenu(null);
                  handleReorderLane(lane.index, lane.index + 1);
                }}
              />
            )}
            <MenuItem
              label={lane.shouldMarkItemsComplete ? 'Unmark as Complete lane' : 'Mark as Complete lane'}
              onClick={() => {
                setLaneMenu(null);
                handleToggleLaneComplete(lane.index);
              }}
            />
            <MenuSeparator />
            <MenuItem
              label="Delete lane"
              danger
              onClick={() => {
                setLaneMenu(null);
                if (lane.cards.length > 0) {
                  setConfirmDeleteLane(lane);
                } else {
                  handleDeleteLane(lane);
                }
              }}
            />
          </PortalContextMenu>
        );
      })()}

      {/* Move to lane dialog (phone-first & keyboard-friendly card move) */}
      {moveCardModal && (
        <div
          className="sheet-backdrop"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMoveCardModal(null);
          }}
        >
          <div
            className="sheet kanban-move-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="Move card to lane"
          >
            <div className="kanban-move-header">
              <h3>Move to lane</h3>
              <button
                type="button"
                className="round-btn plain"
                onClick={() => setMoveCardModal(null)}
                aria-label="Close move dialog"
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            <p className="kanban-move-preview" title={moveCardModal.cardPreview}>
              {moveCardModal.cardPreview}
            </p>
            <div className="kanban-move-lane-list" role="listbox" aria-label="Destination lane">
              {board.lanes.map((lane) => {
                const isCurrent = lane.index === moveCardModal.laneIndex;
                return (
                  <button
                    key={lane.index}
                    type="button"
                    role="option"
                    aria-selected={lane.index === moveCardModal.targetLaneIndex}
                    className={`kanban-move-lane-option${isCurrent ? ' current' : ''}`}
                    disabled={isCurrent}
                    onClick={() => {
                      const { laneIndex, cardIndex } = moveCardModal;
                      setMoveCardModal(null);
                      handleMoveCard(laneIndex, cardIndex, lane.index, lane.cards.length);
                    }}
                  >
                    <span className="kanban-move-lane-name">{lane.title}</span>
                    <span className="kanban-move-lane-meta">
                      {isCurrent ? 'Current lane' : `${lane.cards.length} cards`}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {confirmDeleteLane && (
        <ConfirmDialog
          title={`Delete lane "${confirmDeleteLane.title}"?`}
          body={`This lane contains ${confirmDeleteLane.cards.length} ${confirmDeleteLane.cards.length === 1 ? 'card' : 'cards'}. Deleting it removes the lane and its cards from the board.`}
          confirmLabel="Delete lane"
          danger
          onCancel={() => setConfirmDeleteLane(null)}
          onConfirm={() => handleDeleteLane(confirmDeleteLane)}
        />
      )}

      {quickTaskOpen && quickTaskVaults.length > 0 && (
        <NotesQuickCaptureSheet
          vaults={quickTaskVaults}
          initialVaultId={vaultId}
          initialTarget="task"
          initialTaskDestination="board"
          initialBoardPath={path}
          initialBoardLane={defaultTaskLane}
          onClose={() => setQuickTaskOpen(false)}
          onCaptured={handleQuickTaskCaptured}
          onApiError={(err) => {
            setStatusNotice({
              tone: 'error',
              message: err instanceof Error ? err.message : 'Quick task capture failed.',
            });
          }}
        />
      )}
    </div>
  );
}
