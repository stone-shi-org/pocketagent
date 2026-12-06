import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NotesRightDock } from './NotesRightDock.js';

describe('NotesRightDock overlay mode', () => {
  const baseProps = {
    showOutline: true,
    showBacklinks: false,
    activeTab: 'outline' as const,
    onSelectTab: () => {},
    width: 260,
    onResizeWidth: () => {},
    outlineCount: 3,
    backlinksCount: 0,
    renderOutline: () => <div>Outline content</div>,
    renderBacklinks: () => <div>Backlinks content</div>,
  };

  it('renders docked resizer without backdrop on wide desktop', () => {
    const html = renderToStaticMarkup(<NotesRightDock {...baseProps} />);
    expect(html).toContain('notes-right-dock-resizer');
    expect(html).not.toContain('notes-right-dock--overlay');
    expect(html).not.toContain('notes-right-dock-backdrop');
  });

  it('renders overlay drawer with backdrop and omits resizer on narrow desktop', () => {
    const html = renderToStaticMarkup(<NotesRightDock {...baseProps} overlay />);
    expect(html).toContain('notes-right-dock--overlay');
    expect(html).toContain('notes-right-dock-backdrop');
    expect(html).not.toContain('notes-right-dock-resizer');
  });
});
