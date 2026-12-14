import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  compareFormatVersions,
  DEFAULT_VAULT_CONFIG_DATA,
  describeRequiredFormatRelease,
  extractFrontmatterFormatStamp,
  extractWidgetFormatStamp,
  FORMAT_RELEASES,
  readerTier,
  stampOnWrite,
  VAULT_CONFIG_FORMAT_ID,
  VAULT_CONFIG_SUPPORTED_VERSION,
  type FormatReleaseEntry,
  type VaultConfigResponse,
} from '@pocketagent/protocol';
import {
  FormatCompatibilityGate,
  NeedsNewerVersionCard,
  NewerVersionNotice,
} from '../components/FormatVersionNotices.js';
import { NoteViewErrorBoundary } from '../components/NoteViewErrorBoundary.js';
import {
  NoteReadContent,
  RegisteredNoteViewHost,
  VaultConfigStatusBanner,
} from '../components/NoteViewHost.js';
import { parseFrontmatter } from './frontmatter.js';
import {
  NoteViewRegistry,
  type BlockViewComponentProps,
  type NoteViewComponentProps,
} from './view-registry.js';

const TEST_RELEASES: readonly FormatReleaseEntry[] = [
  ...FORMAT_RELEASES,
  { formatId: 'pa-dashboard', version: '2.0', appRelease: '0.5.0' },
  { formatId: 'pa-widget', version: '2.0', appRelease: '0.5.0' },
  { formatId: 'vault-config', version: '2.0', appRelease: '0.5.0' },
];

function FixtureDashboardView({ path, content }: NoteViewComponentProps): JSX.Element {
  return (
    <div className="fixture-dashboard" data-rendered-view="dashboard">
      Dashboard view for {path} ({content.length} chars)
    </div>
  );
}

function FixtureWidgetView({ language, source }: BlockViewComponentProps): JSX.Element {
  return (
    <div className="fixture-widget" data-rendered-widget={language}>
      Widget rendered: {source.trim()}
    </div>
  );
}

describe('Two-version format compatibility (PA-203)', () => {
  it('compares major.minor strings numerically so 1.10 sorts after 1.9', () => {
    expect(compareFormatVersions('1.9', '1.10')).toBe(-1);
    expect(compareFormatVersions('1.10', '1.9')).toBe(1);
    expect(compareFormatVersions('1.10', '1.10')).toBe(0);
    expect(compareFormatVersions('2.0', '1.99')).toBe(1);
  });

  it('computes full / notice / refuse readerTier safely across all cases', () => {
    expect(readerTier('1.0', '1.0', '1.0')).toBe('full');
    expect(readerTier('1.10', '1.9', '1.0')).toBe('full');
    expect(readerTier('1.9', '1.10', '1.0')).toBe('notice');
    expect(readerTier('1.0', '1.3', '1.0')).toBe('notice');
    expect(readerTier('1.0', '2.0', '1.5')).toBe('refuse');
    expect(readerTier('1.0', '2.0', '2.0')).toBe('refuse');
    // Defensive: min > v still refuses when supported < min.
    expect(readerTier('1.0', '1.0', '1.5')).toBe('refuse');
    // Malformed stamps never throw.
    expect(readerTier('1.0', 'bad', '1.0')).toBe('notice');
    expect(readerTier('1.0', '1.0', 'bad')).toBe('refuse');
    // Unstamped (borrowed plugin formats) default to full.
    expect(readerTier('1.0', null, null)).toBe('full');
  });

  it('stampOnWrite never lowers v or min and raises min only for incompatible features', () => {
    // Fresh file
    expect(stampOnWrite({ writerVersion: '1.0', requiredMin: '1.0' })).toEqual({
      v: '1.0',
      min: '1.0',
    });
    // Older writer (1.0) editing a file written by 1.3 (min 1.0) keeps v=1.3
    expect(
      stampOnWrite({
        existingV: '1.3',
        existingMin: '1.0',
        writerVersion: '1.0',
        requiredMin: '1.0',
      }),
    ).toEqual({ v: '1.3', min: '1.0' });
    // Newer writer (1.2) using only 1.0 features raises v to 1.2 without raising min
    expect(
      stampOnWrite({
        existingV: '1.0',
        existingMin: '1.0',
        writerVersion: '1.2',
        requiredMin: '1.0',
      }),
    ).toEqual({ v: '1.2', min: '1.0' });
    // Newer writer (1.2) using a 1.2-only feature raises min to 1.2
    expect(
      stampOnWrite({
        existingV: '1.0',
        existingMin: '1.0',
        writerVersion: '1.2',
        requiredMin: '1.2',
      }),
    ).toEqual({ v: '1.2', min: '1.2' });
    // Newer writer (1.3) editing a min=1.2 file without new features never lowers min
    expect(
      stampOnWrite({
        existingV: '1.2',
        existingMin: '1.2',
        writerVersion: '1.3',
        requiredMin: '1.0',
      }),
    ).toEqual({ v: '1.3', min: '1.2' });
  });

  it('extracts frontmatter and widget stamps as exact strings without float truncation (1.10 stays "1.10")', () => {
    const fm = parseFrontmatter(
      '---\npa-dashboard: 1.10\npa-dashboard-min: 1.0\ntitle: Home\n---\nBody\n',
    );
    expect(extractFrontmatterFormatStamp(fm.raw, 'pa-dashboard')).toEqual({
      v: '1.10',
      min: '1.0',
    });

    expect(extractWidgetFormatStamp('{"v": "1.10", "min": "1.0", "type": "kpi"}')).toEqual({
      v: '1.10',
      min: '1.0',
    });
    expect(extractWidgetFormatStamp('v: 2.0\nmin: 1.5\ntype: chart\n')).toEqual({
      v: '2.0',
      min: '1.5',
    });
  });

  it('describes required format release using FORMAT_RELEASES', () => {
    expect(describeRequiredFormatRelease('pa-dashboard', '2.0', TEST_RELEASES)).toEqual({
      formatVersion: '2.0',
      appRelease: '0.5.0',
      text: 'format 2.0, release 0.5.0',
    });
    expect(describeRequiredFormatRelease('pa-dashboard', '9.9', TEST_RELEASES)).toEqual({
      formatVersion: '9.9',
      appRelease: null,
      text: 'format 9.9',
    });
  });
});

