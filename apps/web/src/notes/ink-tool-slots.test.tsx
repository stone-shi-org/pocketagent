import fs from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostEndpoint } from '../api/host.js';
import { InkFloatingActionBar } from '../components/InkFloatingActionBar.js';
import InkNotebookView from '../components/InkNotebookView.js';
import { InkColorPopover, InkThicknessPopover } from '../components/InkToolSlotPopovers.js';
import { HostProvider } from '../hosts/HostContext.js';
import { parseFrontmatter } from './frontmatter.js';
import {
  DEFAULT_INK_TOOL_SLOTS_PREF,
  HIGHLIGHTER_COLOR_PRESETS,
  INK_TOOL_SLOTS_STORAGE_KEY,
  MAX_COLOR_HISTORY,
  PEN_COLOR_PRESETS,
  clampThicknessMm,
  formatThicknessMm,
  isLightHexColor,
  loadInkToolSlotsPref,
  mmToPageWidthPt,
  normalizeHexColor,
  saveInkToolSlotsPref,
  selectColorSlot,
  selectThicknessSlot,
  updateColorSlot,
  updateThicknessSlot,
} from './ink-tool-slots-pref.js';
import { registerBuiltInNoteViews } from './register-views.js';
import { defaultNoteViewRegistry } from './view-registry.js';

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };
}

