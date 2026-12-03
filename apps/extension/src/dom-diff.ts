import type { PageBlock, PageDelta } from '@pocketagent/protocol';

/**
 * PA-214 (Page Watch Phase 0): block-level visible text snapshot + diff engine.
 *
 * Pure core (`diffSnapshots`, `normalizeBlockText`, `isLikelyVolatileNoise`)
 * is decoupled from browser DOM APIs so it runs under Vitest in Node as well as
 * inside real Chrome pages via `captureDomSnapshot` / `DomWatchObserver`.
 */

export interface SnapshotDiagnostics {
  totalBlocks: number;
  canvasDetected: boolean;
  virtualizedDetected: boolean;
  redactedCount: number;
  regionLabel?: string;
}

export interface PageSnapshot {
  url: string;
  title: string;
  capturedAt: number;
  blocks: PageBlock[];
  diagnostics: SnapshotDiagnostics;
}

export interface SnapshotDiffOptions {
  /**
   * When true, suppress updates where the only change between old and new text
   * of the same block key is a volatile timestamp/clock/presence token (e.g.
   * "2m ago" -> "3m ago", "12:04:01" -> "12:04:02"). Disabled in raw mode so
   * Phase 0 can measure both raw and filtered noise rates.
   */
  suppressVolatileClockUpdates?: boolean;
}

export interface SnapshotDiffResult {
  added: PageBlock[];
  updated: PageBlock[];
  removedKeys: string[];
  suppressedNoiseCount: number;
  deltaBytes: number;
}

/** Collapse internal whitespace so formatting churn does not emit spurious diffs. */
export function normalizeBlockText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

const VOLATILE_TOKEN_RE =
  /\b(?:\d{1,2}:\d{2}(?::\d{2})?(?:\s?[ap]m)?|\d+\s?(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\s+ago|just now|online|typing\.{0,3})\b/gi;

/**
 * Strips common live-updating clock / relative-time / typing-indicator tokens.
 * If two strings are identical after stripping these tokens, the update is
 * classified as volatile clock/status noise rather than substantive content.
 */
export function stripVolatileTokens(text: string): string {
  return normalizeBlockText(text.replace(VOLATILE_TOKEN_RE, '<t>'));
}

export function isVolatileOnlyChange(prevText: string, nextText: string): boolean {
  if (prevText === nextText) return true;
  return stripVolatileTokens(prevText) === stripVolatileTokens(nextText);
}

/**
 * Computes block-level diff between two snapshots keyed by `PageBlock.key`.
 *
 * Also deduplicates pure virtual-scroll recycling: when a block is removed and
 * another block with the *exact* same normalized text is added in the same tick
 * (typical of recycled virtualised list nodes whose DOM instance changed), we
 * still record the key change unless the text itself is unchanged across the
 * visible window; the caller can inspect both raw and filtered counts.
 */
export function diffSnapshots(
  prev: PageSnapshot | null,
  next: PageSnapshot,
  options: SnapshotDiffOptions = {},
): SnapshotDiffResult {
  if (!prev) {
    const deltaBytes = byteLengthOfDelta(next.blocks, [], []);
    return {
      added: next.blocks,
      updated: [],
      removedKeys: [],
      suppressedNoiseCount: 0,
      deltaBytes,
    };
  }

  const prevByKey = new Map<string, PageBlock>();
  for (const b of prev.blocks) prevByKey.set(b.key, b);

  const nextByKey = new Map<string, PageBlock>();
  for (const b of next.blocks) nextByKey.set(b.key, b);

  const added: PageBlock[] = [];
  const updated: PageBlock[] = [];
  const removedKeys: string[] = [];
  let suppressedNoiseCount = 0;

  for (const block of next.blocks) {
    const old = prevByKey.get(block.key);
    if (!old) {
      added.push(block);
    } else if (old.text !== block.text) {
      if (options.suppressVolatileClockUpdates && isVolatileOnlyChange(old.text, block.text)) {
        suppressedNoiseCount++;
      } else {
        updated.push(block);
      }
    }
  }

  for (const old of prev.blocks) {
    if (!nextByKey.has(old.key)) {
      removedKeys.push(old.key);
    }
  }

  return {
    added,
    updated,
    removedKeys,
    suppressedNoiseCount,
    deltaBytes: byteLengthOfDelta(added, updated, removedKeys),
  };
}

function byteLengthOfDelta(added: PageBlock[], updated: PageBlock[], removedKeys: string[]): number {
  const payload = JSON.stringify({ added, updated, removedKeys });
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(payload).byteLength;
  }
  return payload.length;
}

const SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'SVG',
  'HEAD',
  'META',
  'LINK',
  'IFRAME',
  'OBJECT',
  'EMBED',
]);

const BLOCK_TAGS = new Set([
  'P',
  'LI',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'PRE',
  'BLOCKQUOTE',
  'TR',
  'DT',
  'DD',
  'ARTICLE',
  'SECTION',
  'HEADER',
  'FOOTER',
  'ASIDE',
  'MAIN',
  'FIGCAPTION',
  'CAPTION',
  'DIV',
]);

const BLOCK_ROLES = new Set(['listitem', 'row', 'article', 'log', 'status', 'alert', 'heading', 'region', 'gridcell']);

const STABLE_ID_ATTRS = [
  'data-message-id',
  'data-msg-id',
  'data-item-id',
  'data-row-id',
  'data-line-number',
  'data-index',
  'data-testid',
  'id',
];

/** Redaction predicate: password, payment autocomplete, or currently focused editable control. */
export function isRedactedElement(el: Element, activeElement: Element | null): boolean {
  const tag = el.tagName;
  if (tag === 'INPUT') {
    const type = (el.getAttribute('type') ?? 'text').toLowerCase();
    if (type === 'password' || type === 'hidden') return true;
  }
  const ac = (el.getAttribute('autocomplete') ?? '').toLowerCase();
  if (ac.startsWith('cc-') || ac === 'current-password' || ac === 'new-password') return true;
  if (el.hasAttribute('data-pa-redact') || el.hasAttribute('data-sensitive')) return true;

  // Never ship text from an actively typed field (PA-213 invariant): covers
  // focused <input>, <textarea>, and [contenteditable] (including nested
  // block children inside an active contenteditable composer).
  if (activeElement) {
    const activeTag = activeElement.tagName;
    const activeEditable =
      activeTag === 'INPUT' ||
      activeTag === 'TEXTAREA' ||
      isEditableElement(activeElement);
    if (activeEditable && (el === activeElement || activeElement.contains(el))) {
      return true;
    }
  }
  return false;
}

function isEditableElement(el: Element): boolean {
  const ce = el.getAttribute('contenteditable');
  if (ce !== null && ce.toLowerCase() !== 'false') return true;
  if (typeof HTMLElement !== 'undefined' && el instanceof HTMLElement && el.isContentEditable) {
    return true;
  }
  return false;
}

function isHiddenElement(el: Element): boolean {
  if (SKIP_TAGS.has(el.tagName)) return true;
  if (el.hasAttribute('data-pa-region-picker')) return true;
  if (el.hasAttribute('hidden')) return true;
  if (el.getAttribute('aria-hidden') === 'true') return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return true;
    }
  }
  return false;
}

/**
 * PA-217: Build a short, safe structural descriptor for a picked region element
 * (tag + `#id` or up to 2 CSS class names — NEVER page text).
 */
