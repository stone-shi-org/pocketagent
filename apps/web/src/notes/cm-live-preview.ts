import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  Facet,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Line,
  type Range,
  type Text,
  type Transaction,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import {
  extractTaskLineMetaSpans,
  formatTaskMetaPill,
  hasExcalidrawFrontmatter,
  isCanvasPath,
  isExcalidrawPath,
  parseCanvasDocument,
  parseExcalidrawDocument,
  stripCanvasExtension,
  type DocFileEntry,
  type TaskMetaField,
} from '@pocketagent/protocol';
import { renderMarkdown } from '../agent/markdown.js';
import { findNextInlineMath, renderKatexFragment } from '../agent/math.js';
import { MermaidDiagram } from '../components/MermaidDiagram.js';
import { renderCanvasStaticSvgDataUrl } from './canvas-svg.js';
import { renderHighlightedCodeInto, tokenizeCode } from './code-highlight.js';
import { toggleCodeWrapPref } from './code-wrap-pref.js';
import {
  renderExcalidrawRichSvgDataUrl,
  renderExcalidrawStaticSvgDataUrl,
  stripExcalidrawExtension,
} from './excalidraw-svg.js';
import { parseFrontmatter, type FrontmatterProperty } from './frontmatter.js';
import {
  findFencedCodeBlocks,
  findFrontmatterSpan,
  findGfmTables,
  findGfmTablesInRange,
  findMathBlocks,
  getActiveLineRanges,
  hasTablePipe,
  isBlockInActiveRanges,
  isLineInActiveRanges,
  type FencedCodeBlockSpan,
  type FrontmatterSpan,
  type GfmTableSpan,
  type MathBlockSpan,
} from './cm-helpers.js';
import { extractHeadingSection } from './note-markdown.js';
import {
  baseNameOf,
  isImagePath,
  parseWikilinkInner,
  resolveRelativeVaultHref,
  resolveWikilinkTarget,
  stripMarkdownExtension,
  type ParsedWikilink,
  type ResolvedWikilink,
} from './wikilink-resolver.js';

/**
 * PA-194 (Notes 7): Obsidian-style Live Preview decorations for CodeMirror 6.
 *
 * Key design invariants:
 * - Never mutates document bytes on render; decorations are strictly visual.
 * - Multi-line block replacements (YAML frontmatter, fenced code blocks, GFM
 *   tables, and standalone block embeds) live in a `StateField` (`block: true`),
 *   which CodeMirror 6 requires whenever a decoration replaces across line breaks.
 * - Inline and single-line decorations live in a `ViewPlugin` over visible
 *   ranges (plus exported pure builder for unit testing on `EditorState`).
 * - Markdown syntax is hidden except on lines intersecting the active cursor
 *   or selection.
 * - Code blocks use the light gray `--note-code-*` surface with syntax
 *   highlighting in both rendered-widget and active-editing states.
 */

export interface LivePreviewContext {
  vaultId: string;
  sourcePath: string | null;
  entries: readonly DocFileEntry[];
  aliasesByPath: ReadonlyMap<string, readonly string[]>;
  embeddedNotes: ReadonlyMap<string, string>;
  resolveDownloadUrl: (relPath: string, inline?: boolean) => string;
  onNavigateNote: (path: string, heading?: string | null, opts?: { newTab?: boolean }) => void;
  onCreateNote: (rawTarget: string) => void;
  onSelectTag: (tag: string) => void;
  /** Whether rendered code block widgets wrap long lines. */
  codeWrap?: boolean;
  /** Invoked when the user clicks the Wrap toggle inside a code block widget. */
  onToggleCodeWrap?: () => void;
}

export interface LivePreviewWidgetOverlay {
  className: string;
  attrs: Record<string, string>;
}

export interface LivePreviewWidgetOverlayProvider {
  resolve: (state: EditorState, from: number, to: number) => LivePreviewWidgetOverlay | null;
  revision: (state: EditorState) => string;
}

/**
 * PA-283: Optional overlay facet registered by `editorAnnotationsExtension` so
 * inline link/wikilink replacement widgets (`WikilinkWidget`, `MarkdownLinkWidget`)
 * inherit covering annotation mark classes and attributes on inactive lines.
 */
export const livePreviewWidgetOverlayFacet = Facet.define<
  LivePreviewWidgetOverlayProvider,
  readonly LivePreviewWidgetOverlayProvider[]
>();

function resolveWidgetOverlay(
  state: EditorState | undefined,
  from: number,
  to: number,
): LivePreviewWidgetOverlay | null {
  if (!state) return null;
  const providers = state.facet(livePreviewWidgetOverlayFacet);
  for (const p of providers) {
    const hit = p.resolve(state, from, to);
    if (hit) return hit;
  }
  return null;
}

function computeOverlayRevision(state: EditorState): string {
  const providers = state.facet(livePreviewWidgetOverlayFacet);
  if (providers.length === 0) return '';
  return providers.map((p) => p.revision(state)).join('|');
}

function overlaysEqual(
  a: LivePreviewWidgetOverlay | null,
  b: LivePreviewWidgetOverlay | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.className === b.className &&
    a.attrs['data-ann-ids'] === b.attrs['data-ann-ids'] &&
    a.attrs['data-ann-primary'] === b.attrs['data-ann-primary']
  );
}

function applyWidgetOverlay(el: HTMLElement, overlay: LivePreviewWidgetOverlay | null): void {
  if (!overlay) return;
  el.className = `${el.className} ${overlay.className}`.trim();
  for (const [k, v] of Object.entries(overlay.attrs)) {
    el.setAttribute(k, v);
  }
}

export const setLivePreviewContextEffect = StateEffect.define<LivePreviewContext>();

export const livePreviewContextField = StateField.define<LivePreviewContext>({
  create: () => ({
    vaultId: '',
    sourcePath: null,
    entries: [],
    aliasesByPath: new Map(),
    embeddedNotes: new Map(),
    resolveDownloadUrl: (relPath) => relPath,
    onNavigateNote: () => undefined,
    onCreateNote: () => undefined,
    onSelectTag: () => undefined,
  }),
  update(value, tr) {
    for (const eff of tr.effects) {
      if (eff.is(setLivePreviewContextEffect)) return eff.value;
    }
    return value;
  },
});

// ---- Utilities --------------------------------------------------------------

function isSafeExternalHref(href: string): boolean {
  const trimmed = href.trim().toLowerCase();
  return (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('mailto:')
  );
}

function isLinkActivationButton(e: MouseEvent): boolean {
  return e.button === 0 || e.button === 1;
}

function linkOpenOpts(e: MouseEvent): { newTab?: boolean } | undefined {
  return e.button === 1 || e.metaKey || e.ctrlKey ? { newTab: true } : undefined;
}

function parseEmbedWidth(alias: string | null): number | null {
  if (!alias) return null;
  const m = /^(\d+)(?:x\d+)?$/.exec(alias.trim());
  if (!m?.[1]) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 16 || n > 4096) return null;
  return n;
}

function focusPosInView(view: EditorView, pos: number): void {
  const clamped = Math.max(0, Math.min(pos, view.state.doc.length));
  view.dispatch({
    selection: { anchor: clamped },
    scrollIntoView: false,
  });
  view.focus();
}

function serializePropertiesKey(props: readonly FrontmatterProperty[]): string {
  return JSON.stringify(props);
}

/**
 * CodeMirror 6 measures block-widget heights via `getBoundingClientRect().height`
 * on the root element returned by `toDOM`, ignoring outer CSS margins. Wrapping
 * block widgets in a marginless flow-root host with vertical padding keeps CM6's
 * height map and left-column line numbers aligned down the entire document.
 */
function wrapBlockWidget(inner: HTMLElement): HTMLElement {
  const host = document.createElement('div');
  host.className = 'cm-note-block-host';
  host.appendChild(inner);
  return host;
}

// ---- Block Widgets ----------------------------------------------------------

class FrontmatterPropertiesWidget extends WidgetType {
  private readonly propsKey: string;

  constructor(
    readonly properties: readonly FrontmatterProperty[],
    readonly editPos: number,
    readonly ctx: LivePreviewContext,
  ) {
    super();
    this.propsKey = serializePropertiesKey(properties);
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof FrontmatterPropertiesWidget &&
      other.propsKey === this.propsKey &&
      other.editPos === this.editPos
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const card = document.createElement('div');
    card.className = 'notes-properties-card cm-note-properties-widget';
    card.setAttribute('data-cm-block', 'frontmatter');

    const head = document.createElement('div');
    head.className = 'cm-note-properties-head';

    let open = true;
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'notes-properties-toggle';
    toggleBtn.setAttribute('aria-expanded', 'true');

    const caret = document.createElement('span');
    caret.className = 'cm-note-properties-caret';
    caret.textContent = '▾';

    const title = document.createElement('span');
    title.textContent = 'Properties';

    const count = document.createElement('span');
    count.className = 'project-count';
    count.textContent = String(this.properties.length);

    toggleBtn.append(caret, title, count);

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'cm-note-block-edit-btn';
    editBtn.textContent = 'Edit YAML';
    editBtn.title = 'Click to edit raw YAML frontmatter';
    editBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      focusPosInView(view, this.editPos);
    });

    head.append(toggleBtn, editBtn);
    card.appendChild(head);

    const grid = document.createElement('dl');
    grid.className = 'notes-properties-grid';

    if (this.properties.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cm-note-properties-empty';
      empty.textContent = 'Empty frontmatter (click to edit YAML)';
      grid.appendChild(empty);
    } else {
      for (const prop of this.properties) {
        const row = document.createElement('div');
        row.className = 'notes-property-row';

        const dt = document.createElement('dt');
        dt.className = 'notes-property-key';
        dt.textContent = prop.key;

        const dd = document.createElement('dd');
        dd.className = 'notes-property-val';
        const isTagKey = prop.key.toLowerCase() === 'tags' || prop.key.toLowerCase() === 'tag';

        if (prop.value.kind === 'list') {
          const pills = document.createElement('span');
          pills.className = 'notes-property-pills';
          for (const item of prop.value.items) {
            if (isTagKey) {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'note-tag note-tag-btn';
              btn.textContent = item.startsWith('#') ? item : `#${item}`;
              btn.addEventListener('mousedown', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.ctx.onSelectTag(item);
              });
              pills.appendChild(btn);
            } else {
              const pill = document.createElement('span');
              pill.className = 'notes-property-pill';
              pill.textContent = item;
              pills.appendChild(pill);
            }
          }
          dd.appendChild(pills);
        } else if (prop.value.kind === 'boolean') {
          const span = document.createElement('span');
          span.className = 'notes-property-bool';
          span.textContent = prop.value.value ? 'true' : 'false';
          dd.appendChild(span);
        } else if (prop.value.kind === 'null') {
          const span = document.createElement('span');
          span.className = 'notes-property-null';
          span.textContent = '—';
          dd.appendChild(span);
        } else {
          const span = document.createElement('span');
          span.textContent = String(prop.value.value);
          dd.appendChild(span);
        }

        row.append(dt, dd);
        grid.appendChild(row);
      }
    }

    card.appendChild(grid);

    toggleBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      open = !open;
      toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      caret.textContent = open ? '▾' : '▸';
      grid.style.display = open ? '' : 'none';
      view.requestMeasure();
    });

    grid.addEventListener('mousedown', (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('button')) return;
      e.preventDefault();
      focusPosInView(view, this.editPos);
    });

    return wrapBlockWidget(card);
  }

  override ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click' || event.type === 'pointerdown';
  }
}

interface CodeBlockWidgetDomState {
  lang: string;
  code: string;
  bodyFrom: number;
  wrapEl: HTMLElement;
  wrapBtn: HTMLButtonElement;
  onToggleWrap: () => void;
}

const codeBlockWidgetDomState = new WeakMap<HTMLElement, CodeBlockWidgetDomState>();

function applyCmCodeBlockWrapDom(
  wrapEl: HTMLElement,
  wrapBtn: HTMLButtonElement,
  wrapped: boolean,
): void {
  wrapEl.classList.toggle('cm-note-code-wrap', wrapped);
  wrapBtn.classList.toggle('active', wrapped);
  wrapBtn.setAttribute('aria-pressed', wrapped ? 'true' : 'false');
  wrapBtn.setAttribute('title', wrapped ? 'Disable line wrap' : 'Enable line wrap');
}

