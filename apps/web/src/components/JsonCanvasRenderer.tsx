import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type WheelEvent,
} from 'react';
import {
  addCanvasEdge,
  addCanvasFileNode,
  addCanvasGroupNode,
  addCanvasLinkNode,
  addCanvasTextNode,
  CANVAS_COLOR_PRESETS,
  CANVAS_PRESET_COLOR_IDS,
  CANVAS_SIDES,
  canvasNodeSideAnchor,
  computeCanvasBounds,
  computeCanvasEdgeGeometry,
  deleteCanvasEdge,
  deleteCanvasNode,
  inferBestCanvasSide,
  isSafeCanvasUrl,
  MIN_CANVAS_NODE_HEIGHT,
  MIN_CANVAS_NODE_WIDTH,
  moveCanvasNode,
  resizeCanvasNode,
  resolveCanvasColor,
  sideNormal,
  updateCanvasEdge,
  updateCanvasNode,
  type CanvasDocument,
  type CanvasEdge,
  type CanvasNode,
  type CanvasPresetColorId,
  type CanvasSide,
  type DocFileEntry,
} from '@pocketagent/protocol';
import { renderMarkdown, type NoteRenderContext } from '../agent/markdown.js';
import { renderCanvasStaticSvgDataUrl } from '../notes/canvas-svg.js';
import { parseFrontmatter } from '../notes/frontmatter.js';
import { extractHeadingSection } from '../notes/note-markdown.js';
import {
  baseNameOf,
  isImagePath,
  isMarkdownPath,
  resolveWikilinkTarget,
  stripMarkdownExtension,
} from '../notes/wikilink-resolver.js';
import { Icon } from './Icon.js';

/**
 * PA-210 (Notes v2 8): Reusable JSON Canvas 1.0 renderer component.
 *
 * Designed to serve both:
 * - `JsonCanvasView` (full `.canvas` note view: `'interactive'` on desktop,
 *   `'readonly'` on phone)
 * - Story 9 dashboard canvas widgets (`'static'` thumbnail or `'readonly'`
 *   interactive pan/zoom embed)
 *
 * Security invariants:
 * - All Markdown in text and file-preview nodes flows through `renderMarkdown`
 *   (DOMPurify sanitized).
 * - Link nodes NEVER render `<iframe>`; URLs are validated with `isSafeCanvasUrl`
 *   (`http:` / `https:` only).
 * - Group `background` images and file-node images load strictly from the local
 *   vault via `resolveDownloadUrl` (respecting `APP_CSP`).
 */

export type JsonCanvasMode = 'static' | 'readonly' | 'interactive';

export interface JsonCanvasRendererProps {
  document: CanvasDocument;
  mode: JsonCanvasMode;
  vaultId: string;
  canvasPath?: string | null;
  entries: readonly DocFileEntry[];
  /** Optional pre-loaded note contents keyed by vault-relative path for file node previews. */
  filePreviews?: ReadonlyMap<string, string>;
  /** Optional lazy loader invoked for markdown file nodes missing from `filePreviews`. */
  onLoadFilePreview?: (relPath: string) => Promise<string | null>;
  /** Resolves an inline vault download URL for image file nodes & group backgrounds. */
  resolveDownloadUrl: (relPath: string, inline?: boolean) => string;
  onNavigateNote?: (targetPath: string, heading?: string, opts?: { newTab?: boolean }) => void;
  onChangeDocument?: (next: CanvasDocument) => void;
  /** Optional click handler when `mode === 'static'` (e.g. dashboard widget open). */
  onOpenCanvas?: () => void;
  /** Compact height and toolbar chrome for embedded widgets. */
  compact?: boolean;
  /** Optional status pill displayed in the toolbar (e.g. Saving / Saved / View-only). */
  statusBadge?: JSX.Element | null;
  /** Optional extra toolbar controls (e.g. Save button). */
  extraToolbarActions?: JSX.Element | null;
  className?: string;
}

interface ViewportTransform {
  tx: number;
  ty: number;
  scale: number;
}

type ResizeCorner = 'nw' | 'ne' | 'sw' | 'se';

interface DragMoveState {
  nodeId: string;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  origX: number;
  origY: number;
  currentX: number;
  currentY: number;
  moved: boolean;
}

interface DragResizeState {
  nodeId: string;
  corner: ResizeCorner;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  origX: number;
  origY: number;
  origW: number;
  origH: number;
  currentRect: { x: number; y: number; width: number; height: number };
}

interface DragEdgeState {
  fromNodeId: string;
  fromSide: CanvasSide;
  pointerId: number;
  worldX: number;
  worldY: number;
  hoverNodeId: string | null;
  hoverSide: CanvasSide | null;
}

const MIN_SCALE = 0.15;
const MAX_SCALE = 2.5;
const MAX_FILE_PREVIEW_CHARS = 8_000;

function clampScale(s: number): number {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, s));
}

function parseUrlParts(url: string): { host: string; displayPath: string } {
  try {
    const u = new URL(url);
    const pathPart = `${u.pathname === '/' ? '' : u.pathname}${u.search}${u.hash}`;
    return { host: u.hostname, displayPath: pathPart || u.origin };
  } catch {
    return { host: url, displayPath: '' };
  }
}

function resolveFileNodePath(
  rawFile: string,
  entries: readonly DocFileEntry[],
  canvasPath: string | null | undefined,
): string | null {
  const cleaned = rawFile.trim().replace(/^\/+/, '');
  if (!cleaned) return null;
  const exact = entries.find((e) => !e.isDir && e.path === cleaned);
  if (exact) return exact.path;
  const exactCI = entries.find((e) => !e.isDir && e.path.toLowerCase() === cleaned.toLowerCase());
  if (exactCI) return exactCI.path;
  const wiki = resolveWikilinkTarget(cleaned, entries, canvasPath ?? null);
  return wiki.resolved ? wiki.path : null;
}