export function describeRegionElement(el: Element): string {
  const tag = (el.tagName || 'div').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'div';
  const id = (el.getAttribute('id') ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  if (id) return `${tag}#${id}`.slice(0, 80);
  const testId = (el.getAttribute('data-testid') ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 40);
  if (testId) return `${tag}[data-testid="${testId}"]`.slice(0, 80);
  const classAttr = (el.getAttribute('class') ?? '').trim();
  if (classAttr) {
    const classes = classAttr
      .split(/\s+/)
      .map((c) => c.replace(/[^a-zA-Z0-9_-]/g, ''))
      .filter((c) => c.length > 0)
      .slice(0, 2);
    if (classes.length > 0) {
      return `${tag}.${classes.join('.')}`.slice(0, 80);
    }
  }
  return tag;
}

function isBlockCandidate(el: Element): boolean {
  if (BLOCK_TAGS.has(el.tagName)) return true;
  const role = el.getAttribute('role');
  if (role && BLOCK_ROLES.has(role)) return true;
  if (el.classList.contains('view-line')) return true; // Monaco editor line
  return false;
}

/**
 * Extracts direct and inline visible text of `el`, stopping at nested block
 * descendants so each visible leaf block is emitted once rather than duplicated
 * at every ancestor `<div>`.
 */
function extractLeafBlockText(
  el: Element,
  activeElement: Element | null,
  state: { redactedCount: number },
): { text: string; hasBlockChild: boolean } {
  let hasBlockChild = false;
  const parts: string[] = [];

  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3 /* TEXT_NODE */) {
      const value = child.nodeValue ?? '';
      if (value.trim()) parts.push(value);
      continue;
    }
    if (child.nodeType !== 1 /* ELEMENT_NODE */) continue;
    const childEl = child as Element;
    if (isHiddenElement(childEl)) continue;
    if (isRedactedElement(childEl, activeElement)) {
      state.redactedCount++;
      continue;
    }
    if (isBlockCandidate(childEl)) {
      hasBlockChild = true;
      continue;
    }
    // Inline element (span, strong, a, code, etc.) — collect text recursively.
    const inline = extractInlineText(childEl, activeElement, state);
    if (inline) parts.push(inline);
  }

  return { text: normalizeBlockText(parts.join(' ')), hasBlockChild };
}

function extractInlineText(
  el: Element,
  activeElement: Element | null,
  state: { redactedCount: number },
): string {
  const parts: string[] = [];
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3) {
      const value = child.nodeValue ?? '';
      if (value) parts.push(value);
    } else if (child.nodeType === 1) {
      const childEl = child as Element;
      if (isHiddenElement(childEl)) continue;
      if (isRedactedElement(childEl, activeElement)) {
        state.redactedCount++;
        continue;
      }
      parts.push(extractInlineText(childEl, activeElement, state));
    }
  }
  return parts.join('');
}

export class StableKeyAssigner {
  private readonly elementKeys = new WeakMap<Element, string>();
  private nextId = 1;

  keyFor(el: Element): string {
    for (const attr of STABLE_ID_ATTRS) {
      const val = el.getAttribute(attr)?.trim();
      if (val && val.length <= 128) {
        return `${attr}:${val}`;
      }
    }
    // Monaco editor lines carry a `style="top: <N>px"` offset which identifies
    // the logical line position even as DOM nodes are recycled during scrolling.
    if (el.classList.contains('view-line') && el instanceof HTMLElement && el.style.top) {
      return `monaco-top:${el.style.top}`;
    }
    let existing = this.elementKeys.get(el);
    if (!existing) {
      existing = `n${this.nextId++}:${el.tagName.toLowerCase()}`;
      this.elementKeys.set(el, existing);
    }
    return existing;
  }
}

export interface CaptureSnapshotOptions {
  /** Optional prefix applied to every block key (used for `all_frames` iframes). */
  frameKeyPrefix?: string;
  /** Suppress live typing-indicator status banners (`role="status"`). */
  suppressStatusTypingNoise?: boolean;
  /** PA-217: Optional picked region root element — limits snapshot strictly to this subtree. */
  rootElement?: Element | null;
  /** PA-217: Optional safe structural descriptor for the picked region (e.g. `section#feed`). */
  regionLabel?: string | null;
}

