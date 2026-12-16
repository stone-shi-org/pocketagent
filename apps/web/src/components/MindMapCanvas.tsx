import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type WheelEvent,
} from 'react';
import {
  isMindMapDescendant,
  type MindMapMovePosition,
  type MindMapNode,
  type ParsedMindMap,
} from '@pocketagent/protocol';
import { renderMarkdown, type NoteRenderContext } from '../agent/markdown.js';
import { Icon } from './Icon.js';

/**
 * PA-208 (Notes v2 6): Lazily-loaded interactive horizontal mind map canvas
 * (markmap-style Bézier tree layout).
 *
 * Shared between:
 * - `MindMapView` (full note with `mindmap-plugin: basic`; editable on desktop,
 *   view-only on phone)
 * - `MindMapBlockView` (fenced `mindmap` / `markmap` code blocks; always read-only)
 */

export interface MindMapCanvasProps {
  parsed: ParsedMindMap;
  noteRenderContext: NoteRenderContext;
  /** Desktop full-note editing enabled; false on phone and in fenced blocks. */
  editable: boolean;
  /** Compact height & chrome for embedded fenced code blocks. */
  compact?: boolean;
  /** Saving indicator from parent view. */
  saving?: boolean;
  /** Optional subtitle badge (e.g. Markmind `display-mode` or view-only hint). */
  badge?: string | null;
  /** Node ID requested to auto-select & start inline editing after insertion. */
  pendingEditNodeId?: string | null;
  onPendingEditHandled?: () => void;
  onNavigateNote?: (targetPath: string, heading?: string, opts?: { newTab?: boolean }) => void;
  onRenameNode?: (nodeId: string, newText: string) => void;
  onAddSibling?: (nodeId: string) => void;
  onAddChild?: (nodeId: string) => void;
  onDeleteNode?: (nodeId: string) => void;
  onMoveNode?: (sourceNodeId: string, targetNodeId: string, position: MindMapMovePosition) => void;
  /** Optional extra toolbar controls (e.g. Source toggle inside fenced blocks). */
  extraToolbarActions?: JSX.Element;
}

interface NodeSize {
  w: number;
  h: number;
}

export interface LayoutNode {
  node: MindMapNode;
  x: number;
  y: number;
  w: number;
  h: number;
  branchIndex: number;
  collapsed: boolean;
  hiddenDescendants: number;
}

export interface LayoutEdge {
  id: string;
  parentId: string;
  childId: string;
  path: string;
  branchIndex: number;
}

export interface MindMapLayout {
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number };
}

const H_GAP = 56;
const V_GAP = 14;
const MIN_SCALE = 0.25;
const MAX_SCALE = 2.5;
const BRANCH_COLOR_COUNT = 6;