describe('PA-302: Goodnotes single-row toolbar, customizable slots, status bar nav & floating launcher', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('A. Customizable tool slot preferences (ink-tool-slots-pref.ts)', () => {
    it('provides 3 default thickness slots and 4 default color slots independently for Pen and Highlighter', () => {
      const pref = loadInkToolSlotsPref();
      expect(pref.pen.thicknessesMm).toHaveLength(3);
      expect(pref.pen.colors).toHaveLength(4);
      expect(pref.highlighter.thicknessesMm).toHaveLength(3);
      expect(pref.highlighter.colors).toHaveLength(4);
      expect(pref.pen.colors[pref.pen.activeColorIndex]).toBe('#111827');
      expect(pref.highlighter.colors[pref.highlighter.activeColorIndex]).toBe('#fde047');
      expect(PEN_COLOR_PRESETS).toHaveLength(15);
      expect(HIGHLIGHTER_COLOR_PRESETS).toHaveLength(15);
    });

    it('mutates and clamps thickness slots independently and converts mm to page points', () => {
      let pref = loadInkToolSlotsPref();
      pref = selectThicknessSlot(pref, 'pen', 0);
      expect(pref.pen.activeThicknessIndex).toBe(0);
      expect(pref.highlighter.activeThicknessIndex).toBe(
        DEFAULT_INK_TOOL_SLOTS_PREF.highlighter.activeThicknessIndex,
      );

      pref = updateThicknessSlot(pref, 'pen', 0, 1.52);
      expect(pref.pen.thicknessesMm[0]).toBe(1.5);
      expect(formatThicknessMm(1.5)).toBe('1.5 mm');
      expect(formatThicknessMm(0.35)).toBe('0.35 mm');

      // Clamping out-of-range values
      expect(clampThicknessMm('pen', 0.01)).toBe(0.2);
      expect(clampThicknessMm('pen', 99)).toBe(4.0);
      expect(clampThicknessMm('highlighter', 0.1)).toBe(2.0);
      expect(clampThicknessMm('highlighter', 40)).toBe(14.0);

      // Page-width-proportional conversion
      const pt612 = mmToPageWidthPt(1.0, 612);
      const pt1224 = mmToPageWidthPt(1.0, 1224);
      expect(pt612).toBeCloseTo(2.8, 1);
      expect(pt1224).toBeCloseTo(5.7, 1);
    });

    it('updates color slots independently, deduplicates and caps recent color history at 15', () => {
      let pref = loadInkToolSlotsPref();
      pref = selectColorSlot(pref, 'pen', 1);
      expect(pref.pen.activeColorIndex).toBe(1);

      // Shorthand hex normalized & prepended to history
      pref = updateColorSlot(pref, 'pen', 1, '#abc');
      expect(pref.pen.colors[1]).toBe('#aabbcc');
      expect(pref.pen.colorHistory[0]).toBe('#aabbcc');
      // Highlighter remains untouched
      expect(pref.highlighter.colors[1]).toBe(DEFAULT_INK_TOOL_SLOTS_PREF.highlighter.colors[1]);

      // Push 20 unique colors; history stays capped at MAX_COLOR_HISTORY (15) with newest first
      for (let i = 0; i < 20; i++) {
        const hex = `#${i.toString(16).padStart(2, '0')}4488`;
        pref = updateColorSlot(pref, 'pen', 1, hex);
      }
      expect(pref.pen.colorHistory).toHaveLength(MAX_COLOR_HISTORY);
      expect(pref.pen.colorHistory[0]).toBe('#134488');
      expect(new Set(pref.pen.colorHistory).size).toBe(MAX_COLOR_HISTORY);

      // Invalid hex is ignored
      const before = pref;
      expect(updateColorSlot(pref, 'pen', 1, 'not-a-color')).toBe(before);
      expect(normalizeHexColor('F0A')).toBe('#ff00aa');
      expect(isLightHexColor('#ffffff')).toBe(true);
      expect(isLightHexColor('#fde047')).toBe(true);
      expect(isLightHexColor('#111827')).toBe(false);
    });

    it('persists and restores tool slots across localStorage round-trips and sanitizes corrupt data', () => {
      const localStorage = createMemoryStorage();
      vi.stubGlobal('window', { localStorage });

      let pref = loadInkToolSlotsPref();
      pref = updateThicknessSlot(pref, 'pen', 2, 2.75);
      pref = updateColorSlot(pref, 'pen', 0, '#7e22ce');
      pref = updateThicknessSlot(pref, 'highlighter', 1, 9.0);
      pref = updateColorSlot(pref, 'highlighter', 2, '#67e8f9');
      saveInkToolSlotsPref(pref);

      const reloaded = loadInkToolSlotsPref();
      expect(reloaded.pen.thicknessesMm[2]).toBe(2.75);
      expect(reloaded.pen.colors[0]).toBe('#7e22ce');
      expect(reloaded.pen.activeThicknessIndex).toBe(2);
      expect(reloaded.pen.activeColorIndex).toBe(0);
      expect(reloaded.highlighter.thicknessesMm[1]).toBe(9.0);
      expect(reloaded.highlighter.colors[2]).toBe('#67e8f9');

      // Malformed / out-of-range values fall back safely
      localStorage.setItem(
        INK_TOOL_SLOTS_STORAGE_KEY,
        JSON.stringify({
          pen: {
            thicknessesMm: [999, 'bad', -5],
            activeThicknessIndex: 99,
            colors: ['invalid', '#0f0'],
            activeColorIndex: -1,
          },
        }),
      );
      const sanitized = loadInkToolSlotsPref();
      expect(sanitized.pen.thicknessesMm[0]).toBe(4.0);
      expect(sanitized.pen.thicknessesMm[1]).toBe(DEFAULT_INK_TOOL_SLOTS_PREF.pen.thicknessesMm[1]);
      expect(sanitized.pen.thicknessesMm[2]).toBe(0.2);
      expect(sanitized.pen.activeThicknessIndex).toBe(
        DEFAULT_INK_TOOL_SLOTS_PREF.pen.activeThicknessIndex,
      );
      expect(sanitized.pen.colors[0]).toBe(DEFAULT_INK_TOOL_SLOTS_PREF.pen.colors[0]);
      expect(sanitized.pen.colors[1]).toBe('#00ff00');
    });
  });

  describe('B. Goodnotes Toolbar, Popovers, Status Bar Slot & Floating Launcher UI', () => {
    it('registers ink-notebook with ownsStatusBarLeft: true so NotesVaultPage replaces breadcrumbs', () => {
      registerBuiltInNoteViews();
      const reg = defaultNoteViewRegistry.matchNoteView(
        'Daily.ink.md',
        parseFrontmatter('---\npa-ink-notebook: "1.0"\n---\n'),
      );
      expect(reg?.id).toBe('ink-notebook');
      expect(reg?.fullBleed).toBe(true);
      expect(reg?.ownsStatusBarLeft).toBe(true);
    });

    it('renders InkNotebookView with single-row Goodnotes toolbar, 3 thickness + 4 color slots, no Delete/Flag in toolbar, status bar controls, and floating launcher', () => {
      vi.stubGlobal('window', {
        localStorage: createMemoryStorage(),
        matchMedia: () => ({
          matches: true,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }),
      });
      const content = [
        '---',
        'pa-ink-notebook: "1.0"',
        'pa-ink-notebook-min: "1.0"',
        'background:',
        '  kind: pdf',
        '  file: "planner.pdf"',
        '  pageCount: 12',
        '  defaultSize: [612, 792]',
        '---',
      ].join('\n');

      const html = renderToStaticMarkup(
        <HostProvider endpoint={hostEndpoint('local', '')}>
          <InkNotebookView
            vaultId="v1"
            path="Planner.ink.md"
            content={content}
            version="v1"
            frontmatter={parseFrontmatter(content)}
            entries={[]}
            vaultConfig={null}
          />
        </HostProvider>,
      );

      // Single-row toolbar tools (Left + Center)
      expect(html).toContain('data-testid="ink-nb-toolbar"');
      expect(html).toContain('data-testid="ink-nb-thumbs-toggle"');
      expect(html).toContain('data-testid="ink-nb-undo"');
      expect(html).toContain('data-testid="ink-nb-redo"');
      expect(html).toContain('data-testid="ink-nb-tool-hand"');
      expect(html).toContain('data-testid="ink-nb-tool-pen"');
      expect(html).toContain('data-testid="ink-nb-tool-stroke-eraser"');
      expect(html).toContain('data-testid="ink-nb-tool-partial-eraser"');
      expect(html).toContain('data-testid="ink-nb-tool-highlighter"');
      expect(html).toContain('data-testid="ink-nb-tool-lasso"');
      expect(html).toContain('data-testid="ink-nb-stickers-btn"');
      expect(html).toContain('data-testid="ink-nb-tool-text"');

      // 3 thickness slots + 4 color circles with active chevron
      expect(html).toContain('data-testid="ink-nb-thickness-slot-0"');
      expect(html).toContain('data-testid="ink-nb-thickness-slot-1"');
      expect(html).toContain('data-testid="ink-nb-thickness-slot-2"');
      expect(html).toContain('data-testid="ink-nb-color-slot-0"');
      expect(html).toContain('data-testid="ink-nb-color-slot-1"');
      expect(html).toContain('data-testid="ink-nb-color-slot-2"');
      expect(html).toContain('data-testid="ink-nb-color-slot-3"');
      expect(html).toContain('ink-nb-color-slot-chevron');

      // Redundant Delete and Flag buttons removed from top toolbar
      expect(html).not.toContain('data-testid="ink-nb-remove-current-page"');
      expect(html).not.toContain('data-testid="ink-nb-flag-current-page"');

      // Status bar controls present (nav, page input, zoom, save pill)
      expect(html).toContain('data-testid="ink-nb-status-controls"');
      expect(html).toContain('data-testid="ink-nb-nav-back"');
      expect(html).toContain('data-testid="ink-nb-nav-forward"');
      expect(html).toContain('data-testid="ink-nb-page-input"');
      expect(html).toContain('data-testid="ink-nb-zoom-out"');
      expect(html).toContain('data-testid="ink-nb-zoom-reset"');
      expect(html).toContain('data-testid="ink-nb-zoom-in"');
      expect(html).toContain('data-testid="ink-nb-zoom-fit"');
      expect(html).toContain('data-testid="ink-nb-save-status"');

      // Floating round Start-Menu launcher present
      expect(html).toContain('data-testid="ink-nb-fab-launcher"');
      expect(html).toContain('data-testid="ink-nb-fab-bar"');

      // CSS enforces single-row nowrap toolbar
      const cssPath = path.resolve(import.meta.dirname, '../styles.css');
      const css = fs.readFileSync(cssPath, 'utf8');
      const toolbarBlock = css.match(/\.ink-nb-toolbar\s*\{[^}]*\}/)?.[0] ?? '';
      expect(toolbarBlock).toContain('flex-wrap: nowrap;');
    });

    it('renders ThicknessPopover and ColorPopover for both Pen and Highlighter across Presets, Custom, and History tabs', () => {
      const penThickHtml = renderToStaticMarkup(
        <InkThicknessPopover
          open={true}
          tool="pen"
          slotIndex={1}
          thicknessMm={1.5}
          pageWidthPt={612}
          onChangeThickness={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      expect(penThickHtml).toContain('Pen thickness');
      expect(penThickHtml).toContain('1.5 mm');
      expect(penThickHtml).toContain('data-testid="ink-nb-thickness-slider"');
      expect(penThickHtml).toContain('ink-nb-taper-track');

      const hlThickHtml = renderToStaticMarkup(
        <InkThicknessPopover
          open={true}
          tool="highlighter"
          slotIndex={2}
          thicknessMm={10.5}
          pageWidthPt={612}
          onChangeThickness={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      expect(hlThickHtml).toContain('Highlighter thickness');
      expect(hlThickHtml).toContain('10.5 mm');

      const presetsHtml = renderToStaticMarkup(
        <InkColorPopover
          open={true}
          tool="pen"
          slotIndex={2}
          color="#111827"
          history={['#111827', '#dc2626']}
          initialTab="presets"
          onSelectColor={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      expect(presetsHtml).toContain('Pen Color');
      expect(presetsHtml).toContain('data-testid="ink-nb-color-presets-grid"');
      expect(presetsHtml).toContain('data-testid="ink-nb-color-tab-presets"');
      expect(presetsHtml).toContain('data-testid="ink-nb-color-tab-custom"');
      expect(presetsHtml).toContain('data-testid="ink-nb-color-tab-history"');

      const customHtml = renderToStaticMarkup(
        <InkColorPopover
          open={true}
          tool="highlighter"
          slotIndex={0}
          color="#fde047"
          history={['#fde047']}
          initialTab="custom"
          onSelectColor={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      expect(customHtml).toContain('Highlighter Color');
      expect(customHtml).toContain('data-testid="ink-nb-color-custom-picker"');
      expect(customHtml).toContain('data-testid="ink-nb-color-hex-input"');

      const historyHtml = renderToStaticMarkup(
        <InkColorPopover
          open={true}
          tool="pen"
          slotIndex={0}
          color="#7e22ce"
          history={['#7e22ce', '#2563eb']}
          initialTab="history"
          onSelectColor={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      expect(historyHtml).toContain('data-testid="ink-nb-color-history-7e22ce"');
      expect(historyHtml).toContain('data-testid="ink-nb-color-history-2563eb"');
    });

    it('renders InkFloatingActionBar slide-out pill with Today, Search, Calendar, Export, Pencil only, Snap shapes, and extensible extra actions', () => {
      const openHtml = renderToStaticMarkup(
        <InkFloatingActionBar
          open={true}
          onToggleOpen={vi.fn()}
          onClose={vi.fn()}
          showToday={true}
          onJumpToday={vi.fn()}
          showDailyNote={true}
          onOpenDailyNote={vi.fn()}
          searchOpen={false}
          onToggleSearch={vi.fn()}
          calendarOpen={true}
          onToggleCalendar={vi.fn()}
          onOpenExport={vi.fn()}
          touchDraw={false}
          onToggleTouchDraw={vi.fn()}
          shapeSnapEnabled={true}
          onToggleShapeSnap={vi.fn()}
          extraActions={[{ id: 'template', label: 'Templates', onClick: vi.fn() }]}
        />,
      );

      expect(openHtml).toContain('data-testid="ink-nb-fab-launcher"');
      expect(openHtml).toContain('aria-expanded="true"');
      expect(openHtml).toContain('ink-nb-fab-pill is-open');
      expect(openHtml).toContain('data-testid="ink-nb-today-btn"');
      expect(openHtml).toContain('data-testid="ink-nb-daily-link-btn"');
      expect(openHtml).toContain('data-testid="ink-nb-search-btn"');
      expect(openHtml).toContain('data-testid="ink-nb-calendar-btn"');
      expect(openHtml).toContain('data-testid="ink-nb-export-btn"');
      expect(openHtml).toContain('data-testid="ink-nb-palm-toggle"');
      expect(openHtml).toContain('Pencil only');
      expect(openHtml).toContain('data-testid="ink-nb-shape-snap-toggle"');
      expect(openHtml).toContain('Snap shapes');
      expect(openHtml).toContain('data-testid="ink-nb-fab-extra-template"');
    });

    it('expands InkFloatingActionBar in-place into 2 rows with search input, match count, and prev/next controls when Search is active', () => {
      const twoRowHtml = renderToStaticMarkup(
        <InkFloatingActionBar
          open={true}
          onToggleOpen={vi.fn()}
          onClose={vi.fn()}
          searchOpen={true}
          onToggleSearch={vi.fn()}
          search={{
            query: 'roadmap',
            onChangeQuery: vi.fn(),
            loading: false,
            executed: true,
            error: null,
            hits: [
              {
                vaultId: 'v1',
                vault: 'Notes',
                path: 'Planner.ink.md',
                kind: 'text',
                version: '1',
                ordinal: 0,
                location: 'page 4',
                score: 1,
                matchType: 'keyword',
                snippet: 'Q1 roadmap',
                inkMatch: { page: 4, groupId: 'g1', summary: 'Q1 roadmap', matchedText: 'roadmap' },
              },
              {
                vaultId: 'v1',
                vault: 'Notes',
                path: 'Planner.ink.md',
                kind: 'text',
                version: '1',
                ordinal: 1,
                location: 'page 9',
                score: 0.9,
                matchType: 'keyword',
                snippet: 'Q2 roadmap',
                inkMatch: { page: 9, groupId: 'g2', summary: 'Q2 roadmap', matchedText: 'roadmap' },
              },
            ],
            activeIndex: 0,
            onSubmit: vi.fn(),
            onPrev: vi.fn(),
            onNext: vi.fn(),
            onSelectHit: vi.fn(),
            onCloseSearch: vi.fn(),
          }}
          calendarOpen={false}
          onToggleCalendar={vi.fn()}
          onOpenExport={vi.fn()}
          touchDraw={false}
          onToggleTouchDraw={vi.fn()}
          shapeSnapEnabled={true}
          onToggleShapeSnap={vi.fn()}
        />,
      );

      expect(twoRowHtml).toContain('ink-nb-fab-pill is-open is-two-row');
      expect(twoRowHtml).toContain('data-testid="ink-nb-search-popover"');
      expect(twoRowHtml).toContain('data-testid="ink-nb-search-input"');
      expect(twoRowHtml).toContain('data-testid="ink-nb-search-submit"');
      expect(twoRowHtml).toContain('data-testid="ink-nb-search-prev"');
      expect(twoRowHtml).toContain('data-testid="ink-nb-search-next"');
      expect(twoRowHtml).toContain('data-testid="ink-nb-search-list-toggle"');
      expect(twoRowHtml).toContain('data-testid="ink-nb-search-close"');
      expect(twoRowHtml).toContain('1/2 · p.4');
      // Bottom action row remains visible with Search marked active
      expect(twoRowHtml).toContain('data-testid="ink-nb-search-btn"');
      expect(twoRowHtml).toContain('ink-nb-fab-actions-row');
    });
  });
});
