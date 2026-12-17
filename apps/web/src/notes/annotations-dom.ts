import {
  findHeadingAtOffset,
  reanchorAnnotation,
  resolveAnnotationsForNote,
  type AnchorHeading,
  type NoteAnnotation,
  type PartitionedSpan,
  type PlainTextIndex,
  type ResolvedAnnotationEntry,
  type TextRunMeta,
} from '@pocketagent/protocol';
import { resolveBlockElementByFingerprint } from './ink-engine.js';

export { resolveBlockElementByFingerprint };

/**
 * PA-282 (Epic PA-280, Notes Annotations 2/5, ported from IQB IN-105 `annotations-dom.ts`):
 * DOM plain-text indexing, selection/range anchor extraction, overlap-safe
 * `<mark data-pa-ann-mark="1">` wrapping, and inline callout portal hosts.
 *
 * Non-destructive by design: note Markdown bytes are never mutated; all
 * annotations live in `.annotations/<note>.json` sidecars and are re-applied
 * over Read mode's rendered HTML on every render and outside-edit reload.
 */

export const INLINE_HOST_CLASS = 'pa-ann-inline-host';
export const MARK_ATTR = 'data-pa-ann-mark';
export const CONTEXT_EXTRACT_CHARS = 64;

const SKIP_ELEMENT_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
  'VIDEO',
  'AUDIO',
]);

/**
 * Classes skipped from plain-text indexing and annotation wrapping so
 * hydrated diagrams, embedded notes, frontmatter cards, code chrome, and
 * KaTeX MathML never distort canonical offsets or receive bogus marks.
 */
const SKIP_ELEMENT_CLASSES = [
  'katex-mathml',
  'dg-mermaid-host',
  'dg-mermaid-source',
  'note-embed-excalidraw',
  'note-embed-canvas',
  'note-embed-note',
  'notes-block-view-host',
  'notes-properties-card',
  'code-copy-btn',
  'code-wrap-btn',
  'code-block-header',
] as const;

const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

const INLINE_HOST_BLOCK_TAGS = new Set([
  'P',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'LI',
  'BLOCKQUOTE',
  'PRE',
  'FIGCAPTION',
  'DT',
  'DD',
  'SUMMARY',
  'TABLE',
]);

export interface TextSegment {
  node: Text;
  start: number;
  end: number;
  inHeading: boolean;
  inPre: boolean;
  blockEl: HTMLElement | null;
  fallbackBlock: HTMLElement | null;
}

export interface DomPlainTextIndex extends PlainTextIndex {
  segments: TextSegment[];
}

export interface ExtractedAnchorMeta {
  vaultId?: string;
  notePath?: string;
  noteTitle?: string;
}

export interface ExtractedTextAnchor extends ExtractedAnchorMeta {
  quoteExact: string;
  quotePrefix: string;
  quoteSuffix: string;
  startOffset: number;
  endOffset: number;
  headingAnchor: string | null;
  headingLabel: string | null;
}

export interface InlineHostMount {
  annotationId: string;
  annotation: NoteAnnotation;
  hostEl: HTMLElement;
}

export interface ApplyAnnotationsResult {
  resolved: ResolvedAnnotationEntry[];
  orphaned: NoteAnnotation[];
  inlineHosts: InlineHostMount[];
  marksCount: number;
}

function hasClass(el: HTMLElement, cls: string): boolean {
  return Boolean(
    el.classList &&
      typeof el.classList.contains === 'function' &&
      el.classList.contains(cls),
  );
}

function isMermaidSourcePre(el: HTMLElement): boolean {
  if (el.tagName !== 'PRE') return false;
  if (el.getAttribute('data-mermaid-hydrated') === '1') return true;
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 1) {
      const childEl = child as HTMLElement;
      if (childEl.tagName === 'CODE' && hasClass(childEl, 'language-mermaid')) {
        return true;
      }
    }
  }
  return false;
}

export function shouldSkipDomElement(el: HTMLElement): boolean {
  if (SKIP_ELEMENT_TAGS.has((el.tagName || '').toUpperCase())) return true;
  if (el.getAttribute('data-annotation-ui') === 'true') return true;
  if (el.getAttribute('data-mermaid-hydrated') === '1') return true;
  const ttsSkip = el.getAttribute('data-tts-skip');
  if (ttsSkip !== null && ttsSkip !== 'false') return true;
  for (const cls of SKIP_ELEMENT_CLASSES) {
    if (hasClass(el, cls)) return true;
  }
  if (isMermaidSourcePre(el)) return true;
  return false;
}