/** Captures a block-level visible text snapshot of `doc` (or a picked `rootElement` subtree). */
export function captureDomSnapshot(
  doc: Document,
  keyAssigner: StableKeyAssigner,
  now: number = Date.now(),
  options: CaptureSnapshotOptions = {},
): PageSnapshot {
  const hasExplicitRoot = options.rootElement !== undefined && options.rootElement !== null;
  const explicitDisconnected =
    hasExplicitRoot &&
    'isConnected' in options.rootElement! &&
    options.rootElement!.isConnected === false;
  const root = hasExplicitRoot
    ? explicitDisconnected
      ? null
      : options.rootElement!
    : (doc.body ?? doc.documentElement);
  const blocks: PageBlock[] = [];
  const usedKeys = new Set<string>();
  const state = { redactedCount: 0 };
  const activeElement = doc.activeElement;
  const keyPrefix = options.frameKeyPrefix ?? '';
  const regionLabel =
    options.regionLabel ?? (hasExplicitRoot ? describeRegionElement(options.rootElement!) : undefined);

  let canvasDetected = false;
  let virtualizedDetected = false;

  if (root) {
    // Detect canvas-rendered documents (e.g. Google Docs `.kix-canvas-tile-content`
    // or large <canvas> elements dominating viewport area).
    const canvases = typeof root.querySelectorAll === 'function' ? root.querySelectorAll('canvas') : [];
    for (const c of Array.from(canvases)) {
      const rect = typeof c.getBoundingClientRect === 'function' ? c.getBoundingClientRect() : { width: 0, height: 0 };
      if (
        c.classList?.contains('kix-canvas-tile-content') ||
        rect.width * rect.height >= 120_000 ||
        (c.width >= 400 && c.height >= 300)
      ) {
        canvasDetected = true;
        break;
      }
    }

    // Detect virtualised editors/lists (Monaco, CodeMirror viewport, react-window).
    if (
      typeof root.querySelector === 'function' &&
      (root.querySelector('.monaco-editor .view-lines') ||
        root.querySelector('[data-virtualized="true"]') ||
        root.querySelector('.ReactVirtualized__Grid'))
    ) {
      virtualizedDetected = true;
    }

    const walk = (el: Element): void => {
      if (isHiddenElement(el)) return;
      if (isRedactedElement(el, activeElement)) {
        state.redactedCount++;
        return;
      }

      if (isBlockCandidate(el)) {
        const { text } = extractLeafBlockText(el, activeElement, state);
        if (text.length > 0) {
          if (
            options.suppressStatusTypingNoise &&
            el.getAttribute('role') === 'status' &&
            /\btyping\.{0,3}\b/i.test(text)
          ) {
            return;
          }
          let key = `${keyPrefix}${keyAssigner.keyFor(el)}`;
          if (usedKeys.has(key)) {
            let suffix = 2;
            while (usedKeys.has(`${key}#${suffix}`)) suffix++;
            key = `${key}#${suffix}`;
          }
          usedKeys.add(key);
          blocks.push({
            key,
            tag: el.tagName.toLowerCase(),
            text: text.slice(0, 16_384),
          });
        }
      }

      for (const child of Array.from(el.children)) {
        walk(child);
      }
    };

    walk(root);
  }

  return {
    url: doc.location?.href ?? '',
    title: doc.title ?? '',
    capturedAt: now,
    blocks,
    diagnostics: {
      totalBlocks: blocks.length,
      canvasDetected,
      virtualizedDetected,
      redactedCount: state.redactedCount,
      ...(regionLabel ? { regionLabel } : {}),
    },
  };
}

export interface DomWatchOptions extends SnapshotDiffOptions {
  debounceMs?: number;
  tabId?: number;
  /** Optional prefix applied to every block key (for `all_frames` iframes). */
  frameKeyPrefix?: string;
  /** PA-217: Optional initial picked region root element. */
  rootElement?: Element | null;
  /** PA-217: Optional safe structural descriptor for the picked region. */
  regionLabel?: string | null;
  /**
   * When true, the initial `start()` snapshot and any explicit `rebaseline()`
   * emit `baseline: true` so the server updates telemetry without extracting
   * questions from pre-existing page text.
   */
  emitBaselineFlag?: boolean;
  onDelta: (delta: PageDelta, rawDiff: SnapshotDiffResult) => void;
}

/**
 * Debounced MutationObserver driver for content scripts and Playwright harnesses.
 * Emits an initial baseline snapshot (`seq: 0`) followed by incremental deltas
 * whenever visible block text changes.
 */
export class DomWatchObserver {
  private readonly keys = new StableKeyAssigner();
  private prevSnapshot: PageSnapshot | null = null;
  private observer: MutationObserver | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;
  private rootElement: Element | null;
  private regionLabel: string | null;
  private started = false;