export function JsonCanvasRenderer({
  document: canvasDoc,
  mode,
  canvasPath = null,
  entries,
  filePreviews,
  onLoadFilePreview,
  resolveDownloadUrl,
  onNavigateNote,
  onChangeDocument,
  onOpenCanvas,
  compact = false,
  statusBadge = null,
  extraToolbarActions = null,
  className,
}: JsonCanvasRendererProps): JSX.Element {
  const interactive = mode === 'interactive';
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const [transform, setTransform] = useState<ViewportTransform>({ tx: 0, ty: 0, scale: 1 });
  const transformRef = useRef(transform);
  transformRef.current = transform;

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');

  // Inline popovers for adding File / Link nodes in interactive mode
  const [addFileOpen, setAddFileOpen] = useState(false);
  const [addFileQuery, setAddFileQuery] = useState('');
  const [addLinkOpen, setAddLinkOpen] = useState(false);
  const [addLinkUrl, setAddLinkUrl] = useState('https://');
  const [addLinkError, setAddLinkError] = useState<string | null>(null);

  // Live interaction overlays (60fps local state, committed on pointerup)
  const [dragMove, setDragMove] = useState<DragMoveState | null>(null);
  const [dragResize, setDragResize] = useState<DragResizeState | null>(null);
  const [dragEdge, setDragEdge] = useState<DragEdgeState | null>(null);

  // Local cache for lazily loaded markdown file-node previews
  const [loadedPreviews, setLoadedPreviews] = useState<Map<string, string>>(() => new Map());
  const requestedPreviewsRef = useRef<Set<string>>(new Set());

  // Pan & touch pinch tracking
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const panStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origTx: number;
    origTy: number;
    moved: boolean;
  } | null>(null);
  const pinchStateRef = useRef<{
    dist: number;
    midX: number;
    midY: number;
    origScale: number;
    origTx: number;
    origTy: number;
  } | null>(null);
  const hasFittedPathRef = useRef<string | null>(null);

  const mergedPreviews = useMemo(() => {
    if (!filePreviews || filePreviews.size === 0) return loadedPreviews;
    const map = new Map<string, string>(loadedPreviews);
    filePreviews.forEach((v, k) => map.set(k, v));
    return map;
  }, [filePreviews, loadedPreviews]);

  // Clear selection when canvas path changes
  useEffect(() => {
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setEditingNodeId(null);
    setAddFileOpen(false);
    setAddLinkOpen(false);
  }, [canvasPath]);

  // Lazily fetch markdown file previews for file nodes
  useEffect(() => {
    if (mode === 'static' || !onLoadFilePreview) return;
    let cancelled = false;
    const toFetch: string[] = [];

    for (const node of canvasDoc.nodes) {
      if (node.type !== 'file' || typeof node.file !== 'string') continue;
      const resolved = resolveFileNodePath(node.file, entries, canvasPath);
      if (!resolved || !isMarkdownPath(resolved)) continue;
      if (mergedPreviews.has(resolved) || requestedPreviewsRef.current.has(resolved)) continue;
      requestedPreviewsRef.current.add(resolved);
      toFetch.push(resolved);
    }

    if (toFetch.length === 0) return;

    void Promise.all(
      toFetch.map(async (relPath) => {
        try {
          const text = await onLoadFilePreview(relPath);
          if (!cancelled && text !== null) {
            setLoadedPreviews((prev) => {
              const next = new Map(prev);
              next.set(relPath, text.slice(0, MAX_FILE_PREVIEW_CHARS));
              return next;
            });
          }
        } catch {
          // Non-fatal: file node remains clickable even if preview fails.
        }
      }),
    );

    return () => {
      cancelled = true;
    };
  }, [canvasDoc.nodes, canvasPath, entries, mergedPreviews, mode, onLoadFilePreview]);

  // Effective nodes incorporating live drag/resize preview geometry
  const effectiveNodes = useMemo<CanvasNode[]>(() => {
    if (!dragMove && !dragResize) return canvasDoc.nodes;
    return canvasDoc.nodes.map((node) => {
      if (dragMove && node.id === dragMove.nodeId) {
        return { ...node, x: dragMove.currentX, y: dragMove.currentY };
      }
      if (dragResize && node.id === dragResize.nodeId) {
        return { ...node, ...dragResize.currentRect };
      }
      return node;
    });
  }, [canvasDoc.nodes, dragMove, dragResize]);

  const effectiveNodeById = useMemo(() => {
    const map = new Map<string, CanvasNode>();
    for (const n of effectiveNodes) map.set(n.id, n);
    return map;
  }, [effectiveNodes]);

  const noteRenderContext = useMemo<NoteRenderContext>(
    () => ({
      entries,
      sourcePath: canvasPath,
      resolveDownloadUrl,
    }),
    [canvasPath, entries, resolveDownloadUrl],
  );

  // ---- Viewport Fit & Zoom --------------------------------------------------

  const fitToView = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const vw = el.clientWidth;
    const vh = el.clientHeight;
    if (vw <= 0 || vh <= 0) return;
    const bounds = computeCanvasBounds(canvasDoc);
    if (!bounds) {
      setTransform({ tx: Math.round(vw / 2), ty: Math.round(vh / 2), scale: 1 });
      return;
    }
    const pad = compact ? 28 : 56;
    const availW = Math.max(80, vw - pad * 2);
    const availH = Math.max(80, vh - pad * 2);
    const scale = clampScale(Math.min(availW / bounds.width, availH / bounds.height, 1.05));
    const tx = (vw - bounds.width * scale) / 2 - bounds.minX * scale;
    const ty = (vh - bounds.height * scale) / 2 - bounds.minY * scale;
    setTransform({ tx, ty, scale });
  }, [canvasDoc, compact]);

  // Auto-fit once per opened canvas once the container has non-zero dimensions
  useLayoutEffect(() => {
    if (mode === 'static') return;
    const fitKey = canvasPath ?? '__inline__';
    if (hasFittedPathRef.current === fitKey) return;
    const el = viewportRef.current;
    if (!el || el.clientWidth <= 0 || el.clientHeight <= 0) return;
    hasFittedPathRef.current = fitKey;
    fitToView();
  }, [canvasPath, fitToView, mode]);

  useEffect(() => {
    if (mode === 'static') return;
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const fitKey = canvasPath ?? '__inline__';
    const ro = new ResizeObserver(() => {
      if (hasFittedPathRef.current !== fitKey && el.clientWidth > 0 && el.clientHeight > 0) {
        hasFittedPathRef.current = fitKey;
        fitToView();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [canvasPath, fitToView, mode]);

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

  const resetZoom = useCallback(() => {
    setTransform((prev) => {
      const el = viewportRef.current;
      const ax = el ? el.clientWidth / 2 : 0;
      const ay = el ? el.clientHeight / 2 : 0;
      const ratio = 1 / prev.scale;
      return {
        scale: 1,
        tx: ax - (ax - prev.tx) * ratio,
        ty: ay - (ay - prev.ty) * ratio,
      };
    });
  }, []);

  const clientToWorld = useCallback((clientX: number, clientY: number): { x: number; y: number } => {
    const el = viewportRef.current;
    const rect = el?.getBoundingClientRect();
    const lx = rect ? clientX - rect.left : clientX;
    const ly = rect ? clientY - rect.top : clientY;
    const { tx, ty, scale } = transformRef.current;
    return { x: (lx - tx) / scale, y: (ly - ty) / scale };
  }, []);

  const viewportCenterWorld = useCallback((): { x: number; y: number } => {
    const el = viewportRef.current;
    const vw = el ? el.clientWidth : 640;
    const vh = el ? el.clientHeight : 420;
    const { tx, ty, scale } = transformRef.current;
    return {
      x: Math.round((vw / 2 - tx) / scale),
      y: Math.round((vh / 2 - ty) / scale),
    };
  }, []);

  // ---- Document Mutations ---------------------------------------------------

  const commitDoc = useCallback(
    (next: CanvasDocument) => {
      if (!interactive || !onChangeDocument) return;
      if (next === canvasDoc) return;
      onChangeDocument(next);
    },
    [canvasDoc, interactive, onChangeDocument],
  );

  const handleAddTextNode = useCallback(() => {
    if (!interactive) return;
    const center = viewportCenterWorld();
    const offset = (canvasDoc.nodes.length % 5) * 24;
    const { document: nextDoc, node } = addCanvasTextNode(canvasDoc, {
      x: center.x - 130 + offset,
      y: center.y - 70 + offset,
      width: 260,
      height: 140,
      text: '',
    });
    commitDoc(nextDoc);
    setSelectedEdgeId(null);
    setSelectedNodeId(node.id);
    setEditingNodeId(node.id);
    setEditDraft('');
  }, [canvasDoc, commitDoc, interactive, viewportCenterWorld]);

  const handleAddFileNode = useCallback(
    (relPath: string) => {
      if (!interactive) return;
      const center = viewportCenterWorld();
      const offset = (canvasDoc.nodes.length % 5) * 24;
      const { document: nextDoc, node } = addCanvasFileNode(canvasDoc, {
        x: center.x - 160 + offset,
        y: center.y - 120 + offset,
        width: 320,
        height: isImagePath(relPath) ? 240 : 260,
        file: relPath,
      });
      commitDoc(nextDoc);
      setAddFileOpen(false);
      setAddFileQuery('');
      setSelectedEdgeId(null);
      setSelectedNodeId(node.id);
    },
    [canvasDoc, commitDoc, interactive, viewportCenterWorld],
  );

  const handleAddLinkNode = useCallback(() => {
    if (!interactive) return;
    const trimmed = addLinkUrl.trim();
    if (!isSafeCanvasUrl(trimmed)) {
      setAddLinkError('Enter a valid http:// or https:// URL.');
      return;
    }
    const center = viewportCenterWorld();
    const offset = (canvasDoc.nodes.length % 5) * 24;
    const { document: nextDoc, node } = addCanvasLinkNode(canvasDoc, {
      x: center.x - 150 + offset,
      y: center.y - 60 + offset,
      url: trimmed,
    });
    commitDoc(nextDoc);
    setAddLinkOpen(false);
    setAddLinkUrl('https://');
    setAddLinkError(null);
    setSelectedEdgeId(null);
    setSelectedNodeId(node.id);
  }, [addLinkUrl, canvasDoc, commitDoc, interactive, viewportCenterWorld]);

  const handleAddGroupNode = useCallback(() => {
    if (!interactive) return;
    const center = viewportCenterWorld();
    const { document: nextDoc, node } = addCanvasGroupNode(canvasDoc, {
      x: center.x - 210,
      y: center.y - 150,
      width: 420,
      height: 300,
      label: 'Group',
    });
    commitDoc(nextDoc);
    setSelectedEdgeId(null);
    setSelectedNodeId(node.id);
  }, [canvasDoc, commitDoc, interactive, viewportCenterWorld]);

  const handleDeleteSelected = useCallback(() => {
    if (!interactive) return;
    if (selectedNodeId) {
      commitDoc(deleteCanvasNode(canvasDoc, selectedNodeId));
      setSelectedNodeId(null);
      setEditingNodeId(null);
    } else if (selectedEdgeId) {
      commitDoc(deleteCanvasEdge(canvasDoc, selectedEdgeId));
      setSelectedEdgeId(null);
    }
  }, [canvasDoc, commitDoc, interactive, selectedEdgeId, selectedNodeId]);

  // ---- Inline Text / Group Label Editing ------------------------------------

  const startEditingNode = useCallback(
    (node: CanvasNode) => {
      if (!interactive) return;
      if (node.type === 'text') {
        setSelectedNodeId(node.id);
        setSelectedEdgeId(null);
        setEditingNodeId(node.id);
        setEditDraft(typeof node.text === 'string' ? node.text : '');
      } else if (node.type === 'group') {
        setSelectedNodeId(node.id);
        setSelectedEdgeId(null);
        setEditingNodeId(node.id);
        setEditDraft(typeof node.label === 'string' ? node.label : '');
      }
    },
    [interactive],
  );

  const commitInlineEdit = useCallback(() => {
    if (!editingNodeId) return;
    const target = canvasDoc.nodes.find((n) => n.id === editingNodeId);
    setEditingNodeId(null);
    if (!target) return;
    if (target.type === 'text') {
      commitDoc(updateCanvasNode(canvasDoc, target.id, { text: editDraft }));
    } else if (target.type === 'group') {
      commitDoc(updateCanvasNode(canvasDoc, target.id, { label: editDraft.trim() || null }));
    }
  }, [canvasDoc, commitDoc, editDraft, editingNodeId]);

  // ---- Stage Pointer & Wheel Handlers ---------------------------------------

  const handleWheel = useCallback(
    (e: WheelEvent<HTMLDivElement>) => {
      if (mode === 'static') return;
      const el = viewportRef.current;
      if (!el) return;
      // Allow inner scrollable text/file cards to scroll vertically unless Ctrl/Cmd is held
      const target = e.target as HTMLElement | null;
      const scrollable = target?.closest('.json-canvas-node-scroll');
      if (scrollable && !e.ctrlKey && !e.metaKey) {
        const canScrollY = scrollable.scrollHeight > scrollable.clientHeight + 1;
        if (canScrollY) return;
      }

      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const rect = el.getBoundingClientRect();
        const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
        zoomBy(factor, { x: e.clientX - rect.left, y: e.clientY - rect.top });
      } else {
        setTransform((prev) => ({
          ...prev,
          tx: prev.tx - e.deltaX,
          ty: prev.ty - e.deltaY,
        }));
      }
    },
    [mode, zoomBy],
  );

  const handleStagePointerDown = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (mode === 'static') return;
      // Only start stage pan when clicking empty canvas background (or middle button)
      const target = e.target as HTMLElement | null;
      const isControl = Boolean(
        target?.closest(
          '.json-canvas-node, .json-canvas-edge-hit, .json-canvas-edge-label, .json-canvas-inspector, .json-canvas-popover',
        ),
      );

      activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (activePointersRef.current.size === 2) {
        const pts = [...activePointersRef.current.values()];
        const p1 = pts[0]!;
        const p2 = pts[1]!;
        const rect = viewportRef.current?.getBoundingClientRect();
        const midX = (p1.x + p2.x) / 2 - (rect?.left ?? 0);
        const midY = (p1.y + p2.y) / 2 - (rect?.top ?? 0);
        pinchStateRef.current = {
          dist: Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y)),
          midX,
          midY,
          origScale: transformRef.current.scale,
          origTx: transformRef.current.tx,
          origTy: transformRef.current.ty,
        };
        panStateRef.current = null;
        return;
      }

      if (isControl && e.button !== 1) return;
      if (e.button !== 0 && e.button !== 1) return;

      e.currentTarget.setPointerCapture?.(e.pointerId);
      panStateRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        origTx: transformRef.current.tx,
        origTy: transformRef.current.ty,
        moved: false,
      };
    },
    [mode],
  );

  const handleStagePointerMove = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (mode === 'static') return;

      if (activePointersRef.current.has(e.pointerId)) {
        activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }

      // 2-finger pinch-zoom on touch screens
      if (pinchStateRef.current && activePointersRef.current.size === 2) {
        const pts = [...activePointersRef.current.values()];
        const p1 = pts[0]!;
        const p2 = pts[1]!;
        const rect = viewportRef.current?.getBoundingClientRect();
        const midX = (p1.x + p2.x) / 2 - (rect?.left ?? 0);
        const midY = (p1.y + p2.y) / 2 - (rect?.top ?? 0);
        const dist = Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y));
        const ps = pinchStateRef.current;
        const nextScale = clampScale(ps.origScale * (dist / ps.dist));
        const ratio = nextScale / ps.origScale;
        setTransform({
          scale: nextScale,
          tx: midX - (ps.midX - ps.origTx) * ratio,
          ty: midY - (ps.midY - ps.origTy) * ratio,
        });
        return;
      }

      // Live node drag move
      if (dragMove && dragMove.pointerId === e.pointerId) {
        const scale = transformRef.current.scale;
        const dx = (e.clientX - dragMove.startClientX) / scale;
        const dy = (e.clientY - dragMove.startClientY) / scale;
        const moved = dragMove.moved || Math.hypot(e.clientX - dragMove.startClientX, e.clientY - dragMove.startClientY) > 4;
        setDragMove({
          ...dragMove,
          currentX: Math.round(dragMove.origX + dx),
          currentY: Math.round(dragMove.origY + dy),
          moved,
        });
        return;
      }

      // Live node resize
      if (dragResize && dragResize.pointerId === e.pointerId) {
        const scale = transformRef.current.scale;
        const dx = (e.clientX - dragResize.startClientX) / scale;
        const dy = (e.clientY - dragResize.startClientY) / scale;
        const minW = Math.max(MIN_CANVAS_NODE_WIDTH, 120);
        const minH = Math.max(MIN_CANVAS_NODE_HEIGHT, 60);
        let x = dragResize.origX;
        let y = dragResize.origY;
        let width = dragResize.origW;
        let height = dragResize.origH;

        if (dragResize.corner === 'se' || dragResize.corner === 'ne') {
          width = Math.max(minW, Math.round(dragResize.origW + dx));
        } else {
          const nextW = Math.max(minW, Math.round(dragResize.origW - dx));
          x = dragResize.origX + (dragResize.origW - nextW);
          width = nextW;
        }
        if (dragResize.corner === 'se' || dragResize.corner === 'sw') {
          height = Math.max(minH, Math.round(dragResize.origH + dy));
        } else {
          const nextH = Math.max(minH, Math.round(dragResize.origH - dy));
          y = dragResize.origY + (dragResize.origH - nextH);
          height = nextH;
        }

        setDragResize({
          ...dragResize,
          currentRect: { x, y, width, height },
        });
        return;
      }

      // Live edge connection drag
      if (dragEdge && dragEdge.pointerId === e.pointerId) {
        const world = clientToWorld(e.clientX, e.clientY);
        // Hit-test target node under cursor (excluding source node)
        let hoverNode: CanvasNode | null = null;
        for (let i = effectiveNodes.length - 1; i >= 0; i--) {
          const n = effectiveNodes[i]!;
          if (n.id === dragEdge.fromNodeId) continue;
          if (
            world.x >= n.x - 14 &&
            world.x <= n.x + n.width + 14 &&
            world.y >= n.y - 14 &&
            world.y <= n.y + n.height + 14
          ) {
            hoverNode = n;
            break;
          }
        }
        let hoverSide: CanvasSide | null = null;
        if (hoverNode) {
          // Pick closest side of hoverNode to cursor
          let bestDist = Infinity;
          for (const side of CANVAS_SIDES) {
            const anchor = canvasNodeSideAnchor(hoverNode, side);
            const d = Math.hypot(world.x - anchor.x, world.y - anchor.y);
            if (d < bestDist) {
              bestDist = d;
              hoverSide = side;
            }
          }
        }
        setDragEdge({
          ...dragEdge,
          worldX: world.x,
          worldY: world.y,
          hoverNodeId: hoverNode?.id ?? null,
          hoverSide,
        });
        return;
      }

      // Stage pan
      const pan = panStateRef.current;
      if (pan && pan.pointerId === e.pointerId) {
        const dx = e.clientX - pan.startX;
        const dy = e.clientY - pan.startY;
        if (!pan.moved && Math.hypot(dx, dy) > 4) {
          pan.moved = true;
        }
        setTransform((prev) => ({
          ...prev,
          tx: pan.origTx + dx,
          ty: pan.origTy + dy,
        }));
      }
    },
    [clientToWorld, dragEdge, dragMove, dragResize, effectiveNodes, mode],
  );

  const handleStagePointerUp = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      activePointersRef.current.delete(e.pointerId);
      if (activePointersRef.current.size < 2) {
        pinchStateRef.current = null;
      }

      if (dragMove && dragMove.pointerId === e.pointerId) {
        const finished = dragMove;
        setDragMove(null);
        if (finished.moved) {
          commitDoc(moveCanvasNode(canvasDoc, finished.nodeId, finished.currentX, finished.currentY));
        }
        return;
      }

      if (dragResize && dragResize.pointerId === e.pointerId) {
        const finished = dragResize;
        setDragResize(null);
        commitDoc(resizeCanvasNode(canvasDoc, finished.nodeId, finished.currentRect));
        return;
      }

      if (dragEdge && dragEdge.pointerId === e.pointerId) {
        const finished = dragEdge;
        setDragEdge(null);
        if (finished.hoverNodeId && finished.hoverNodeId !== finished.fromNodeId) {
          const fromNode = effectiveNodeById.get(finished.fromNodeId);
          const toNode = effectiveNodeById.get(finished.hoverNodeId);
          const toSide =
            finished.hoverSide ??
            (fromNode && toNode ? inferBestCanvasSide(toNode, fromNode) : undefined);
          const { document: nextDoc, edge } = addCanvasEdge(canvasDoc, {
            fromNode: finished.fromNodeId,
            fromSide: finished.fromSide,
            toNode: finished.hoverNodeId,
            ...(toSide ? { toSide } : {}),
          });
          commitDoc(nextDoc);
          setSelectedNodeId(null);
          setSelectedEdgeId(edge.id);
        }
        return;
      }

      const pan = panStateRef.current;
      if (pan && pan.pointerId === e.pointerId) {
        panStateRef.current = null;
        if (!pan.moved) {
          setSelectedNodeId(null);
          setSelectedEdgeId(null);
          setAddFileOpen(false);
          setAddLinkOpen(false);
          if (editingNodeId) {
            commitInlineEdit();
          }
        }
      }
    },
    [canvasDoc, commitDoc, commitInlineEdit, dragEdge, dragMove, dragResize, editingNodeId, effectiveNodeById],
  );

  // ---- Node Pointer Handlers ------------------------------------------------

  const handleNodePointerDown = useCallback(
    (node: CanvasNode, e: PointerEvent<HTMLDivElement>) => {
      if (mode === 'static') return;
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('a, button, textarea, input, .json-canvas-port, .json-canvas-resize-handle')) {
        return;
      }
      if (editingNodeId === node.id) return;

      e.stopPropagation();
      if (editingNodeId) commitInlineEdit();

      if (!interactive) {
        // In readonly mode (including phone), allow panning from anywhere if pointer moves;
        // simple tap on a file node opens it via onClick.
        activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
        panStateRef.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          origTx: transformRef.current.tx,
          origTy: transformRef.current.ty,
          moved: false,
        };
        return;
      }

      setSelectedEdgeId(null);
      setSelectedNodeId(node.id);
      setAddFileOpen(false);
      setAddLinkOpen(false);
      viewportRef.current?.setPointerCapture?.(e.pointerId);
      setDragMove({
        nodeId: node.id,
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        origX: node.x,
        origY: node.y,
        currentX: node.x,
        currentY: node.y,
        moved: false,
      });
    },
    [commitInlineEdit, editingNodeId, interactive, mode],
  );

  const handleResizePointerDown = useCallback(
    (node: CanvasNode, corner: ResizeCorner, e: PointerEvent<HTMLButtonElement>) => {
      if (!interactive || e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      viewportRef.current?.setPointerCapture?.(e.pointerId);
      setSelectedNodeId(node.id);
      setSelectedEdgeId(null);
      setDragResize({
        nodeId: node.id,
        corner,
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        origX: node.x,
        origY: node.y,
        origW: node.width,
        origH: node.height,
        currentRect: { x: node.x, y: node.y, width: node.width, height: node.height },
      });
    },
    [interactive],
  );

  const handlePortPointerDown = useCallback(
    (node: CanvasNode, side: CanvasSide, e: PointerEvent<HTMLButtonElement>) => {
      if (!interactive || e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      viewportRef.current?.setPointerCapture?.(e.pointerId);
      const anchor = canvasNodeSideAnchor(node, side);
      setDragEdge({
        fromNodeId: node.id,
        fromSide: side,
        pointerId: e.pointerId,
        worldX: anchor.x,
        worldY: anchor.y,
        hoverNodeId: null,
        hoverSide: null,
      });
    },
    [interactive],
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (mode === 'static') return;
      const target = e.target as HTMLElement | null;
      const inEditableField = Boolean(target?.closest('textarea, input, select'));
      if (inEditableField) return;

      if (e.key === 'Escape') {
        setSelectedNodeId(null);
        setSelectedEdgeId(null);
        setAddFileOpen(false);
        setAddLinkOpen(false);
        return;
      }

      if (interactive && (e.key === 'Delete' || e.key === 'Backspace')) {
        if (selectedNodeId || selectedEdgeId) {
          e.preventDefault();
          handleDeleteSelected();
        }
      }
    },
    [handleDeleteSelected, interactive, mode, selectedEdgeId, selectedNodeId],
  );

  const handleMarkdownBodyClick = useCallback(
    (e: MouseEvent<HTMLElement>) => {
      const target = e.target as HTMLElement | null;
      const link = target?.closest<HTMLAnchorElement>('a.note-wikilink');
      if (!link) return;
      const targetPath = link.getAttribute('data-note-path');
      const heading = link.getAttribute('data-note-heading') ?? undefined;
      if (targetPath && onNavigateNote) {
        e.preventDefault();
        e.stopPropagation();
        onNavigateNote(targetPath, heading, e.metaKey || e.ctrlKey ? { newTab: true } : undefined);
      }
    },
    [onNavigateNote],
  );

  // ---- Static Mode (for dashboard thumbnails / read-only static embeds) -----

  const staticSvgUrl = useMemo(
    () => (mode === 'static' ? renderCanvasStaticSvgDataUrl(canvasDoc) : null),
    [canvasDoc, mode],
  );

  if (mode === 'static') {
    return (
      <div
        className={`json-canvas-static${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}
        data-canvas-mode="static"
      >
        {staticSvgUrl ? (
          onOpenCanvas ? (
            <button
              type="button"
              className="json-canvas-static-btn"
              onClick={onOpenCanvas}
              title="Open canvas"
            >
              <img src={staticSvgUrl} alt="Canvas preview" className="json-canvas-static-img" loading="lazy" />
            </button>
          ) : (
            <img src={staticSvgUrl} alt="Canvas preview" className="json-canvas-static-img" loading="lazy" />
          )
        ) : (
          <div className="json-canvas-static-empty">Empty canvas</div>
        )}
      </div>
    );
  }

  // ---- Computed Visuals for Interactive / Read-only Mode --------------------

  const selectedNode = selectedNodeId ? canvasDoc.nodes.find((n) => n.id === selectedNodeId) ?? null : null;
  const selectedEdge = selectedEdgeId ? canvasDoc.edges.find((e) => e.id === selectedEdgeId) ?? null : null;

  const filteredVaultFiles = useMemo(() => {
    if (!addFileOpen) return [];
    const q = addFileQuery.trim().toLowerCase();
    return entries
      .filter((e) => !e.isDir && (isMarkdownPath(e.path) || isImagePath(e.path)))
      .filter((e) => !q || e.path.toLowerCase().includes(q))
      .slice(0, 40);
  }, [addFileOpen, addFileQuery, entries]);

  const draftEdgePreview = useMemo(() => {
    if (!dragEdge) return null;
    const fromNode = effectiveNodeById.get(dragEdge.fromNodeId);
    if (!fromNode) return null;
    const from = canvasNodeSideAnchor(fromNode, dragEdge.fromSide);
    const to =
      dragEdge.hoverNodeId && dragEdge.hoverSide
        ? (() => {
            const target = effectiveNodeById.get(dragEdge.hoverNodeId);
            return target ? canvasNodeSideAnchor(target, dragEdge.hoverSide) : { x: dragEdge.worldX, y: dragEdge.worldY };
          })()
        : { x: dragEdge.worldX, y: dragEdge.worldY };
    const nFrom = sideNormal(dragEdge.fromSide);
    const dist = Math.hypot(to.x - from.x, to.y - from.y);
    const offset = Math.max(36, Math.min(160, dist * 0.35));
    const cp1 = { x: from.x + nFrom.x * offset, y: from.y + nFrom.y * offset };
    const cp2 = dragEdge.hoverSide
      ? {
          x: to.x + sideNormal(dragEdge.hoverSide).x * offset,
          y: to.y + sideNormal(dragEdge.hoverSide).y * offset,
        }
      : { x: to.x - nFrom.x * offset * 0.5, y: to.y - nFrom.y * offset * 0.5 };
    return `M ${from.x.toFixed(1)} ${from.y.toFixed(1)} C ${cp1.x.toFixed(1)} ${cp1.y.toFixed(1)}, ${cp2.x.toFixed(1)} ${cp2.y.toFixed(1)}, ${to.x.toFixed(1)} ${to.y.toFixed(1)}`;
  }, [dragEdge, effectiveNodeById]);

  const gridStep = Math.max(12, 24 * transform.scale);

  return (
    <div
      className={`json-canvas-renderer${compact ? ' is-compact' : ''}${interactive ? ' is-interactive' : ' is-readonly'}${className ? ` ${className}` : ''}`}
      data-canvas-mode={mode}
    >
      {/* Toolbar */}
      <div className="json-canvas-toolbar" role="toolbar" aria-label="Canvas controls">
        <div className="json-canvas-toolbar-group">
          <button
            type="button"
            className="notes-btn small"
            onClick={() => zoomBy(1 / 1.2)}
            title="Zoom out"
            aria-label="Zoom out"
          >
            <Icon name="minus" size={14} />
          </button>
          <button
            type="button"
            className="notes-btn small json-canvas-zoom-readout"
            onClick={resetZoom}
            title="Reset zoom to 100%"
          >
            {Math.round(transform.scale * 100)}%
          </button>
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
            title="Fit canvas to view"
            aria-label="Fit canvas to view"
          >
            <Icon name="maximize" size={14} />
            <span>Fit</span>
          </button>
        </div>

        {interactive && (
          <div className="json-canvas-toolbar-group">
            <button
              type="button"
              className="notes-btn small"
              onClick={handleAddTextNode}
              title="Add text card"
            >
              <Icon name="plus" size={13} />
              <span>Text</span>
            </button>
            <button
              type="button"
              className={`notes-btn small${addFileOpen ? ' active' : ''}`}
              onClick={() => {
                setAddFileOpen((v) => !v);
                setAddLinkOpen(false);
              }}
              title="Add vault note or image"
            >
              <Icon name="file" size={13} />
              <span>File</span>
            </button>
            <button
              type="button"
              className={`notes-btn small${addLinkOpen ? ' active' : ''}`}
              onClick={() => {
                setAddLinkOpen((v) => !v);
                setAddFileOpen(false);
                setAddLinkError(null);
              }}
              title="Add web link card"
            >
              <Icon name="link" size={13} />
              <span>Link</span>
            </button>
            <button
              type="button"
              className="notes-btn small"
              onClick={handleAddGroupNode}
              title="Add group container"
            >
              <Icon name="folder" size={13} />
              <span>Group</span>
            </button>
          </div>
        )}

        <span className="spacer" />

        <div className="json-canvas-toolbar-group">
          {statusBadge}
          {extraToolbarActions}
        </div>
      </div>

      {/* Interactive Canvas Viewport */}
      <div
        ref={viewportRef}
        className={`json-canvas-stage${dragEdge ? ' is-connecting' : ''}`}
        tabIndex={0}
        role="region"
        aria-label="JSON Canvas workspace"
        style={{
          backgroundSize: `${gridStep}px ${gridStep}px`,
          backgroundPosition: `${transform.tx}px ${transform.ty}px`,
        }}
        onWheel={handleWheel}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerUp}
        onKeyDown={handleKeyDown}
      >
        {/* Add File Popover */}
        {interactive && addFileOpen && (
          <div
            className="json-canvas-popover"
            role="dialog"
            aria-label="Add file node"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="json-canvas-popover-head">
              <strong>Add vault file</strong>
              <button
                type="button"
                className="notes-btn small"
                onClick={() => setAddFileOpen(false)}
                aria-label="Close"
              >
                <Icon name="close" size={12} />
              </button>
            </div>
            <input
              type="search"
              className="json-canvas-popover-input"
              placeholder="Filter notes and images…"
              value={addFileQuery}
              onChange={(e) => setAddFileQuery(e.target.value)}
              autoFocus
            />
            <div className="json-canvas-popover-list">
              {filteredVaultFiles.length === 0 ? (
                <div className="json-canvas-popover-empty">No matching vault files.</div>
              ) : (
                filteredVaultFiles.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    className="json-canvas-popover-item"
                    onClick={() => handleAddFileNode(entry.path)}
                  >
                    <Icon name={isImagePath(entry.path) ? 'attach' : 'file'} size={13} />
                    <span className="json-canvas-popover-item-path">{entry.path}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {/* Add Link Popover */}
        {interactive && addLinkOpen && (
          <div
            className="json-canvas-popover"
            role="dialog"
            aria-label="Add link node"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="json-canvas-popover-head">
              <strong>Add URL card</strong>
              <button
                type="button"
                className="notes-btn small"
                onClick={() => setAddLinkOpen(false)}
                aria-label="Close"
              >
                <Icon name="close" size={12} />
              </button>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleAddLinkNode();
              }}
              className="json-canvas-popover-form"
            >
              <input
                type="url"
                className="json-canvas-popover-input"
                placeholder="https://example.com"
                value={addLinkUrl}
                onChange={(e) => {
                  setAddLinkUrl(e.target.value);
                  setAddLinkError(null);
                }}
                autoFocus
                required
              />
              {addLinkError && <div className="json-canvas-popover-error">{addLinkError}</div>}
              <div className="json-canvas-popover-actions">
                <button type="button" className="notes-btn small" onClick={() => setAddLinkOpen(false)}>
                  Cancel
                </button>
                <button type="submit" className="notes-btn small primary">
                  Add link
                </button>
              </div>
            </form>
          </div>
        )}

        {/* Floating Selection Inspector */}
        {interactive && (selectedNode || selectedEdge) && (
          <div
            className="json-canvas-inspector"
            role="toolbar"
            aria-label="Selection inspector"
            onPointerDown={(e) => e.stopPropagation()}
          >
            {selectedNode && (
              <>
                <span className="json-canvas-inspector-kind">{selectedNode.type}</span>
                <div className="json-canvas-color-swatches" role="group" aria-label="Node color">
                  <button
                    type="button"
                    className={`json-canvas-swatch swatch-none${!selectedNode.color ? ' active' : ''}`}
                    title="Default color"
                    aria-label="Default color"
                    onClick={() => commitDoc(updateCanvasNode(canvasDoc, selectedNode.id, { color: null }))}
                  />
                  {CANVAS_PRESET_COLOR_IDS.map((cid: CanvasPresetColorId) => {
                    const preset = CANVAS_COLOR_PRESETS[cid];
                    return (
                      <button
                        key={cid}
                        type="button"
                        className={`json-canvas-swatch${selectedNode.color === cid ? ' active' : ''}`}
                        style={{ backgroundColor: preset.stroke }}
                        title={preset.label}
                        aria-label={`Color ${preset.label}`}
                        onClick={() => commitDoc(updateCanvasNode(canvasDoc, selectedNode.id, { color: cid }))}
                      />
                    );
                  })}
                </div>
                {(selectedNode.type === 'text' || selectedNode.type === 'group') && (
                  <button
                    type="button"
                    className="notes-btn small"
                    onClick={() => startEditingNode(selectedNode)}
                  >
                    <Icon name="edit" size={13} />
                    <span>{selectedNode.type === 'group' ? 'Rename' : 'Edit'}</span>
                  </button>
                )}
                {selectedNode.type === 'file' && typeof selectedNode.file === 'string' && (() => {
                  const filePath = selectedNode.file;
                  const subpathVal = typeof selectedNode.subpath === 'string' ? selectedNode.subpath : undefined;
                  return (
                    <button
                      type="button"
                      className="notes-btn small"
                      onClick={() => {
                        const resolved = resolveFileNodePath(filePath, entries, canvasPath);
                        if (resolved && onNavigateNote) {
                          const heading =
                            subpathVal && subpathVal.startsWith('#') ? subpathVal.slice(1) : undefined;
                          onNavigateNote(resolved, heading);
                        }
                      }}
                    >
                      <Icon name="file" size={13} />
                      <span>Open</span>
                    </button>
                  );
                })()}
                <button
                  type="button"
                  className="notes-btn small danger"
                  onClick={handleDeleteSelected}
                  title="Delete selected node"
                >
                  <Icon name="trash" size={13} />
                  <span>Delete</span>
                </button>
              </>
            )}

            {selectedEdge && (
              <>
                <span className="json-canvas-inspector-kind">edge</span>
                <input
                  type="text"
                  className="json-canvas-edge-label-input"
                  placeholder="Edge label…"
                  aria-label="Edge label"
                  value={typeof selectedEdge.label === 'string' ? selectedEdge.label : ''}
                  onChange={(e) =>
                    commitDoc(updateCanvasEdge(canvasDoc, selectedEdge.id, { label: e.target.value || null }))
                  }
                />
                <div className="json-canvas-color-swatches" role="group" aria-label="Edge color">
                  <button
                    type="button"
                    className={`json-canvas-swatch swatch-none${!selectedEdge.color ? ' active' : ''}`}
                    title="Default color"
                    aria-label="Default edge color"
                    onClick={() => commitDoc(updateCanvasEdge(canvasDoc, selectedEdge.id, { color: null }))}
                  />
                  {CANVAS_PRESET_COLOR_IDS.map((cid: CanvasPresetColorId) => {
                    const preset = CANVAS_COLOR_PRESETS[cid];
                    return (
                      <button
                        key={cid}
                        type="button"
                        className={`json-canvas-swatch${selectedEdge.color === cid ? ' active' : ''}`}
                        style={{ backgroundColor: preset.stroke }}
                        title={preset.label}
                        aria-label={`Edge color ${preset.label}`}
                        onClick={() => commitDoc(updateCanvasEdge(canvasDoc, selectedEdge.id, { color: cid }))}
                      />
                    );
                  })}
                </div>
                <button
                  type="button"
                  className={`notes-btn small${(selectedEdge.fromEnd ?? 'none') === 'arrow' ? ' active' : ''}`}
                  title="Toggle start arrow"
                  onClick={() =>
                    commitDoc(
                      updateCanvasEdge(canvasDoc, selectedEdge.id, {
                        fromEnd: (selectedEdge.fromEnd ?? 'none') === 'arrow' ? 'none' : 'arrow',
                      }),
                    )
                  }
                >
                  ←
                </button>
                <button
                  type="button"
                  className={`notes-btn small${(selectedEdge.toEnd ?? 'arrow') === 'arrow' ? ' active' : ''}`}
                  title="Toggle end arrow"
                  onClick={() =>
                    commitDoc(
                      updateCanvasEdge(canvasDoc, selectedEdge.id, {
                        toEnd: (selectedEdge.toEnd ?? 'arrow') === 'arrow' ? 'none' : 'arrow',
                      }),
                    )
                  }
                >
                  →
                </button>
                <button
                  type="button"
                  className="notes-btn small danger"
                  onClick={handleDeleteSelected}
                  title="Delete selected edge"
                >
                  <Icon name="trash" size={13} />
                  <span>Delete</span>
                </button>
              </>
            )}
          </div>
        )}

        {/* Empty Canvas Hint */}
        {effectiveNodes.length === 0 && (
          <div className="json-canvas-empty-hint">
            <p>This canvas is empty.</p>
            {interactive && (
              <p className="muted">
                Use <strong>+ Text</strong>, <strong>+ File</strong>, <strong>+ Link</strong>, or{' '}
                <strong>+ Group</strong> above to add nodes, then drag from a node&apos;s edge dot to connect them.
              </p>
            )}
          </div>
        )}

        {/* World Space Layer */}
        <div
          className="json-canvas-world"
          style={{
            transform: `translate(${transform.tx}px, ${transform.ty}px) scale(${transform.scale})`,
          }}
        >
          {/* SVG Edges Layer */}
          <svg className="json-canvas-edges-svg" aria-hidden="true">
            {canvasDoc.edges.map((edge: CanvasEdge) => {
              const fromNode = effectiveNodeById.get(edge.fromNode);
              const toNode = effectiveNodeById.get(edge.toNode);
              if (!fromNode || !toNode) return null;
              const geom = computeCanvasEdgeGeometry(fromNode, toNode, edge);
              const color = resolveCanvasColor(edge.color);
              const isSelected = selectedEdgeId === edge.id;
              const stroke = isSelected ? 'var(--accent)' : (color?.stroke ?? 'var(--border-strong)');
              return (
                <g key={edge.id} className={`json-canvas-edge${isSelected ? ' is-selected' : ''}`}>
                  <path
                    d={geom.pathD}
                    className="json-canvas-edge-hit"
                    fill="none"
                    stroke="transparent"
                    strokeWidth={14}
                    onPointerDown={(e) => {
                      if (!interactive) return;
                      e.stopPropagation();
                      setSelectedNodeId(null);
                      setSelectedEdgeId(edge.id);
                    }}
                  />
                  <path
                    d={geom.pathD}
                    fill="none"
                    stroke={stroke}
                    strokeWidth={isSelected ? 2.6 : 2}
                    strokeLinecap="round"
                  />
                  {geom.toArrowPath && <path d={geom.toArrowPath} fill={stroke} />}
                  {geom.fromArrowPath && <path d={geom.fromArrowPath} fill={stroke} />}
                </g>
              );
            })}

            {draftEdgePreview && (
              <path
                d={draftEdgePreview}
                fill="none"
                stroke="var(--accent)"
                strokeWidth={2}
                strokeDasharray="6 4"
                strokeLinecap="round"
              />
            )}
          </svg>

          {/* Edge Label Pills Layer */}
          {canvasDoc.edges.map((edge: CanvasEdge) => {
            if (typeof edge.label !== 'string' || !edge.label.trim()) return null;
            const fromNode = effectiveNodeById.get(edge.fromNode);
            const toNode = effectiveNodeById.get(edge.toNode);
            if (!fromNode || !toNode) return null;
            const geom = computeCanvasEdgeGeometry(fromNode, toNode, edge);
            const color = resolveCanvasColor(edge.color);
            const isSelected = selectedEdgeId === edge.id;
            return (
              <div
                key={`lbl-${edge.id}`}
                className={`json-canvas-edge-label${isSelected ? ' is-selected' : ''}`}
                style={{
                  left: `${geom.labelPoint.x}px`,
                  top: `${geom.labelPoint.y}px`,
                  ...(color ? { borderColor: color.stroke } : {}),
                }}
                onPointerDown={(e) => {
                  if (!interactive) return;
                  e.stopPropagation();
                  setSelectedNodeId(null);
                  setSelectedEdgeId(edge.id);
                }}
              >
                {edge.label}
              </div>
            );
          })}

          {/* Nodes Layer (groups first via z-index / array order) */}
          {effectiveNodes.map((node, index) => {
            const color = resolveCanvasColor(node.color);
            const isSelected = selectedNodeId === node.id;
            const isEditing = editingNodeId === node.id;
            const isConnectTarget = dragEdge?.hoverNodeId === node.id;

            const baseStyle: React.CSSProperties = {
              left: `${node.x}px`,
              top: `${node.y}px`,
              width: `${node.width}px`,
              height: `${node.height}px`,
              zIndex: node.type === 'group' ? index + 1 : 100 + index,
              ...(color
                ? {
                    borderColor: color.stroke,
                    backgroundColor: node.type === 'group' ? color.groupFill : color.fill,
                  }
                : {}),
            };

            // Group background image (strictly from local vault via resolveDownloadUrl)
            let groupBgStyle: React.CSSProperties | undefined;
            if (node.type === 'group' && typeof node.background === 'string' && node.background.trim()) {
              const bgPath = resolveFileNodePath(node.background, entries, canvasPath);
              if (bgPath && isImagePath(bgPath)) {
                const bgUrl = resolveDownloadUrl(bgPath, true);
                const modeStyle = node.backgroundStyle;
                groupBgStyle = {
                  backgroundImage: `url("${bgUrl.replace(/"/g, '%22')}")`,
                  backgroundSize:
                    modeStyle === 'ratio' ? 'contain' : modeStyle === 'repeat' ? 'auto' : 'cover',
                  backgroundRepeat: modeStyle === 'repeat' ? 'repeat' : 'no-repeat',
                  backgroundPosition: 'center',
                };
              }
            }

            return (
              <div
                key={node.id}
                className={`json-canvas-node type-${node.type}${isSelected ? ' is-selected' : ''}${isConnectTarget ? ' is-connect-target' : ''}`}
                data-canvas-node-id={node.id}
                data-canvas-node-type={node.type}
                style={{ ...baseStyle, ...groupBgStyle }}
                onPointerDown={(e) => handleNodePointerDown(node, e)}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  if (interactive && (node.type === 'text' || node.type === 'group')) {
                    startEditingNode(node);
                  } else if (node.type === 'file' && typeof node.file === 'string') {
                    const resolved = resolveFileNodePath(node.file, entries, canvasPath);
                    if (resolved && onNavigateNote) {
                      const heading =
                        typeof node.subpath === 'string' && node.subpath.startsWith('#')
                          ? node.subpath.slice(1)
                          : undefined;
                      onNavigateNote(resolved, heading);
                    }
                  }
                }}
              >
                {/* GROUP NODE */}
                {node.type === 'group' && (
                  <div className="json-canvas-group-tab">
                    {isEditing ? (
                      <input
                        type="text"
                        className="json-canvas-group-label-input"
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        onBlur={commitInlineEdit}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            commitInlineEdit();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            setEditingNodeId(null);
                          }
                        }}
                        autoFocus
                      />
                    ) : (
                      typeof node.label === 'string' &&
                      node.label.trim() && (
                        <span
                          className="json-canvas-group-label"
                          style={color ? { backgroundColor: color.stroke, color: '#ffffff' } : undefined}
                        >
                          {node.label}
                        </span>
                      )
                    )}
                  </div>
                )}

                {/* TEXT NODE */}
                {node.type === 'text' && (
                  <div className="json-canvas-node-body json-canvas-node-scroll">
                    {isEditing ? (
                      <textarea
                        className="json-canvas-text-editor"
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        onBlur={commitInlineEdit}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            setEditingNodeId(null);
                          } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                            e.preventDefault();
                            commitInlineEdit();
                          }
                        }}
                        placeholder="Write Markdown…"
                        autoFocus
                      />
                    ) : (
                      <div
                        className="json-canvas-markdown notes-reader answer"
                        onClick={handleMarkdownBodyClick}
                        dangerouslySetInnerHTML={{
                          __html: renderMarkdown(
                            typeof node.text === 'string' && node.text.trim() ? node.text : '_Empty card_',
                            null,
                            noteRenderContext,
                          ),
                        }}
                      />
                    )}
                  </div>
                )}

                {/* FILE NODE */}
                {node.type === 'file' && (
                  <CanvasFileNodeContent
                    file={typeof node.file === 'string' ? node.file : ''}
                    subpath={typeof node.subpath === 'string' ? node.subpath : undefined}
                    entries={entries}
                    canvasPath={canvasPath}
                    previews={mergedPreviews}
                    noteRenderContext={noteRenderContext}
                    resolveDownloadUrl={resolveDownloadUrl}
                    readonlyMode={!interactive}
                    onOpenNote={onNavigateNote}
                    onMarkdownClick={handleMarkdownBodyClick}
                  />
                )}

                {/* LINK NODE (NO IFRAME — CSP forbids framing; render safe URL card) */}
                {node.type === 'link' && (
                  <CanvasLinkNodeContent url={typeof node.url === 'string' ? node.url : ''} />
                )}

                {/* UNKNOWN NODE TYPE FALLBACK */}
                {node.type !== 'text' &&
                  node.type !== 'file' &&
                  node.type !== 'link' &&
                  node.type !== 'group' && (
                    <div className="json-canvas-node-body json-canvas-unknown-body">
                      <span className="json-canvas-node-badge">{node.type}</span>
                      <span className="muted">Unsupported node type (preserved on save)</span>
                    </div>
                  )}

                {/* Connection Ports (4 sides) */}
                {interactive &&
                  CANVAS_SIDES.map((side) => (
                    <button
                      key={side}
                      type="button"
                      className={`json-canvas-port port-${side}${isConnectTarget && dragEdge?.hoverSide === side ? ' is-hovered' : ''}`}
                      aria-label={`Connect from ${side} side`}
                      title={`Drag to connect (${side})`}
                      onPointerDown={(e) => handlePortPointerDown(node, side, e)}
                    />
                  ))}

                {/* Corner Resize Handles (when selected in interactive mode) */}
                {interactive &&
                  isSelected &&
                  (['nw', 'ne', 'sw', 'se'] as const).map((corner) => (
                    <button
                      key={corner}
                      type="button"
                      className={`json-canvas-resize-handle handle-${corner}`}
                      aria-label={`Resize ${corner}`}
                      onPointerDown={(e) => handleResizePointerDown(node, corner, e)}
                    />
                  ))}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sub-components for File & Link nodes