function isInsideSkippedOrAnnotationUi(node: Node | null, root: HTMLElement): boolean {
  let cur: Node | null = node;
  while (cur && cur !== root) {
    if (cur.nodeType === 1) {
      const el = cur as HTMLElement;
      if (shouldSkipDomElement(el)) return true;
    }
    cur = cur.parentNode;
  }
  return false;
}

function isWithinRoot(node: Node | null, root: HTMLElement): boolean {
  let cur: Node | null = node;
  while (cur) {
    if (cur === root) return true;
    cur = cur.parentNode;
  }
  return false;
}

export function buildPlainTextIndex(bodyEl: HTMLElement): DomPlainTextIndex {
  const segments: TextSegment[] = [];
  const headings: AnchorHeading[] = [];
  const runs: TextRunMeta[] = [];
  const textParts: string[] = [];
  let cursor = 0;

  const walk = (
    el: HTMLElement,
    inHeading: boolean,
    inPre: boolean,
    blockEl: HTMLElement | null,
    fallbackBlock: HTMLElement | null,
  ): void => {
    const isRoot = el === bodyEl;
    if (!isRoot && shouldSkipDomElement(el)) return;

    const tag = el.tagName;
    const nextInHeading = inHeading || HEADING_TAGS.has(tag);
    const nextInPre = inPre || tag === 'PRE';

    let nextBlock = blockEl;
    let nextFallback = fallbackBlock;
    if (!isRoot) {
      if (INLINE_HOST_BLOCK_TAGS.has(tag)) {
        nextBlock = el;
      }
      if (!nextFallback && (tag === 'DIV' || tag === 'SECTION' || tag === 'FIGURE')) {
        nextFallback = el;
      }
    }

    const isHeadingEl = !isRoot && HEADING_TAGS.has(tag);
    const headingStart = cursor;

    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === 3 /* TEXT_NODE */) {
        const text = child.textContent || '';
        if (text.length === 0) continue;
        const start = cursor;
        const end = cursor + text.length;
        cursor = end;
        textParts.push(text);
        segments.push({
          node: child as Text,
          start,
          end,
          inHeading: nextInHeading,
          inPre: nextInPre,
          blockEl: nextBlock,
          fallbackBlock: nextFallback,
        });
        runs.push({
          start,
          end,
          inHeading: nextInHeading,
          inPre: nextInPre,
        });
      } else if (child.nodeType === 1 /* ELEMENT_NODE */) {
        // `<mark data-pa-ann-mark="1">` is treated transparently here.
        walk(child as HTMLElement, nextInHeading, nextInPre, nextBlock, nextFallback);
      }
    }

    if (isHeadingEl) {
      const headingEnd = cursor;
      const headingText = textParts
        .join('')
        .slice(headingStart, headingEnd)
        .trim();
      headings.push({
        id: el.getAttribute('id') || '',
        text: headingText,
        level: Number(tag[1]) || 2,
        start: headingStart,
        end: headingEnd,
        sectionEnd: headingEnd,
      });
    }
  };

  walk(bodyEl, false, false, null, null);
  const fullText = textParts.join('');

  for (let i = 0; i < headings.length; i++) {
    const curHeading = headings[i]!;
    let sectionEnd = fullText.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j]!.level <= curHeading.level) {
        sectionEnd = headings[j]!.start;
        break;
      }
    }
    curHeading.sectionEnd = sectionEnd;
  }

  return { fullText, segments, headings, runs };
}