class CodeBlockWidget extends WidgetType {
  private readonly onToggleWrap: () => void;

  constructor(
    readonly lang: string,
    readonly code: string,
    readonly bodyFrom: number,
    readonly wrapped = false,
    onToggleWrap?: () => void,
  ) {
    super();
    this.onToggleWrap =
      onToggleWrap ??
      (() => {
        toggleCodeWrapPref(this.wrapped);
      });
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof CodeBlockWidget &&
      other.lang === this.lang &&
      other.code === this.code &&
      other.bodyFrom === this.bodyFrom &&
      other.wrapped === this.wrapped
    );
  }

  override updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const rec = codeBlockWidgetDomState.get(dom);
    if (
      !rec ||
      rec.lang !== this.lang ||
      rec.code !== this.code ||
      rec.bodyFrom !== this.bodyFrom
    ) {
      return false;
    }
    rec.onToggleWrap = this.onToggleWrap;
    applyCmCodeBlockWrapDom(rec.wrapEl, rec.wrapBtn, this.wrapped);
    view.requestMeasure();
    return true;
  }

  override toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-note-code-widget';
    wrap.setAttribute('data-cm-block', 'code');

    const header = document.createElement('div');
    header.className = 'cm-note-code-header';

    const langBadge = document.createElement('span');
    langBadge.className = 'cm-note-code-lang';
    langBadge.textContent = this.lang || 'text';

    const actions = document.createElement('div');
    actions.className = 'cm-note-code-actions';

    const wrapBtn = document.createElement('button');
    wrapBtn.type = 'button';
    wrapBtn.className = 'cm-note-code-btn cm-note-code-wrap-btn';
    wrapBtn.textContent = 'Wrap';
    wrapBtn.setAttribute('aria-label', 'Toggle line wrap');
    applyCmCodeBlockWrapDom(wrap, wrapBtn, this.wrapped);

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'cm-note-code-btn';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(this.code).catch(() => undefined);
      }
      copyBtn.textContent = 'Copied';
      setTimeout(() => {
        copyBtn.textContent = 'Copy';
      }, 1200);
    });

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'cm-note-code-btn';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      focusPosInView(view, this.bodyFrom);
    });

    actions.append(wrapBtn, copyBtn, editBtn);
    header.append(langBadge, actions);

    const pre = document.createElement('pre');
    pre.className = 'cm-note-code-pre';
    const codeEl = document.createElement('code');
    renderHighlightedCodeInto(codeEl, this.code, this.lang);
    pre.appendChild(codeEl);

    pre.addEventListener('click', (e) => {
      if (e.detail > 1) return;
      const sel = pre.ownerDocument.defaultView?.getSelection() ?? null;
      if (sel && !sel.isCollapsed && pre.contains(sel.anchorNode)) {
        return;
      }
      let targetPos = this.bodyFrom;
      if (sel?.anchorNode && codeEl.contains(sel.anchorNode)) {
        try {
          const range = pre.ownerDocument.createRange();
          range.setStart(codeEl, 0);
          range.setEnd(sel.anchorNode, sel.anchorOffset);
          targetPos = Math.min(
            this.bodyFrom + this.code.length,
            this.bodyFrom + range.toString().length,
          );
        } catch {
          targetPos = this.bodyFrom;
        }
      }
      focusPosInView(view, targetPos);
    });

    wrap.append(header, pre);
    const host = wrapBlockWidget(wrap);
    codeBlockWidgetDomState.set(host, {
      lang: this.lang,
      code: this.code,
      bodyFrom: this.bodyFrom,
      wrapEl: wrap,
      wrapBtn,
      onToggleWrap: this.onToggleWrap,
    });
    // Keep cursor out of the code fence on mousedown so clicking Wrap never collapses the widget.
    wrapBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    wrapBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const rec = codeBlockWidgetDomState.get(host);
      if (rec) {
        rec.onToggleWrap();
      } else {
        this.onToggleWrap();
      }
    });
    return host;
  }

  override ignoreEvent(event: Event): boolean {
    return (
      event.type === 'mousedown' ||
      event.type === 'mousemove' ||
      event.type === 'mouseup' ||
      event.type === 'click' ||
      event.type === 'dblclick' ||
      event.type === 'pointerdown' ||
      event.type === 'selectionchange' ||
      event.type === 'copy'
    );
  }
}

const mermaidWidgetRoots = new WeakMap<HTMLElement, Root>();

/**
 * PA-201: Renders fenced `mermaid` blocks as interactive `<MermaidDiagram>`
 * widgets in CodeMirror Live Preview. Moving the cursor into the block or
 * clicking the Edit button reveals the raw Mermaid source.
 */
class MermaidBlockWidget extends WidgetType {
  constructor(
    readonly code: string,
    readonly bodyFrom: number,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof MermaidBlockWidget &&
      other.code === this.code &&
      other.bodyFrom === this.bodyFrom
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const host = document.createElement('div');
    host.className = 'cm-note-mermaid-widget dg-mermaid-host';
    host.setAttribute('data-cm-block', 'mermaid');
    const outer = wrapBlockWidget(host);
    const root = createRoot(host);
    mermaidWidgetRoots.set(outer, root);
    root.render(
      createElement(MermaidDiagram, {
        code: this.code,
        onEdit: () => focusPosInView(view, this.bodyFrom),
      }),
    );
    return outer;
  }

  override destroy(dom: HTMLElement): void {
    const root = mermaidWidgetRoots.get(dom);
    if (root) {
      mermaidWidgetRoots.delete(dom);
      setTimeout(() => root.unmount(), 0);
    }
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

class TableWidget extends WidgetType {
  constructor(
    readonly rawText: string,
    readonly lineStarts: readonly number[],
    readonly ctx: LivePreviewContext,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof TableWidget &&
      other.rawText === this.rawText &&
      other.lineStarts.length === this.lineStarts.length &&
      other.lineStarts[0] === this.lineStarts[0] &&
      other.ctx.entries === this.ctx.entries &&
      other.ctx.aliasesByPath === this.ctx.aliasesByPath
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-note-table-widget answer';
    wrap.setAttribute('data-cm-block', 'table');

    const html = renderMarkdown(this.rawText, null, {
      entries: this.ctx.entries,
      sourcePath: this.ctx.sourcePath,
      resolveDownloadUrl: this.ctx.resolveDownloadUrl,
      embeddedNotes: this.ctx.embeddedNotes,
      aliasesByPath: this.ctx.aliasesByPath,
    });
    // Output is sanitized through DOMPurify inside `renderMarkdown`.
    wrap.innerHTML = html;

    // Prevent `<a href="#">` clicks from navigating the SPA hash away to `#`.
    wrap.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('a[href="#"], [data-note-path], [data-note-create], [data-note-tag]')) {
        e.preventDefault();
        e.stopPropagation();
      }
    });

    wrap.addEventListener('mousedown', (e) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const noteLink = target.closest<HTMLElement>('[data-note-path]');
      if (noteLink && !e.altKey && isLinkActivationButton(e)) {
        e.preventDefault();
        e.stopPropagation();
        const p = noteLink.getAttribute('data-note-path');
        const heading = noteLink.getAttribute('data-note-heading');
        if (p) this.ctx.onNavigateNote(p, heading, linkOpenOpts(e));
        return;
      }

      const createLink = target.closest<HTMLElement>('[data-note-create]');
      if (createLink && !(e as MouseEvent).altKey) {
        e.preventDefault();
        e.stopPropagation();
        const raw = createLink.getAttribute('data-note-create');
        if (raw) this.ctx.onCreateNote(raw);
        return;
      }

      const tagChip = target.closest<HTMLElement>('[data-note-tag]');
      if (tagChip && !(e as MouseEvent).altKey) {
        e.preventDefault();
        e.stopPropagation();
        const tag = tagChip.getAttribute('data-note-tag');
        if (tag) this.ctx.onSelectTag(tag);
        return;
      }

      const externalA = target.closest<HTMLAnchorElement>('a[href]');
      if (externalA && !(e as MouseEvent).altKey) {
        const href = externalA.getAttribute('href') ?? '';
        if (isSafeExternalHref(href)) {
          e.preventDefault();
          e.stopPropagation();
          window.open(href, '_blank', 'noopener,noreferrer');
          return;
        }
      }

      // Click on a table cell enters raw markdown table editing at the matching row.
      e.preventDefault();
      const tr = target.closest('tr');
      let targetPos = this.lineStarts[0] ?? 0;
      if (tr) {
        const inThead = tr.parentElement?.tagName.toLowerCase() === 'thead';
        if (inThead) {
          targetPos = this.lineStarts[0] ?? 0;
        } else {
          const tbodyRows = Array.from(wrap.querySelectorAll('tbody tr'));
          const bodyIdx = tbodyRows.indexOf(tr);
          // Line 0 is header, line 1 is delimiter, line 2+ are tbody rows.
          const mdLineIdx = bodyIdx >= 0 ? bodyIdx + 2 : 0;
          targetPos = this.lineStarts[mdLineIdx] ?? this.lineStarts[0] ?? 0;
        }
      }
      focusPosInView(view, targetPos);
    });

    return wrapBlockWidget(wrap);
  }

  override ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click' || event.type === 'pointerdown';
  }
}

class ImageEmbedWidget extends WidgetType {
  constructor(
    readonly url: string,
    readonly alt: string,
    readonly width: number | null,
    readonly editPos: number,
    readonly isBlock: boolean,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof ImageEmbedWidget &&
      other.url === this.url &&
      other.alt === this.alt &&
      other.width === this.width &&
      other.editPos === this.editPos &&
      other.isBlock === this.isBlock
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const container = document.createElement(this.isBlock ? 'figure' : 'span');
    container.className = this.isBlock
      ? 'cm-note-embed-image cm-note-embed-block'
      : 'cm-note-embed-image cm-note-embed-inline';
    container.setAttribute('data-cm-widget', 'image');

    const img = document.createElement('img');
    img.src = this.url;
    img.alt = this.alt;
    img.loading = 'lazy';
    if (this.width !== null) {
      img.width = this.width;
      img.style.width = `${this.width}px`;
    }
    container.appendChild(img);

    container.addEventListener('mousedown', (e) => {
      e.preventDefault();
      focusPosInView(view, this.editPos);
    });

    return this.isBlock ? wrapBlockWidget(container) : container;
  }

  override ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click' || event.type === 'pointerdown';
  }
}

class ExcalidrawEmbedWidget extends WidgetType {
  constructor(
    readonly targetPath: string,
    readonly title: string,
    readonly width: number | null,
    readonly embeddedContent: string | undefined,
    readonly editPos: number,
    readonly isBlock: boolean,
    readonly ctx: LivePreviewContext,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof ExcalidrawEmbedWidget &&
      other.targetPath === this.targetPath &&
      other.title === this.title &&
      other.width === this.width &&
      other.embeddedContent === this.embeddedContent &&
      other.editPos === this.editPos &&
      other.isBlock === this.isBlock
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const card = document.createElement(this.isBlock ? 'figure' : 'span');
    card.className = this.isBlock
      ? 'cm-note-embed-excalidraw cm-note-embed-block'
      : 'cm-note-embed-excalidraw cm-note-embed-inline';
    card.setAttribute('data-cm-block', 'embed-excalidraw');
    card.setAttribute('data-embed-path', this.targetPath);

    if (this.isBlock) {
      const head = document.createElement('figcaption');
      head.className = 'cm-note-embed-head';

      const link = document.createElement('a');
      link.href = '#';
      link.className = 'note-wikilink';
      link.textContent = this.title;
      link.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      link.addEventListener('mousedown', (e) => {
        if (!isLinkActivationButton(e)) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.altKey) {
          focusPosInView(view, this.editPos);
        } else {
          this.ctx.onNavigateNote(this.targetPath, null, linkOpenOpts(e));
        }
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'cm-note-block-edit-btn';
      editBtn.textContent = 'Edit';
      editBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        focusPosInView(view, this.editPos);
      });

      head.append(link, editBtn);
      card.appendChild(head);
    }

    const body = document.createElement('div');
    body.className = 'cm-note-embed-excalidraw-body';

