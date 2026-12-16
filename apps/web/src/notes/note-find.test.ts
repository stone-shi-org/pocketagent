import { describe, expect, it, vi } from 'vitest';
import {
  applyReadModeFindHighlights,
  clearReadModeFindHighlights,
  FIND_INDEX_ATTR,
  FIND_MARK_ACTIVE_CLASS,
  FIND_MARK_ATTR,
  FIND_MARK_CLASS,
  findNextMatchIndexAfter,
  findTextMatches,
  replaceAllFindMatches,
  replaceFindMatchAt,
  setActiveReadModeFindMatch,
  stepFindMatchIndex,
} from './note-find.js';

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
  remove(...names: string[]): void {
    for (const n of names) this.set.delete(n);
  }
  toString(): string {
    return Array.from(this.set).join(' ');
  }
}

class FakeNode {
  nodeType: number;
  parentNode: FakeElement | null = null;
  ownerDocument: FakeDocument | null = null;
  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }
}

class FakeText extends FakeNode {
  data: string;
  constructor(text: string, doc: FakeDocument) {
    super(3);
    this.data = text;
    this.ownerDocument = doc;
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(v: string) {
    this.data = v;
  }
  splitText(offset: number): FakeText {
    const tail = new FakeText(this.data.slice(offset), this.ownerDocument!);
    this.data = this.data.slice(0, offset);
    if (this.parentNode) {
      const idx = this.parentNode.childNodes.indexOf(this);
      this.parentNode.childNodes.splice(idx + 1, 0, tail);
      tail.parentNode = this.parentNode;
    }
    return tail;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  childNodes: FakeNode[] = [];
  private attrs = new Map<string, string>();
  classList = new FakeClassList();
  rectTop = 0;
  scrollTop = 0;
  scrollTo = vi.fn(({ top }: { top: number }) => {
    this.scrollTop = top;
  });
  scrollIntoView = vi.fn();

  constructor(tag: string, doc: FakeDocument) {
    super(1);
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
  }

  get className(): string {
    return this.classList.toString();
  }
  set className(v: string) {
    this.attrs.set('class', v);
    this.classList.syncFrom(v);
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get textContent(): string {
    return this.childNodes.map((c) => (c instanceof FakeText ? c.data : (c as FakeElement).textContent)).join('');
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === 'class') this.classList.syncFrom(value);
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    if (!ref) {
      this.childNodes.push(child);
      return child;
    }
    const idx = this.childNodes.indexOf(ref);
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  normalize(): void {
    const merged: FakeNode[] = [];
    for (const child of this.childNodes) {
      const prev = merged[merged.length - 1];
      if (child instanceof FakeText && prev instanceof FakeText) {
        prev.data += child.data;
        child.parentNode = null;
      } else {
        merged.push(child);
      }
    }
    this.childNodes = merged;
  }

  getBoundingClientRect(): { top: number; height: number } {
    return { top: this.rectTop, height: 400 };
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeElement): void => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (matchesSimpleSelector(child, selector)) {
            out.push(child);
          }
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  if (selector === `mark[${FIND_MARK_ATTR}="1"]`) {
    return el.tagName === 'MARK' && el.getAttribute(FIND_MARK_ATTR) === '1';
  }
  if (selector === `mark.${FIND_MARK_ACTIVE_CLASS}`) {
    return el.tagName === 'MARK' && el.classList.contains(FIND_MARK_ACTIVE_CLASS);
  }
  const idxMatch = /^mark\[data-pa-note-find="1"\]\[data-pa-find-index="(\d+)"\]$/.exec(selector);
  if (idxMatch) {
    return (
      el.tagName === 'MARK' &&
      el.getAttribute(FIND_MARK_ATTR) === '1' &&
      el.getAttribute(FIND_INDEX_ATTR) === idxMatch[1]
    );
  }
  return false;
}

class FakeDocument {
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

describe('findTextMatches & stepFindMatchIndex', () => {
  it('finds non-overlapping case-insensitive matches', () => {
    expect(findTextMatches('Alpha beta ALPHA alpha', 'alpha')).toEqual([
      { from: 0, to: 5 },
      { from: 11, to: 16 },
      { from: 17, to: 22 },
    ]);
    expect(findTextMatches('aaaa', 'aa')).toEqual([
      { from: 0, to: 2 },
      { from: 2, to: 4 },
    ]);
  });

  it('ignores empty or whitespace-only queries and enforces maxMatches', () => {
    expect(findTextMatches('hello world', '')).toEqual([]);
    expect(findTextMatches('hello world', '   ')).toEqual([]);
    expect(findTextMatches('a a a a a', 'a', 3)).toHaveLength(3);
  });

  it('steps forward and backward with wrap-around', () => {
    expect(stepFindMatchIndex(0, 0, 1)).toBe(-1);
    expect(stepFindMatchIndex(-1, 3, 1)).toBe(0);
    expect(stepFindMatchIndex(-1, 3, -1)).toBe(2);
    expect(stepFindMatchIndex(0, 3, 1)).toBe(1);
    expect(stepFindMatchIndex(2, 3, 1)).toBe(0);
    expect(stepFindMatchIndex(0, 3, -1)).toBe(2);
    expect(stepFindMatchIndex(1, 3, -1)).toBe(0);
  });

  it('finds the next match after a replacement offset with wrap-around', () => {
    const matches = [
      { from: 0, to: 3 },
      { from: 10, to: 13 },
      { from: 20, to: 23 },
    ];
    expect(findNextMatchIndexAfter([], 0)).toBe(-1);
    expect(findNextMatchIndexAfter(matches, 0)).toBe(0);
    expect(findNextMatchIndexAfter(matches, 6)).toBe(1);
    expect(findNextMatchIndexAfter(matches, 10)).toBe(1);
    expect(findNextMatchIndexAfter(matches, 25)).toBe(0);
  });

  it('replaces a single match, advances past self-containing replacements, and treats $ literally', () => {
    const first = replaceFindMatchAt('Foo bar foo baz FOO', 'foo', 0, 'qux');
    expect(first).toEqual({
      text: 'qux bar foo baz FOO',
      replaced: true,
      replacedEnd: 3,
      nextMatchCount: 2,
      nextActiveIndex: 0,
    });

    // Self-containing replacement ("foo" -> "foobar") advances to the next match instead of looping on index 0
    const selfContaining = replaceFindMatchAt('foo bar foo', 'foo', 0, 'foobar');
    expect(selfContaining).toEqual({
      text: 'foobar bar foo',
      replaced: true,
      replacedEnd: 6,
      nextMatchCount: 2,
      nextActiveIndex: 1,
    });

    // Wrapping around when replacing the last match
    const wrapped = replaceFindMatchAt('foo bar foo', 'foo', 1, 'baz');
    expect(wrapped).toEqual({
      text: 'foo bar baz',
      replaced: true,
      replacedEnd: 11,
      nextMatchCount: 1,
      nextActiveIndex: 0,
    });

    // Special `$` sequences are inserted literally
    const literalDollar = replaceFindMatchAt('price is X', 'x', 0, '$100 $&');
    expect(literalDollar.text).toBe('price is $100 $&');
    expect(literalDollar.nextMatchCount).toBe(0);
    expect(literalDollar.nextActiveIndex).toBe(-1);

    // No-op when query is missing or empty
    expect(replaceFindMatchAt('hello', '   ', 0, 'x').replaced).toBe(false);
    expect(replaceFindMatchAt('hello', 'zzz', 0, 'x').replaced).toBe(false);
  });

  it('replaces all matches in a single pass with literal replacement strings', () => {
    expect(replaceAllFindMatches('Foo bar FOO baz foo', 'foo', 'qux')).toEqual({
      text: 'qux bar qux baz qux',
      replacedCount: 3,
    });
    expect(replaceAllFindMatches('a b a', 'a', '$&+$1')).toEqual({
      text: '$&+$1 b $&+$1',
      replacedCount: 2,
    });
    expect(replaceAllFindMatches('foo bar foo', 'foo', '')).toEqual({
      text: ' bar ',
      replacedCount: 2,
    });
    expect(replaceAllFindMatches('hello', 'missing', 'x')).toEqual({
      text: 'hello',
      replacedCount: 0,
    });
  });
});

describe('Read mode DOM find highlighting', () => {
  it('wraps matches across inline elements, activates and scrolls, and unwraps cleanly', () => {
    const doc = new FakeDocument();
    const scroller = doc.createElement('div');
    scroller.rectTop = 100;
    scroller.scrollTop = 50;

    const article = doc.createElement('article');
    const p1 = doc.createElement('p');
    p1.appendChild(doc.createTextNode('Hello '));
    const strong = doc.createElement('strong');
    strong.appendChild(doc.createTextNode('world'));
    p1.appendChild(strong);
    p1.appendChild(doc.createTextNode(' again.'));

    const p2 = doc.createElement('p');
    p2.appendChild(doc.createTextNode('Another Hello World line.'));
    article.appendChild(p1);
    article.appendChild(p2);

    const count = applyReadModeFindHighlights(article as unknown as HTMLElement, 'hello world');
    expect(count).toBe(2);

    const marks = article.querySelectorAll(`mark[${FIND_MARK_ATTR}="1"]`);
    // Match 0 spans two text nodes ("Hello " and "world"); match 1 is one text node ("Hello World").
    expect(marks).toHaveLength(3);
    expect(marks.map((m) => m.textContent)).toEqual(['Hello ', 'world', 'Hello World']);
    expect(marks.map((m) => m.getAttribute(FIND_INDEX_ATTR))).toEqual(['0', '0', '1']);
    expect(marks[0]!.classList.contains(FIND_MARK_CLASS)).toBe(true);

    // Activate match 1 and verify scroll math relative to scroller container.
    marks[2]!.rectTop = 600;
    const activated = setActiveReadModeFindMatch(article as unknown as HTMLElement, 1, {
      scrollContainer: scroller as unknown as HTMLElement,
    });
    expect(activated).toBe(true);
    expect(marks[2]!.classList.contains(FIND_MARK_ACTIVE_CLASS)).toBe(true);
    expect(marks[0]!.classList.contains(FIND_MARK_ACTIVE_CLASS)).toBe(false);
    // 50 + (600 - 100) - 400 * 0.35 = 410
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 410 });

    // Switch active back to match 0 (both split parts become active).
    setActiveReadModeFindMatch(article as unknown as HTMLElement, 0, { scroll: false });
    expect(marks[0]!.classList.contains(FIND_MARK_ACTIVE_CLASS)).toBe(true);
    expect(marks[1]!.classList.contains(FIND_MARK_ACTIVE_CLASS)).toBe(true);
    expect(marks[2]!.classList.contains(FIND_MARK_ACTIVE_CLASS)).toBe(false);

    // Clear restores original text and removes all marks.
    clearReadModeFindHighlights(article as unknown as HTMLElement);
    expect(article.querySelectorAll(`mark[${FIND_MARK_ATTR}="1"]`)).toHaveLength(0);
    expect(p1.textContent).toBe('Hello world again.');
    expect(p2.textContent).toBe('Another Hello World line.');
    expect(p2.childNodes).toHaveLength(1);
  });

  it('skips code block chrome elements when highlighting', () => {
    const doc = new FakeDocument();
    const article = doc.createElement('article');
    const copyBtn = doc.createElement('button');
    copyBtn.className = 'code-copy-btn';
    copyBtn.appendChild(doc.createTextNode('Copy'));
    const p = doc.createElement('p');
    p.appendChild(doc.createTextNode('Copy this text.'));
    article.appendChild(copyBtn);
    article.appendChild(p);

    const count = applyReadModeFindHighlights(article as unknown as HTMLElement, 'copy');
    expect(count).toBe(1);
    expect(copyBtn.querySelectorAll(`mark[${FIND_MARK_ATTR}="1"]`)).toHaveLength(0);
    expect(p.querySelectorAll(`mark[${FIND_MARK_ATTR}="1"]`)).toHaveLength(1);
  });
});
