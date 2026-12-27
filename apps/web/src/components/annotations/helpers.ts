import {
  ANNOTATION_CALLOUT_STYLES,
  ANNOTATION_COLORS,
  MAX_ANNOTATION_MATCH_ALL_CHARS,
  MIN_ANNOTATION_MATCH_ALL_CHARS,
  type NoteAnnotation,
  type NoteAnnotationCalloutStyle,
  type NoteAnnotationColor,
  type NoteAnnotationDisplayMode,
  type NoteAnnotationKind,
  type NoteSelectionAnchor,
  type ResolvedAnnotationEntry,
} from '@pocketagent/protocol';
export type { NoteSelectionAnchor } from '@pocketagent/protocol';
import { DEFAULT_HOST_ID } from '../../api/host.js';
import type { ExtractedTextAnchor } from '../../notes/annotations-dom.js';

/**
 * PA-282 (Epic PA-280, Notes Annotations 2/5, ported from IQB `annotations/helpers.ts`):
 * Palette metadata, composer smart defaults, per-vault visibility preference,
 * filtering/ordering helpers, and anchored popover positioning.
 */

export const PA_ANNOTATIONS_VISIBLE_KEY_PREFIX = 'pocketagent:vault-annotations-visible:';

export const ANNOTATION_COLOR_META: Record<
  NoteAnnotationColor,
  { label: string; dot: string; ring: string }
> = {
  yellow: { label: 'Yellow', dot: '#eab308', ring: '#ca8a04' },
  green: { label: 'Green', dot: '#22c55e', ring: '#16a34a' },
  blue: { label: 'Blue', dot: '#3b82f6', ring: '#2563eb' },
  pink: { label: 'Pink', dot: '#ec4899', ring: '#db2777' },
  purple: { label: 'Purple', dot: '#8b5cf6', ring: '#7c3aed' },
};

export const CALLOUT_STYLE_META: Record<
  NoteAnnotationCalloutStyle,
  { label: string; calloutType: string }
> = {
  definition: { label: 'Definition', calloutType: 'definition' },
  note: { label: 'Note', calloutType: 'note' },
  tip: { label: 'Tip', calloutType: 'tip' },
  warning: { label: 'Warning', calloutType: 'warning' },
  question: { label: 'Question', calloutType: 'question' },
};

/** Filter chips in AnnotationsPanel (PA-285 adds Ink). */
export type AnnotationFilterKind = 'all' | 'callout' | 'remark' | 'highlight' | 'ink';

export interface AnchoredRect {
  top: number;
  left: number;
  bottom: number;
  width?: number;
  height?: number;
}

export interface ComposerDefaults {
  isShortTerm: boolean;
  canMatchAll: boolean;
  calloutStyle: NoteAnnotationCalloutStyle;
  displayMode: NoteAnnotationDisplayMode;
  title: string;
  matchAll: boolean;
}

export function isShortTermQuote(quoteExact: string): boolean {
  const trimmed = quoteExact.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 4;
}

export function isMatchAllEligibleQuote(quoteExact: string): boolean {
  return (
    quoteExact.length >= MIN_ANNOTATION_MATCH_ALL_CHARS &&
    quoteExact.length <= MAX_ANNOTATION_MATCH_ALL_CHARS &&
    !/[\r\n]/.test(quoteExact)
  );
}

/**
 * Smart defaults for Callout composer:
 * - <= 4 words single-line -> calloutStyle = 'definition', displayMode = 'popover',
 *   pre-fill title = quoteExact, and offer matchAll checkbox (when 2..80 chars).
 * - Longer spans -> calloutStyle = 'note', displayMode = 'popover', offer Popover vs Inline card.
 */
export function computeComposerDefaults(quoteExact: string): ComposerDefaults {
  const short = isShortTermQuote(quoteExact);
  const canMatchAll = isMatchAllEligibleQuote(quoteExact);
  if (short) {
    return {
      isShortTerm: true,
      canMatchAll,
      calloutStyle: 'definition',
      displayMode: 'popover',
      title: quoteExact.trim().slice(0, 160),
      matchAll: false,
    };
  }
  return {
    isShortTerm: false,
    canMatchAll: false,
    calloutStyle: 'note',
    displayMode: 'popover',
    title: '',
    matchAll: false,
  };
}