    if (this.embeddedContent === undefined) {
      const muted = document.createElement('div');
      muted.className = 'note-embed-muted';
      muted.textContent = 'Loading drawing preview…';
      body.appendChild(muted);
    } else {
      const parsed = parseExcalidrawDocument(this.embeddedContent, { filePath: this.targetPath });
      if (!parsed.ok) {
        const muted = document.createElement('div');
        muted.className = 'note-embed-muted';
        muted.textContent = `Could not preview drawing (${parsed.error}). Click to open.`;
        body.appendChild(muted);
      } else {
        const img = document.createElement('img');
        img.className = 'note-embed-excalidraw-img';
        img.alt = this.title;
        img.loading = 'lazy';
        img.src = renderExcalidrawStaticSvgDataUrl(parsed.scene);
        if (this.width !== null) {
          img.width = this.width;
          img.style.width = `${this.width}px`;
        }
        body.appendChild(img);

        // Lazily upgrade with sanitized high-fidelity `exportToSvg` in browser.
        void renderExcalidrawRichSvgDataUrl(parsed, {
          resolveImageDataUrl: async (target) => {
            const targetNoFrag = target.split('#')[0]?.trim() ?? '';
            if (!targetNoFrag) return null;
            const hit = resolveWikilinkTarget(targetNoFrag, this.ctx.entries, this.targetPath);
            if (!hit.resolved || !isImagePath(hit.path)) return null;
            const resp = await fetch(this.ctx.resolveDownloadUrl(hit.path, true), {
              credentials: 'same-origin',
            });
            if (!resp.ok) return null;
            const blob = await resp.blob();
            const dataURL = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () =>
                typeof reader.result === 'string'
                  ? resolve(reader.result)
                  : reject(new Error('read error'));
              reader.onerror = () => reject(reader.error ?? new Error('read error'));
              reader.readAsDataURL(blob);
            });
            return { dataURL, mimeType: blob.type || 'image/png' };
          },
        }).then((richUrl) => {
          if (richUrl && img.isConnected) {
            img.src = richUrl;
          }
        });
      }
    }

    body.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    body.addEventListener('mousedown', (e) => {
      if (!isLinkActivationButton(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.altKey) {
        focusPosInView(view, this.editPos);
      } else {
        this.ctx.onNavigateNote(this.targetPath, null, linkOpenOpts(e));
      }
    });

    card.appendChild(body);
    return this.isBlock ? wrapBlockWidget(card) : card;
  }

  override ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click' || event.type === 'pointerdown';
  }
}

class NoteEmbedWidget extends WidgetType {
  constructor(
    readonly targetPath: string,
    readonly title: string,
    readonly heading: string | null,
    readonly embeddedContent: string | undefined,
    readonly editPos: number,
    readonly ctx: LivePreviewContext,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof NoteEmbedWidget &&
      other.targetPath === this.targetPath &&
      other.title === this.title &&
      other.heading === this.heading &&
      other.embeddedContent === this.embeddedContent &&
      other.editPos === this.editPos
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const card = document.createElement('div');
    card.className = 'cm-note-embed-note';
    card.setAttribute('data-cm-block', 'embed-note');
    card.setAttribute('data-embed-path', this.targetPath);

    const head = document.createElement('div');
    head.className = 'cm-note-embed-head';

    const link = document.createElement('a');
    link.href = '#';
    link.className = 'note-wikilink';
    link.textContent = this.heading ? `${this.title} › ${this.heading}` : this.title;
    link.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    link.addEventListener('mousedown', (e) => {
      if (!isLinkActivationButton(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.altKey) {
        focusPosInView(view, this.editPos);
      } else {
        this.ctx.onNavigateNote(this.targetPath, this.heading, linkOpenOpts(e));
      }
    });

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'cm-note-block-edit-btn';
    editBtn.textContent = 'Edit';
    editBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      focusPosInView(view, this.editPos);
    });

    head.append(link, editBtn);
    card.appendChild(head);

    const body = document.createElement('div');
    body.className = 'cm-note-embed-body answer';
    if (this.embeddedContent === undefined) {
      const muted = document.createElement('div');
      muted.className = 'note-embed-muted';
      muted.textContent = 'Loading embedded note…';
      body.appendChild(muted);
    } else {
      const { body: rawBody } = parseFrontmatter(this.embeddedContent);
      const snippet = this.heading
        ? (extractHeadingSection(rawBody, this.heading) ?? rawBody)
        : rawBody;
      const visited = new Set<string>();
      if (this.ctx.sourcePath) visited.add(this.ctx.sourcePath);
      visited.add(this.targetPath);
      body.innerHTML = renderMarkdown(snippet, null, {
        entries: this.ctx.entries,
        sourcePath: this.targetPath,
        resolveDownloadUrl: this.ctx.resolveDownloadUrl,
        embeddedNotes: this.ctx.embeddedNotes,
        aliasesByPath: this.ctx.aliasesByPath,
        visitedPaths: visited,
        depth: 1,
      });
    }

    body.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('a[href="#"], [data-note-path], [data-note-create], [data-note-tag]')) {
        e.preventDefault();
        e.stopPropagation();
      }
    });
    body.addEventListener('mousedown', (e) => {
      const target = e.target as HTMLElement | null;
      const innerNoteLink = target?.closest<HTMLElement>('[data-note-path]');
      if (innerNoteLink && !e.altKey && isLinkActivationButton(e)) {
        e.preventDefault();
        e.stopPropagation();
        const p = innerNoteLink.getAttribute('data-note-path');
        const h = innerNoteLink.getAttribute('data-note-heading');
        if (p) this.ctx.onNavigateNote(p, h, linkOpenOpts(e));
        return;
      }
      const innerCreate = target?.closest<HTMLElement>('[data-note-create]');
      if (innerCreate && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        const raw = innerCreate.getAttribute('data-note-create');
        if (raw) this.ctx.onCreateNote(raw);
        return;
      }
      e.preventDefault();
      focusPosInView(view, this.editPos);
    });

    card.appendChild(body);
    return wrapBlockWidget(card);
  }

  override ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click' || event.type === 'pointerdown';
  }
}

class FileEmbedWidget extends WidgetType {
  constructor(
    readonly url: string,
    readonly label: string,
    readonly editPos: number,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return other instanceof FileEmbedWidget && other.url === this.url && other.label === this.label;
  }

  override toDOM(view: EditorView): HTMLElement {
    const a = document.createElement('a');
    a.className = 'note-embed-file cm-note-embed-file';
    a.href = this.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = this.label;
    a.addEventListener('click', (e) => {
      if (e.altKey) {
        e.preventDefault();
        e.stopPropagation();
      }
    });

    a.addEventListener('mousedown', (e) => {
      if (e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        focusPosInView(view, this.editPos);
      }
    });
    return a;
  }

  override ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click' || event.type === 'pointerdown';
  }
}

// ---- Inline Widgets ---------------------------------------------------------

class HorizontalRuleWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }

  override toDOM(): HTMLElement {
    const hr = document.createElement('hr');
    hr.className = 'cm-note-hr';
    return hr;
  }
}

class BulletWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }

  override toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-note-bullet';
    span.setAttribute('aria-hidden', 'true');
    span.textContent = '•';
    return span;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly charPos: number,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof CheckboxWidget &&
      other.checked === this.checked &&
      other.charPos === this.charPos
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'cm-note-checkbox';
    input.checked = this.checked;
    input.setAttribute('aria-label', this.checked ? 'Completed task' : 'Incomplete task');

    input.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const cur = view.state.doc.sliceString(this.charPos, this.charPos + 1);
      if (cur !== ' ' && cur !== 'x' && cur !== 'X') return;
      view.dispatch({
        changes: {
          from: this.charPos,
          to: this.charPos + 1,
          insert: cur === ' ' ? 'x' : ' ',
        },
        userEvent: 'input',
      });
    });

    return input;
  }

  override ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click' || event.type === 'pointerdown';
  }
}

class WikilinkWidget extends WidgetType {
  constructor(
    readonly resolved: ResolvedWikilink,
    readonly parsed: ParsedWikilink,
    readonly rawInner: string,
    readonly editPos: number,
    readonly isMissingEmbed: boolean,
    readonly ctx: LivePreviewContext,
    readonly overlay: LivePreviewWidgetOverlay | null = null,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof WikilinkWidget &&
      other.rawInner === this.rawInner &&
      other.resolved.resolved === this.resolved.resolved &&
      other.resolved.displayText === this.resolved.displayText &&
      other.isMissingEmbed === this.isMissingEmbed &&
      other.editPos === this.editPos &&
      overlaysEqual(other.overlay, this.overlay) &&
      (other.resolved.resolved && this.resolved.resolved
        ? other.resolved.path === this.resolved.path && other.resolved.heading === this.resolved.heading
        : true)
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const a = document.createElement('a');
    a.href = '#';
    a.className = this.resolved.resolved
      ? 'note-wikilink cm-note-wikilink'
      : `note-wikilink note-wikilink-unresolved cm-note-wikilink${this.isMissingEmbed ? ' note-embed-missing' : ''}`;
    applyWidgetOverlay(a, this.overlay);
    a.textContent = this.resolved.displayText;

    if (this.resolved.resolved) {
      a.setAttribute('data-note-path', this.resolved.path);
      if (this.resolved.heading) a.setAttribute('data-note-heading', this.resolved.heading);
      a.title = `Open ${this.resolved.path} (Alt+Click to edit)`;
    } else {
      const target = this.parsed.targetPath || this.rawInner;
      a.setAttribute('data-note-create', target);
      a.title = `Create note: ${target} (Alt+Click to edit)`;
    }

    a.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    a.addEventListener('mousedown', (e) => {
      if (!isLinkActivationButton(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.altKey) {
        focusPosInView(view, this.editPos);
        return;
      }
      if (this.resolved.resolved) {
        this.ctx.onNavigateNote(this.resolved.path, this.resolved.heading, linkOpenOpts(e));
      } else {
        const target = this.parsed.targetPath || this.rawInner;
        this.ctx.onCreateNote(target);
      }
    });

    return a;
  }

  override ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click' || event.type === 'pointerdown';
  }
}

class MarkdownLinkWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly href: string,
    readonly resolvedVaultPath: string | null,
    readonly resolvedHeading: string | null,
    readonly unresolvedMdTarget: string | null,
    readonly editPos: number,
    readonly ctx: LivePreviewContext,
    readonly overlay: LivePreviewWidgetOverlay | null = null,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof MarkdownLinkWidget &&
      other.label === this.label &&
      other.href === this.href &&
      other.resolvedVaultPath === this.resolvedVaultPath &&
      other.unresolvedMdTarget === this.unresolvedMdTarget &&
      other.editPos === this.editPos &&
      overlaysEqual(other.overlay, this.overlay)
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const a = document.createElement('a');
    a.textContent = this.label;

    if (this.resolvedVaultPath) {
      a.href = '#';
      a.className = 'note-wikilink cm-note-mdlink';
      a.setAttribute('data-note-path', this.resolvedVaultPath);
      a.title = `Open ${this.resolvedVaultPath} (Alt+Click to edit)`;
    } else if (this.unresolvedMdTarget) {
      a.href = '#';
      a.className = 'note-wikilink note-wikilink-unresolved cm-note-mdlink';
      a.setAttribute('data-note-create', this.unresolvedMdTarget);
      a.title = `Create note: ${this.unresolvedMdTarget} (Alt+Click to edit)`;
    } else if (isSafeExternalHref(this.href)) {
      a.href = this.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.className = 'cm-note-extlink';
      a.title = `${this.href} (Alt+Click to edit)`;
    } else {
      a.href = '#';
      a.className = 'cm-note-mdlink-plain';
    }
    applyWidgetOverlay(a, this.overlay);

    a.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    a.addEventListener('mousedown', (e) => {
      if (!isLinkActivationButton(e)) return;
      if (e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        focusPosInView(view, this.editPos);
        return;
      }
      if (this.resolvedVaultPath) {
        e.preventDefault();
        e.stopPropagation();
        this.ctx.onNavigateNote(this.resolvedVaultPath, this.resolvedHeading, linkOpenOpts(e));
      } else if (this.unresolvedMdTarget) {
        e.preventDefault();
        e.stopPropagation();
        this.ctx.onCreateNote(this.unresolvedMdTarget);
      } else if (isSafeExternalHref(this.href)) {
        e.preventDefault();
        e.stopPropagation();
        window.open(this.href, '_blank', 'noopener,noreferrer');
      } else {
        e.preventDefault();
        focusPosInView(view, this.editPos);
      }
    });

    return a;
  }

  override ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click' || event.type === 'pointerdown';
  }
}