function resolveDomPointToOffset(
  bodyEl: HTMLElement,
  index: DomPlainTextIndex,
  container: Node,
  offset: number,
): number | null {
  if (!isWithinRoot(container, bodyEl)) return null;

  if (container.nodeType === 3 /* TEXT_NODE */) {
    const seg = index.segments.find((s) => s.node === container);
    if (seg) {
      const len = seg.end - seg.start;
      return seg.start + Math.max(0, Math.min(offset, len));
    }
  }

  // Fallback walk for element boundaries or skipped subtrees (e.g. .katex-mathml)
  let cursor = 0;
  let resolved: number | null = null;

  const containsTarget = (node: Node): boolean => isWithinRoot(container, node as HTMLElement);

  const advanceNode = (node: Node): void => {
    if (node.nodeType === 3) {
      cursor += (node.textContent || '').length;
    } else if (node.nodeType === 1) {
      const el = node as HTMLElement;
      if (shouldSkipDomElement(el)) return;
      for (const c of Array.from(el.childNodes)) {
        advanceNode(c);
      }
    }
  };

  const walk = (el: HTMLElement): void => {
    if (resolved !== null) return;
    if (el !== bodyEl && shouldSkipDomElement(el)) {
      if (el === container || containsTarget(el)) {
        resolved = cursor;
      }
      return;
    }

    const children = Array.from(el.childNodes);
    if (el === container) {
      const clampedIdx = Math.max(0, Math.min(offset, children.length));
      for (let i = 0; i < clampedIdx; i++) {
        advanceNode(children[i]!);
      }
      resolved = cursor;
      return;
    }

    for (const child of children) {
      if (resolved !== null) return;
      if (child.nodeType === 3) {
        const len = (child.textContent || '').length;
        if (child === container) {
          resolved = cursor + Math.max(0, Math.min(offset, len));
          return;
        }
        cursor += len;
      } else if (child.nodeType === 1) {
        walk(child as HTMLElement);
      }
    }
  };

  walk(bodyEl);
  return resolved;
}

export function extractRangeAnchorWithIndex(
  index: PlainTextIndex,
  startOffset: number,
  endOffset: number,
  meta: ExtractedAnchorMeta = {},
): ExtractedTextAnchor | null {
  const { fullText, headings } = index;
  const start = Math.max(0, Math.min(startOffset, fullText.length));
  const end = Math.max(start, Math.min(endOffset, fullText.length));
  if (end <= start) return null;

  const quoteExact = fullText.slice(start, end);
  if (!quoteExact.trim()) return null;

  const quotePrefix = fullText.slice(Math.max(0, start - CONTEXT_EXTRACT_CHARS), start);
  const quoteSuffix = fullText.slice(end, Math.min(fullText.length, end + CONTEXT_EXTRACT_CHARS));
  const heading = findHeadingAtOffset(headings, start);

  return {
    ...meta,
    quoteExact,
    quotePrefix,
    quoteSuffix,
    startOffset: start,
    endOffset: end,
    headingAnchor: heading && heading.id ? heading.id : null,
    headingLabel: heading && heading.text ? heading.text : null,
  };
}

export function extractRangeAnchor(
  bodyEl: HTMLElement,
  startOffset: number,
  endOffset: number,
  meta: ExtractedAnchorMeta = {},
): ExtractedTextAnchor | null {
  const index = buildPlainTextIndex(bodyEl);
  return extractRangeAnchorWithIndex(index, startOffset, endOffset, meta);
}

export interface RangeLike {
  startContainer: Node;
  startOffset: number;
  endContainer: Node;
  endOffset: number;
  collapsed?: boolean;
}

export function extractSelectionAnchor(
  bodyEl: HTMLElement,
  range: RangeLike | null | undefined,
  meta: ExtractedAnchorMeta = {},
): ExtractedTextAnchor | null {
  if (!range || range.collapsed) return null;
  if (
    isInsideSkippedOrAnnotationUi(range.startContainer, bodyEl) &&
    isInsideSkippedOrAnnotationUi(range.endContainer, bodyEl)
  ) {
    return null;
  }

  const index = buildPlainTextIndex(bodyEl);
  const rawStart = resolveDomPointToOffset(bodyEl, index, range.startContainer, range.startOffset);
  const rawEnd = resolveDomPointToOffset(bodyEl, index, range.endContainer, range.endOffset);
  if (rawStart === null || rawEnd === null) return null;

  const start = Math.min(rawStart, rawEnd);
  const end = Math.max(rawStart, rawEnd);
  return extractRangeAnchorWithIndex(index, start, end, meta);
}

export function unwrapAnnotations(bodyEl: HTMLElement): void {
  const inlineHosts: HTMLElement[] = [];
  const marks: HTMLElement[] = [];

  const collect = (el: HTMLElement): void => {
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType !== 1) continue;
      const childEl = child as HTMLElement;
      if (hasClass(childEl, INLINE_HOST_CLASS)) {
        inlineHosts.push(childEl);
        continue;
      }
      collect(childEl);
      if (childEl.tagName === 'MARK' && childEl.getAttribute(MARK_ATTR) === '1') {
        marks.push(childEl);
      }
    }
  };

  collect(bodyEl);

  for (const host of inlineHosts) {
    host.parentNode?.removeChild(host);
  }

  // Unwrap marks post-order (children before parents, reverse order)
  for (let i = marks.length - 1; i >= 0; i--) {
    const mark = marks[i]!;
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
  }

  if (typeof bodyEl.normalize === 'function') {
    bodyEl.normalize();
  }
}