describe('Client View Registry & Three-Tier Compatibility Fixtures (PA-203)', () => {
  function createFixtureRegistry(): NoteViewRegistry {
    const registry = new NoteViewRegistry();
    registry.registerNoteView({
      id: 'pa-dashboard',
      label: 'Dashboard',
      match: { kind: 'frontmatter', key: 'pa-dashboard' },
      formatVersion: {
        formatId: 'pa-dashboard',
        frontmatterKey: 'pa-dashboard',
        supportedVersion: '1.0',
        releases: TEST_RELEASES,
      },
      loader: async () => ({ default: FixtureDashboardView }),
      component: FixtureDashboardView,
    });
    registry.registerNoteView({
      id: 'canvas',
      label: 'Canvas',
      match: { kind: 'extension', extensions: ['.canvas'] },
      loader: async () => ({ default: FixtureDashboardView }),
      component: FixtureDashboardView,
    });
    registry.registerNoteView({
      id: 'excalidraw',
      label: 'Excalidraw',
      match: { kind: 'extension', extensions: ['.excalidraw.md', '.excalidraw'] },
      loader: async () => ({ default: FixtureDashboardView }),
      component: FixtureDashboardView,
    });
    registry.registerBlockView({
      id: 'pa-widget',
      label: 'Widget',
      match: { kind: 'fenced-block', languages: ['pa-widget'] },
      formatVersion: {
        formatId: 'pa-widget',
        supportedVersion: '1.0',
        releases: TEST_RELEASES,
      },
      loader: async () => ({ default: FixtureWidgetView }),
      component: FixtureWidgetView,
    });
    return registry;
  }

  it('matches views by file extension, frontmatter key, and fenced-block language', () => {
    const registry = createFixtureRegistry();

    expect(registry.hasExtensionMatch('Boards/Arch.canvas')).toBe(true);
    expect(registry.hasExtensionMatch('Sketches/Flow.excalidraw.md')).toBe(true);
    expect(registry.hasExtensionMatch('Plain.md')).toBe(false);

    const canvasMatch = registry.matchNoteView('Boards/Arch.canvas', parseFrontmatter('{}'));
    expect(canvasMatch?.id).toBe('canvas');

    const excalMatch = registry.matchNoteView('Sketches/Flow.excalidraw.md', parseFrontmatter('# Drawing'));
    expect(excalMatch?.id).toBe('excalidraw');

    const dashMatch = registry.matchNoteView(
      'Home.md',
      parseFrontmatter('---\npa-dashboard: "1.0"\npa-dashboard-min: "1.0"\n---\n'),
    );
    expect(dashMatch?.id).toBe('pa-dashboard');

    expect(registry.matchBlockView('PA-WIDGET')?.id).toBe('pa-widget');
    expect(registry.matchBlockView('typescript')).toBeNull();
  });

  it('renders all three reader tiers (full, notice, refuse) for a note format without crashing', () => {
    const registry = createFixtureRegistry();
    const reg = registry.listNoteViews().find((v) => v.id === 'pa-dashboard')!;

    const renderTierFixture = (content: string) => {
      const fm = parseFrontmatter(content);
      return renderToStaticMarkup(
        <RegisteredNoteViewHost
          registry={registry}
          registration={reg}
          viewProps={{
            vaultId: 'v1',
            path: 'Dashboards/Home.md',
            content,
            version: 'v-sha-1',
            frontmatter: fm,
            entries: [],
            vaultConfig: null,
          }}
          fallbackMarkdownHtml="<p>Fallback markdown</p>"
          onShowMarkdown={vi.fn()}
          onShowSource={vi.fn()}
        />,
      );
    };

    // 1. FULL tier (v=1.0, min=1.0, supported=1.0)
    const fullHtml = renderTierFixture('---\npa-dashboard: "1.0"\npa-dashboard-min: "1.0"\n---\n# Home\n');
    expect(fullHtml).toContain('data-rendered-view="dashboard"');
    expect(fullHtml).not.toContain('data-reader-tier="notice"');
    expect(fullHtml).not.toContain('data-reader-tier="refuse"');
    // Markdown/Source toggle always present on custom views
    expect(fullHtml).toContain('Markdown');
    expect(fullHtml).toContain('Source');

    // 2. NOTICE tier (v=1.3, min=1.0, supported=1.0)
    const noticeHtml = renderTierFixture('---\npa-dashboard: "1.3"\npa-dashboard-min: "1.0"\n---\n# Home\n');
    expect(noticeHtml).toContain('data-reader-tier="notice"');
    expect(noticeHtml).toContain('written by a newer version');
    expect(noticeHtml).toContain('data-rendered-view="dashboard"');

    // 3. REFUSE tier (v=2.0, min=2.0, supported=1.0)
    const refuseRaw = '---\npa-dashboard: "2.0"\npa-dashboard-min: "2.0"\n---\n# Future Grid\n';
    const refuseHtml = renderTierFixture(refuseRaw);
    expect(refuseHtml).toContain('data-reader-tier="refuse"');
    expect(refuseHtml).toContain('newer PocketAgent');
    expect(refuseHtml).toContain('format 2.0, release 0.5.0');
    expect(refuseHtml).toContain('# Future Grid');
    expect(refuseHtml).not.toContain('data-rendered-view="dashboard"');
  });

  it('renders all three reader tiers (full, notice, refuse) for a fenced widget block without crashing', () => {
    const registry = createFixtureRegistry();

    const body = [
      '# Overview',
      '',
      '```pa-widget',
      '{"v": "1.0", "min": "1.0", "title": "Full KPI"}',
      '```',
      '',
      '```pa-widget',
      '{"v": "1.4", "min": "1.0", "title": "Notice KPI"}',
      '```',
      '',
      '```pa-widget',
      '{"v": "2.0", "min": "2.0", "title": "Future KPI"}',
      '```',
      '',
      'Trailing paragraph.',
    ].join('\n');

    const html = renderToStaticMarkup(
      <NoteReadContent
        registry={registry}
        vaultId="v1"
        path="Overview.md"
        markdownBody={body}
        renderedFullHtml=""
        renderMarkdownHtml={(md) => `<p>${md}</p>`}
        vaultConfig={null}
      />,
    );

    // Full block rendered directly
    expect(html).toContain('Full KPI');
    // Notice block rendered with newer-version notice
    expect(html).toContain('Notice KPI');
    expect(html).toContain('data-reader-tier="notice"');
    // Refuse block shows upgrade card + raw source and never mounts widget component
    expect(html).toContain('data-reader-tier="refuse"');
    expect(html).toContain('format 2.0, release 0.5.0');
    expect(html).toContain('Future KPI');
    expect(html).not.toContain('Widget rendered: {&quot;v&quot;: &quot;2.0&quot;');
    // Surrounding Markdown kept intact
    expect(html).toContain('# Overview');
    expect(html).toContain('Trailing paragraph.');
  });

  it('renders all three reader tiers (full, notice, refuse) and malformed state for vault.json without crashing', () => {
    const makeCfg = (overrides: Partial<VaultConfigResponse>): VaultConfigResponse => ({
      vaultId: 'v1',
      exists: true,
      version: 'sha-cfg',
      tier: 'full',
      sectionTiers: {},
      malformed: false,
      error: null,
      readOnly: false,
      readOnlySections: [],
      requiredFormatVersion: null,
      requiredRelease: null,
      config: { ...DEFAULT_VAULT_CONFIG_DATA },
      raw: null,
      ...overrides,
    });

    // 1. FULL tier: no warning banner
    const fullHtml = renderToStaticMarkup(
      <VaultConfigStatusBanner vaultConfig={makeCfg({ tier: 'full' })} releases={TEST_RELEASES} />,
    );
    expect(fullHtml).toBe('');

    // 2. NOTICE tier: renders NewerVersionNotice
    const noticeHtml = renderToStaticMarkup(
      <VaultConfigStatusBanner
        vaultConfig={makeCfg({
          tier: 'notice',
          config: { ...DEFAULT_VAULT_CONFIG_DATA, formatVersion: '1.3', minReaderVersion: '1.0' },
        })}
        releases={TEST_RELEASES}
      />,
    );
    expect(noticeHtml).toContain('data-vault-config-status="notice"');
    expect(noticeHtml).toContain('written by a newer version');
    expect(noticeHtml).toContain(`format 1.3, this reader supports ${VAULT_CONFIG_SUPPORTED_VERSION}`);

    // 3. REFUSE tier: renders NeedsNewerVersionCard with raw vault.json
    const refuseHtml = renderToStaticMarkup(
      <VaultConfigStatusBanner
        vaultConfig={makeCfg({
          tier: 'refuse',
          readOnly: true,
          requiredFormatVersion: '2.0',
          requiredRelease: '0.5.0',
          raw: '{\n  "formatVersion": "2.0",\n  "minReaderVersion": "2.0"\n}\n',
        })}
        releases={TEST_RELEASES}
      />,
    );
    expect(refuseHtml).toContain('data-vault-config-status="refuse"');
    expect(refuseHtml).toContain('data-reader-tier="refuse"');
    expect(refuseHtml).toContain('format 2.0, release 0.5.0');
    expect(refuseHtml).toContain('&quot;minReaderVersion&quot;: &quot;2.0&quot;');

    // 4. MALFORMED vault.json: renders malformed read-only alert banner
    const malformedHtml = renderToStaticMarkup(
      <VaultConfigStatusBanner
        vaultConfig={makeCfg({
          tier: null,
          malformed: true,
          readOnly: true,
          error: 'Malformed JSON in .pocketagent-notes/vault.json: Unexpected token',
        })}
      />,
    );
    expect(malformedHtml).toContain('data-vault-config-status="malformed"');
    expect(malformedHtml).toContain('read-only');
    expect(malformedHtml).toContain('Unexpected token');
  });

  it('NoteViewErrorBoundary falls back to plain Markdown with notice on error and resets when resetKey changes', () => {
    const props = {
      viewLabel: 'Kanban',
      resetKey: 'note-1:v1',
      fallbackMarkdownHtml: '<ul><li>Fallback item</li></ul>',
      onShowSource: vi.fn(),
      children: <div data-ok="true">Live Kanban</div>,
    };

    // Normal render passes children through.
    const okHtml = renderToStaticMarkup(<NoteViewErrorBoundary {...props} />);
    expect(okHtml).toContain('Live Kanban');
    expect(okHtml).not.toContain('data-view-fallback');

    // Error state derived from thrown child renders fallback notice + plain Markdown HTML.
    const derived = NoteViewErrorBoundary.getDerivedStateFromError(new Error('Invalid board syntax'));
    expect(derived.error?.message).toBe('Invalid board syntax');

    const boundary = new NoteViewErrorBoundary(props);
    boundary.state = { error: derived.error!, lastResetKey: props.resetKey };
    const fallbackHtml = renderToStaticMarkup(boundary.render() as JSX.Element);
    expect(fallbackHtml).toContain('data-view-fallback="true"');
    expect(fallbackHtml).toContain('Kanban');
    expect(fallbackHtml).toContain('Invalid board syntax');
    expect(fallbackHtml).toContain('showing Markdown instead');
    expect(fallbackHtml).toContain('<li>Fallback item</li>');
    expect(fallbackHtml).toContain('Source');

    // Changing resetKey clears the caught error so navigating to another note recovers cleanly.
    const reset = NoteViewErrorBoundary.getDerivedStateFromProps(
      { ...props, resetKey: 'note-2:v1' },
      boundary.state,
    );
    expect(reset).toEqual({ error: null, lastResetKey: 'note-2:v1' });
  });

  it('FormatCompatibilityGate, NewerVersionNotice, and NeedsNewerVersionCard handle direct invocation', () => {
    const noticeHtml = renderToStaticMarkup(
      <NewerVersionNotice formatId={VAULT_CONFIG_FORMAT_ID} writtenVersion="1.2" />,
    );
    expect(noticeHtml).toContain('format 1.2');

    const cardHtml = renderToStaticMarkup(
      <NeedsNewerVersionCard
        formatId="pa-widget"
        requiredVersion="2.0"
        rawSource="raw widget"
        releases={TEST_RELEASES}
      />,
    );
    expect(cardHtml).toContain('format 2.0, release 0.5.0');
    expect(cardHtml).toContain('raw widget');

    const gateHtml = renderToStaticMarkup(
      <FormatCompatibilityGate
        formatId="pa-widget"
        supportedVersion="1.0"
        writtenVersion="1.0"
        minReaderVersion="1.0"
        rawSource="{}"
      >
        <span>Full widget</span>
      </FormatCompatibilityGate>,
    );
    expect(gateHtml).toBe('<span>Full widget</span>');
  });

  it('splitMarkdownByRegisteredBlocks returns null on notes with no registered blocks (fast path)', () => {
    const registry = createFixtureRegistry();
    expect(registry.splitMarkdownByRegisteredBlocks('# Hello\n\n```ts\nconst x = 1;\n```\n')).toBeNull();
  });

  it('omits the View/Markdown/Source header bar when a note view registers fullBleed: true', () => {
    const registry = new NoteViewRegistry();
    const NotebookStub = () => <div data-rendered-view="ink-notebook">Full bleed notebook</div>;
    registry.registerNoteView({
      id: 'ink-notebook',
      label: 'Notebook',
      priority: 26,
      fullBleed: true,
      match: { kind: 'extension', extensions: ['.ink.md'] },
      loader: async () => ({ default: NotebookStub }),
      component: NotebookStub,
    });
    const reg = registry.listNoteViews()[0]!;
    const html = renderToStaticMarkup(
      <RegisteredNoteViewHost
        registry={registry}
        registration={reg}
        viewProps={{
          vaultId: 'v1',
          path: 'Notes/Sketch.ink.md',
          content: '---\npa-ink-notebook: "1.0"\n---\n',
          version: 'v1',
          frontmatter: parseFrontmatter('---\npa-ink-notebook: "1.0"\n---\n'),
          entries: [],
          vaultConfig: null,
        }}
        fallbackMarkdownHtml="<p>Fallback</p>"
        onShowMarkdown={vi.fn()}
        onShowSource={vi.fn()}
      />,
    );
    expect(html).toContain('notes-custom-view-host--fullbleed');
    expect(html).toContain('data-rendered-view="ink-notebook"');
    expect(html).not.toContain('notes-custom-view-bar');
    expect(html).not.toContain('>Markdown<');
    expect(html).not.toContain('>Source<');
  });
});
