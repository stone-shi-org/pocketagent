import { describe, expect, it } from 'vitest';
import type { NoteAnnotation } from '@pocketagent/protocol';
import {
  applyAnnotationsToDom,
  buildPlainTextIndex,
  extractRangeAnchor,
  extractSelectionAnchor,
  INLINE_HOST_CLASS,
  MARK_ATTR,
  resolveBlockElementByFingerprint,
  unwrapAnnotations,
} from './annotations-dom.js';
import { buildBlockFingerprint } from './ink-engine.js';

/**
 * PA-282 (ported from IQB `learning-annotations-dom.test.ts`):
 * Lightweight DOM stubs so DOM plain-text indexing, skip-list rules,
 * selection extraction, splitText/normalize, mark wrapping, inline portal
 * hosts, and outside-edit re-anchoring run directly in Vitest's Node env.
 */

class FakeClassList {
  private set = new Set<string>();
  constructor(initial = '') {
    this.syncFrom(initial);
  }
  syncFrom(cls: string): void {
    this.set = new Set(cls.split(/\s+/).filter(Boolean));
  }
  contains(cls: string): boolean {
    return this.set.has(cls);
  }
  add(...names: string[]): void {
    for (const n of names) this.set.add(n);
  }
}

class FakeNode {
  nodeType: number;
  parentNode: FakeElement | null = null;
  ownerDocument: FakeDocument | null = null;
  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? (this.parentNode.childNodes[idx + 1] ?? null)
      : null;
  }
}

class FakeText extends FakeNode {
  textContent: string;
  constructor(text: string, doc: FakeDocument | null = null) {
    super(3);
    this.textContent = text;
    this.ownerDocument = doc;
  }
  get length(): number {
    return this.textContent.length;
  }
  splitText(offset: number): FakeText {
    const rightText = this.textContent.slice(offset);
    this.textContent = this.textContent.slice(0, offset);
    const rightNode = new FakeText(rightText, this.ownerDocument);
    if (this.parentNode) {
      this.parentNode.insertBefore(rightNode, this.nextSibling);
    }
    return rightNode;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  attrs: Record<string, string>;
  classList: FakeClassList;
  childNodes: FakeNode[] = [];

  constructor(
    tag: string,
    attrs: Record<string, string> = {},
    children: FakeNode[] = [],
    doc: FakeDocument | null = null,
  ) {
    super(1);
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.classList = new FakeClassList(this.attrs.class || '');
    this.ownerDocument = doc;
    for (const c of children) {
      this.appendChild(c);
    }
  }

  get id(): string {
    return this.attrs.id || '';
  }

  get className(): string {
    return this.attrs.class || '';
  }

  set className(val: string) {
    this.attrs.class = val;
    this.classList.syncFrom(val);
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c.nodeType === 1);
  }

  get nextElementSibling(): FakeElement | null {
    let cur = this.nextSibling;
    while (cur) {
      if (cur.nodeType === 1) return cur as FakeElement;
      cur = cur.nextSibling;
    }
    return null;
  }

  get textContent(): string {
    return this.childNodes
      .map((c) => (c.nodeType === 3 ? (c as FakeText).textContent : (c as FakeElement).textContent))
      .join('');
  }