interface SegmentSlice {
  localStart: number;
  localEnd: number;
  span: PartitionedSpan;
}

function findSegmentForOffset(
  segments: readonly TextSegment[],
  offset: number,
): TextSegment | null {
  let lo = 0;
  let hi = segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = segments[mid]!;
    if (offset < seg.start) {
      hi = mid - 1;
    } else if (offset >= seg.end) {
      lo = mid + 1;
    } else {
      return seg;
    }
  }
  return null;
}

function isInterBlockPureNewlineSegment(seg: TextSegment): boolean {
  if (seg.blockEl !== null) return false;
  const text = seg.node.textContent || '';
  return text.length > 0 && /^[\r\n\t ]+$/.test(text) && /[\r\n]/.test(text);
}

/**
 * Resolves and paints annotations onto Read mode's DOM:
 * - Unwraps any prior `<mark data-pa-ann-mark="1">` and `.pa-ann-inline-host` nodes first.
 * - Wraps text-node slices back-to-front so `<a>`, `<code>`, `<pre>` tags remain intact.
 * - Inserts inline callout portal hosts (`div.pa-ann-inline-host[data-annotation-ui="true"]`)
 *   immediately after each callout's containing block element (or its `.code-block-container`
 *   wrapper when the block is an enhanced `<pre>`).
 */