class TaskMetaWidget extends WidgetType {
  constructor(
    readonly field: TaskMetaField,
    readonly value: string,
    readonly editPos: number,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof TaskMetaWidget &&
      other.field === this.field &&
      other.value === this.value &&
      other.editPos === this.editPos
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const pill = formatTaskMetaPill(this.field, this.value);
    const span = document.createElement('span');
    span.className = `note-task-pill note-task-pill--${pill.classModifier} cm-note-task-pill`;
    span.setAttribute('data-task-field', this.field);
    span.setAttribute('data-task-value', this.value);
    span.textContent = pill.label;
    span.title = `${pill.title} (Click to edit)`;
    span.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      focusPosInView(view, this.editPos);
    });
    return span;
  }

  override ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click' || event.type === 'pointerdown';
  }
}

class TagWidget extends WidgetType {
  constructor(
    readonly tag: string,
    readonly editPos: number,
    readonly ctx: LivePreviewContext,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return other instanceof TagWidget && other.tag === this.tag && other.editPos === this.editPos;
  }

  override toDOM(view: EditorView): HTMLElement {
    const span = document.createElement('span');
    span.className = 'note-tag cm-note-tag-pill';
    span.setAttribute('data-note-tag', this.tag);
    span.textContent = `#${this.tag}`;
    span.title = `Filter vault by #${this.tag} (Alt+Click to edit)`;
    span.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.altKey) {
        focusPosInView(view, this.editPos);
      } else {
        this.ctx.onSelectTag(this.tag);
      }
    });
    return span;
  }

  override ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click' || event.type === 'pointerdown';
  }
}

class MathBlockWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly bodyFrom: number,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof MathBlockWidget &&
      other.tex === this.tex &&
      other.bodyFrom === this.bodyFrom
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const el = document.createElement('div');
    el.className = 'md-math-block cm-note-math-block';
    el.setAttribute('data-cm-block', 'math');
    el.title = 'Click to edit LaTeX math';
    // KaTeX runs with `trust: false` and `throwOnError: false`.
    el.innerHTML = renderKatexFragment(this.tex, true);
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      focusPosInView(view, this.bodyFrom);
    });
    return wrapBlockWidget(el);
  }

  override ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click' || event.type === 'pointerdown';
  }
}

class InlineMathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly displayMode: boolean,
    readonly editPos: number,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof InlineMathWidget &&
      other.tex === this.tex &&
      other.displayMode === this.displayMode &&
      other.editPos === this.editPos
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const span = document.createElement('span');
    span.className = this.displayMode
      ? 'md-math-inline md-math-inline-display cm-note-math-inline'
      : 'md-math-inline cm-note-math-inline';
    span.setAttribute('data-cm-inline', 'math');
    span.title = 'Click to edit LaTeX math';
    // KaTeX runs with `trust: false` and `throwOnError: false`.
    span.innerHTML = renderKatexFragment(this.tex, this.displayMode);
    span.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      focusPosInView(view, this.editPos);
    });
    return span;
  }

  override ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click' || event.type === 'pointerdown';
  }
}

// ---- Embed widget factory ---------------------------------------------------