  hasAttribute(name: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.attrs, name);
  }

  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? (this.attrs[name] ?? null) : null;
  }

  setAttribute(name: string, val: string): void {
    this.attrs[name] = String(val);
    if (name === 'class') this.classList.syncFrom(String(val));
  }

  appendChild<T extends FakeNode>(node: T): T {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    node.ownerDocument = this.ownerDocument;
    this.childNodes.push(node);
    return node;
  }

  insertBefore<T extends FakeNode>(newNode: T, refNode: FakeNode | null): T {
    if (!refNode) return this.appendChild(newNode);
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    const idx = this.childNodes.indexOf(refNode);
    if (idx === -1) return this.appendChild(newNode);
    newNode.parentNode = this;
    newNode.ownerDocument = this.ownerDocument;
    this.childNodes.splice(idx, 0, newNode);
    return newNode;
  }

  replaceChild<T extends FakeNode>(newNode: FakeNode, oldNode: T): T {
    const idx = this.childNodes.indexOf(oldNode);
    if (idx === -1) throw new Error('oldNode not found');
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    oldNode.parentNode = null;
    newNode.parentNode = this;
    newNode.ownerDocument = this.ownerDocument;
    this.childNodes.splice(idx, 1, newNode);
    return oldNode;
  }

  removeChild<T extends FakeNode>(oldNode: T): T {
    const idx = this.childNodes.indexOf(oldNode);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      oldNode.parentNode = null;
    }
    return oldNode;
  }

  normalize(): void {
    let i = 0;
    while (i < this.childNodes.length) {
      const cur = this.childNodes[i]!;
      if (cur.nodeType === 3) {
        const curText = cur as FakeText;
        if (curText.textContent.length === 0) {
          this.removeChild(curText);
          continue;
        }
        while (i + 1 < this.childNodes.length && this.childNodes[i + 1]!.nodeType === 3) {
          const next = this.childNodes[i + 1] as FakeText;
          curText.textContent += next.textContent;
          this.removeChild(next);
        }
      } else if (cur.nodeType === 1) {
        (cur as FakeElement).normalize();
      }
      i++;
    }
  }

  contains(target: FakeNode | null): boolean {
    let cur: FakeNode | null = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const parts = selector
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const matchesPart = (node: FakeElement, part: string): boolean => {
      if (part.includes('.')) {
        const [tag, cls] = part.split('.');
        return (!tag || node.tagName === tag.toUpperCase()) && Boolean(cls && node.classList.contains(cls));
      }
      if (part.includes('[id]')) {
        const tag = part.replace('[id]', '');
        return (!tag || node.tagName === tag.toUpperCase()) && Boolean(node.id);
      }
      return node.tagName === part.toUpperCase();
    };
    const out: FakeElement[] = [];
    const walk = (n: FakeElement): void => {
      for (const c of n.children) {
        if (parts.some((p) => matchesPart(c, p))) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  compareDocumentPosition(other: FakeNode): number {
    // Walk up to common root and compare pre-order indices (2 = preceding, 4 = following).
    let root: FakeNode | null = this.parentNode;
    while (root?.parentNode) root = root.parentNode;
    const top: FakeNode = root ?? this;
    const order: FakeNode[] = [];
    const walk = (n: FakeNode): void => {
      order.push(n);
      if (n.nodeType === 1) {
        for (const c of (n as FakeElement).childNodes) walk(c);
      }
    };
    walk(top);
    const a = order.indexOf(this);
    const b = order.indexOf(other);
    if (a === -1 || b === -1 || a === b) return 0;
    return b > a ? 4 : 2;
  }
}

class FakeDocument {
  createElement(tag: string): HTMLElement {
    return new FakeElement(tag, {}, [], this) as unknown as HTMLElement;
  }
  createTextNode(text: string): Text {
    return new FakeText(text, this) as unknown as Text;
  }
}

const doc = new FakeDocument();
function el(
  tag: string,
  attrsOrChildren: Record<string, string> | Array<FakeNode | string> = {},
  maybeChildren?: Array<FakeNode | string>,
): FakeElement {
  const attrs = Array.isArray(attrsOrChildren) ? {} : attrsOrChildren;
  const raw = Array.isArray(attrsOrChildren) ? attrsOrChildren : maybeChildren || [];
  const children = raw.map((c) => (typeof c === 'string' ? new FakeText(c, doc) : c));
  return new FakeElement(tag, attrs, children, doc);
}

function findMarks(root: FakeElement): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (node: FakeElement): void => {
    for (const c of node.children) {
      if (c.tagName === 'MARK' && c.getAttribute(MARK_ATTR) === '1') {
        out.push(c);
      }
      walk(c);
    }
  };
  walk(root);
  return out;
}

function findInlineHosts(root: FakeElement): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (node: FakeElement): void => {
    for (const c of node.children) {
      if (c.classList.contains(INLINE_HOST_CLASS)) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

const ULID_1 = '01J00000000000000000000001';
const ULID_2 = '01J00000000000000000000002';

function makeAnn(overrides: Partial<NoteAnnotation> = {}): NoteAnnotation {
  return {
    id: ULID_1,
    kind: 'highlight',
    anchorType: 'text',
    color: 'yellow',
    calloutStyle: null,
    displayMode: 'popover',
    matchAll: false,
    title: null,
    body: '',
    quote: {
      exact: '',
      prefix: '',
      suffix: '',
    },
    startOffset: 0,
    endOffset: 0,
    headingAnchor: null,
    targetRef: null,
    source: 'user',
    createdAt: '2026-12-11T10:00:00.000Z',
    updatedAt: '2026-12-11T10:00:00.000Z',
    ...overrides,
  };
}

describe('notes annotations DOM engine', () => {
  it('buildPlainTextIndex skips KaTeX MathML, Mermaid, Excalidraw, nested embeds, Properties card, code-copy chrome, and annotation UI while treating marks transparently', () => {
    const body = el('article', { class: 'notes-reader' }, [
      el('div', { class: 'notes-properties-card' }, [
        el('span', ['Properties']),
        el('dd', ['tags: architecture']),
      ]),
      el('h2', { id: 'arch' }, ['Architecture']),
      el('p', [
        'Use ',
        el('span', { class: 'katex' }, [
          el('span', { class: 'katex-mathml' }, ['O(log n)hidden']),
          el('span', { class: 'katex-html' }, ['O(log n)']),
        ]),
        ' lookup with ',
        el('mark', { [MARK_ATTR]: '1' }, ['consistent']),
        ' hashing.',
      ]),
      el('div', { class: 'dg-mermaid-host' }, ['graph TD; A-->B;']),
      el('pre', { 'data-mermaid-hydrated': '1' }, [el('code', { class: 'language-mermaid' }, ['graph TD\nA-->B'])]),
      el('pre', [el('code', { class: 'language-mermaid' }, ['sequenceDiagram\nA->>B: hi'])]),
      el('figure', { class: 'note-embed note-embed-excalidraw', 'data-embed-path': 'Diagram.excalidraw.md' }, [
        el('figcaption', ['Diagram']),
      ]),
      el('div', { class: 'note-embed note-embed-note', 'data-embed-path': 'Other.md' }, [
        el('div', { class: 'note-embed-head' }, ['Other']),
        el('div', { class: 'note-embed-body' }, [el('p', ['Embedded child note prose'])]),
      ]),
      el('div', { class: 'code-block-container' }, [
        el('div', { class: 'code-block-header' }, [
          el('span', { class: 'code-block-lang' }, ['ts']),
          el('div', { class: 'code-block-actions' }, [
            el('button', { class: 'code-wrap-btn' }, ['Wrap']),
            el('button', { class: 'code-copy-btn' }, ['Copy']),
          ]),
        ]),
        el('pre', [el('code', { class: 'language-ts' }, ['const x = 1;'])]),
      ]),
      el('div', { 'data-annotation-ui': 'true', 'data-tts-skip': 'true' }, ['Inline card UI text']),
      el('script', ['console.log("ignore");']),
    ]);

    const index = buildPlainTextIndex(body as unknown as HTMLElement);
    expect(index.fullText).toBe('ArchitectureUse O(log n) lookup with consistent hashing.const x = 1;');
    expect(index.headings).toHaveLength(1);
    expect(index.headings[0]!.id).toBe('arch');
    expect(index.headings[0]!.text).toBe('Architecture');
  });

  it('extractSelectionAnchor produces identical canonical offsets before and after overlapping <mark> wraps', () => {
    const pText = new FakeText('Distributed consensus guarantees safety under partitions.', doc);
    const body = el('article', [
      el('h2', { id: 'consensus' }, ['Consensus']),
      el('p', [pText]),
    ]);
    const bodyEl = body as unknown as HTMLElement;

    const quote = 'guarantees safety';
    const localStart = pText.textContent.indexOf(quote);
    const localEnd = localStart + quote.length;

    const anchorBefore = extractSelectionAnchor(
      bodyEl,
      {
        startContainer: pText as unknown as Node,
        startOffset: localStart,
        endContainer: pText as unknown as Node,
        endOffset: localEnd,
      },
      { vaultId: 'v1', notePath: 'Consensus.md' },
    );

    expect(anchorBefore).not.toBeNull();
    expect(anchorBefore!.quoteExact).toBe(quote);
    expect(anchorBefore!.headingAnchor).toBe('consensus');
    expect(anchorBefore!.headingLabel).toBe('Consensus');

    const firstAnnQuote = 'consensus guarantees';
    const firstAnchor = extractRangeAnchor(
      bodyEl,
      'Consensus'.length + pText.textContent.indexOf(firstAnnQuote),
      'Consensus'.length + pText.textContent.indexOf(firstAnnQuote) + firstAnnQuote.length,
    )!;

    applyAnnotationsToDom(bodyEl, [
      makeAnn({
        id: ULID_1,
        quote: {
          exact: firstAnchor.quoteExact,
          prefix: firstAnchor.quotePrefix,
          suffix: firstAnchor.quoteSuffix,
        },
        startOffset: firstAnchor.startOffset,
        endOffset: firstAnchor.endOffset,
      }),
    ]);

    // Select 'guarantees safety' across the <mark> boundary
    const marks = findMarks(body);
    expect(marks).toHaveLength(1);
    const insideMarkText = marks[0]!.firstChild as FakeText;
    const afterMarkText = marks[0]!.nextSibling as FakeText;

    const anchorAfter = extractSelectionAnchor(
      bodyEl,
      {
        startContainer: insideMarkText as unknown as Node,
        startOffset: insideMarkText.textContent.indexOf('guarantees'),
        endContainer: afterMarkText as unknown as Node,
        endOffset: ' safety'.length,
      },
      { vaultId: 'v1', notePath: 'Consensus.md' },
    );

    expect(anchorAfter).toEqual(anchorBefore);
  });

  it('ignores selections inside [data-annotation-ui="true"] or embedded note blocks', () => {
    const uiText = new FakeText('Personal note text', doc);
    const embedText = new FakeText('Embedded note body', doc);
    const body = el('article', [
      el('p', ['Primary note text.']),
      el('div', { 'data-annotation-ui': 'true' }, [uiText]),
      el('div', { class: 'note-embed note-embed-note' }, [embedText]),
    ]);

    expect(
      extractSelectionAnchor(body as unknown as HTMLElement, {
        startContainer: uiText as unknown as Node,
        startOffset: 0,
        endContainer: uiText as unknown as Node,
        endOffset: 8,
      }),
    ).toBeNull();

    expect(
      extractSelectionAnchor(body as unknown as HTMLElement, {
        startContainer: embedText as unknown as Node,
        startOffset: 0,
        endContainer: embedText as unknown as Node,
        endOffset: 8,
      }),
    ).toBeNull();
  });

  it('wraps overlapping spans without breaking <a>/<code>/<pre> tags and unwraps cleanly with normalize()', () => {
    const codeEl = el('code', ['quorum_read()']);
    const linkEl = el('a', { href: '#', class: 'note-wikilink', 'data-note-path': 'Paxos.md' }, ['Paxos']);
    const pEl = el('p', ['Use ', codeEl, ' for ', linkEl, ' reads.']);
    const body = el('article', [pEl]);
    const bodyEl = body as unknown as HTMLElement;

    const index = buildPlainTextIndex(bodyEl);
    const full = index.fullText; // 'Use quorum_read() for Paxos reads.'

    const s1 = full.indexOf('quorum_read()');
    const e1 = full.indexOf(' reads.');
    const s2 = full.indexOf('for Paxos');
    const e2 = s2 + 'for Paxos'.length;

    const result = applyAnnotationsToDom(bodyEl, [
      makeAnn({
        id: ULID_1,
        kind: 'highlight',
        color: 'yellow',
        quote: { exact: full.slice(s1, e1), prefix: '', suffix: '' },
        startOffset: s1,
        endOffset: e1,
      }),
      makeAnn({
        id: ULID_2,
        kind: 'callout',
        color: 'blue',
        calloutStyle: 'note',
        displayMode: 'inline',
        body: 'Paxos explanation',
        quote: { exact: full.slice(s2, e2), prefix: '', suffix: '' },
        startOffset: s2,
        endOffset: e2,
      }),
    ]);

    expect(result.resolved).toHaveLength(2);
    expect(result.marksCount).toBeGreaterThanOrEqual(3);

    // <code> and <a> must remain intact (not split across marks!)
    expect(pEl.children.filter((c) => c.tagName === 'CODE')).toHaveLength(1);
    expect(pEl.children.filter((c) => c.tagName === 'A')).toHaveLength(1);
    expect(codeEl.textContent).toBe('quorum_read()');
    expect(linkEl.textContent).toBe('Paxos');
    expect(linkEl.getAttribute('data-note-path')).toBe('Paxos.md');

    // Inside <a>, the mark wraps its text node with both annIds [ULID_2, ULID_1] and primaryId=ULID_2 (callout > highlight)
    const linkMarks = findMarks(linkEl);
    expect(linkMarks).toHaveLength(1);
    expect(linkMarks[0]!.getAttribute('data-ann-ids')).toBe(`${ULID_2},${ULID_1}`);
    expect(linkMarks[0]!.getAttribute('data-ann-primary')).toBe(ULID_2);
    expect(linkMarks[0]!.getAttribute('tabindex')).toBe('0');
    expect(linkMarks[0]!.getAttribute('role')).toBe('button');

    // Inline callout host mounted immediately after <p>
    const hosts = findInlineHosts(body);
    expect(hosts).toHaveLength(1);
    expect(pEl.nextElementSibling).toBe(hosts[0]);
    expect(hosts[0]!.getAttribute('data-annotation-ui')).toBe('true');
    expect(hosts[0]!.getAttribute('data-ann-host-for')).toBe(ULID_2);

    // Unwrap restores original clean normalized text nodes and removes hosts
    unwrapAnnotations(bodyEl);
    expect(findMarks(body)).toHaveLength(0);
    expect(findInlineHosts(body)).toHaveLength(0);
    expect(codeEl.childNodes).toHaveLength(1);
    expect(linkEl.childNodes).toHaveLength(1);
    expect(buildPlainTextIndex(bodyEl).fullText).toBe(full);
  });

  it('re-anchors cleanly after an outside edit shifts offsets in the rendered DOM', () => {
    // Original note DOM
    const bodyV1 = el('article', [
      el('h2', { id: 'raft' }, ['Raft']),
      el('p', ['Leader election uses randomized election timeouts to avoid split votes.']),
    ]);
    const bodyV1El = bodyV1 as unknown as HTMLElement;
    const idx1 = buildPlainTextIndex(bodyV1El);
    const quote = 'randomized election timeouts';
    const start1 = idx1.fullText.indexOf(quote);
    const anchor = extractRangeAnchor(bodyV1El, start1, start1 + quote.length)!;

    const ann = makeAnn({
      id: ULID_1,
      kind: 'remark',
      color: 'green',
      body: 'Typically 150-300 ms.',
      quote: {
        exact: anchor.quoteExact,
        prefix: anchor.quotePrefix,
        suffix: anchor.quoteSuffix,
      },
      startOffset: anchor.startOffset,
      endOffset: anchor.endOffset,
      headingAnchor: anchor.headingAnchor,
    });

    // Outside edit prepends a new intro paragraph, shifting all offsets forward!
    const bodyV2 = el('article', [
      el('h2', { id: 'intro' }, ['Overview']),
      el('p', ['Added externally by Obsidian desktop before the Raft section.']),
      el('h2', { id: 'raft' }, ['Raft']),
      el('p', ['Leader election uses randomized election timeouts to avoid split votes.']),
    ]);
    const bodyV2El = bodyV2 as unknown as HTMLElement;

    const res = applyAnnotationsToDom(bodyV2El, [ann]);
    expect(res.orphaned).toHaveLength(0);
    expect(res.resolved).toHaveLength(1);
    expect(res.resolved[0]!.reanchor.status).toBe('context_matched');
    expect(res.resolved[0]!.reanchor.start).toBeGreaterThan(ann.startOffset);

    const marks = findMarks(bodyV2);
    expect(marks).toHaveLength(1);
    expect(marks[0]!.textContent).toBe(quote);
  });

  it('mounts inline callout host after .code-block-container when anchoring inside enhanced <pre>', () => {
    const codeWrapper = el('div', { class: 'code-block-container' }, [
      el('div', { class: 'code-block-header' }, [
        el('span', { class: 'code-block-lang' }, ['ts']),
        el('button', { class: 'code-copy-btn' }, ['Copy']),
      ]),
      el('pre', [el('code', ['const quorum = Math.floor(n / 2) + 1;'])]),
    ]);
    const body = el('article', [codeWrapper]);
    const bodyEl = body as unknown as HTMLElement;
    const idx = buildPlainTextIndex(bodyEl);
    const s = idx.fullText.indexOf('Math.floor(n / 2) + 1');

    const res = applyAnnotationsToDom(bodyEl, [
      makeAnn({
        id: ULID_2,
        kind: 'callout',
        color: 'purple',
        calloutStyle: 'tip',
        displayMode: 'inline',
        body: 'Strict majority quorum.',
        quote: { exact: 'Math.floor(n / 2) + 1', prefix: '', suffix: '' },
        startOffset: s,
        endOffset: s + 'Math.floor(n / 2) + 1'.length,
      }),
    ]);

    expect(res.inlineHosts).toHaveLength(1);
    expect(codeWrapper.nextElementSibling).toBe(res.inlineHosts[0]!.hostEl as unknown as FakeElement);
  });

  it('resolves block fingerprints (including heading-rename fallback) and mounts sketch_card inline hosts', () => {
    const p1 = el('p', ['Overview of consistent hashing.']);
    const p2 = el('p', ['Virtual nodes reduce variance across shards.']);
    const body = el('article', [
      el('h2', { id: 'intro' }, ['Intro']),
      p1,
      el('h2', { id: 'ring-balance' }, ['Ring Balance']),
      p2,
    ]);
    const bodyEl = body as unknown as HTMLElement;

    const exactFp = buildBlockFingerprint('ring-balance', 'p', 'Virtual nodes reduce variance across shards.');
    expect(resolveBlockElementByFingerprint(bodyEl, exactFp)).toBe(p2 as unknown as HTMLElement);

    // Fallback match after heading rename
    const renamedFp = buildBlockFingerprint('old-ring-heading', 'p', 'Virtual nodes reduce variance across shards.');
    expect(resolveBlockElementByFingerprint(bodyEl, renamedFp)).toBe(p2 as unknown as HTMLElement);

    // Block-anchored sketch_card mounts inline portal host immediately after p2
    const idx = buildPlainTextIndex(bodyEl);
    const termStart = idx.fullText.indexOf('consistent hashing');
    const blockSketch = makeAnn({
      id: ULID_1,
      kind: 'ink',
      anchorType: 'block',
      color: 'blue',
      calloutStyle: null,
      displayMode: 'inline',
      title: 'Ring sketch',
      body: '',
      quote: { exact: 'Virtual nodes reduce variance', prefix: '', suffix: '' },
      startOffset: 0,
      endOffset: 0,
      headingAnchor: 'ring-balance',
      targetRef: exactFp,
      inkData: {
        version: 1,
        mode: 'sketch_card',
        refWidth: 640,
        refHeight: 220,
        strokes: [],
      },
    });
    const textSketch = makeAnn({
      id: ULID_2,
      kind: 'ink',
      anchorType: 'text',
      color: 'blue',
      calloutStyle: null,
      displayMode: 'inline',
      title: 'Term sketch',
      body: '',
      quote: { exact: 'consistent hashing', prefix: 'Overview of ', suffix: '.' },
      startOffset: termStart,
      endOffset: termStart + 'consistent hashing'.length,
      headingAnchor: 'intro',
      targetRef: null,
      inkData: {
        version: 1,
        mode: 'sketch_card',
        refWidth: 640,
        refHeight: 220,
        strokes: [],
      },
    });

    const res = applyAnnotationsToDom(bodyEl, [blockSketch, textSketch]);
    expect(res.orphaned).toHaveLength(0);
    expect(res.inlineHosts).toHaveLength(2);
    const blockHost = res.inlineHosts.find((h) => h.annotationId === ULID_1);
    const textHost = res.inlineHosts.find((h) => h.annotationId === ULID_2);
    expect(blockHost).toBeDefined();
    expect(textHost).toBeDefined();
    expect(p2.nextElementSibling).toBe(blockHost!.hostEl as unknown as FakeElement);
    expect(p1.nextElementSibling).toBe(textHost!.hostEl as unknown as FakeElement);
  });

  it('skips text inside bare inline lowercase <svg> elements (SVG namespace case-insensitivity)', () => {
    // In browsers, SVGElement.tagName is lowercase "svg", not uppercase "SVG".
    const svgEl = el('svg', {}, [el('text', {}, ['Hidden SVG Label'])]);
    svgEl.tagName = 'svg';
    const body = el('article', [
      el('p', ['Before diagram.']),
      svgEl,
      el('p', ['After diagram.']),
    ]);
    const idx = buildPlainTextIndex(body as unknown as HTMLElement);
    expect(idx.fullText).toContain('Before diagram.');
    expect(idx.fullText).toContain('After diagram.');
    expect(idx.fullText).not.toContain('Hidden SVG Label');
  });
});