export function toNoteSelectionAnchor(
  extracted: ExtractedTextAnchor,
  meta: {
    vaultId: string;
    notePath: string;
    noteTitle: string;
  },
): NoteSelectionAnchor {
  return {
    vaultId: meta.vaultId,
    notePath: meta.notePath,
    noteTitle: meta.noteTitle,
    exact: extracted.quoteExact,
    prefix: extracted.quotePrefix,
    suffix: extracted.quoteSuffix,
    startOffset: extracted.startOffset,
    endOffset: extracted.endOffset,
    headingAnchor: extracted.headingAnchor,
    headingLabel: extracted.headingLabel,
  };
}

export function formatAnnotationKindLabel(
  ann: Pick<NoteAnnotation, 'kind' | 'calloutStyle'> &
    Partial<Pick<NoteAnnotation, 'anchorType' | 'displayMode' | 'inkData'>>,
): string {
  if (ann.kind === 'callout') {
    const style =
      ann.calloutStyle && CALLOUT_STYLE_META[ann.calloutStyle]
        ? ann.calloutStyle
        : 'definition';
    return CALLOUT_STYLE_META[style].label;
  }
  if (ann.kind === 'remark') return 'Remark';
  if (ann.kind === 'highlight') return 'Highlight';
  if (ann.inkData?.mode === 'diagram_overlay' || ann.anchorType === 'image') return 'Diagram Ink';
  if (ann.inkData?.mode === 'sketch_card' || ann.displayMode === 'inline') return 'Sketch';
  if (ann.inkData?.mode === 'prose_overlay') return 'Page Ink';
  return 'Ink';
}

