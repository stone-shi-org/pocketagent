import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { NoteSplitView } from './NoteSplitView.js';

describe('NoteSplitView', () => {
  it('renders editor and preview panes with Option 1 headers, controls, and divider ARIA', () => {
    const html = renderToStaticMarkup(
      <NoteSplitView
        editorMode="source"
        editorSide="left"
        ratio={0.5}
        scrollSync={true}
        onChangeEditorMode={vi.fn()}
        onToggleScrollSync={vi.fn()}
        onSwapSides={vi.fn()}
        onCloseSplit={vi.fn()}
        onChangeRatio={vi.fn()}
        onCommitRatio={vi.fn()}
        editorPane={<div data-testid="mock-editor">Editor body</div>}
        previewPane={<div data-testid="mock-preview">Preview body</div>}
      />,
    );

    expect(html).toContain('data-testid="notes-split-view"');
    expect(html).toContain('data-editor-side="left"');
    expect(html).toContain('data-testid="notes-split-mode-source"');
    expect(html).toContain('data-testid="notes-split-mode-live"');
    expect(html).toContain('class="notes-split-mode-btn active" aria-pressed="true" data-testid="notes-split-mode-source"');
    expect(html).toContain('class="notes-split-mode-btn" aria-pressed="false" data-testid="notes-split-mode-live"');
    expect(html).toContain('data-testid="notes-split-sync-btn"');
    expect(html).toContain('aria-pressed="true" data-testid="notes-split-sync-btn"');
    expect(html).toContain('Read Preview');
    expect(html).toContain('data-testid="notes-split-swap-btn"');
    expect(html).toContain('data-testid="notes-split-close-btn"');
    expect(html).toContain('role="separator"');
    expect(html).toContain('aria-valuenow="50"');
    expect(html).toContain('Editor body');
    expect(html).toContain('Preview body');
  });

  it('reflects live editor mode, swapped sides, custom preview label, and unlocked scroll sync', () => {
    const html = renderToStaticMarkup(
      <NoteSplitView
        editorMode="live"
        editorSide="right"
        ratio={0.4}
        scrollSync={false}
        previewLabel="Kanban Preview"
        onChangeEditorMode={vi.fn()}
        onToggleScrollSync={vi.fn()}
        onSwapSides={vi.fn()}
        onCloseSplit={vi.fn()}
        onChangeRatio={vi.fn()}
        onCommitRatio={vi.fn()}
        editorPane={<div>Editor</div>}
        previewPane={<div>Preview</div>}
      />,
    );

    expect(html).toContain('data-editor-side="right"');
    expect(html).toContain('class="notes-split-mode-btn active" aria-pressed="true" data-testid="notes-split-mode-live"');
    expect(html).toContain('aria-pressed="false" data-testid="notes-split-sync-btn"');
    expect(html).toContain('Kanban Preview');
    expect(html).toContain('aria-valuenow="40"');
    // When editorSide is right, editor gets flex order 2 and preview gets order 0
    expect(html).toContain('order:2');
    expect(html).toContain('order:0');
  });
});