// ---------------------------------------------------------------------------

interface CanvasFileNodeContentProps {
  file: string;
  subpath?: string;
  entries: readonly DocFileEntry[];
  canvasPath: string | null;
  previews: ReadonlyMap<string, string>;
  noteRenderContext: NoteRenderContext;
  resolveDownloadUrl: (relPath: string, inline?: boolean) => string;
  readonlyMode: boolean;
  onOpenNote?: (targetPath: string, heading?: string) => void;
  onMarkdownClick: (e: MouseEvent<HTMLElement>) => void;
}

function CanvasFileNodeContent({
  file,
  subpath,
  entries,
  canvasPath,
  previews,
  noteRenderContext,
  resolveDownloadUrl,
  readonlyMode,
  onOpenNote,
  onMarkdownClick,
}: CanvasFileNodeContentProps): JSX.Element {
  const resolvedPath = useMemo(
    () => resolveFileNodePath(file, entries, canvasPath),
    [canvasPath, entries, file],
  );
  const isImg = resolvedPath ? isImagePath(resolvedPath) : isImagePath(file);
  const isMd = resolvedPath ? isMarkdownPath(resolvedPath) : isMarkdownPath(file);
  const heading = subpath && subpath.startsWith('#') && !subpath.startsWith('#^') ? subpath.slice(1) : undefined;
  const displayTitle = isImg
    ? baseNameOf(resolvedPath ?? file)
    : stripMarkdownExtension(baseNameOf(resolvedPath ?? file)) || file;

  const rawMd = resolvedPath && isMd ? previews.get(resolvedPath) : undefined;
  const renderedNoteHtml = useMemo(() => {
    if (rawMd === undefined) return null;
    const { body } = parseFrontmatter(rawMd);
    const snippet = heading ? (extractHeadingSection(body, heading) ?? body) : body;
    return renderMarkdown(snippet, null, {
      ...noteRenderContext,
      sourcePath: resolvedPath ?? noteRenderContext.sourcePath,
    });
  }, [heading, noteRenderContext, rawMd, resolvedPath]);

  const handleOpen = (e: MouseEvent): void => {
    if (!resolvedPath || !onOpenNote) return;
    e.preventDefault();
    e.stopPropagation();
    onOpenNote(resolvedPath, heading);
  };

  return (
    <div
      className="json-canvas-file-card"
      onClick={readonlyMode && resolvedPath ? handleOpen : undefined}
    >
      <div className="json-canvas-file-head">
        <Icon name={isImg ? 'attach' : 'file'} size={13} />
        {resolvedPath && onOpenNote ? (
          <a
            href="#"
            className="json-canvas-file-title"
            onClick={handleOpen}
            title={`Open ${resolvedPath}`}
          >
            {displayTitle}
            {subpath ? <span className="json-canvas-file-subpath"> {subpath}</span> : null}
          </a>
        ) : (
          <span className="json-canvas-file-title">
            {displayTitle}
            {subpath ? <span className="json-canvas-file-subpath"> {subpath}</span> : null}
          </span>
        )}
      </div>

      <div className="json-canvas-node-body json-canvas-node-scroll">
        {!resolvedPath ? (
          <div className="json-canvas-file-missing">File not found in vault: {file}</div>
        ) : isImg ? (
          <div className="json-canvas-file-image-wrap">
            <img
              src={resolveDownloadUrl(resolvedPath, true)}
              alt={displayTitle}
              className="json-canvas-file-image"
              loading="lazy"
            />
          </div>
        ) : isMd ? (
          renderedNoteHtml !== null ? (
            <div
              className="json-canvas-markdown notes-reader answer"
              onClick={onMarkdownClick}
              dangerouslySetInnerHTML={{ __html: renderedNoteHtml }}
            />
          ) : (
            <div className="json-canvas-file-loading">Loading note preview…</div>
          )
        ) : (
          <div className="json-canvas-file-generic">
            <span>{resolvedPath}</span>
          </div>
        )}
      </div>
    </div>
  );
}

function CanvasLinkNodeContent({ url }: { url: string }): JSX.Element {
  const safe = isSafeCanvasUrl(url);
  const { host, displayPath } = parseUrlParts(url);
  return (
    <div className="json-canvas-link-card">
      <div className="json-canvas-link-head">
        <Icon name="globe" size={14} />
        <span className="json-canvas-link-host">{safe ? host : 'Blocked URL'}</span>
      </div>
      {safe ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="json-canvas-link-url"
          title={url}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {displayPath}
        </a>
      ) : (
        <div className="json-canvas-link-unsafe" role="note">
          Unsafe URL scheme blocked (only http/https links are clickable).
        </div>
      )}
    </div>
  );
}