export function formatExcerpt(text: string, maxLen = 110): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function matchesAnnotationFilter(
  ann: NoteAnnotation,
  filterKind: AnnotationFilterKind,
  searchQuery: string,
): boolean {
  if (ann.deleted === true) return false;
  if (filterKind !== 'all' && ann.kind !== filterKind) return false;
  const q = searchQuery.trim().toLowerCase();
  if (!q) return true;
  return (
    ann.quote.exact.toLowerCase().includes(q) ||
    (ann.title ? ann.title.toLowerCase().includes(q) : false) ||
    ann.body.toLowerCase().includes(q) ||
    (ann.targetRef ? ann.targetRef.toLowerCase().includes(q) : false) ||
    formatAnnotationKindLabel(ann).toLowerCase().includes(q)
  );
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function orderResolvedForPanel(
  resolved: readonly ResolvedAnnotationEntry[],
  allAnnotations: readonly NoteAnnotation[],
  orphanedIds?: ReadonlySet<string>,
): NoteAnnotation[] {
  if (resolved.length > 0) {
    const seen = new Set<string>();
    const items: Array<{ ann: NoteAnnotation; sortOffset: number }> = [];
    for (const entry of resolved) {
      if (seen.has(entry.annotation.id) || orphanedIds?.has(entry.annotation.id)) continue;
      seen.add(entry.annotation.id);
      items.push({ ann: entry.annotation, sortOffset: entry.reanchor.start });
    }
    for (const ann of allAnnotations) {
      if (ann.deleted === true) continue;
      if (ann.kind === 'ink' && !seen.has(ann.id) && !orphanedIds?.has(ann.id)) {
        seen.add(ann.id);
        items.push({ ann, sortOffset: ann.startOffset });
      }
    }
    return items
      .sort((a, b) => a.sortOffset - b.sortOffset || compareAscii(a.ann.id, b.ann.id))
      .map((item) => item.ann);
  }
  return [...allAnnotations]
    .filter((a) => a.deleted !== true && !orphanedIds?.has(a.id))
    .sort((a, b) => a.startOffset - b.startOffset || compareAscii(a.id, b.id));
}

export function parseMarkAnnotationIds(markEl: Element): {
  annIds: string[];
  primaryId: string | null;
  isSecondary: boolean;
} {
  const rawIds = markEl.getAttribute('data-ann-ids') || '';
  const annIds = rawIds
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const rawPrimary = (markEl.getAttribute('data-ann-primary') || '').trim();
  const primaryId = rawPrimary.length > 0 ? rawPrimary : (annIds[0] ?? null);
  const isSecondary = markEl.getAttribute('data-ann-secondary') === '1';
  return { annIds, primaryId, isSecondary };
}

/**
 * Extra bottom clearance (px) occupied by a native bottom dock while
 * `html.ios-native[data-native-dock="visible"]` or
 * `html.android-native[data-native-dock="visible"]` is active. Returns 0 in
 * regular browsers, Node tests, and whenever the dock is hidden (Breakout,
 * Chat, Terminal, open soft keyboard, or App Lock).
 */
export function getNativeDockBottomReserve(): number {
  if (typeof document === 'undefined' || typeof window === 'undefined') return 0;
  const root = document.documentElement;
  const isNativeDockHost =
    root?.classList?.contains('ios-native') || root?.classList?.contains('android-native');
  if (!root || !isNativeDockHost || root.dataset?.nativeDock !== 'visible') {
    return 0;
  }
  const styles = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(root) : null;
  const raw =
    styles?.getPropertyValue('--native-dock-inset').trim() ||
    styles?.getPropertyValue('--ios-native-dock-inset').trim() ||
    '';
  const parsed = Number.parseFloat(raw);
  const dockInset = Number.isFinite(parsed) && parsed > 0 ? parsed : 76;
  return Math.round(dockInset + 24);
}

export function computeAnchoredCardPosition(
  anchorRect: AnchoredRect | null | undefined,
  cardWidth: number,
  cardHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  bottomInset = getNativeDockBottomReserve(),
): { top: number; left: number } {
  const pad = 12;
  const usableHeight = Math.max(160, viewportHeight - Math.max(0, bottomInset));
  if (!anchorRect || viewportWidth <= 0 || viewportHeight <= 0) {
    return {
      left: Math.max(pad, Math.round((viewportWidth - cardWidth) / 2)),
      top: Math.max(pad + 48, Math.round((usableHeight - cardHeight) / 3)),
    };
  }

  const centerX = anchorRect.left + (anchorRect.width ?? 0) / 2;
  const maxLeft = Math.max(pad, viewportWidth - cardWidth - pad);
  const left = Math.max(pad, Math.min(maxLeft, Math.round(centerX - cardWidth / 2)));

  const spaceBelow = usableHeight - anchorRect.bottom - pad;
  const spaceAbove = anchorRect.top - 56;
  let top: number;
  if (spaceBelow >= cardHeight || spaceBelow >= spaceAbove) {
    top = Math.min(Math.max(56, usableHeight - cardHeight - pad), Math.round(anchorRect.bottom + 8));
  } else {
    top = Math.max(56, Math.round(anchorRect.top - cardHeight - 8));
  }

  return { top, left };
}

function visiblePrefKey(vaultId: string, hostId = DEFAULT_HOST_ID): string {
  return `${PA_ANNOTATIONS_VISIBLE_KEY_PREFIX}${hostId}:${vaultId}`;
}

export function readAnnotationsVisible(vaultId: string, hostId = DEFAULT_HOST_ID): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = window.localStorage.getItem(visiblePrefKey(vaultId, hostId));
    if (raw === '0' || raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

export function writeAnnotationsVisible(
  vaultId: string,
  visible: boolean,
  hostId = DEFAULT_HOST_ID,
): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(visiblePrefKey(vaultId, hostId), visible ? '1' : '0');
  } catch {
    /* ignore storage errors */
  }
}

export function isCoarsePointerDevice(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(pointer: coarse)').matches;
}

export { ANNOTATION_CALLOUT_STYLES, ANNOTATION_COLORS };
export type {
  NoteAnnotationCalloutStyle,
  NoteAnnotationColor,
  NoteAnnotationDisplayMode,
  NoteAnnotationKind,
};