class CanvasEmbedWidget extends WidgetType {
  constructor(
    readonly targetPath: string,
    readonly title: string,
    readonly width: number | null,
    readonly rawContent: string | undefined,
    readonly editPos: number,
    readonly isBlock: boolean,
    readonly ctx: LivePreviewContext,
  ) {
    super();
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof CanvasEmbedWidget &&
      other.targetPath === this.targetPath &&
      other.title === this.title &&
      other.width === this.width &&
      other.rawContent === this.rawContent &&
      other.editPos === this.editPos &&
      other.isBlock === this.isBlock
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const card = document.createElement(this.isBlock ? 'div' : 'span');
    card.className = this.isBlock
      ? 'cm-note-embed cm-note-embed-canvas'
      : 'cm-note-embed cm-note-embed-canvas cm-note-embed-inline';
    card.setAttribute('data-embed-path', this.targetPath);

    const head = document.createElement('div');
    head.className = 'cm-note-embed-head';

    const link = document.createElement('a');
    link.href = '#';
    link.className = 'note-wikilink';
    link.setAttribute('data-note-path', this.targetPath);
    link.textContent = this.title;
    link.title = `Open canvas ${this.targetPath} (Alt+Click to edit link)`;
    link.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    link.addEventListener('mousedown', (e) => {
      if (!isLinkActivationButton(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.altKey) {
        focusPosInView(view, this.editPos);
      } else {
        this.ctx.onNavigateNote(this.targetPath, null, linkOpenOpts(e));
      }
    });
    head.appendChild(link);
    card.appendChild(head);

    const body = document.createElement('div');
    body.className = 'cm-note-embed-canvas-body';

    if (this.rawContent === undefined) {
      const muted = document.createElement('div');
      muted.className = 'note-embed-muted';
      muted.textContent = 'Loading canvas preview…';
      body.appendChild(muted);
    } else {
      const parsed = parseCanvasDocument(this.rawContent);
      if (!parsed.ok) {
        const muted = document.createElement('div');
        muted.className = 'note-embed-muted';
        muted.textContent = `Could not preview canvas (${parsed.error}). Click to open.`;
        body.appendChild(muted);
      } else {
        const dataUrl = renderCanvasStaticSvgDataUrl(parsed.document);
        if (!dataUrl) {
          const muted = document.createElement('div');
          muted.className = 'note-embed-muted';
          muted.textContent = 'Empty canvas. Click to open.';
          body.appendChild(muted);
        } else {
          const img = document.createElement('img');
          img.className = 'note-embed-canvas-img';
          img.src = dataUrl;
          img.alt = this.title;
          img.loading = 'lazy';
          if (this.width !== null) img.width = this.width;
          body.appendChild(img);
        }
      }
    }

    body.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    body.addEventListener('mousedown', (e) => {
      if (!isLinkActivationButton(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.altKey) {
        focusPosInView(view, this.editPos);
      } else {
        this.ctx.onNavigateNote(this.targetPath, null, linkOpenOpts(e));
      }
    });

    card.appendChild(body);
    return this.isBlock ? wrapBlockWidget(card) : card;
  }

  override ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' || event.type === 'click' || event.type === 'pointerdown';
  }
}

function buildObsidianEmbedWidget(
  inner: string,
  editPos: number,
  isBlock: boolean,
  ctx: LivePreviewContext,
): WidgetType {
  const parsed = parseWikilinkInner(inner);
  const resolved = resolveWikilinkTarget(inner, ctx.entries, ctx.sourcePath, ctx.aliasesByPath);

  if (!resolved.resolved) {
    return new WikilinkWidget(resolved, parsed, inner, editPos, true, ctx);
  }
  if (resolved.isImage) {
    const url = ctx.resolveDownloadUrl(resolved.path, true);
    const width = parseEmbedWidth(parsed.alias);
    const alt = width !== null ? baseNameOf(resolved.path) : (parsed.alias ?? baseNameOf(resolved.path));
    return new ImageEmbedWidget(url, alt, width, editPos, isBlock);
  }
  const embeddedRaw = ctx.embeddedNotes.get(resolved.path);
  if (
    resolved.path !== ctx.sourcePath &&
    (isExcalidrawPath(resolved.path) ||
      (embeddedRaw !== undefined && hasExcalidrawFrontmatter(embeddedRaw)))
  ) {
    const width = parseEmbedWidth(parsed.alias);
    const title =
      width !== null
        ? stripExcalidrawExtension(baseNameOf(resolved.path))
        : (parsed.alias ?? stripExcalidrawExtension(baseNameOf(resolved.path)));
    return new ExcalidrawEmbedWidget(
      resolved.path,
      title,
      width,
      embeddedRaw,
      editPos,
      isBlock,
      ctx,
    );
  }
  if (resolved.path !== ctx.sourcePath && isCanvasPath(resolved.path)) {
    const width = parseEmbedWidth(parsed.alias);
    const title =
      width !== null
        ? stripCanvasExtension(baseNameOf(resolved.path))
        : (parsed.alias ?? stripCanvasExtension(baseNameOf(resolved.path)));
    return new CanvasEmbedWidget(
      resolved.path,
      title,
      width,
      embeddedRaw,
      editPos,
      isBlock,
      ctx,
    );
  }
  if (resolved.isMarkdown && resolved.path !== ctx.sourcePath) {
    const title = parsed.alias ?? stripMarkdownExtension(baseNameOf(resolved.path));
    return new NoteEmbedWidget(
      resolved.path,
      title,
      resolved.heading,
      ctx.embeddedNotes.get(resolved.path),
      editPos,
      ctx,
    );
  }
  const url = ctx.resolveDownloadUrl(resolved.path, true);
  const label = parsed.alias ?? baseNameOf(resolved.path);
  return new FileEmbedWidget(url, label, editPos);
}

function resolveMarkdownImageUrl(
  href: string,
  ctx: LivePreviewContext,
): string | null {
  const rel = resolveRelativeVaultHref(href, ctx.entries, ctx.sourcePath);
  if (rel) {
    return ctx.resolveDownloadUrl(rel.path, true);
  }
  const trimmed = href.trim();
  if (/^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp);base64,/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

// ---- Block-level StateField (Frontmatter, Code Blocks, Tables, Standalone Embeds)

const STANDALONE_OBSIDIAN_EMBED_RE = /^[ \t]*!\[\[([^[\]\n]+)\]\][ \t]*$/;
const STANDALONE_MD_IMAGE_RE = /^[ \t]*!\[([^\]\n]*)\]\(([^)\n]+)\)[ \t]*$/;
const FRONTMATTER_OPEN_RE = /^\uFEFF?---[ \t]*$/;
const FENCE_CANDIDATE_RE = /^[ \t]{0,3}(?:`{3,}|~{3,})/;
const MATH_BLOCK_CANDIDATE_RE = /^[ \t]{0,3}(?:\$\$|\\\[|\\\])/;

export type StandaloneEmbedSpan =
  | {
      kind: 'obsidian';
      line: number;
      from: number;
      to: number;
      inner: string;
      /** Offset of the first character inside `![[` for click-to-edit placement. */
      editPos: number;
    }
  | {
      kind: 'markdown-image';
      line: number;
      from: number;
      to: number;
      alt: string;
      href: string;
    };

export interface BlockStructureCache {
  frontmatter: FrontmatterSpan | null;
  codeBlocks: readonly FencedCodeBlockSpan[];
  mathBlocks: readonly MathBlockSpan[];
  tables: readonly GfmTableSpan[];
  standaloneEmbeds: readonly StandaloneEmbedSpan[];
}

export interface BlockLayoutAnalysis {
  decorations: DecorationSet;
  /** 1-based line numbers covered by block structures so inline plugin skips them. */
  excludedLines: ReadonlySet<number>;
  /** Document-only cached block spans reused across cursor moves and local edits. */
  cache: BlockStructureCache;
  /** Bit-key encoding which cached blocks currently intersect the active selection. */
  activeKey: string;
  /** Whether a `livePreviewContextField` value was present when built. */
  hasContext: boolean;
}

const EMPTY_BLOCK_CACHE: BlockStructureCache = {
  frontmatter: null,
  codeBlocks: [],
  mathBlocks: [],
  tables: [],
  standaloneEmbeds: [],
};

const EMPTY_EXCLUDED_LINES: ReadonlySet<number> = new Set();

function isLineInExcludedRanges(ln: number, ranges: readonly [number, number][]): boolean {
  for (const [a, b] of ranges) {
    if (ln >= a && ln <= b) return true;
  }
  return false;
}

function scanStandaloneEmbedsInRange(
  doc: Text,
  startLine: number,
  endLine: number,
  excludedRanges: readonly [number, number][],
): StandaloneEmbedSpan[] {
  const embeds: StandaloneEmbedSpan[] = [];
  const clampedStart = Math.max(1, startLine);
  const clampedEnd = Math.min(doc.lines, endLine);
  for (let ln = clampedStart; ln <= clampedEnd; ln++) {
    if (isLineInExcludedRanges(ln, excludedRanges)) continue;
    const line = doc.line(ln);
    const obsMatch = STANDALONE_OBSIDIAN_EMBED_RE.exec(line.text);
    if (obsMatch?.[1]) {
      embeds.push({
        kind: 'obsidian',
        line: ln,
        from: line.from,
        to: line.to,
        inner: obsMatch[1],
        editPos: line.from + line.text.indexOf('![[') + 3,
      });
      continue;
    }
    const mdImgMatch = STANDALONE_MD_IMAGE_RE.exec(line.text);
    if (mdImgMatch) {
      embeds.push({
        kind: 'markdown-image',
        line: ln,
        from: line.from,
        to: line.to,
        alt: mdImgMatch[1] ?? '',
        href: mdImgMatch[2] ?? '',
      });
    }
  }
  return embeds;
}

/**
 * Full-document scan for block-level markdown structures (frontmatter, fenced
 * code blocks, GFM tables, and standalone block embeds). Used on initial state
 * creation and whenever an edit alters frontmatter or fence boundaries.
 */
export function scanBlockStructure(doc: Text): BlockStructureCache {
  const fm = findFrontmatterSpan(doc);
  const startLn = fm ? fm.endLine + 1 : 1;
  const codeBlocks = findFencedCodeBlocks(doc, startLn);
  const excludedRanges: Array<[number, number]> = [];
  if (fm) excludedRanges.push([fm.startLine, fm.endLine]);
  for (const b of codeBlocks) excludedRanges.push([b.startLine, b.endLine]);
  const mathBlocks = findMathBlocks(doc, excludedRanges);
  for (const m of mathBlocks) excludedRanges.push([m.startLine, m.endLine]);
  const tables = findGfmTables(doc, excludedRanges);
  for (const t of tables) excludedRanges.push([t.startLine, t.endLine]);
  const standaloneEmbeds = scanStandaloneEmbedsInRange(doc, startLn, doc.lines, excludedRanges);
  return {
    frontmatter: fm,
    codeBlocks,
    mathBlocks,
    tables,
    standaloneEmbeds,
  };
}

function shiftMathBlock(
  m: MathBlockSpan,
  lineDelta: number,
  posDelta: number,
): MathBlockSpan {
  if (lineDelta === 0 && posDelta === 0) return m;
  return {
    from: m.from + posDelta,
    to: m.to + posDelta,
    startLine: m.startLine + lineDelta,
    endLine: m.endLine + lineDelta,
    tex: m.tex,
    bodyFrom: m.bodyFrom + posDelta,
  };
}

function shiftCodeBlock(
  b: FencedCodeBlockSpan,
  lineDelta: number,
  posDelta: number,
): FencedCodeBlockSpan {
  if (lineDelta === 0 && posDelta === 0) return b;
  return {
    from: b.from + posDelta,
    to: b.to + posDelta,
    startLine: b.startLine + lineDelta,
    endLine: b.endLine + lineDelta,
    lang: b.lang,
    code: b.code,
    bodyFrom: b.bodyFrom + posDelta,
  };
}

function shiftTable(t: GfmTableSpan, lineDelta: number, posDelta: number): GfmTableSpan {
  if (lineDelta === 0 && posDelta === 0) return t;
  return {
    from: t.from + posDelta,
    to: t.to + posDelta,
    startLine: t.startLine + lineDelta,
    endLine: t.endLine + lineDelta,
    rawText: t.rawText,
    lineStarts: t.lineStarts.map((p) => p + posDelta),
  };
}

function shiftStandaloneEmbed(
  e: StandaloneEmbedSpan,
  lineDelta: number,
  posDelta: number,
): StandaloneEmbedSpan {
  if (lineDelta === 0 && posDelta === 0) return e;
  if (e.kind === 'obsidian') {
    return {
      kind: 'obsidian',
      line: e.line + lineDelta,
      from: e.from + posDelta,
      to: e.to + posDelta,
      inner: e.inner,
      editPos: e.editPos + posDelta,
    };
  }
  return {
    kind: 'markdown-image',
    line: e.line + lineDelta,
    from: e.from + posDelta,
    to: e.to + posDelta,
    alt: e.alt,
    href: e.href,
  };
}

/**
 * Incrementally updates `prevCache` across a CodeMirror `Transaction` without
 * rescanning untouched regions of the document. Falls back to `scanBlockStructure`
 * only when frontmatter or fence delimiters (` ``` ` / ` ~~~ `) may have changed.
 */
export function updateBlockStructureCache(
  prevCache: BlockStructureCache,
  tr: Transaction,
): BlockStructureCache {
  if (!tr.docChanged) return prevCache;

  const oldDoc = tr.startState.doc;
  const newDoc = tr.state.doc;

  let minFromA = Infinity;
  let maxToA = -1;
  let minFromB = Infinity;
  let maxToB = -1;
  tr.changes.iterChanges((fromA, toA, fromB, toB) => {
    if (fromA < minFromA) minFromA = fromA;
    if (toA > maxToA) maxToA = toA;
    if (fromB < minFromB) minFromB = fromB;
    if (toB > maxToB) maxToB = toB;
  });
  if (maxToA === -1) return prevCache;

  const minLineA = oldDoc.lineAt(minFromA).number;
  const maxLineA = oldDoc.lineAt(maxToA).number;
  const minLineB = newDoc.lineAt(minFromB).number;
  const maxLineB = newDoc.lineAt(maxToB).number;
  const lineDelta = newDoc.lines - oldDoc.lines;
  const posDelta = newDoc.length - oldDoc.length;

  // 1. Frontmatter check: any edit touching an existing frontmatter block,
  //    line 1, or a document with an unclosed opening `---` rescans fully.
  if (prevCache.frontmatter !== null) {
    if (minLineA <= prevCache.frontmatter.endLine) {
      return scanBlockStructure(newDoc);
    }
  } else if (
    minLineA === 1 ||
    (newDoc.lines >= 1 && FRONTMATTER_OPEN_RE.test(newDoc.line(1).text))
  ) {
    return scanBlockStructure(newDoc);
  }

  // 2. Fence / display-math delimiter check: any touched line matching ```, ~~~,
  //    $$, \[, or \] before or after the edit can create, close, or merge blocks.
  for (let ln = minLineA; ln <= maxLineA; ln++) {
    const lineText = oldDoc.line(ln).text;
    if (FENCE_CANDIDATE_RE.test(lineText) || MATH_BLOCK_CANDIDATE_RE.test(lineText)) {
      return scanBlockStructure(newDoc);
    }
  }
  for (let ln = minLineB; ln <= maxLineB; ln++) {
    const lineText = newDoc.line(ln).text;
    if (FENCE_CANDIDATE_RE.test(lineText) || MATH_BLOCK_CANDIDATE_RE.test(lineText)) {
      return scanBlockStructure(newDoc);
    }
  }

  // 3. Check if the edit falls inside an existing fenced code block.
  for (let i = 0; i < prevCache.codeBlocks.length; i++) {
    const b = prevCache.codeBlocks[i]!;
    if (b.startLine < minLineA && maxLineA < b.endLine) {
      const newEndLine = b.endLine + lineDelta;
      const bodyStartLine = b.startLine + 1;
      const bodyFrom = newDoc.line(bodyStartLine).from;
      const code =
        newEndLine > bodyStartLine
          ? newDoc.sliceString(bodyFrom, newDoc.line(newEndLine - 1).to)
          : '';
      const updatedBlock: FencedCodeBlockSpan = {
        from: b.from,
        to: b.to + posDelta,
        startLine: b.startLine,
        endLine: newEndLine,
        lang: b.lang,
        code,
        bodyFrom,
      };
      const codeBlocks = prevCache.codeBlocks.map((blk, idx) => {
        if (idx < i) return blk;
        if (idx === i) return updatedBlock;
        return shiftCodeBlock(blk, lineDelta, posDelta);
      });
      const mathBlocks = prevCache.mathBlocks.map((m) =>
        m.startLine > b.endLine ? shiftMathBlock(m, lineDelta, posDelta) : m,
      );
      const tables = prevCache.tables.map((t) =>
        t.startLine > b.endLine ? shiftTable(t, lineDelta, posDelta) : t,
      );
      const standaloneEmbeds = prevCache.standaloneEmbeds.map((e) =>
        e.line > b.endLine ? shiftStandaloneEmbed(e, lineDelta, posDelta) : e,
      );
      return {
        frontmatter: prevCache.frontmatter,
        codeBlocks,
        mathBlocks,
        tables,
        standaloneEmbeds,
      };
    }
    if (b.startLine <= maxLineA && b.endLine >= minLineA) {
      return scanBlockStructure(newDoc);
    }
  }

  // 3b. Any edit touching an existing display math block rescans cleanly.
  for (const m of prevCache.mathBlocks) {
    if (m.startLine <= maxLineA && m.endLine >= minLineA) {
      return scanBlockStructure(newDoc);
    }
  }

  // 4. Edit lies strictly in prose / table / embed lines outside frontmatter,
  //    fenced code blocks, and display math blocks. Shift trailing blocks and
  //    only rescan the local dirty window expanded across contiguous pipe lines.
  let segMinB = prevCache.frontmatter ? prevCache.frontmatter.endLine + 1 : 1;
  let segMaxB = newDoc.lines;
  const codeBlocks: FencedCodeBlockSpan[] = [];
  for (const b of prevCache.codeBlocks) {
    if (b.endLine < minLineA) {
      codeBlocks.push(b);
      if (b.endLine + 1 > segMinB) segMinB = b.endLine + 1;
    } else {
      const shifted = shiftCodeBlock(b, lineDelta, posDelta);
      codeBlocks.push(shifted);
      if (shifted.startLine - 1 < segMaxB) segMaxB = shifted.startLine - 1;
    }
  }
  const mathBlocks: MathBlockSpan[] = [];
  for (const m of prevCache.mathBlocks) {
    if (m.endLine < minLineA) {
      mathBlocks.push(m);
      if (m.endLine + 1 > segMinB) segMinB = m.endLine + 1;
    } else {
      const shifted = shiftMathBlock(m, lineDelta, posDelta);
      mathBlocks.push(shifted);
      if (shifted.startLine - 1 < segMaxB) segMaxB = shifted.startLine - 1;
    }
  }

  let dirtyStartB = minLineB;
  while (dirtyStartB > segMinB && hasTablePipe(newDoc.line(dirtyStartB - 1).text)) {
    dirtyStartB--;
  }
  let dirtyEndB = maxLineB;
  while (dirtyEndB < segMaxB && hasTablePipe(newDoc.line(dirtyEndB + 1).text)) {
    dirtyEndB++;
  }
  const dirtyStartA = dirtyStartB;
  const dirtyEndA = dirtyEndB - lineDelta;

  const dirtyTables = findGfmTablesInRange(newDoc, dirtyStartB, dirtyEndB);
  const dirtyExcluded: Array<[number, number]> = dirtyTables.map((t) => [t.startLine, t.endLine]);
  const dirtyEmbeds = scanStandaloneEmbedsInRange(newDoc, dirtyStartB, dirtyEndB, dirtyExcluded);

  const tables: GfmTableSpan[] = [];
  let insertedDirtyTables = false;
  for (const t of prevCache.tables) {
    if (t.endLine < dirtyStartA) {
      tables.push(t);
    } else if (t.startLine > dirtyEndA) {
      if (!insertedDirtyTables) {
        for (const dt of dirtyTables) tables.push(dt);
        insertedDirtyTables = true;
      }
      tables.push(shiftTable(t, lineDelta, posDelta));
    }
  }
  if (!insertedDirtyTables) {
    for (const dt of dirtyTables) tables.push(dt);
  }

  const standaloneEmbeds: StandaloneEmbedSpan[] = [];
  let insertedDirtyEmbeds = false;
  for (const e of prevCache.standaloneEmbeds) {
    if (e.line < dirtyStartA) {
      standaloneEmbeds.push(e);
    } else if (e.line > dirtyEndA) {
      if (!insertedDirtyEmbeds) {
        for (const de of dirtyEmbeds) standaloneEmbeds.push(de);
        insertedDirtyEmbeds = true;
      }
      standaloneEmbeds.push(shiftStandaloneEmbed(e, lineDelta, posDelta));
    }
  }
  if (!insertedDirtyEmbeds) {
    for (const de of dirtyEmbeds) standaloneEmbeds.push(de);
  }

  return {
    frontmatter: prevCache.frontmatter,
    codeBlocks,
    mathBlocks,
    tables,
    standaloneEmbeds,
  };
}

function computeActiveBlockKey(
  cache: BlockStructureCache,
  activeRanges: readonly [number, number][],
): string {
  const parts: string[] = [];
  if (cache.frontmatter) {
    parts.push(
      isBlockInActiveRanges(cache.frontmatter.startLine, cache.frontmatter.endLine, activeRanges)
        ? '1'
        : '0',
    );
  } else {
    parts.push('-');
  }
  parts.push('|');
  for (const b of cache.codeBlocks) {
    parts.push(isBlockInActiveRanges(b.startLine, b.endLine, activeRanges) ? '1' : '0');
  }
  parts.push('|');
  for (const m of cache.mathBlocks) {
    parts.push(isBlockInActiveRanges(m.startLine, m.endLine, activeRanges) ? '1' : '0');
  }
  parts.push('|');
  for (const t of cache.tables) {
    parts.push(isBlockInActiveRanges(t.startLine, t.endLine, activeRanges) ? '1' : '0');
  }
  parts.push('|');
  for (const e of cache.standaloneEmbeds) {
    parts.push(isLineInActiveRanges(e.line, activeRanges) ? '1' : '0');
  }
  return parts.join('');
}

function buildDecorationsFromCache(
  doc: Text,
  cache: BlockStructureCache,
  activeRanges: readonly [number, number][],
  ctx: LivePreviewContext,
  activeKey: string,
): BlockLayoutAnalysis {
  const excludedLines = new Set<number>();
  const ranges: Range<Decoration>[] = [];

  // 1. YAML Frontmatter
  const fm = cache.frontmatter;
  if (fm) {
    for (let ln = fm.startLine; ln <= fm.endLine; ln++) excludedLines.add(ln);

    if (isBlockInActiveRanges(fm.startLine, fm.endLine, activeRanges)) {
      for (let ln = fm.startLine; ln <= fm.endLine; ln++) {
        const line = doc.line(ln);
        ranges.push(Decoration.line({ class: 'cm-note-frontmatter-source-line' }).range(line.from));
      }
    } else {
      const parsed = parseFrontmatter(doc.sliceString(fm.from, fm.to));
      ranges.push(
        Decoration.replace({
          widget: new FrontmatterPropertiesWidget(parsed.properties, fm.editPos, ctx),
          block: true,
        }).range(fm.from, fm.to),
      );
    }
  }

  // 2. Fenced Code Blocks (light gray note code surface + live syntax highlighting)
  for (const block of cache.codeBlocks) {
    for (let ln = block.startLine; ln <= block.endLine; ln++) excludedLines.add(ln);

    if (isBlockInActiveRanges(block.startLine, block.endLine, activeRanges)) {
      for (let ln = block.startLine; ln <= block.endLine; ln++) {
        const line = doc.line(ln);
        const classes = ['cm-note-code-line'];
        if (ln === block.startLine) classes.push('cm-note-code-line-first', 'cm-note-code-fence-line');
        if (ln === block.endLine) classes.push('cm-note-code-line-last', 'cm-note-code-fence-line');
        ranges.push(Decoration.line({ class: classes.join(' ') }).range(line.from));
      }
      if (block.code.length > 0 && block.endLine > block.startLine + 1) {
        const bodyEnd = doc.line(block.endLine - 1).to;
        for (const tok of tokenizeCode(block.code, block.lang)) {
          if (tok.kind === 'plain') continue;
          let offset = tok.from;
          while (offset < tok.to) {
            const nl = block.code.indexOf('\n', offset);
            const segEnd = nl === -1 || nl > tok.to ? tok.to : nl;
            const from = block.bodyFrom + offset;
            const to = Math.min(bodyEnd, block.bodyFrom + segEnd);
            if (to > from) {
              ranges.push(Decoration.mark({ class: `note-syn-${tok.kind}` }).range(from, to));
            }
            offset = segEnd + 1;
          }
        }
      }
    } else {
      const isMermaid = block.lang.trim().toLowerCase() === 'mermaid';
      ranges.push(
        Decoration.replace({
          widget: isMermaid
            ? new MermaidBlockWidget(block.code, block.bodyFrom)
            : new CodeBlockWidget(
                block.lang,
                block.code,
                block.bodyFrom,
                Boolean(ctx.codeWrap),
                ctx.onToggleCodeWrap,
              ),
          block: true,
        }).range(block.from, block.to),
      );
    }
  }

  // 2b. Display Math Blocks (`$$...$$` and `\[...\]`)
  for (const block of cache.mathBlocks) {
    for (let ln = block.startLine; ln <= block.endLine; ln++) excludedLines.add(ln);

    const widget = new MathBlockWidget(block.tex, block.bodyFrom);
    if (isBlockInActiveRanges(block.startLine, block.endLine, activeRanges)) {
      for (let ln = block.startLine; ln <= block.endLine; ln++) {
        const line = doc.line(ln);
        ranges.push(Decoration.line({ class: 'cm-note-math-source-line' }).range(line.from));
      }
      // Show a live KaTeX preview right below the block while editing.
      ranges.push(Decoration.widget({ widget, block: true, side: 1 }).range(block.to));
    } else {
      ranges.push(Decoration.replace({ widget, block: true }).range(block.from, block.to));
    }
  }

  // 3. GFM Tables
  for (const table of cache.tables) {
    for (let ln = table.startLine; ln <= table.endLine; ln++) excludedLines.add(ln);

    if (isBlockInActiveRanges(table.startLine, table.endLine, activeRanges)) {
      for (let ln = table.startLine; ln <= table.endLine; ln++) {
        const line = doc.line(ln);
        ranges.push(Decoration.line({ class: 'cm-note-table-source-line' }).range(line.from));
      }
    } else {
      ranges.push(
        Decoration.replace({
          widget: new TableWidget(table.rawText, table.lineStarts, ctx),
          block: true,
        }).range(table.from, table.to),
      );
    }
  }

  // 4. Standalone image / note embeds (`![[...]]` or `![alt](href)` on their own line)
  for (const embed of cache.standaloneEmbeds) {
    const active = isLineInActiveRanges(embed.line, activeRanges);
    if (embed.kind === 'obsidian') {
      const widget = buildObsidianEmbedWidget(embed.inner, embed.editPos, true, ctx);
      if (!active) {
        excludedLines.add(embed.line);
        ranges.push(Decoration.replace({ widget, block: true }).range(embed.from, embed.to));
      } else {
        // While editing the embed syntax, still show a live preview right below the line.
        ranges.push(Decoration.widget({ widget, block: true, side: 1 }).range(embed.to));
      }
      continue;
    }

    const relVault = resolveRelativeVaultHref(embed.href, ctx.entries, ctx.sourcePath);
    if (relVault && isExcalidrawPath(relVault.path) && relVault.path !== ctx.sourcePath) {
      const title = embed.alt.trim() || stripExcalidrawExtension(baseNameOf(relVault.path));
      const widget = new ExcalidrawEmbedWidget(
        relVault.path,
        title,
        null,
        ctx.embeddedNotes.get(relVault.path),
        embed.from,
        true,
        ctx,
      );
      if (!active) {
        excludedLines.add(embed.line);
        ranges.push(Decoration.replace({ widget, block: true }).range(embed.from, embed.to));
      } else {
        ranges.push(Decoration.widget({ widget, block: true, side: 1 }).range(embed.to));
      }
      continue;
    }
    if (relVault && isCanvasPath(relVault.path) && relVault.path !== ctx.sourcePath) {
      const title = embed.alt.trim() || stripCanvasExtension(baseNameOf(relVault.path));
      const widget = new CanvasEmbedWidget(
        relVault.path,
        title,
        null,
        ctx.embeddedNotes.get(relVault.path),
        embed.from,
        true,
        ctx,
      );
      if (!active) {
        excludedLines.add(embed.line);
        ranges.push(Decoration.replace({ widget, block: true }).range(embed.from, embed.to));
      } else {
        ranges.push(Decoration.widget({ widget, block: true, side: 1 }).range(embed.to));
      }
      continue;
    }

    const url = resolveMarkdownImageUrl(embed.href, ctx);
    if (url) {
      const widget = new ImageEmbedWidget(url, embed.alt, null, embed.from, true);
      if (!active) {
        excludedLines.add(embed.line);
        ranges.push(Decoration.replace({ widget, block: true }).range(embed.from, embed.to));
      } else {
        ranges.push(Decoration.widget({ widget, block: true, side: 1 }).range(embed.to));
      }
    }
  }

  return {
    decorations: Decoration.set(ranges, true),
    excludedLines,
    cache,
    activeKey,
    hasContext: true,
  };
}

/**
 * Pure block-level decoration builder, exported for unit testing on `EditorState`.
 */
export function buildLivePreviewBlockLayout(state: EditorState): BlockLayoutAnalysis {
  const ctx = state.field(livePreviewContextField, false);
  if (!ctx) {
    return {
      decorations: Decoration.none,
      excludedLines: EMPTY_EXCLUDED_LINES,
      cache: EMPTY_BLOCK_CACHE,
      activeKey: '',
      hasContext: false,
    };
  }
  const cache = scanBlockStructure(state.doc);
  const activeRanges = getActiveLineRanges(state);
  const activeKey = computeActiveBlockKey(cache, activeRanges);
  return buildDecorationsFromCache(state.doc, cache, activeRanges, ctx, activeKey);
}

export const livePreviewBlockField = StateField.define<BlockLayoutAnalysis>({
  create(state) {
    return buildLivePreviewBlockLayout(state);
  },
  update(value, tr) {
    const contextChanged = tr.effects.some((e) => e.is(setLivePreviewContextEffect));
    if (!tr.docChanged && !tr.selection && !contextChanged) {
      return value;
    }
    const ctx = tr.state.field(livePreviewContextField, false);
    if (!ctx) {
      return value.hasContext
        ? {
            decorations: Decoration.none,
            excludedLines: EMPTY_EXCLUDED_LINES,
            cache: EMPTY_BLOCK_CACHE,
            activeKey: '',
            hasContext: false,
          }
        : value;
    }

    const activeRanges = getActiveLineRanges(tr.state);
    if (!tr.docChanged) {
      // Reuse the cached block structure without scanning the document.
      const cache = value.hasContext ? value.cache : scanBlockStructure(tr.state.doc);
      const nextActiveKey = computeActiveBlockKey(cache, activeRanges);
      if (!contextChanged && value.hasContext && nextActiveKey === value.activeKey) {
        // Cursor moved without entering or leaving any block structure.
        return value;
      }
      return buildDecorationsFromCache(tr.state.doc, cache, activeRanges, ctx, nextActiveKey);
    }

    const nextCache = value.hasContext
      ? updateBlockStructureCache(value.cache, tr)
      : scanBlockStructure(tr.state.doc);
    const nextActiveKey = computeActiveBlockKey(nextCache, activeRanges);
    return buildDecorationsFromCache(tr.state.doc, nextCache, activeRanges, ctx, nextActiveKey);
  },
  provide: (field) => EditorView.decorations.from(field, (v) => v.decorations),
});

// ---- Inline & Single-Line Decorations ---------------------------------------

const ATX_HEADING_RE = /^(#{1,6})([ \t]+)(.+)$/;
const HR_LINE_RE = /^[ \t]{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const BLOCKQUOTE_RE = /^([ \t]{0,3}(?:>[ \t]?)+)/;
const TASK_LIST_RE = /^([ \t]*)([-*+]|\d+\.)([ \t]+)\[([ xX])\](?=[ \t]|$)/;
const UNORDERED_BULLET_RE = /^([ \t]*)([-*+])([ \t]+)/;

interface SpanClaim {
  from: number;
  to: number;
}

function overlapsAny(from: number, to: number, spans: readonly SpanClaim[]): boolean {
  for (const s of spans) {
    if (from < s.to && to > s.from) return true;
  }
  return false;
}

/**
 * Pure single-line inline decorator — scans one markdown line into CM6
 * `Range<Decoration>` items without ever mutating bytes or producing overlapping
 * replacement ranges. Exported for unit testing.
 */
export function buildInlineDecorationsForLine(
  line: Line,
  isActive: boolean,
  ctx: LivePreviewContext,
  state?: EditorState,
): Range<Decoration>[] {
  const ranges: Range<Decoration>[] = [];
  const text = line.text;
  if (!text) return ranges;

  const claimedReplace: SpanClaim[] = [];
  const claimReplace = (from: number, to: number, deco: Decoration): boolean => {
    if (from >= to) return false;
    if (overlapsAny(from, to, claimedReplace)) return false;
    claimedReplace.push({ from, to });
    ranges.push(deco.range(from, to));
    return true;
  };

  // 1. Horizontal rule (non-frontmatter thematic break)
  if (HR_LINE_RE.test(text)) {
    if (!isActive) {
      claimReplace(line.from, line.to, Decoration.replace({ widget: new HorizontalRuleWidget() }));
    } else {
      ranges.push(Decoration.mark({ class: 'cm-note-syntax-muted' }).range(line.from, line.to));
    }
    return ranges;
  }

  let scanStartOffset = 0;
  let isTaskLine = false;

  // 2. ATX Heading (`#`..`######`)
  const headingMatch = ATX_HEADING_RE.exec(text);
  if (headingMatch) {
    const level = headingMatch[1]!.length;
    const prefixLen = headingMatch[1]!.length + headingMatch[2]!.length;
    ranges.push(Decoration.line({ class: `cm-note-heading cm-note-h${level}` }).range(line.from));
    if (!isActive) {
      claimReplace(line.from, line.from + prefixLen, Decoration.replace({}));
    } else {
      ranges.push(
        Decoration.mark({ class: 'cm-note-syntax-muted' }).range(line.from, line.from + prefixLen),
      );
    }
    scanStartOffset = prefixLen;
  } else {
    // 3. Blockquote (`> `)
    const bqMatch = BLOCKQUOTE_RE.exec(text);
    if (bqMatch) {
      const prefixLen = bqMatch[1]!.length;
      ranges.push(Decoration.line({ class: 'cm-note-blockquote-line' }).range(line.from));
      if (!isActive) {
        claimReplace(line.from, line.from + prefixLen, Decoration.replace({}));
      } else {
        ranges.push(
          Decoration.mark({ class: 'cm-note-syntax-muted' }).range(line.from, line.from + prefixLen),
        );
      }
      scanStartOffset = prefixLen;
    }

    // 4. Task list checkbox (`- [ ] `, `* [x] `, `1. [ ] `)
    const restAfterBq = text.slice(scanStartOffset);
    const taskMatch = TASK_LIST_RE.exec(restAfterBq);
    if (taskMatch) {
      isTaskLine = true;
      const indentLen = taskMatch[1]!.length;
      const marker = taskMatch[2]!;
      const spaceLen = taskMatch[3]!.length;
      const checkChar = taskMatch[4]!;
      const checked = checkChar === 'x' || checkChar === 'X';
      const isUnordered = marker === '-' || marker === '*' || marker === '+';

      const markerStart = line.from + scanStartOffset + indentLen;
      const bracketStart = markerStart + marker.length + spaceLen;
      const charPos = bracketStart + 1;
      const bracketEnd = bracketStart + 3;

      if (!isActive) {
        const replaceFrom = isUnordered ? markerStart : bracketStart;
        claimReplace(
          replaceFrom,
          bracketEnd,
          Decoration.replace({ widget: new CheckboxWidget(checked, charPos) }),
        );
      } else {
        ranges.push(
          Decoration.mark({ class: 'cm-note-syntax-muted' }).range(markerStart, bracketEnd),
        );
      }

      if (checked && bracketEnd < line.to) {
        const textStart = text[bracketEnd - line.from] === ' ' ? bracketEnd + 1 : bracketEnd;
        if (textStart < line.to) {
          ranges.push(Decoration.mark({ class: 'cm-note-task-done' }).range(textStart, line.to));
        }
      }
      scanStartOffset = bracketEnd - line.from;
    } else {
      // 5. Plain unordered list bullet (`- `, `* `, `+ `)
      const bulletMatch = UNORDERED_BULLET_RE.exec(restAfterBq);
      if (bulletMatch) {
        const markerStart = line.from + scanStartOffset + bulletMatch[1]!.length;
        const markerEnd = markerStart + 1;
        if (!isActive) {
          claimReplace(markerStart, markerEnd, Decoration.replace({ widget: new BulletWidget() }));
        } else {
          ranges.push(
            Decoration.mark({ class: 'cm-note-syntax-muted' }).range(markerStart, markerEnd),
          );
        }
        scanStartOffset = markerEnd - line.from + bulletMatch[3]!.length;
      }
    }
  }

  // ---- Inline token scanning on `text[scanStartOffset..]` -------------------

  // Pass A: Inline code spans (`` `...` ``) — protected spans skipped by later passes.
  const codeSpans: SpanClaim[] = [];
  {
    let i = scanStartOffset;
    while (i < text.length) {
      if (text[i] === '`') {
        let tickLen = 1;
        while (i + tickLen < text.length && text[i + tickLen] === '`') tickLen++;
        const needle = '`'.repeat(tickLen);
        const closeIdx = text.indexOf(needle, i + tickLen);
        if (closeIdx === -1) {
          i += tickLen;
          continue;
        }
        const openFrom = line.from + i;
        const openTo = openFrom + tickLen;
        const closeFrom = line.from + closeIdx;
        const closeTo = closeFrom + tickLen;
        codeSpans.push({ from: openFrom, to: closeTo });

        if (!isActive) {
          claimReplace(openFrom, openTo, Decoration.replace({}));
          claimReplace(closeFrom, closeTo, Decoration.replace({}));
        } else {
          ranges.push(Decoration.mark({ class: 'cm-note-syntax-muted' }).range(openFrom, openTo));
          ranges.push(Decoration.mark({ class: 'cm-note-syntax-muted' }).range(closeFrom, closeTo));
        }
        if (openTo < closeFrom) {
          ranges.push(Decoration.mark({ class: 'cm-note-inline-code' }).range(openTo, closeFrom));
        }
        i = closeIdx + tickLen;
      } else {
        i++;
      }
    }
  }

  // Pass A2: Inline LaTeX math (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`) —
  // protected spans skipped by later passes so `_` / `*` / `#` inside math
  // are never misinterpreted as emphasis or tags.
  const mathSpans: SpanClaim[] = [];
  {
    let pos = scanStartOffset;
    while (pos < text.length) {
      const m = findNextInlineMath(text, pos);
      if (!m) break;
      const from = line.from + m.start;
      const to = line.from + m.end;
      if (overlapsAny(from, to, codeSpans) || overlapsAny(from, to, claimedReplace)) {
        pos = m.start + 1;
        continue;
      }
      mathSpans.push({ from, to });
      if (!isActive) {
        claimReplace(
          from,
          to,
          Decoration.replace({
            widget: new InlineMathWidget(m.tex, m.displayMode, from + m.openLen),
          }),
        );
      } else {
        ranges.push(Decoration.mark({ class: 'cm-note-syntax-muted' }).range(from, from + m.openLen));
        if (from + m.openLen < to - m.closeLen) {
          ranges.push(
            Decoration.mark({ class: 'cm-note-math-active' }).range(
              from + m.openLen,
              to - m.closeLen,
            ),
          );
        }
        ranges.push(Decoration.mark({ class: 'cm-note-syntax-muted' }).range(to - m.closeLen, to));
      }
      pos = m.end;
    }
  }

  const inProtected = (from: number, to: number): boolean =>
    overlapsAny(from, to, codeSpans) ||
    overlapsAny(from, to, mathSpans) ||
    overlapsAny(from, to, claimedReplace);

  // Pass A3: Task metadata fields (`[due:: YYYY-MM-DD]`, `[priority:: high]`, `📅 YYYY-MM-DD`, `⏫`, etc.)
  // on task list lines. Must run before Markdown link & tag passes so `[due:: ...]` is not styled as a link.
  if (isTaskLine) {
    const metaSpans = extractTaskLineMetaSpans(text);
    for (const tok of metaSpans) {
      const from = line.from + tok.start;
      const to = line.from + tok.end;
      if (inProtected(from, to)) continue;
      if (!isActive) {
        claimReplace(
          from,
          to,
          Decoration.replace({ widget: new TaskMetaWidget(tok.field, tok.value, from) }),
        );
      } else {
        ranges.push(Decoration.mark({ class: 'cm-note-task-meta-active' }).range(from, to));
      }
    }
  }

  // Pass B: Inline Obsidian embeds `![[...]]`
  {
    const re = /!\[\[([^[\]\n]+)\]\]/g;
    re.lastIndex = scanStartOffset;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const from = line.from + m.index;
      const to = from + m[0].length;
      if (inProtected(from, to)) continue;
      const inner = m[1]!;
      if (!isActive) {
        const widget = buildObsidianEmbedWidget(inner, from + 3, false, ctx);
        claimReplace(from, to, Decoration.replace({ widget }));
      } else {
        ranges.push(Decoration.mark({ class: 'cm-note-syntax-muted' }).range(from, from + 3));
        ranges.push(Decoration.mark({ class: 'cm-note-wikilink-active' }).range(from + 3, to - 2));
        ranges.push(Decoration.mark({ class: 'cm-note-syntax-muted' }).range(to - 2, to));
      }
    }
  }

  // Pass C: Obsidian wikilinks `[[...]]`
  {
    const re = /\[\[([^[\]\n]+)\]\]/g;
    re.lastIndex = scanStartOffset;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m.index > 0 && text[m.index - 1] === '!') continue;
      const from = line.from + m.index;
      const to = from + m[0].length;
      if (inProtected(from, to)) continue;
      const inner = m[1]!;
      if (!isActive) {
        const parsed = parseWikilinkInner(inner);
        const resolved = resolveWikilinkTarget(inner, ctx.entries, ctx.sourcePath, ctx.aliasesByPath);
        claimReplace(
          from,
          to,
          Decoration.replace({
            widget: new WikilinkWidget(
              resolved,
              parsed,
              inner,
              from + 2,
              false,
              ctx,
              resolveWidgetOverlay(state, from, to),
            ),
          }),
        );
      } else {
        ranges.push(Decoration.mark({ class: 'cm-note-syntax-muted' }).range(from, from + 2));
        ranges.push(Decoration.mark({ class: 'cm-note-wikilink-active' }).range(from + 2, to - 2));
        ranges.push(Decoration.mark({ class: 'cm-note-syntax-muted' }).range(to - 2, to));
      }
    }
  }

  // Pass D: Inline Markdown images `![alt](href)`
  {
    const re = /!\[([^\]\n]*)\]\(([^)\n]+)\)/g;
    re.lastIndex = scanStartOffset;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const from = line.from + m.index;
      const to = from + m[0].length;
      if (inProtected(from, to)) continue;
      const alt = m[1] ?? '';
      const href = m[2] ?? '';
      const relVault = resolveRelativeVaultHref(href, ctx.entries, ctx.sourcePath);
      if (!isActive && relVault && isExcalidrawPath(relVault.path) && relVault.path !== ctx.sourcePath) {
        const title = alt.trim() || stripExcalidrawExtension(baseNameOf(relVault.path));
        claimReplace(
          from,
          to,
          Decoration.replace({
            widget: new ExcalidrawEmbedWidget(
              relVault.path,
              title,
              null,
              ctx.embeddedNotes.get(relVault.path),
              from + 2,
              false,
              ctx,
            ),
          }),
        );
        continue;
      }
      if (!isActive && relVault && isCanvasPath(relVault.path) && relVault.path !== ctx.sourcePath) {
        const title = alt.trim() || stripCanvasExtension(baseNameOf(relVault.path));
        claimReplace(
          from,
          to,
          Decoration.replace({
            widget: new CanvasEmbedWidget(
              relVault.path,
              title,
              null,
              ctx.embeddedNotes.get(relVault.path),
              from + 2,
              false,
              ctx,
            ),
          }),
        );
        continue;
      }
      const url = resolveMarkdownImageUrl(href, ctx);
      if (!isActive && url) {
        claimReplace(
          from,
          to,
          Decoration.replace({ widget: new ImageEmbedWidget(url, alt, null, from + 2, false) }),
        );
      } else if (isActive) {
        ranges.push(Decoration.mark({ class: 'cm-note-syntax-muted' }).range(from, from + 2));
        const closeBracket = from + 2 + alt.length;
        ranges.push(Decoration.mark({ class: 'cm-note-syntax-muted' }).range(closeBracket, to));
      }
    }
  }

  // Pass E: Markdown links `[label](href)`
  {
    const re = /\[([^\]\n]+)\]\(([^)\n]+)\)/g;
    re.lastIndex = scanStartOffset;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m.index > 0 && text[m.index - 1] === '!') continue;
      if (m.index > 0 && text[m.index - 1] === '[') continue;
      const from = line.from + m.index;
      const to = from + m[0].length;
      if (inProtected(from, to)) continue;
      const label = m[1]!;
      const href = m[2]!.trim();

      if (!isActive) {
        const rel = resolveRelativeVaultHref(href, ctx.entries, ctx.sourcePath);
        let unresolvedMdTarget: string | null = null;
        if (!rel && href && !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('//') && !href.startsWith('#')) {
          const clean = href.split('#')[0] ?? href;
          if (/\.md$/i.test(clean)) {
            try {
              unresolvedMdTarget = decodeURIComponent(clean);
            } catch {
              unresolvedMdTarget = clean;
            }
          }
        }
        claimReplace(
          from,
          to,
          Decoration.replace({
            widget: new MarkdownLinkWidget(
              label,
              href,
              rel?.path ?? null,
              rel?.heading ?? null,
              unresolvedMdTarget,
              from + 1,
              ctx,
              resolveWidgetOverlay(state, from, to),
            ),
          }),
        );
      } else {
        const labelEnd = from + 1 + label.length;
        ranges.push(Decoration.mark({ class: 'cm-note-syntax-muted' }).range(from, from + 1));
        ranges.push(Decoration.mark({ class: 'cm-note-wikilink-active' }).range(from + 1, labelEnd));
        ranges.push(Decoration.mark({ class: 'cm-note-syntax-muted' }).range(labelEnd, to));
      }
    }
  }

  // Pass F: Emphasis — Bold+Italic (`***...***`), Bold (`**...**` / `__...__`),
  // Strikethrough (`~~...~~`), Italic (`*...*` / `_..._`).
  // Delimiters are hidden individually so inner wikilinks/inline-code keep working!
  const applyPairedDelim = (re: RegExp, delimLen: number, className: string): void => {
    re.lastIndex = scanStartOffset;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const from = line.from + m.index;
      const to = from + m[0].length;
      const openFrom = from;
      const openTo = from + delimLen;
      const closeFrom = to - delimLen;
      const closeTo = to;
      if (openTo >= closeFrom) continue;
      if (
        overlapsAny(openFrom, openTo, codeSpans) ||
        overlapsAny(closeFrom, closeTo, codeSpans) ||
        overlapsAny(openFrom, openTo, mathSpans) ||
        overlapsAny(closeFrom, closeTo, mathSpans) ||
        overlapsAny(openFrom, openTo, claimedReplace) ||
        overlapsAny(closeFrom, closeTo, claimedReplace)
      ) {
        continue;
      }
      if (!isActive) {
        const okOpen = claimReplace(openFrom, openTo, Decoration.replace({}));
        const okClose = claimReplace(closeFrom, closeTo, Decoration.replace({}));
        if (okOpen && okClose) {
          ranges.push(Decoration.mark({ class: className }).range(openTo, closeFrom));
        }
      } else {
        ranges.push(Decoration.mark({ class: 'cm-note-syntax-muted' }).range(openFrom, openTo));
        ranges.push(Decoration.mark({ class: className }).range(openTo, closeFrom));
        ranges.push(Decoration.mark({ class: 'cm-note-syntax-muted' }).range(closeFrom, closeTo));
      }
    }
  };

  applyPairedDelim(/\*\*\*(?!\s)(.+?)(?<!\s)\*\*\*/g, 3, 'cm-note-strong cm-note-em');
  applyPairedDelim(/\*\*(?!\s|\*)(.+?)(?<!\s|\*)\*\*/g, 2, 'cm-note-strong');
  applyPairedDelim(/(?<![\p{L}\p{N}_])__(?!\s|_)(.+?)(?<!\s|_)__(?![\p{L}\p{N}_])/gu, 2, 'cm-note-strong');
  applyPairedDelim(/~~(?!\s)(.+?)(?<!\s)~~/g, 2, 'cm-note-strike');
  applyPairedDelim(/(?<!\*)\*(?!\s|\*)([^*\n]+?)(?<!\s|\*)\*(?!\*)/g, 1, 'cm-note-em');
  applyPairedDelim(/(?<![\p{L}\p{N}_])_(?!\s|_)([^_\n]+?)(?<!\s|_)_(?![\p{L}\p{N}_])/gu, 1, 'cm-note-em');

  // Pass G: Inline Obsidian `#tags`
  {
    const re = /(^|[ \t])#((?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+)/gu;
    const HAS_NON_DIGIT = /[^\d]/;
    re.lastIndex = scanStartOffset;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const tag = m[2];
      if (!tag || !HAS_NON_DIGIT.test(tag)) continue;
      const hashOffset = m.index + (m[1]?.length ?? 0);
      const from = line.from + hashOffset;
      const to = from + 1 + tag.length;
      if (inProtected(from, to)) continue;
      if (!isActive) {
        claimReplace(from, to, Decoration.replace({ widget: new TagWidget(tag, from + 1, ctx) }));
      } else {
        ranges.push(Decoration.mark({ class: 'cm-note-tag-active' }).range(from, to));
      }
    }
  }

  return ranges;
}