  constructor(
    private readonly doc: Document,
    private readonly opts: DomWatchOptions,
  ) {
    this.rootElement = opts.rootElement ?? null;
    this.regionLabel =
      opts.regionLabel ?? (this.rootElement ? describeRegionElement(this.rootElement) : null);
  }

  getRootElement(): Element | null {
    return this.rootElement;
  }

  getRegionLabel(): string | null {
    return this.regionLabel;
  }

  start(): PageSnapshot {
    this.started = true;
    const initial = this.captureAndEmit(this.opts.emitBaselineFlag === true);
    this.attachObserver();
    return initial;
  }

  stop(): void {
    this.started = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.observer?.disconnect();
    this.observer = null;
  }

  /**
   * PA-217: Limit watching to a picked DOM subtree (or pass `null` to return
   * to full-document watching). Re-attaches the MutationObserver to the new
   * root and emits a fresh baseline snapshot for that subtree.
   */
  setRootElement(el: Element | null, regionLabel?: string | null): PageSnapshot {
    this.rootElement = el;
    this.regionLabel = el ? (regionLabel ?? describeRegionElement(el)) : null;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.prevSnapshot = null;
    if (this.started) {
      this.attachObserver();
    }
    return this.captureAndEmit(true);
  }

  private attachObserver(): void {
    this.observer?.disconnect();
    this.observer = null;
    const target = this.rootElement ?? this.doc.body ?? this.doc.documentElement;
    if (target && typeof MutationObserver !== 'undefined') {
      this.observer = new MutationObserver(() => {
        this.scheduleCapture();
      });
      // Deliberately omit `attributes: true` by default: hover classes, focus
      // styles, blinking cursor transforms, and scroll offsets mutate attributes
      // constantly without changing visible text.
      this.observer.observe(target, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
  }

  /**
   * PA-215: "Re-baseline now" — capture the current page as the fresh baseline
   * without sending its blocks as a question-triggering delta.
   */
  rebaseline(): PageSnapshot {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.prevSnapshot = null;
    return this.captureAndEmit(true);
  }

  /** Force an immediate snapshot + diff check (useful in tests/harnesses). */
  flush(): PageSnapshot {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    return this.captureAndEmit(false);
  }

  private scheduleCapture(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.captureAndEmit(false);
    }, this.opts.debounceMs ?? 400);
  }

  private captureAndEmit(isBaseline: boolean): PageSnapshot {
    const next = captureDomSnapshot(this.doc, this.keys, Date.now(), {
      frameKeyPrefix: this.opts.frameKeyPrefix,
      suppressStatusTypingNoise: this.opts.suppressVolatileClockUpdates === true,
      ...(this.rootElement ? { rootElement: this.rootElement } : {}),
      ...(this.regionLabel ? { regionLabel: this.regionLabel } : {}),
    });
    const diff = diffSnapshots(this.prevSnapshot, next, {
      suppressVolatileClockUpdates: this.opts.suppressVolatileClockUpdates,
    });
    const isInitial = this.prevSnapshot === null;
    this.prevSnapshot = next;

    const hasChange =
      isBaseline ||
      isInitial ||
      diff.added.length > 0 ||
      diff.updated.length > 0 ||
      diff.removedKeys.length > 0;
    if (hasChange) {
      const delta: PageDelta = {
        source: 'dom',
        tabId: this.opts.tabId ?? 0,
        url: next.url,
        title: next.title,
        seq: this.seq++,
        capturedAt: next.capturedAt,
        ...(isBaseline ? { baseline: true } : {}),
        added: isBaseline ? [] : diff.added,
        updated: isBaseline ? [] : diff.updated,
        removedKeys: isBaseline ? [] : diff.removedKeys,
        diagnostics: {
          totalBlocks: next.diagnostics.totalBlocks,
          deltaBytes: isBaseline ? 0 : diff.deltaBytes,
          canvasDetected: next.diagnostics.canvasDetected,
          virtualizedDetected: next.diagnostics.virtualizedDetected,
          redactedCount: next.diagnostics.redactedCount,
          ...(next.diagnostics.regionLabel ? { regionLabel: next.diagnostics.regionLabel } : {}),
        },
      };
      this.opts.onDelta(delta, diff);
    }

    return next;
  }
}
