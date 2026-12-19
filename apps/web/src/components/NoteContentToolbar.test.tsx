import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { extractOutlineHeadings } from '../notes/outline.js';
import { NoteContentToolbar } from './NoteContentToolbar.js';

describe('NoteContentToolbar', () => {
  it('renders the active top-two heading label and disables dropdown when there are no headings', () => {
    const headings = extractOutlineHeadings('# Overview\n## Architecture\n### Details\n');
    const html = renderToStaticMarkup(
      <NoteContentToolbar
        headings={headings}
        activeHeadingId="details"
        onSelectHeading={vi.fn()}
        findQuery=""
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
      />,
    );

    expect(html).toContain('data-testid="notes-content-toolbar"');
    expect(html).toContain('data-testid="notes-toolbar-heading-trigger"');
    // H3 "Details" maps back to its H2 ancestor "Architecture" at default L2 depth
    expect(html).toContain('Architecture');
    expect(html).not.toContain('data-testid="notes-toolbar-heading-trigger" disabled=""');
    // L2 is active by default, while L1 and L3 are inactive
    expect(html).toContain('data-testid="notes-toolbar-depth-l1" aria-pressed="false"');
    expect(html).toContain('data-testid="notes-toolbar-depth-l2" aria-pressed="true"');
    expect(html).toContain('data-testid="notes-toolbar-depth-l3" aria-pressed="false"');

    // At L1 depth, H2/H3 headings collapse back to the top-level heading ("Overview")
    const l1Html = renderToStaticMarkup(
      <NoteContentToolbar
        headings={headings}
        activeHeadingId="details"
        headingDepth={1}
        onSelectHeading={vi.fn()}
        findQuery=""
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
      />,
    );
    expect(l1Html).toContain('Overview');
    expect(l1Html).not.toContain('Architecture');
    expect(l1Html).toContain('data-testid="notes-toolbar-depth-l1" aria-pressed="true"');
    expect(l1Html).toContain('data-testid="notes-toolbar-depth-l2" aria-pressed="false"');
    expect(l1Html).toContain('data-testid="notes-toolbar-depth-l3" aria-pressed="false"');

    // At L3 depth, a note starting at H2 resolves an H4 (3rd relative level) directly
    const h2StartHeadings = extractOutlineHeadings('## Section\n### Topic\n#### Deep Note\n');
    const l3Html = renderToStaticMarkup(
      <NoteContentToolbar
        headings={h2StartHeadings}
        activeHeadingId="deep-note"
        headingDepth={3}
        onSelectHeading={vi.fn()}
        findQuery=""
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
      />,
    );
    expect(l3Html).toContain('Deep Note');
    expect(l3Html).toContain('data-testid="notes-toolbar-depth-l1" aria-pressed="false"');
    expect(l3Html).toContain('data-testid="notes-toolbar-depth-l2" aria-pressed="false"');
    expect(l3Html).toContain('data-testid="notes-toolbar-depth-l3" aria-pressed="true"');

    const emptyHtml = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery=""
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
      />,
    );
    expect(emptyHtml).toContain('No headings');
    expect(emptyHtml).toContain('data-testid="notes-toolbar-heading-trigger" disabled=""');
  });

  it('renders search match counter, clear button, and enabled/disabled step buttons', () => {
    const htmlWithMatches = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery="token"
        findMatchCount={4}
        findActiveIndex={1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
      />,
    );

    expect(htmlWithMatches).toContain('value="token"');
    expect(htmlWithMatches).toContain('data-testid="notes-toolbar-find-count"');
    expect(htmlWithMatches).toContain('2 / 4');
    expect(htmlWithMatches).toContain('data-testid="notes-toolbar-find-clear"');
    expect(htmlWithMatches).toContain('data-testid="notes-toolbar-find-prev"');
    expect(htmlWithMatches).toContain('data-testid="notes-toolbar-find-next"');

    const htmlNoMatches = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery="missing"
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
      />,
    );
    expect(htmlNoMatches).toContain('0 / 0');
    expect(htmlNoMatches).toContain('is-empty');
  });

  it('renders the small replace toggle button and expanded replace row controls', () => {
    const closedHtml = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery="foo"
        findMatchCount={3}
        findActiveIndex={0}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
        canReplace
        replaceOpen={false}
        onToggleReplace={vi.fn()}
        onReplaceTextChange={vi.fn()}
      />,
    );
    expect(closedHtml).toContain('data-testid="notes-toolbar-replace-toggle"');
    expect(closedHtml).toContain('aria-pressed="false"');
    expect(closedHtml).not.toContain('data-testid="notes-toolbar-replace-row"');

    const openHtml = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery="foo"
        findMatchCount={3}
        findActiveIndex={0}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
        canReplace
        replaceOpen
        replaceText="bar"
        replaceStatus="Replaced 1"
        onToggleReplace={vi.fn()}
        onCloseReplace={vi.fn()}
        onReplaceTextChange={vi.fn()}
        onReplaceOne={vi.fn()}
        onReplaceAll={vi.fn()}
      />,
    );
    expect(openHtml).toContain('aria-pressed="true"');
    expect(openHtml).toContain('data-testid="notes-toolbar-replace-row"');
    expect(openHtml).toContain('data-testid="notes-toolbar-replace-input"');
    expect(openHtml).toContain('value="bar"');
    expect(openHtml).toContain('data-testid="notes-toolbar-replace-clear"');
    expect(openHtml).toContain('data-testid="notes-toolbar-replace-status"');
    expect(openHtml).toContain('Replaced 1');
    expect(openHtml).toContain('data-testid="notes-toolbar-replace-one"');
    expect(openHtml).toContain('data-testid="notes-toolbar-replace-all"');
    expect(openHtml).toContain('data-testid="notes-toolbar-replace-close"');

    const disabledReplaceHtml = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery="missing"
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
        canReplace
        replaceOpen
        replaceText="bar"
        onToggleReplace={vi.fn()}
        onReplaceTextChange={vi.fn()}
        onReplaceOne={vi.fn()}
        onReplaceAll={vi.fn()}
      />,
    );
    expect(disabledReplaceHtml).toContain('disabled="" title="Replace current match (Enter)" data-testid="notes-toolbar-replace-one"');
    expect(disabledReplaceHtml).toContain('disabled="" title="Replace all matches (⌘↵ / Ctrl+Enter)" data-testid="notes-toolbar-replace-all"');
  });

  it('PA-318: hides Dictate button when unavailable and renders status strip, transport pill, language lock, mic picker, and warnings when active', () => {
    const hiddenHtml = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery=""
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
        dictation={{
          available: false,
          active: false,
          status: 'stopped',
          level: 0,
          modelLabel: '',
          transportLabel: 'VAD',
          multilingual: false,
          language: '',
          onToggle: vi.fn(),
        }}
      />,
    );
    expect(hiddenHtml).not.toContain('data-testid="notes-toolbar-dictate-btn"');
    expect(hiddenHtml).not.toContain('data-testid="notes-toolbar-dictation-strip"');

    const idleMultilingualHtml = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery=""
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
        dictation={{
          available: true,
          active: false,
          status: 'stopped',
          level: 0,
          modelLabel: 'GPT-4o Realtime',
          transportLabel: 'Realtime',
          multilingual: true,
          language: 'zh-CN',
          onChangeLanguage: vi.fn(),
          onToggle: vi.fn(),
          onSelectMic: vi.fn(),
        }}
      />,
    );
    expect(idleMultilingualHtml).toContain('data-testid="notes-toolbar-dictate-btn"');
    expect(idleMultilingualHtml).toContain('Dictate');
    expect(idleMultilingualHtml).toContain('data-testid="notes-toolbar-dictate-lang"');
    expect(idleMultilingualHtml).toContain('zh-CN');
    expect(idleMultilingualHtml).toContain('data-testid="notes-toolbar-dictate-mic-btn"');
    expect(idleMultilingualHtml).not.toContain('data-testid="notes-toolbar-dictation-strip"');

    const activeHtml = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery=""
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
        dictation={{
          available: true,
          active: true,
          status: 'calling',
          level: 0.12,
          modelLabel: 'Parakeet 120M',
          transportLabel: 'Live Stream',
          multilingual: true,
          language: 'en',
          onChangeLanguage: vi.fn(),
          onToggle: vi.fn(),
          warning: 'Unsupported language requested',
          onDismissNotice: vi.fn(),
        }}
      />,
    );
    expect(activeHtml).toContain('data-testid="notes-toolbar-dictation-strip"');
    expect(activeHtml).toContain('data-testid="notes-dictation-stop-btn"');
    expect(activeHtml).toContain('data-testid="notes-dictation-level-meter"');
    expect(activeHtml).toContain('Parakeet 120M');
    expect(activeHtml).toContain('Live Stream');
    // Language switch is locked (disabled) while dictating
    expect(activeHtml).toContain('disabled=""');
    expect(activeHtml).toContain('data-testid="notes-dictation-strip-lang"');
    expect(activeHtml).toContain('Unsupported language requested');

    // Warning/error remains visible even after dictation stops (e.g. capacity 503).
    const postStopErrorHtml = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery=""
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
        dictation={{
          available: true,
          active: false,
          status: 'stopped',
          level: 0,
          modelLabel: 'Parakeet 120M',
          transportLabel: 'Live Stream',
          multilingual: false,
          language: '',
          onToggle: vi.fn(),
          error: 'Too many concurrent voice streams are active.',
          onDismissNotice: vi.fn(),
        }}
      />,
    );
    expect(postStopErrorHtml).toContain('data-testid="notes-dictation-notice-row"');
    expect(postStopErrorHtml).toContain('Too many concurrent voice streams are active.');
  });

  it('PA-319: renders cleanup mode override, vault off lockdown, manual Clean up button, cleaning status, and Undo toast', () => {
    // 1. Idle in 'off' mode with uncleaned spans -> shows cleanup mode select + manual Clean up button
    const manualHtml = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery=""
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
        dictation={{
          available: true,
          active: false,
          status: 'stopped',
          level: 0,
          modelLabel: 'Parakeet 120M',
          transportLabel: 'Live Stream',
          multilingual: false,
          language: '',
          onToggle: vi.fn(),
          cleanupMode: 'off',
          vaultCleanupLockedOff: false,
          onChangeCleanupMode: vi.fn(),
          canManualCleanup: true,
          onManualCleanup: vi.fn(),
        }}
      />,
    );
    expect(manualHtml).toContain('data-testid="notes-toolbar-dictate-cleanup-mode"');
    expect(manualHtml).toContain('data-testid="notes-toolbar-dictate-cleanup-btn"');
    expect(manualHtml).toContain('Clean up');

    // 2. Vault locked 'off' -> disables override and hides manual Clean up button
    const lockedHtml = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery=""
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
        dictation={{
          available: true,
          active: false,
          status: 'stopped',
          level: 0,
          modelLabel: 'Parakeet 120M',
          transportLabel: 'Live Stream',
          multilingual: false,
          language: '',
          onToggle: vi.fn(),
          cleanupMode: 'off',
          vaultCleanupLockedOff: true,
          onChangeCleanupMode: vi.fn(),
          canManualCleanup: true,
          onManualCleanup: vi.fn(),
        }}
      />,
    );
    expect(lockedHtml).toContain('data-vault-locked="true"');
    expect(lockedHtml).toContain('Cleanup: Off (Vault)');
    expect(lockedHtml).not.toContain('data-testid="notes-toolbar-dictate-cleanup-btn"');

    // 3. Post-stop Undo toast + cleaning pill
    const undoToastHtml = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery=""
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
        dictation={{
          available: true,
          active: false,
          status: 'stopped',
          level: 0,
          modelLabel: 'Parakeet 120M',
          transportLabel: 'Live Stream',
          multilingual: false,
          language: '',
          onToggle: vi.fn(),
          cleanupMode: 'on-stop',
          onChangeCleanupMode: vi.fn(),
          cleaning: true,
          cleanupUndoNotice: 'Cleaned up dictation',
          onUndoCleanup: vi.fn(),
          onDismissCleanupUndo: vi.fn(),
        }}
      />,
    );
    expect(undoToastHtml).toContain('data-testid="notes-dictation-cleaning-pill"');
    expect(undoToastHtml).toContain('data-testid="notes-dictation-cleanup-toast"');
    expect(undoToastHtml).toContain('Cleaned up dictation');
    expect(undoToastHtml).toContain('data-testid="notes-dictation-cleanup-undo-btn"');
    expect(undoToastHtml).toContain('>Undo<');
  });

  it('keeps Stickers and Dictation actions in a sibling container outside .notes-content-toolbar-find', () => {
    const htmlWithActions = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery=""
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
        canReplace
        onToggleReplace={vi.fn()}
        onToggleStickerTray={vi.fn()}
        dictation={{
          available: true,
          active: false,
          status: 'stopped',
          level: 0,
          modelLabel: 'Parakeet 120M',
          transportLabel: 'Live Stream',
          multilingual: true,
          language: '',
          onChangeLanguage: vi.fn(),
          cleanupMode: 'off',
          onChangeCleanupMode: vi.fn(),
          onToggle: vi.fn(),
          onSelectMic: vi.fn(),
        }}
      />,
    );

    const findStart = htmlWithActions.indexOf('class="notes-content-toolbar-find"');
    const actionsStart = htmlWithActions.indexOf('data-testid="notes-toolbar-actions"');
    const stickersIdx = htmlWithActions.indexOf('data-testid="notes-toolbar-stickers-btn"');
    const dictateIdx = htmlWithActions.indexOf('data-testid="notes-toolbar-dictate-btn"');
    const replaceToggleIdx = htmlWithActions.indexOf('data-testid="notes-toolbar-replace-toggle"');

    expect(findStart).toBeGreaterThan(-1);
    expect(actionsStart).toBeGreaterThan(replaceToggleIdx);
    // Find container closes before the sibling actions container opens.
    expect(htmlWithActions.slice(replaceToggleIdx, actionsStart)).toContain('</div></div><div class="notes-content-toolbar-actions"');
    expect(stickersIdx).toBeGreaterThan(actionsStart);
    expect(dictateIdx).toBeGreaterThan(actionsStart);

    // Without Stickers or available Dictation, the sibling actions wrapper is omitted.
    const htmlWithoutActions = renderToStaticMarkup(
      <NoteContentToolbar
        headings={[]}
        activeHeadingId={null}
        onSelectHeading={vi.fn()}
        findQuery=""
        findMatchCount={0}
        findActiveIndex={-1}
        onFindQueryChange={vi.fn()}
        onFindNext={vi.fn()}
        onFindPrev={vi.fn()}
        onFindClear={vi.fn()}
      />,
    );
    expect(htmlWithoutActions).not.toContain('data-testid="notes-toolbar-actions"');
  });
});