/**
 * Pure range builder for inline decorations across visible ranges of `state`.
 * Exported so unit tests can inspect exact inline decorations on `EditorState`.
 */
export function buildLivePreviewInlineDecorations(
  state: EditorState,
  visibleRanges: readonly { from: number; to: number }[],
): DecorationSet {
  const ctx = state.field(livePreviewContextField, false);
  const blockLayout = state.field(livePreviewBlockField, false);
  if (!ctx) return Decoration.none;

  const excludedLines = blockLayout?.excludedLines ?? new Set<number>();
  const activeRanges = getActiveLineRanges(state);
  const ranges: Range<Decoration>[] = [];
  const visitedLines = new Set<number>();

  for (const vr of visibleRanges) {
    let pos = vr.from;
    while (pos <= vr.to) {
      const line = state.doc.lineAt(pos);
      if (!visitedLines.has(line.number)) {
        visitedLines.add(line.number);
        if (!excludedLines.has(line.number)) {
          const isActive = isLineInActiveRanges(line.number, activeRanges);
          const lineDecos = buildInlineDecorationsForLine(line, isActive, ctx, state);
          for (const d of lineDecos) ranges.push(d);
        }
      }
      if (line.to >= vr.to || line.to >= state.doc.length) break;
      pos = line.to + 1;
    }
  }

  return Decoration.set(ranges, true);
}

