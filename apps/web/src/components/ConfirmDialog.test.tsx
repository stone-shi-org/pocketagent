import type * as ReactModule from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  return {
    ...actual,
    useEffect: vi.fn(),
  };
});

import { ConfirmDialog } from './ConfirmDialog.js';

describe('ConfirmDialog', () => {
  const originalDocument = globalThis.document;

  afterEach(() => {
    (globalThis as unknown as { document: typeof originalDocument }).document = originalDocument;
  });

  it('renders inline during SSR when document is absent', () => {
    const html = renderToStaticMarkup(
      <ConfirmDialog
        title="Delete worktree"
        body='Delete "epic/pa-300" and its worktree?'
        confirmLabel="Delete"
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(html).toContain('class="dialog-backdrop confirm-dialog-backdrop"');
    expect(html).toContain('role="alertdialog"');
    expect(html).toContain('Delete worktree');
    expect(html).toContain('>Cancel</button>');
    expect(html).toContain('>Delete</button>');
  });

  it('portals into document.body in the browser so ancestor scroll layers cannot clip it', () => {
    // React 18's createPortal validates `nodeType` on the target container (ELEMENT_NODE = 1).
    const fakeBody = { nodeType: 1, tagName: 'BODY' };
    (globalThis as unknown as { document: Record<string, unknown> }).document = {
      body: fakeBody,
    };

    const result = ConfirmDialog({
      title: 'Delete worktree',
      body: 'Delete "epic/pa-300" and its worktree?',
      confirmLabel: 'Delete',
      onConfirm: vi.fn(),
      onCancel: vi.fn(),
    }) as unknown as {
      $$typeof: symbol;
      containerInfo: unknown;
      children: { props: { className: string; onClick: (e: { stopPropagation: () => void }) => void } };
    };

    expect(result.$$typeof).toBe(Symbol.for('react.portal'));
    expect(result.containerInfo).toBe(fakeBody);
    expect(result.children.props.className).toBe('dialog-backdrop confirm-dialog-backdrop');

    // Clicks inside the portaled backdrop stop propagation so parent cards/rows cannot activate.
    const stopPropagation = vi.fn();
    result.children.props.onClick({ stopPropagation });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
  });
});