export function applyAnnotationsToDom(
  bodyEl: HTMLElement,
  annotations: readonly NoteAnnotation[],
): ApplyAnnotationsResult {
  unwrapAnnotations(bodyEl);

  if (annotations.length === 0) {
    return { resolved: [], orphaned: [], inlineHosts: [], marksCount: 0 };
  }

  const doc = bodyEl.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc) {
    return { resolved: [], orphaned: [], inlineHosts: [], marksCount: 0 };
  }

  const index = buildPlainTextIndex(bodyEl);
  const { resolved, orphaned, spans } = resolveAnnotationsForNote(index, annotations);

  // Map partitioned spans onto each affected TextSegment using a two-pointer scan.
  const segmentSlices = new Map<TextSegment, SegmentSlice[]>();
  let spanIdx = 0;

  for (const seg of index.segments) {
    if (isInterBlockPureNewlineSegment(seg)) continue;

    while (spanIdx < spans.length && spans[spanIdx]!.end <= seg.start) {
      spanIdx++;
    }

    const slices: SegmentSlice[] = [];
    for (let j = spanIdx; j < spans.length; j++) {
      const sp = spans[j]!;
      if (sp.start >= seg.end) break;
      const overlapStart = Math.max(seg.start, sp.start);
      const overlapEnd = Math.min(seg.end, sp.end);
      if (overlapEnd > overlapStart) {
        slices.push({
          localStart: overlapStart - seg.start,
          localEnd: overlapEnd - seg.start,
          span: sp,
        });
      }
    }

    if (slices.length > 0) {
      segmentSlices.set(seg, slices);
    }
  }

  // Wrap each TextSegment back-to-front so splitText() leaves earlier local offsets intact.
  let marksCount = 0;
  for (const [seg, slices] of Array.from(segmentSlices.entries())) {
    const textNode = seg.node;
    if (!textNode.parentNode) continue;

    for (let i = slices.length - 1; i >= 0; i--) {
      const { localStart, localEnd, span } = slices[i]!;
      const curLen = (textNode.textContent || '').length;
      if (localStart >= curLen || localEnd <= localStart) continue;

      if (localEnd < curLen) {
        textNode.splitText(localEnd);
      }
      const targetNode = localStart > 0 ? textNode.splitText(localStart) : textNode;
      const parent = targetNode.parentNode;
      if (!parent) continue;

      const mark = doc.createElement('mark');
      mark.setAttribute(MARK_ATTR, '1');
      mark.setAttribute('data-ann-ids', span.annIds.join(','));
      mark.setAttribute('data-ann-primary', span.primaryId);
      mark.setAttribute('data-ann-kind', span.primaryKind);
      mark.setAttribute('data-ann-color', span.primaryColor);
      if (span.primaryIsSecondary) {
        mark.setAttribute('data-ann-secondary', '1');
      }
      mark.setAttribute('tabindex', '0');
      mark.setAttribute('role', 'button');
      mark.className = [
        'pa-ann-mark',
        `pa-ann-kind-${span.primaryKind}`,
        `pa-ann-color-${span.primaryColor}`,
        span.primaryIsSecondary ? 'pa-ann-secondary' : '',
      ]
        .filter(Boolean)
        .join(' ');

      parent.replaceChild(mark, targetNode);
      mark.appendChild(targetNode);
      marksCount++;
    }
  }

  // Mount inline callout & sketch card portal hosts immediately after the containing block element.
  const inlineHosts: InlineHostMount[] = [];
  const lastInsertedAfterBlock = new Map<HTMLElement, Node>();

  const resolveHostAnchorBlock = (blockEl: HTMLElement | null): HTMLElement | null => {
    if (!blockEl) return null;
    // If `<pre>` was wrapped by `enhanceCodeBlocks`, mount the inline card after the wrapper.
    if (
      blockEl.tagName === 'PRE' &&
      blockEl.parentNode &&
      blockEl.parentNode.nodeType === 1 &&
      hasClass(blockEl.parentNode as HTMLElement, 'code-block-container')
    ) {
      return blockEl.parentNode as HTMLElement;
    }
    return blockEl;
  };

  const appendInlineHost = (ann: NoteAnnotation, rawBlockEl: HTMLElement | null): boolean => {
    const blockEl = resolveHostAnchorBlock(rawBlockEl);
    if (!blockEl || !blockEl.parentNode) return false;

    const hostEl = doc.createElement('div');
    hostEl.className = INLINE_HOST_CLASS;
    hostEl.setAttribute('data-annotation-ui', 'true');
    hostEl.setAttribute('data-tts-skip', 'true');
    hostEl.setAttribute('data-ann-host-for', ann.id);

    const anchorNode = lastInsertedAfterBlock.get(blockEl) ?? blockEl;
    blockEl.parentNode.insertBefore(hostEl, anchorNode.nextSibling);
    lastInsertedAfterBlock.set(blockEl, hostEl);

    inlineHosts.push({
      annotationId: ann.id,
      annotation: ann,
      hostEl,
    });
    return true;
  };

  for (const entry of resolved) {
    const ann = entry.annotation;
    if (ann.kind !== 'callout' || ann.displayMode !== 'inline') continue;

    const lookupOffset = Math.max(entry.reanchor.start, entry.reanchor.end - 1);
    const seg =
      findSegmentForOffset(index.segments, lookupOffset) ??
      findSegmentForOffset(index.segments, entry.reanchor.start);
    appendInlineHost(ann, seg?.blockEl ?? seg?.fallbackBlock ?? null);
  }

  // PA-285: Mount SketchCalloutCard inline hosts (text-anchored or block-fingerprinted).
  for (const ann of annotations) {
    if (ann.deleted === true) continue;
    const isSketchCard =
      ann.kind === 'ink' && (ann.inkData?.mode === 'sketch_card' || ann.displayMode === 'inline');
    if (!isSketchCard) continue;
    let blockEl: HTMLElement | null = null;

    if (ann.anchorType === 'text' && ann.quote.exact) {
      const reanchor = reanchorAnnotation(index, {
        quoteExact: ann.quote.exact,
        quotePrefix: ann.quote.prefix,
        quoteSuffix: ann.quote.suffix,
        startOffset: ann.startOffset,
        endOffset: ann.endOffset,
        headingAnchor: ann.headingAnchor,
      });
      if (reanchor.status !== 'orphaned') {
        const lookupOffset = Math.max(reanchor.start, reanchor.end - 1);
        const seg =
          findSegmentForOffset(index.segments, lookupOffset) ??
          findSegmentForOffset(index.segments, reanchor.start);
        blockEl = seg?.blockEl ?? seg?.fallbackBlock ?? null;
        if (blockEl) {
          resolved.push({
            annotation: ann,
            reanchor,
            secondaryMatches: [],
          });
        }
      }
    } else if (
      ann.anchorType === 'block' &&
      ann.targetRef &&
      typeof bodyEl.querySelectorAll === 'function'
    ) {
      blockEl = resolveBlockElementByFingerprint(bodyEl, ann.targetRef);
      if (blockEl) {
        resolved.push({
          annotation: ann,
          reanchor: {
            status: 'exact_offset',
            tier: 1,
            start: ann.startOffset,
            end: ann.endOffset,
            matchedText: ann.quote.exact,
            similarity: 1,
          },
          secondaryMatches: [],
        });
      }
    }

    if (!appendInlineHost(ann, blockEl)) {
      orphaned.push(ann);
    }
  }

  return {
    resolved,
    orphaned,
    inlineHosts,
    marksCount,
  };
}
