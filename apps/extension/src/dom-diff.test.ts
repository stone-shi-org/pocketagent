import { describe, expect, it } from 'vitest';
import {
  diffSnapshots,
  isRedactedElement,
  isVolatileOnlyChange,
  normalizeBlockText,
  type PageSnapshot,
} from './dom-diff.js';

function snap(blocks: Array<{ key: string; tag?: string; text: string }>): PageSnapshot {
  return {
    url: 'https://example.test/chat',
    title: 'Test',
    capturedAt: 1_700_000_000_000,
    blocks: blocks.map((b) => ({ key: b.key, tag: b.tag ?? 'div', text: b.text })),
    diagnostics: {
      totalBlocks: blocks.length,
      canvasDetected: false,
      virtualizedDetected: false,
      redactedCount: 0,
    },
  };
}

describe('dom-diff pure core (PA-214)', () => {
  it('normalizes whitespace consistently', () => {
    expect(normalizeBlockText('  Hello\n\t  world  ')).toBe('Hello world');
  });

  it('detects added, updated, and removed blocks by stable key', () => {
    const a = snap([
      { key: 'm1', text: 'First message' },
      { key: 'm2', text: 'Second message' },
    ]);
    const b = snap([
      { key: 'm1', text: 'First message' },
      { key: 'm2', text: 'Second message (edited)' },
      { key: 'm3', text: 'Third message' },
    ]);

    const diff = diffSnapshots(a, b);
    expect(diff.added).toEqual([{ key: 'm3', tag: 'div', text: 'Third message' }]);
    expect(diff.updated).toEqual([{ key: 'm2', tag: 'div', text: 'Second message (edited)' }]);
    expect(diff.removedKeys).toEqual([]);
    expect(diff.deltaBytes).toBeGreaterThan(0);

    const c = snap([{ key: 'm3', text: 'Third message' }]);
    const diff2 = diffSnapshots(b, c);
    expect(diff2.removedKeys).toEqual(['m1', 'm2']);
  });

  it('distinguishes volatile clock/relative-time noise from substantive text edits', () => {
    expect(isVolatileOnlyChange('Alice · 2m ago: Hello', 'Alice · 3m ago: Hello')).toBe(true);
    expect(isVolatileOnlyChange('Meeting 10:04:01', 'Meeting 10:04:02')).toBe(true);
    expect(isVolatileOnlyChange('Alice · 2m ago: Hello', 'Alice · 3m ago: Can you explain CAP theorem?')).toBe(false);

    const a = snap([{ key: 'm1', text: 'Alice · 2m ago: Can you explain Raft?' }]);
    const b = snap([{ key: 'm1', text: 'Alice · 3m ago: Can you explain Raft?' }]);

    const raw = diffSnapshots(a, b, { suppressVolatileClockUpdates: false });
    expect(raw.updated).toHaveLength(1);
    expect(raw.suppressedNoiseCount).toBe(0);

    const filtered = diffSnapshots(a, b, { suppressVolatileClockUpdates: true });
    expect(filtered.updated).toHaveLength(0);
    expect(filtered.suppressedNoiseCount).toBe(1);
  });

  it('redacts password, hidden, autocomplete=cc-*, sensitive attributes, and actively-typed fields (PA-215)', () => {
    const fakeEl = (
      tagName: string,
      attrs: Record<string, string> = {},
      children: Element[] = [],
    ): Element => {
      const el = {
        tagName: tagName.toUpperCase(),
        getAttribute: (name: string) => attrs[name] ?? null,
        hasAttribute: (name: string) => name in attrs,
        contains: (other: Node | null) => other === (el as unknown as Node) || children.includes(other as Element),
      } as unknown as Element;
      return el;
    };

    expect(isRedactedElement(fakeEl('input', { type: 'password' }), null)).toBe(true);
    expect(isRedactedElement(fakeEl('input', { type: 'hidden' }), null)).toBe(true);
    expect(isRedactedElement(fakeEl('input', { type: 'text', autocomplete: 'cc-number' }), null)).toBe(true);
    expect(isRedactedElement(fakeEl('input', { type: 'text', autocomplete: 'cc-csc' }), null)).toBe(true);
    expect(isRedactedElement(fakeEl('input', { type: 'text', autocomplete: 'cc-exp' }), null)).toBe(true);
    expect(isRedactedElement(fakeEl('input', { type: 'text', autocomplete: 'current-password' }), null)).toBe(true);
    expect(isRedactedElement(fakeEl('div', { 'data-pa-redact': 'true' }), null)).toBe(true);
    expect(isRedactedElement(fakeEl('div', { 'data-sensitive': '1' }), null)).toBe(true);

    // Actively-typed <input>, <textarea>, and [contenteditable] (including nested child)
    const activeInput = fakeEl('input', { type: 'text' });
    const otherInput = fakeEl('input', { type: 'text' });
    expect(isRedactedElement(activeInput, activeInput)).toBe(true);
    expect(isRedactedElement(otherInput, activeInput)).toBe(false);

    const activeTextarea = fakeEl('textarea');
    expect(isRedactedElement(activeTextarea, activeTextarea)).toBe(true);

    const innerParagraph = fakeEl('p');
    const activeContentEditable = fakeEl('div', { contenteditable: 'true' }, [innerParagraph]);
    expect(isRedactedElement(activeContentEditable, activeContentEditable)).toBe(true);
    expect(isRedactedElement(innerParagraph, activeContentEditable)).toBe(true);

    // Regular non-sensitive block is not redacted
    const normalBlock = fakeEl('p');
    expect(isRedactedElement(normalBlock, activeInput)).toBe(false);
  });
});