function activeRangesEqual(
  a: readonly [number, number][],
  b: readonly [number, number][],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]![0] !== b[i]![0] || a[i]![1] !== b[i]![1]) return false;
  }
  return true;
}

const livePreviewInlinePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    activeRanges: Array<[number, number]>;
    overlayRev: string;

    constructor(view: EditorView) {
      this.activeRanges = getActiveLineRanges(view.state);
      this.overlayRev = computeOverlayRevision(view.state);
      this.decorations = buildLivePreviewInlineDecorations(view.state, view.visibleRanges);
    }

    update(update: ViewUpdate): void {
      const contextChanged = update.transactions.some((tr) =>
        tr.effects.some((e) => e.is(setLivePreviewContextEffect)),
      );
      const nextOverlayRev = computeOverlayRevision(update.state);
      const overlayChanged = nextOverlayRev !== this.overlayRev;
      if (update.docChanged || update.viewportChanged || contextChanged || overlayChanged) {
        this.activeRanges = getActiveLineRanges(update.state);
        this.overlayRev = nextOverlayRev;
        this.decorations = buildLivePreviewInlineDecorations(
          update.state,
          update.view.visibleRanges,
        );
        return;
      }
      if (update.selectionSet) {
        const nextRanges = getActiveLineRanges(update.state);
        if (!activeRangesEqual(this.activeRanges, nextRanges)) {
          this.activeRanges = nextRanges;
          this.decorations = buildLivePreviewInlineDecorations(
            update.state,
            update.view.visibleRanges,
          );
        }
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  },
);