function estimateNodeSize(node: MindMapNode): NodeSize {
  // Strip Markdown syntax tokens for a clean character-width estimate prior to DOM measurement.
  const plain = node.text
    .replace(/\[\[([^|\]]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_~`]/g, '');
  const lines = plain.split('\n');
  const maxChars = lines.reduce((m, l) => Math.max(m, l.length), 6);
  const charPx = 7.5;
  const maxW = node.depth === 0 ? 320 : 280;
  const padX = node.depth === 0 ? 28 : 24;
  const estW = Math.min(maxW, Math.max(64, Math.round(maxChars * charPx + padX)));
  const wrappedLines = lines.reduce((sum, l) => {
    const perLine = Math.max(12, Math.floor((estW - padX) / charPx));
    return sum + Math.max(1, Math.ceil(Math.max(1, l.length) / perLine));
  }, 0);
  const lineH = 19;
  const padY = node.depth === 0 ? 16 : 14;
  return { w: estW, h: Math.max(32, wrappedLines * lineH + padY) };
}

function countDescendants(node: MindMapNode): number {
  let count = 0;
  for (const child of node.children) {
    count += 1 + countDescendants(child);
  }
  return count;
}

/**
 * Pure deterministic horizontal tree layout (markmap style):
 * parents sit vertically centered against their visible child subtrees and
 * connect to each child via a smooth cubic Bézier curve.
 */
export function computeMindMapLayout(
  root: MindMapNode,
  collapsedIds: ReadonlySet<string>,
  measuredSizes: ReadonlyMap<string, NodeSize>,
): MindMapLayout {
  const sizeOf = (n: MindMapNode): NodeSize => measuredSizes.get(n.id) ?? estimateNodeSize(n);
  const subtreeHeight = new Map<string, number>();

  const measureSubtree = (n: MindMapNode): number => {
    const own = sizeOf(n);
    const isCollapsed = collapsedIds.has(n.id);
    if (isCollapsed || n.children.length === 0) {
      subtreeHeight.set(n.id, own.h);
      return own.h;
    }
    let childrenSum = 0;
    for (let i = 0; i < n.children.length; i++) {
      if (i > 0) childrenSum += V_GAP;
      childrenSum += measureSubtree(n.children[i]!);
    }
    const h = Math.max(own.h, childrenSum);
    subtreeHeight.set(n.id, h);
    return h;
  };

  measureSubtree(root);

  const layoutNodes: LayoutNode[] = [];
  const layoutEdges: LayoutEdge[] = [];

  const place = (
    n: MindMapNode,
    x: number,
    topY: number,
    branchIndex: number,
  ): LayoutNode => {
    const own = sizeOf(n);
    const totalH = subtreeHeight.get(n.id) ?? own.h;
    const isCollapsed = collapsedIds.has(n.id);
    const y = topY + (totalH - own.h) / 2;

    const placed: LayoutNode = {
      node: n,
      x,
      y,
      w: own.w,
      h: own.h,
      branchIndex,
      collapsed: isCollapsed,
      hiddenDescendants: isCollapsed ? countDescendants(n) : 0,
    };
    layoutNodes.push(placed);

    if (!isCollapsed && n.children.length > 0) {
      let childrenSum = 0;
      for (let i = 0; i < n.children.length; i++) {
        if (i > 0) childrenSum += V_GAP;
        childrenSum += subtreeHeight.get(n.children[i]!.id) ?? sizeOf(n.children[i]!).h;
      }
      let cursorY = topY + (totalH - childrenSum) / 2;
      const childX = x + own.w + H_GAP;

      for (let i = 0; i < n.children.length; i++) {
        const child = n.children[i]!;
        const childBranch = n.depth === 0 ? i % BRANCH_COLOR_COUNT : branchIndex;
        const childH = subtreeHeight.get(child.id) ?? sizeOf(child).h;
        const childPlaced = place(child, childX, cursorY, childBranch);

        const x1 = x + own.w;
        const y1 = y + own.h / 2;
        const x2 = childPlaced.x;
        const y2 = childPlaced.y + childPlaced.h / 2;
        const mx = (x1 + x2) / 2;
        layoutEdges.push({
          id: `${n.id}->${child.id}`,
          parentId: n.id,
          childId: child.id,
          path: `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`,
          branchIndex: childBranch,
        });

        cursorY += childH + V_GAP;
      }
    }

    return placed;
  };

  place(root, 0, 0, 0);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const ln of layoutNodes) {
    if (ln.x < minX) minX = ln.x;
    if (ln.y < minY) minY = ln.y;
    if (ln.x + ln.w > maxX) maxX = ln.x + ln.w;
    if (ln.y + ln.h > maxY) maxY = ln.y + ln.h;
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 200;
    maxY = 100;
  }

  return {
    nodes: layoutNodes,
    edges: layoutEdges,
    bounds: {
      minX,
      minY,
      maxX,
      maxY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
    },
  };
}

function clampScale(s: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
}

export function MindMapCanvas({
  parsed,
  noteRenderContext,
  editable,
  compact = false,
  saving = false,
  badge = null,
  pendingEditNodeId = null,
  onPendingEditHandled,
  onNavigateNote,
  onRenameNode,
  onAddSibling,
  onAddChild,
  onDeleteNode,
  onMoveNode,
  extraToolbarActions,
}: MindMapCanvasProps): JSX.Element {
  const root = parsed.root!;

  // Track collapsed nodes by ID; seed from Enhancing Mindmap ` ^block-id` hints once per root identity.
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const node of Object.values(parsed.nodesById)) {
      if (node.collapsedByBlockId && node.children.length > 0) {
        initial.add(node.id);
      }
    }
    return initial;
  });

  const [selectedId, setSelectedId] = useState<string | null>(root.id);
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const editInputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);

  // Drag-and-drop state (desktop editing only)
  const draggingNodeIdRef = useRef<string | null>(null);
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    nodeId: string;
    position: MindMapMovePosition;
  } | null>(null);

  // Viewport pan & zoom transform
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [transform, setTransform] = useState<{ tx: number; ty: number; scale: number }>({
    tx: 40,
    ty: 40,
    scale: 1,
  });
  const hasFittedRef = useRef(false);

  // Pointer panning & two-finger pinch-to-zoom state
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const panOriginRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origTx: number;
    origTy: number;
  } | null>(null);
  const pinchOriginRef = useRef<{
    dist: number;
    midX: number;
    midY: number;
    origScale: number;
    origTx: number;
    origTy: number;
  } | null>(null);
  const [isPanning, setIsPanning] = useState(false);

  // Measured actual node boxes from DOM
  const nodeElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const [measuredSizes, setMeasuredSizes] = useState<Map<string, NodeSize>>(() => new Map());

  const layout = useMemo(
    () => computeMindMapLayout(root, collapsedIds, measuredSizes),
    [root, collapsedIds, measuredSizes],
  );

  // Keep selectedId valid if tree mutations shift line IDs
  useEffect(() => {
    if (selectedId && !parsed.nodesById[selectedId]) {
      setSelectedId(root.id);
    }
  }, [parsed, root.id, selectedId]);

  // Honor pending auto-edit request after Add Sibling / Add Child splice
  useEffect(() => {
    if (!editable || !pendingEditNodeId) return;
    const node = parsed.nodesById[pendingEditNodeId];
    if (!node || node.kind === 'virtual') return;
    setSelectedId(node.id);
    setEditingNodeId(node.id);
    setEditDraft(node.text);
    onPendingEditHandled?.();
  }, [editable, pendingEditNodeId, parsed, onPendingEditHandled]);

  // Auto-focus & select text when inline editor opens
  useEffect(() => {
    if (!editingNodeId) return;
    const el = editInputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, [editingNodeId]);

  // Measure rendered node boxes after layout renders so Bézier curves & spacing match exact text wraps
  useLayoutEffect(() => {
    let changed = false;
    const next = new Map(measuredSizes);
    for (const [id, el] of nodeElsRef.current) {
      const w = Math.ceil(el.offsetWidth);
      const h = Math.ceil(el.offsetHeight);
      if (w <= 0 || h <= 0) continue;
      const prev = next.get(id);
      if (!prev || Math.abs(prev.w - w) > 1 || Math.abs(prev.h - h) > 1) {
        next.set(id, { w, h });
        changed = true;
      }
    }
    if (changed) {
      setMeasuredSizes(next);
    }
  }, [layout.nodes, measuredSizes]);

  const fitToView = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const vw = el.clientWidth;
    const vh = el.clientHeight;
    if (vw <= 0 || vh <= 0) return;
    const pad = compact ? 28 : 48;
    const availW = Math.max(80, vw - pad * 2);
    const availH = Math.max(80, vh - pad * 2);
    const scale = clampScale(Math.min(availW / layout.bounds.width, availH / layout.bounds.height, 1));
    const tx = (vw - layout.bounds.width * scale) / 2 - layout.bounds.minX * scale;
    const ty = (vh - layout.bounds.height * scale) / 2 - layout.bounds.minY * scale;
    setTransform({ tx, ty, scale });
  }, [compact, layout.bounds]);

  // Fit once on mount once container has non-zero dimensions
  useEffect(() => {
    if (hasFittedRef.current) return;
    const el = viewportRef.current;
    if (!el || el.clientWidth <= 0 || el.clientHeight <= 0) return;
    hasFittedRef.current = true;
    fitToView();
  }, [fitToView]);

  const zoomBy = useCallback((factor: number, anchor?: { x: number; y: number }) => {
    setTransform((prev) => {
      const nextScale = clampScale(prev.scale * factor);
      if (nextScale === prev.scale) return prev;
      const el = viewportRef.current;
      const ax = anchor ? anchor.x : el ? el.clientWidth / 2 : 0;
      const ay = anchor ? anchor.y : el ? el.clientHeight / 2 : 0;
      const ratio = nextScale / prev.scale;
      return {
        scale: nextScale,
        tx: ax - (ax - prev.tx) * ratio,
        ty: ay - (ay - prev.ty) * ratio,
      };
    });
  }, []);

  const toggleCollapse = useCallback((nodeId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }, []);

  const expandAll = useCallback(() => {
    setCollapsedIds(new Set());
  }, []);

  const collapseBranches = useCallback(() => {
    const next = new Set<string>();
    for (const node of Object.values(parsed.nodesById)) {
      if (node.depth >= 1 && node.children.length > 0) {
        next.add(node.id);
      }
    }
    setCollapsedIds(next);
  }, [parsed]);

  // Inline Markdown cache per node ID
  const renderedHtmlById = useMemo(() => {
    const map = new Map<string, string>();
    for (const ln of layout.nodes) {
      map.set(ln.node.id, renderMarkdown(ln.node.text || 'Untitled', null, noteRenderContext));
    }
    return map;
  }, [layout.nodes, noteRenderContext]);

  // ---- Inline Rename --------------------------------------------------------

  const startInlineEdit = useCallback(
    (node: MindMapNode) => {
      if (!editable || node.kind === 'virtual') return;
      setSelectedId(node.id);
      setEditingNodeId(node.id);
      setEditDraft(node.text);
    },
    [editable],
  );

  const commitInlineEdit = useCallback(() => {
    if (!editingNodeId) return;
    const node = parsed.nodesById[editingNodeId];
    const draft = editDraft.trim();
    setEditingNodeId(null);
    if (node && draft && draft !== node.text) {
      onRenameNode?.(node.id, draft);
    }
    viewportRef.current?.focus();
  }, [editDraft, editingNodeId, onRenameNode, parsed]);

  const cancelInlineEdit = useCallback(() => {
    setEditingNodeId(null);
    viewportRef.current?.focus();
  }, []);

  // ---- Pointer Pan & Pinch Zoom ---------------------------------------------

  const handleViewportPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    // Only pan from canvas background (not nodes, buttons, links, or inputs).
    if ((e.target as HTMLElement).closest('.mm-node, .mm-toggle, .mm-toolbar, input, textarea, button, a')) {
      return;
    }
    if (editingNodeId) {
      commitInlineEdit();
    }
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore capture errors in synthetic test events.
    }

    if (activePointersRef.current.size === 2) {
      const pts = [...activePointersRef.current.values()];
      const dx = pts[1]!.x - pts[0]!.x;
      const dy = pts[1]!.y - pts[0]!.y;
      const rect = e.currentTarget.getBoundingClientRect();
      pinchOriginRef.current = {
        dist: Math.max(1, Math.hypot(dx, dy)),
        midX: (pts[0]!.x + pts[1]!.x) / 2 - rect.left,
        midY: (pts[0]!.y + pts[1]!.y) / 2 - rect.top,
        origScale: transform.scale,
        origTx: transform.tx,
        origTy: transform.ty,
      };
      panOriginRef.current = null;
      setIsPanning(true);
    } else if (activePointersRef.current.size === 1) {
      panOriginRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        origTx: transform.tx,
        origTy: transform.ty,
      };
      pinchOriginRef.current = null;
      setIsPanning(true);
    }
  };

  const handleViewportPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    if (!activePointersRef.current.has(e.pointerId)) return;
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointersRef.current.size === 2 && pinchOriginRef.current) {
      const pts = [...activePointersRef.current.values()];
      const dx = pts[1]!.x - pts[0]!.x;
      const dy = pts[1]!.y - pts[0]!.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const origin = pinchOriginRef.current;
      const nextScale = clampScale(origin.origScale * (dist / origin.dist));
      const ratio = nextScale / origin.origScale;
      setTransform({
        scale: nextScale,
        tx: origin.midX - (origin.midX - origin.origTx) * ratio,
        ty: origin.midY - (origin.midY - origin.origTy) * ratio,
      });
      return;
    }

    const pan = panOriginRef.current;
    if (pan && pan.pointerId === e.pointerId) {
      const dx = e.clientX - pan.startX;
      const dy = e.clientY - pan.startY;
      setTransform((prev) => ({
        ...prev,
        tx: pan.origTx + dx,
        ty: pan.origTy + dy,
      }));
    }
  };

  const handleViewportPointerUp = (e: PointerEvent<HTMLDivElement>): void => {
    activePointersRef.current.delete(e.pointerId);
    if (activePointersRef.current.size < 2) {
      pinchOriginRef.current = null;
    }
    if (panOriginRef.current?.pointerId === e.pointerId) {
      panOriginRef.current = null;
    }
    if (activePointersRef.current.size === 0) {
      setIsPanning(false);
    }
  };

  const handleWheel = (e: WheelEvent<HTMLDivElement>): void => {
    // In embedded fenced blocks, require Ctrl/Meta to zoom so page scroll still works naturally.
    // In full-page mind map view, Ctrl/Meta zooms and plain wheel pans the canvas.
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoomBy(factor, { x: e.clientX - rect.left, y: e.clientY - rect.top });
    } else if (!compact) {
      e.preventDefault();
      setTransform((prev) => ({
        ...prev,
        tx: prev.tx - e.deltaX,
        ty: prev.ty - e.deltaY,
      }));
    }
  };

  // ---- Click Delegation for Wikilinks & External Links ----------------------

  const handleNodeContentClick = (e: MouseEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement | null;
    const anchor = target?.closest('a') as HTMLAnchorElement | null;
    if (!anchor) return;

    const notePath = anchor.getAttribute('data-note-path');
    if (notePath) {
      e.preventDefault();
      e.stopPropagation();
      const heading = anchor.getAttribute('data-note-heading') || undefined;
      onNavigateNote?.(notePath, heading, e.metaKey || e.ctrlKey ? { newTab: true } : undefined);
      return;
    }

    const createTarget = anchor.getAttribute('data-note-create');
    if (createTarget) {
      e.preventDefault();
      e.stopPropagation();
      onNavigateNote?.(createTarget);
      return;
    }

    const href = anchor.getAttribute('href');
    if (href && /^https?:\/\//i.test(href)) {
      e.stopPropagation();
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
    }
  };

  // ---- Desktop Keyboard Navigation & Editing Shortcuts ----------------------

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (editingNodeId) return;
    const selected = selectedId ? parsed.nodesById[selectedId] : root;
    if (!selected) return;

    const mod = e.ctrlKey || e.metaKey;

    if (mod && (e.key === '0' || e.key.toLowerCase() === 'e')) {
      e.preventDefault();
      fitToView();
      return;
    }
    if (mod && (e.key === '=' || e.key === '+')) {
      e.preventDefault();
      zoomBy(1.15);
      return;
    }
    if (mod && e.key === '-') {
      e.preventDefault();
      zoomBy(1 / 1.15);
      return;
    }
    if (mod && e.key === '/') {
      if (selected.children.length > 0) {
        e.preventDefault();
        toggleCollapse(selected.id);
      }
      return;
    }

    // Tree navigation (both view and edit modes)
    if (e.key === 'ArrowLeft') {
      if (selected.parentId) {
        e.preventDefault();
        setSelectedId(selected.parentId);
      }
      return;
    }
    if (e.key === 'ArrowRight') {
      if (selected.children.length > 0) {
        e.preventDefault();
        if (collapsedIds.has(selected.id)) {
          toggleCollapse(selected.id);
        }
        setSelectedId(selected.children[0]!.id);
      }
      return;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (selected.parentId) {
        const parent = parsed.nodesById[selected.parentId];
        if (parent && parent.children.length > 1) {
          const idx = parent.children.findIndex((c) => c.id === selected.id);
          const nextIdx = e.key === 'ArrowUp' ? idx - 1 : idx + 1;
          if (nextIdx >= 0 && nextIdx < parent.children.length) {
            e.preventDefault();
            setSelectedId(parent.children[nextIdx]!.id);
          }
        }
      }
      return;
    }

    if (!editable) return;

    // Editing shortcuts (desktop only)
    if (e.key === 'F2' || e.key === ' ') {
      if (selected.kind !== 'virtual') {
        e.preventDefault();
        startInlineEdit(selected);
      }
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      if (collapsedIds.has(selected.id)) {
        toggleCollapse(selected.id);
      }
      onAddChild?.(selected.id);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (selected.parentId !== null) {
        onAddSibling?.(selected.id);
      } else {
        // On the sole root node, Enter safely adds a child so the key always feels responsive.
        if (collapsedIds.has(selected.id)) {
          toggleCollapse(selected.id);
        }
        onAddChild?.(selected.id);
      }
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (selected.kind !== 'virtual' && selected.parentId !== null) {
        e.preventDefault();
        const parent = parsed.nodesById[selected.parentId];
        if (parent) {
          const idx = parent.children.findIndex((c) => c.id === selected.id);
          const fallback =
            parent.children[idx - 1]?.id ?? parent.children[idx + 1]?.id ?? parent.id;
          setSelectedId(fallback);
        }
        onDeleteNode?.(selected.id);
      }
    }
  };

  // ---- Desktop Drag-and-Drop Reparent / Reorder -----------------------------

  const computeDropPosition = (
    e: DragEvent<HTMLDivElement>,
    targetNode: MindMapNode,
  ): MindMapMovePosition => {
    // Sole root or virtual root can only accept drops inside (as children).
    if (targetNode.kind === 'virtual' || targetNode.parentId === null) {
      return 'inside';
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const relY = (e.clientY - rect.top) / Math.max(1, rect.height);
    if (relY < 0.25) return 'before';
    if (relY > 0.75) return 'after';
    return 'inside';
  };

  const handleNodeDragStart = (e: DragEvent<HTMLDivElement>, node: MindMapNode): void => {
    if (!editable || node.kind === 'virtual' || node.parentId === null) {
      e.preventDefault();
      return;
    }
    draggingNodeIdRef.current = node.id;
    setDraggingNodeId(node.id);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', node.id);
  };

  const handleNodeDragOver = (e: DragEvent<HTMLDivElement>, targetNode: MindMapNode): void => {
    if (!editable) return;
    const sourceId = draggingNodeIdRef.current;
    if (!sourceId || isMindMapDescendant(parsed, sourceId, targetNode.id)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const position = computeDropPosition(e, targetNode);
    setDropTarget((prev) =>
      prev && prev.nodeId === targetNode.id && prev.position === position
        ? prev
        : { nodeId: targetNode.id, position },
    );
  };

  const handleNodeDrop = (e: DragEvent<HTMLDivElement>, targetNode: MindMapNode): void => {
    e.preventDefault();
    e.stopPropagation();
    const sourceId = draggingNodeIdRef.current;
    draggingNodeIdRef.current = null;
    setDraggingNodeId(null);
    setDropTarget(null);
    if (!editable || !sourceId || isMindMapDescendant(parsed, sourceId, targetNode.id)) return;
    const position = computeDropPosition(e, targetNode);
    if (position === 'inside' && collapsedIds.has(targetNode.id)) {
      toggleCollapse(targetNode.id);
    }
    onMoveNode?.(sourceId, targetNode.id, position);
  };

  const handleNodeDragEnd = (): void => {
    draggingNodeIdRef.current = null;
    setDraggingNodeId(null);
    setDropTarget(null);
  };

  const selectedNode = selectedId ? (parsed.nodesById[selectedId] ?? null) : null;
  const canEditSelected = editable && Boolean(selectedNode && selectedNode.kind !== 'virtual');
  const canDeleteSelected = editable && Boolean(selectedNode && selectedNode.kind !== 'virtual' && selectedNode.parentId !== null);
  const canAddSiblingSelected = editable && Boolean(selectedNode && selectedNode.parentId !== null);

  // SVG bounding view coordinates cover the full laid-out tree with generous margin
  const svgPad = 40;
  const svgLeft = layout.bounds.minX - svgPad;
  const svgTop = layout.bounds.minY - svgPad;
  const svgWidth = layout.bounds.width + svgPad * 2;
  const svgHeight = layout.bounds.height + svgPad * 2;

  return (
    <div
      className={`mm-canvas-shell${compact ? ' compact' : ''}${editable ? ' editable' : ' readonly'}`}
      data-mindmap-editable={editable ? 'true' : 'false'}
    >
      <div className="mm-toolbar" role="toolbar" aria-label="Mind map controls">
        <div className="mm-toolbar-group">
          <button
            type="button"
            className="notes-btn small"
            onClick={() => zoomBy(1 / 1.2)}
            title="Zoom out"
            aria-label="Zoom out"
          >
            <Icon name="minus" size={14} />
          </button>
          <span className="mm-zoom-label" aria-label="Zoom percentage">
            {Math.round(transform.scale * 100)}%
          </span>
          <button
            type="button"
            className="notes-btn small"
            onClick={() => zoomBy(1.2)}
            title="Zoom in"
            aria-label="Zoom in"
          >
            <Icon name="plus" size={14} />
          </button>
          <button
            type="button"
            className="notes-btn small"
            onClick={fitToView}
            title="Fit mind map to view (Ctrl/Cmd+0)"
          >
            <Icon name="maximize" size={14} />
            <span>Fit</span>
          </button>
          <button
            type="button"
            className="notes-btn small"
            onClick={expandAll}
            title="Expand all branches"
          >
            Expand
          </button>
          <button
            type="button"
            className="notes-btn small"
            onClick={collapseBranches}
            title="Collapse branches"
          >
            Collapse
          </button>
        </div>

        {editable && (
          <div className="mm-toolbar-group mm-toolbar-edit">
            <button
              type="button"
              className="notes-btn small"
              disabled={!selectedNode}
              onClick={() => {
                if (!selectedNode) return;
                if (collapsedIds.has(selectedNode.id)) toggleCollapse(selectedNode.id);
                onAddChild?.(selectedNode.id);
              }}
              title="Add child node (Tab)"
            >
              <Icon name="plus" size={14} />
              <span>Child</span>
            </button>
            <button
              type="button"
              className="notes-btn small"
              disabled={!canAddSiblingSelected}
              onClick={() => {
                if (selectedNode) onAddSibling?.(selectedNode.id);
              }}
              title="Add sibling node (Enter)"
            >
              <span>+ Sibling</span>
            </button>
            <button
              type="button"
              className="notes-btn small"
              disabled={!canEditSelected}
              onClick={() => {
                if (selectedNode) startInlineEdit(selectedNode);
              }}
              title="Rename selected node (Space / double-click)"
            >
              <Icon name="edit" size={14} />
              <span>Rename</span>
            </button>
            <button
              type="button"
              className="notes-btn small danger"
              disabled={!canDeleteSelected}
              onClick={() => {
                if (selectedNode) onDeleteNode?.(selectedNode.id);
              }}
              title="Delete selected node and subtree (Delete)"
            >
              <Icon name="trash" size={14} />
            </button>
          </div>
        )}

        <div className="mm-toolbar-right">
          {saving && <span className="mm-status-pill">Saving…</span>}
          {badge && <span className="mm-badge">{badge}</span>}
          {extraToolbarActions}
        </div>
      </div>

      <div
        ref={viewportRef}
        className={`mm-viewport${isPanning ? ' panning' : ''}`}
        tabIndex={0}
        role="tree"
        aria-label={`Mind map: ${root.text}`}
        onKeyDown={handleKeyDown}
        onPointerDown={handleViewportPointerDown}
        onPointerMove={handleViewportPointerMove}
        onPointerUp={handleViewportPointerUp}
        onPointerCancel={handleViewportPointerUp}
        onWheel={handleWheel}
      >
        <div
          className="mm-stage"
          style={{
            transform: `translate(${transform.tx}px, ${transform.ty}px) scale(${transform.scale})`,
          }}
        >
          <svg
            className="mm-edges-svg"
            style={{ left: `${svgLeft}px`, top: `${svgTop}px` }}
            width={svgWidth}
            height={svgHeight}
            viewBox={`${svgLeft} ${svgTop} ${svgWidth} ${svgHeight}`}
            aria-hidden="true"
          >
            {layout.edges.map((edge) => (
              <path
                key={edge.id}
                d={edge.path}
                className={`mm-edge mm-branch-${edge.branchIndex}`}
              />
            ))}
          </svg>

          {layout.nodes.map((ln) => {
            const { node } = ln;
            const isSelected = selectedId === node.id;
            const isEditing = editable && editingNodeId === node.id;
            const isRoot = node.depth === 0;
            const isDragging = draggingNodeId === node.id;
            const dropPos = dropTarget?.nodeId === node.id ? dropTarget.position : null;
            const canDrag = editable && !isEditing && node.kind !== 'virtual' && node.parentId !== null;
            const html = renderedHtmlById.get(node.id) ?? '';
            const isMultilineEdit = editDraft.includes('\n');

            return (
              <div
                key={node.id}
                ref={(el) => {
                  if (el) nodeElsRef.current.set(node.id, el);
                  else nodeElsRef.current.delete(node.id);
                }}
                role="treeitem"
                aria-level={node.depth + 1}
                aria-selected={isSelected}
                aria-expanded={node.children.length > 0 ? !ln.collapsed : undefined}
                data-mindmap-node-id={node.id}
                data-mindmap-depth={node.depth}
                className={[
                  'mm-node',
                  isRoot ? 'mm-node-root' : `mm-branch-${ln.branchIndex}`,
                  node.kind === 'heading' ? `mm-node-h${node.headingLevel}` : '',
                  node.kind === 'virtual' ? 'mm-node-virtual' : '',
                  isSelected ? 'selected' : '',
                  isEditing ? 'editing' : '',
                  isDragging ? 'dragging' : '',
                  dropPos ? `drop-${dropPos}` : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                style={{ left: `${ln.x}px`, top: `${ln.y}px` }}
                draggable={canDrag}
                onClick={(e) => {
                  e.stopPropagation();
                  if (editingNodeId && editingNodeId !== node.id) {
                    commitInlineEdit();
                  }
                  setSelectedId(node.id);
                  viewportRef.current?.focus();
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  if (editable && node.kind !== 'virtual') {
                    startInlineEdit(node);
                  }
                }}
                onDragStart={(e) => handleNodeDragStart(e, node)}
                onDragOver={(e) => handleNodeDragOver(e, node)}
                onDragLeave={() => {
                  setDropTarget((prev) => (prev?.nodeId === node.id ? null : prev));
                }}
                onDrop={(e) => handleNodeDrop(e, node)}
                onDragEnd={handleNodeDragEnd}
              >
                {isEditing ? (
                  isMultilineEdit ? (
                    <textarea
                      ref={(el) => {
                        editInputRef.current = el;
                      }}
                      className="mm-node-input multiline"
                      value={editDraft}
                      rows={Math.min(6, editDraft.split('\n').length + 1)}
                      aria-label="Edit node text"
                      onChange={(e) => setEditDraft(e.target.value)}
                      onBlur={commitInlineEdit}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          cancelInlineEdit();
                        } else if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          commitInlineEdit();
                        }
                      }}
                    />
                  ) : (
                    <input
                      ref={(el) => {
                        editInputRef.current = el;
                      }}
                      type="text"
                      className="mm-node-input"
                      value={editDraft}
                      aria-label="Edit node text"
                      onChange={(e) => setEditDraft(e.target.value)}
                      onBlur={commitInlineEdit}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          cancelInlineEdit();
                        } else if (e.key === 'Enter') {
                          e.preventDefault();
                          commitInlineEdit();
                        }
                      }}
                    />
                  )
                ) : (
                  <div
                    className="mm-node-content"
                    onClick={handleNodeContentClick}
                    dangerouslySetInnerHTML={{ __html: html }}
                  />
                )}

                {node.children.length > 0 && (
                  <button
                    type="button"
                    className={`mm-toggle mm-branch-${ln.branchIndex}${ln.collapsed ? ' collapsed' : ''}`}
                    title={
                      ln.collapsed
                        ? `Expand ${ln.hiddenDescendants} hidden node${ln.hiddenDescendants === 1 ? '' : 's'}`
                        : 'Collapse branch'
                    }
                    aria-label={ln.collapsed ? 'Expand branch' : 'Collapse branch'}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleCollapse(node.id);
                    }}
                  >
                    {ln.collapsed ? `+${ln.hiddenDescendants}` : '−'}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {editable && !compact && (
        <div className="mm-hint-bar">
          <span>Double-click or Space to rename</span>
          <span>·</span>
          <span>Tab: child</span>
          <span>·</span>
          <span>Enter: sibling</span>
          <span>·</span>
          <span>Delete: remove</span>
          <span>·</span>
          <span>Drag nodes to reparent/reorder</span>
        </div>
      )}
    </div>
  );
}
