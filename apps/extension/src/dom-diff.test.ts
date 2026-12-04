import { describe, expect, it } from 'vitest';
import {
  buildRegionSelector,
  captureDomSnapshot,
  describeRegionElement,
  diffSnapshots,
  DomWatchObserver,
  isRedactedElement,
  isVolatileOnlyChange,
  normalizeBlockText,
  resolveRegionElement,
  StableKeyAssigner,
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

  it('limits captureDomSnapshot and DomWatchObserver strictly to a picked region subtree (PA-217)', () => {
    interface FakeEl {
      nodeType: number;
      tagName: string;
      attrs: Record<string, string>;
      children: FakeEl[];
      childNodes: Array<FakeEl | { nodeType: number; nodeValue: string }>;
      isConnected: boolean;
      classList: { contains: (c: string) => boolean };
      getAttribute: (name: string) => string | null;
      hasAttribute: (name: string) => boolean;
      contains: (other: unknown) => boolean;
      querySelector: () => null;
      querySelectorAll: () => never[];
    }

    const mkEl = (
      tag: string,
      attrs: Record<string, string> = {},
      textOrChildren: Array<string | FakeEl> = [],
    ): FakeEl => {
      const children: FakeEl[] = [];
      const childNodes: Array<FakeEl | { nodeType: number; nodeValue: string }> = [];
      for (const item of textOrChildren) {
        if (typeof item === 'string') {
          childNodes.push({ nodeType: 3, nodeValue: item });
        } else {
          children.push(item);
          childNodes.push(item);
        }
      }
      const classSet = new Set((attrs['class'] ?? '').split(/\s+/).filter(Boolean));
      const el: FakeEl = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        attrs,
        children,
        childNodes,
        isConnected: true,
        classList: { contains: (c: string) => classSet.has(c) },
        getAttribute: (name: string) => attrs[name] ?? null,
        hasAttribute: (name: string) => name in attrs,
        contains: (other: unknown) =>
          other === el || children.some((c) => c === other || c.contains(other)),
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      return el;
    };

    const outsideP = mkEl('p', { 'data-message-id': 'out-1' }, ['Sidebar navigation noise']);
    const insideP1 = mkEl('p', { 'data-message-id': 'in-1' }, ['Initial prompt inside region']);
    const pickerOverlay = mkEl('div', { 'data-pa-region-picker': 'true' }, ['PocketAgent overlay']);
    const feedSection = mkEl('section', { id: 'feed', class: 'chat-log primary' }, [insideP1]);
    const body = mkEl('body', {}, [outsideP, feedSection, pickerOverlay]);
    const fakeDoc = {
      body,
      documentElement: body,
      activeElement: null,
      location: { href: 'https://example.test/room' },
      title: 'Room',
    } as unknown as Document;

    // Region descriptor is structural only (tag + #id, never page text)
    expect(describeRegionElement(feedSection as unknown as Element)).toBe('section#feed');
    expect(describeRegionElement(mkEl('div', { class: 'chat-list main extra' }, ['Secret text']) as unknown as Element)).toBe(
      'div.chat-list.main',
    );

    // Full document snapshot includes both outside and inside, but NEVER the picker overlay
    const assigner = new StableKeyAssigner();
    const fullSnap = captureDomSnapshot(fakeDoc, assigner, 1000);
    expect(fullSnap.blocks.map((b) => b.key)).toEqual(['data-message-id:out-1', 'data-message-id:in-1']);

    // Region-scoped snapshot includes ONLY blocks inside #feed and tags diagnostics.regionLabel
    const regionSnap = captureDomSnapshot(fakeDoc, assigner, 1001, {
      rootElement: feedSection as unknown as Element,
    });
    expect(regionSnap.blocks.map((b) => b.key)).toEqual(['data-message-id:in-1']);
    expect(regionSnap.diagnostics.regionLabel).toBe('section#feed');

    // DomWatchObserver.setRootElement ignores mutations outside the picked region and captures inside
    const emitted: Array<{ baseline?: boolean; added: Array<{ key: string; text: string }>; regionLabel?: string }> = [];
    const obs = new DomWatchObserver(fakeDoc, {
      tabId: 5,
      emitBaselineFlag: true,
      onDelta: (delta) => {
        emitted.push({
          baseline: delta.baseline,
          added: delta.added.map((b) => ({ key: b.key, text: b.text })),
          regionLabel: delta.diagnostics?.regionLabel,
        });
      },
    });
    obs.start();
    obs.setRootElement(feedSection as unknown as Element);
    expect(emitted.at(-1)?.baseline).toBe(true);
    expect(emitted.at(-1)?.regionLabel).toBe('section#feed');

    // Mutate outside #feed -> flush emits NO delta
    const countBeforeOutside = emitted.length;
    const outsideP2 = mkEl('p', { 'data-message-id': 'out-2' }, ['Outside mutation ignored?']);
    body.children.push(outsideP2);
    body.childNodes.push(outsideP2);
    obs.flush();
    expect(emitted.length).toBe(countBeforeOutside);

    // Mutate inside #feed -> flush emits delta scoped to #feed
    const insideP2 = mkEl('p', { 'data-message-id': 'in-2' }, ['How does Paxos achieve consensus?']);
    feedSection.children.push(insideP2);
    feedSection.childNodes.push(insideP2);
    obs.flush();
    expect(emitted.length).toBe(countBeforeOutside + 1);
    expect(emitted.at(-1)?.added).toEqual([
      { key: 'data-message-id:in-2', text: 'How does Paxos achieve consensus?' },
    ]);
    expect(emitted.at(-1)?.regionLabel).toBe('section#feed');

    // Clearing region returns to full document and re-baselines cleanly
    obs.setRootElement(null);
    expect(obs.getRootElement()).toBeNull();
    expect(obs.getRegionLabel()).toBeNull();
    expect(emitted.at(-1)?.baseline).toBe(true);
    expect(emitted.at(-1)?.regionLabel).toBeUndefined();
  });

  it('suppresses subframe DomWatchObserver while a tab region is active and re-baselines cleanly when restored (PA-217)', () => {
    interface FakeEl {
      nodeType: number;
      tagName: string;
      attrs: Record<string, string>;
      children: FakeEl[];
      childNodes: Array<FakeEl | { nodeType: number; nodeValue: string }>;
      isConnected: boolean;
      classList: { contains: (c: string) => boolean };
      getAttribute: (name: string) => string | null;
      hasAttribute: (name: string) => boolean;
      contains: (other: unknown) => boolean;
      querySelector: () => null;
      querySelectorAll: () => never[];
    }

    const mkEl = (
      tag: string,
      attrs: Record<string, string> = {},
      textOrChildren: Array<string | FakeEl> = [],
    ): FakeEl => {
      const children: FakeEl[] = [];
      const childNodes: Array<FakeEl | { nodeType: number; nodeValue: string }> = [];
      for (const item of textOrChildren) {
        if (typeof item === 'string') {
          childNodes.push({ nodeType: 3, nodeValue: item });
        } else {
          children.push(item);
          childNodes.push(item);
        }
      }
      const classSet = new Set((attrs['class'] ?? '').split(/\s+/).filter(Boolean));
      const el: FakeEl = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        attrs,
        children,
        childNodes,
        isConnected: true,
        classList: { contains: (c: string) => classSet.has(c) },
        getAttribute: (name: string) => attrs[name] ?? null,
        hasAttribute: (name: string) => name in attrs,
        contains: (other: unknown) =>
          other === el || children.some((c) => c === other || c.contains(other)),
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      return el;
    };

    const p0 = mkEl('p', { 'data-message-id': 'if-0' }, ['Initial iframe text']);
    const body = mkEl('body', {}, [p0]);
    const fakeSubframeDoc = {
      body,
      documentElement: body,
      activeElement: null,
      location: { href: 'https://example.test/frame' },
      title: 'Subframe',
    } as unknown as Document;

    const emitted: Array<{ baseline?: boolean; added: Array<{ key: string; text: string }> }> = [];
    const subObs = new DomWatchObserver(fakeSubframeDoc, {
      tabId: 5,
      frameKeyPrefix: 'frame:example.test:',
      emitBaselineFlag: true,
      onDelta: (delta) => {
        emitted.push({
          baseline: delta.baseline,
          added: delta.added.map((b) => ({ key: b.key, text: b.text })),
        });
      },
    });

    subObs.start();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.baseline).toBe(true);

    // Suppress subframe observer while a region is active in the top frame.
    subObs.setSuppressed(true);
    expect(subObs.isSuppressed()).toBe(true);

    // Mutate inside the subframe while suppressed -> flush() and rebaseline() emit NOTHING.
    const secretWhileSuppressed = mkEl('p', { 'data-message-id': 'if-secret' }, ['PRIVATE_IFRAME_TEXT_MUST_NOT_LEAVE?']);
    body.children.push(secretWhileSuppressed);
    body.childNodes.push(secretWhileSuppressed);
    expect(subObs.flush()).toBeNull();
    expect(subObs.rebaseline()).toBeNull();
    expect(emitted).toHaveLength(1);

    // Restore subframe observer when region is cleared -> emits a fresh baseline (added: [])
    // so text accumulated during suppression does not fire as a delta.
    subObs.setSuppressed(false);
    expect(subObs.isSuppressed()).toBe(false);
    expect(emitted).toHaveLength(2);
    expect(emitted[1]?.baseline).toBe(true);
    expect(emitted[1]?.added).toEqual([]);

    // Subsequent mutations after clearing the region resume emitting deltas normally.
    const afterRestore = mkEl('p', { 'data-message-id': 'if-after' }, ['New iframe question after region cleared?']);
    body.children.push(afterRestore);
    body.childNodes.push(afterRestore);
    subObs.flush();
    expect(emitted).toHaveLength(3);
    expect(emitted[2]?.added).toEqual([
      {
        key: 'frame:example.test:data-message-id:if-after',
        text: 'New iframe question after region cleared?',
      },
    ]);

    // An observer started already suppressed emits zero deltas until unsuppressed.
    const suppressedAtStartEmitted: unknown[] = [];
    const preSuppressed = new DomWatchObserver(fakeSubframeDoc, {
      suppressed: true,
      emitBaselineFlag: true,
      onDelta: (d) => suppressedAtStartEmitted.push(d),
    });
    preSuppressed.start();
    preSuppressed.flush();
    expect(suppressedAtStartEmitted).toHaveLength(0);
  });

  it('builds structural-only region selectors and safely re-resolves only unique connected elements (PA-217)', () => {
    interface NodeStub {
      tagName: string;
      attrs: Record<string, string>;
      children: NodeStub[];
      parentElement: NodeStub | null;
      isConnected: boolean;
      getAttribute(name: string): string | null;
      closest(sel: string): NodeStub | null;
    }

    const mkNode = (
      tag: string,
      attrs: Record<string, string> = {},
      children: NodeStub[] = [],
      isConnected = true,
    ): NodeStub => {
      const node: NodeStub = {
        tagName: tag.toUpperCase(),
        attrs,
        children,
        parentElement: null,
        isConnected,
        getAttribute: (name: string) => attrs[name] ?? null,
        closest: (sel: string) => {
          if (sel === '[data-pa-region-picker="true"]') {
            let cur: NodeStub | null = node;
            while (cur) {
              if (cur.attrs['data-pa-region-picker'] === 'true') return cur;
              cur = cur.parentElement;
            }
          }
          return null;
        },
      };
      for (const c of children) c.parentElement = node;
      return node;
    };

    const feed = mkNode('section', { id: 'feed' });
    const testIdPanel = mkNode('div', { 'data-testid': 'chat-panel' });
    const plain1 = mkNode('div', {});
    const plain2 = mkNode('div', {});
    const main = mkNode('main', {}, [feed, testIdPanel, plain1, plain2]);
    const overlay = mkNode('div', { 'data-pa-region-picker': 'true', id: 'picker-ui' });
    const body = mkNode('body', {}, [main, overlay]);

    const selectorMap = new Map<string, NodeStub[]>([
      ['section#feed', [feed]],
      ['div[data-testid="chat-panel"]', [testIdPanel]],
      ['body > main:nth-of-type(1) > div:nth-of-type(3)', [plain2]],
      ['div.ambiguous', [plain1, plain2]],
      ['div#picker-ui', [overlay]],
      ['body', [body]],
    ]);

    const doc = {
      body,
      documentElement: body,
      querySelectorAll: (sel: string) => selectorMap.get(sel) ?? [],
    } as unknown as Document;

    expect(buildRegionSelector(feed as unknown as Element, doc)).toBe('section#feed');
    expect(buildRegionSelector(testIdPanel as unknown as Element, doc)).toBe(
      'div[data-testid="chat-panel"]',
    );
    expect(buildRegionSelector(plain2 as unknown as Element, doc)).toBe(
      'body > main:nth-of-type(1) > div:nth-of-type(3)',
    );
    expect(buildRegionSelector(body as unknown as Element, doc)).toBeNull();

    // Unique connected match resolves; missing, ambiguous, body, overlay, and disconnected return null.
    expect(resolveRegionElement(doc, 'section#feed')).toBe(feed);
    expect(resolveRegionElement(doc, 'div[data-testid="chat-panel"]')).toBe(testIdPanel);
    expect(resolveRegionElement(doc, 'section#does-not-exist')).toBeNull();
    expect(resolveRegionElement(doc, 'div.ambiguous')).toBeNull();
    expect(resolveRegionElement(doc, 'body')).toBeNull();
    expect(resolveRegionElement(doc, 'div#picker-ui')).toBeNull();
    feed.isConnected = false;
    expect(resolveRegionElement(doc, 'section#feed')).toBeNull();
  });
});