const livePreviewAsyncMeasurePlugin = ViewPlugin.fromClass(
  class {
    private readonly resizeObserver: ResizeObserver | null;
    private readonly observed = new Set<Element>();
    private readonly lastHeights = new WeakMap<Element, number>();
    private remeasureSeq = 0;
    private disposed = false;
    private rafId: number | null = null;

    constructor(private readonly view: EditorView) {
      this.resizeObserver =
        typeof ResizeObserver === 'function'
          ? new ResizeObserver((entries) => {
              if (this.disposed) return;
              let changedWidget: Element | null = null;
              for (const entry of entries) {
                const nextHeight = Math.round(entry.target.getBoundingClientRect().height * 10);
                if (this.lastHeights.get(entry.target) !== nextHeight) {
                  this.lastHeights.set(entry.target, nextHeight);
                  changedWidget = entry.target;
                }
              }
              if (changedWidget) {
                this.scheduleRemeasure(changedWidget);
              }
            })
          : null;

      this.onMediaLoad = this.onMediaLoad.bind(this);
      this.view.contentDOM.addEventListener('load', this.onMediaLoad, true);
      this.view.contentDOM.addEventListener('error', this.onMediaLoad, true);

      if (typeof requestAnimationFrame === 'function') {
        this.rafId = requestAnimationFrame(() => {
          this.rafId = null;
          if (!this.disposed) this.syncObservedWidgets();
        });
      }

      if (typeof document !== 'undefined' && document.fonts?.ready) {
        void document.fonts.ready.then(() => {
          if (!this.disposed) this.scheduleRemeasure();
        });
      }
    }

    private onMediaLoad(event: Event): void {
      if (this.disposed) return;
      const target = event.target as Element | null;
      const widgetEl = target?.closest?.('.cm-note-block-host, .cm-note-embed-inline') ?? null;
      this.scheduleRemeasure(widgetEl);
    }

    private scheduleRemeasure(targetWidget?: Element | null): void {
      if (this.disposed) return;
      // CM6 skips re-measuring line heights when `contentDOM` stays pinned at `min-height: 100%`
      // unless `DOMObserver` sees a DOM mutation inside `contentDOM`. Updating an attribute on a
      // widget host sets `mustMeasureContent = true` without marking text tiles dirty.
      const host =
        targetWidget ??
        this.view.contentDOM.querySelector('.cm-note-block-host, .cm-note-embed-inline') ??
        this.view.contentDOM;
      host.setAttribute('data-cm-remeasure', String(++this.remeasureSeq));
      this.view.requestMeasure();
    }

    syncObservedWidgets(): void {
      if (this.disposed || !this.resizeObserver) return;
      const current = new Set<Element>(
        this.view.contentDOM.querySelectorAll('.cm-note-block-host, .cm-note-embed-inline'),
      );
      for (const el of this.observed) {
        if (!current.has(el)) {
          this.resizeObserver.unobserve(el);
          this.observed.delete(el);
        }
      }
      for (const el of current) {
        if (!this.observed.has(el)) {
          this.resizeObserver.observe(el);
          this.observed.add(el);
        }
      }
    }

    destroy(): void {
      this.disposed = true;
      if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      this.view.contentDOM.removeEventListener('load', this.onMediaLoad, true);
      this.view.contentDOM.removeEventListener('error', this.onMediaLoad, true);
      this.resizeObserver?.disconnect();
      this.observed.clear();
    }
  },
);

const livePreviewAsyncMeasureSyncListener = EditorView.updateListener.of((update) => {
  const contextChanged = update.transactions.some((tr) =>
    tr.effects.some((e) => e.is(setLivePreviewContextEffect)),
  );
  if (update.docChanged || update.viewportChanged || update.selectionSet || contextChanged) {
    update.view.plugin(livePreviewAsyncMeasurePlugin)?.syncObservedWidgets();
  }
});

/**
 * Returns the complete CodeMirror 6 extension bundle for Live Preview mode.
 * Mount inside a `Compartment` alongside `livePreviewContextField` so switching
 * between Live and Source toggles decorations cleanly without unmounting CM6.
 */
export function livePreviewDecorationsExtension(): Extension {
  return [
    livePreviewBlockField,
    livePreviewInlinePlugin,
    livePreviewAsyncMeasurePlugin,
    livePreviewAsyncMeasureSyncListener,
  ];
}
