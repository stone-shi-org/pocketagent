import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createNewDashboardMarkdown,
  DASHBOARD_FORMAT_ID,
  DASHBOARD_SUPPORTED_VERSION,
  parseDashboardDocument,
  type DocFileEntry,
  type ObsidianVaultConfig,
  type VaultConfigResponse,
} from '@pocketagent/protocol';
import type * as markdownModule from '../agent/markdown.js';
import { DEFAULT_HOST } from '../api/host.js';
import type * as mediaQueryModule from '../hooks/useMediaQuery.js';
import { HostProvider } from '../hosts/HostContext.js';
import { parseFrontmatter } from '../notes/frontmatter.js';
import { registerBuiltInNoteViews } from '../notes/register-views.js';
import { defaultNoteViewRegistry } from '../notes/view-registry.js';

vi.mock('../agent/markdown.js', async () => {
  const actual = await vi.importActual<typeof markdownModule>('../agent/markdown.js');
  return {
    ...actual,
    renderMarkdown: actual.markdownToHtml,
  };
});

const mockIsDesktop = vi.fn<() => boolean>(() => true);
vi.mock('../hooks/useMediaQuery.js', async () => {
  const actual = await vi.importActual<typeof mediaQueryModule>('../hooks/useMediaQuery.js');
  return {
    ...actual,
    useIsDesktop: () => mockIsDesktop(),
  };
});

import DashboardView from './DashboardView.js';
import { RegisteredNoteViewHost } from './NoteViewHost.js';
import { VaultFileTree } from './VaultFileTree.js';
import { VaultPinnedDashboards } from './VaultPinnedDashboards.js';

function file(filePath: string): DocFileEntry {
  return {
    path: filePath,
    name: filePath.split('/').pop() ?? filePath,
    isDir: false,
    size: 256,
    mtimeMs: 1_700_000_000_000,
    kind: filePath.endsWith('.md') ? 'text' : 'other',
    extractStatus: 'none',
    extractError: null,
    extractedChars: null,
    pages: null,
    totalPages: null,
    truncated: false,
  };
}

const DEFAULT_OBSIDIAN_CONFIG: ObsidianVaultConfig = {
  newFileLocation: 'root',
  newFileFolderPath: '',
  attachmentFolderPath: 'Attachments',
  linkStyle: 'wikilink',
  dailyNotes: null,
};

const SAMPLE_ENTRIES: DocFileEntry[] = [
  file('Dashboards/Home.md'),
  file('Projects/Board.md'),
  file('Projects/Alpha.md'),
  file('Diagrams/Arch.canvas'),
  file('Goals/Q4.md'),
];

const SAMPLE_VAULT_CONFIG: VaultConfigResponse = {
  vaultId: 'v1',
  exists: true,
  version: 'abc123456789',
  tier: 'full',
  sectionTiers: {},
  malformed: false,
  error: null,
  readOnly: false,
  readOnlySections: [],
  requiredFormatVersion: null,
  requiredRelease: null,
  config: {
    formatVersion: '1.0',
    minReaderVersion: '1.0',
    folderIcons: {},
    dashboards: {
      landingPage: true,
      pinned: [
        { path: 'Dashboards/Home.md', icon: 'LiLayoutDashboard', color: '#0a66ff' },
        { path: 'Dashboards/Weekly.md', icon: '📅' },
      ],
    },
  },
  raw: null,
};

const EVERY_WIDGET_DASHBOARD = `---
pa-dashboard: "1.0"
pa-dashboard-min: "1.0"
---

# All Widgets

Intro paragraph.

\`\`\`tasks
not done
limit 5
\`\`\`

\`\`\`pa-widget
type: day-planner
title: Today Plan
layout:
  span: 6
\`\`\`

\`\`\`pa-widget
type: calendar
title: Mini Month
layout:
  span: 6
view: month
\`\`\`

\`\`\`pa-widget
type: kanban
title: Sprint Board
layout:
  span: 12
path: Projects/Board.md
\`\`\`

\`\`\`pa-widget
type: canvas
title: Architecture
layout:
  span: 12
path: Diagrams/Arch.canvas
mode: static
\`\`\`

\`\`\`pa-widget
type: recent
title: Recent Notes
layout:
  span: 6
folder: Projects
limit: 5
\`\`\`

\`\`\`pa-widget
type: links
title: Alpha Links
layout:
  span: 6
path: Projects/Alpha.md
mode: both
\`\`\`

\`\`\`pa-widget
type: note
title: Weekly Goals
layout:
  span: 6
path: Goals/Q4.md
heading: Focus
\`\`\`

\`\`\`pa-widget
type: capture
title: Quick Capture
layout:
  span: 4
target: inbox
label: Capture idea
\`\`\`

\`\`\`pa-widget
type: bookmarks
title: Quick Links
layout:
  span: 4
items:
  - label: Alpha
    path: Projects/Alpha.md
  - label: Example
    url: https://example.com
  - label: Blocked
    url: javascript:alert(1)
\`\`\`
`;

describe('PA-211 web: DashboardView, view registry, per-widget tiers, and pinned sidebar', () => {
  beforeEach(() => {
    mockIsDesktop.mockReturnValue(true);
    registerBuiltInNoteViews();
  });

  it('registers dashboard note view and tasks / pa-widget fenced block views in defaultNoteViewRegistry', () => {
    const starter = createNewDashboardMarkdown('Home');
    const fm = parseFrontmatter(starter);
    const matched = defaultNoteViewRegistry.matchNoteView('Dashboards/Home.md', fm);
    expect(matched?.id).toBe('dashboard');
    expect(matched?.formatVersion?.formatId).toBe(DASHBOARD_FORMAT_ID);
    expect(matched?.formatVersion?.supportedVersion).toBe(DASHBOARD_SUPPORTED_VERSION);

    expect(defaultNoteViewRegistry.matchBlockView('tasks')?.id).toBe('tasks-block');
    expect(defaultNoteViewRegistry.matchBlockView('pa-widget')?.id).toBe('pa-widget-block');
  });

  it('renders a dashboard with all 10 widget types on desktop (with Edit layout) and phone (without Edit layout)', () => {
    const fm = parseFrontmatter(EVERY_WIDGET_DASHBOARD);

    // Desktop
    mockIsDesktop.mockReturnValue(true);
    const desktopHtml = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <DashboardView
          vaultId="v1"
          path="Dashboards/Home.md"
          content={EVERY_WIDGET_DASHBOARD}
          version="ver123456"
          frontmatter={fm}
          entries={SAMPLE_ENTRIES}
          vaultConfig={SAMPLE_VAULT_CONFIG}
        />
      </HostProvider>,
    );

    expect(desktopHtml).toContain('All Widgets');
    expect(desktopHtml).toContain('Intro paragraph.');
    expect(desktopHtml).toContain('Edit layout');
    expect(desktopHtml).toContain('Pinned');
    expect(desktopHtml).toContain('Landing page');
    for (const type of [
      'tasks',
      'day-planner',
      'calendar',
      'kanban',
      'canvas',
      'recent',
      'links',
      'note',
      'capture',
      'bookmarks',
    ]) {
      expect(desktopHtml).toContain(`data-widget-type="${type}"`);
    }
    // Safe external bookmark rendered, javascript: URL blocked
    expect(desktopHtml).toContain('href="https://example.com"');
    expect(desktopHtml).toContain('blocked URL');
    expect(desktopHtml).not.toContain('href="javascript:alert(1)"');

    // Phone: single-column responsive view, layout editing hidden
    mockIsDesktop.mockReturnValue(false);
    const phoneHtml = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <DashboardView
          vaultId="v1"
          path="Dashboards/Home.md"
          content={EVERY_WIDGET_DASHBOARD}
          version="ver123456"
          frontmatter={fm}
          entries={SAMPLE_ENTRIES}
          vaultConfig={SAMPLE_VAULT_CONFIG}
        />
      </HostProvider>,
    );
    expect(phoneHtml).toContain('All Widgets');
    expect(phoneHtml).not.toContain('Edit layout');
    expect(phoneHtml).toContain('Capture idea');
  });

  it('renders NeedsNewerVersionCard for unknown widget type & min > reader, and NewerVersionNotice for v > reader, without breaking healthy siblings', () => {
    const compatFixture = `---
pa-dashboard: "1.0"
pa-dashboard-min: "1.0"
---

\`\`\`pa-widget
type: future-hologram
title: Future Widget
\`\`\`

\`\`\`pa-widget
type: recent
title: Min Too High
v: "2.0"
min: "2.0"
\`\`\`

\`\`\`pa-widget
type: bookmarks
title: Newer Minor Bookmarks
v: "1.4"
min: "1.0"
items:
  - label: Docs
    url: https://example.com
\`\`\`

\`\`\`pa-widget
type: capture
title: Still Working
target: daily
label: Capture now
\`\`\`
`;
    const parsed = parseDashboardDocument(compatFixture);
    expect(parsed.widgets.map((w) => w.tier)).toEqual(['refuse', 'refuse', 'notice', 'full']);

    const fm = parseFrontmatter(compatFixture);
    const html = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <DashboardView
          vaultId="v1"
          path="Dashboards/Compat.md"
          content={compatFixture}
          version="ver123456"
          frontmatter={fm}
          entries={SAMPLE_ENTRIES}
          vaultConfig={SAMPLE_VAULT_CONFIG}
        />
      </HostProvider>,
    );

    // Unknown type & min > reader render refuse cards with their raw source
    expect(html).toContain('data-reader-tier="refuse"');
    expect(html).toContain('Widget &quot;future-hologram&quot; needs newer PocketAgent');
    expect(html).toContain('type: future-hologram');
    expect(html).toContain('Min Too High needs newer PocketAgent (format 2.0)');
    expect(html).toContain('min: &quot;2.0&quot;');

    // v > reader renders NewerVersionNotice AND still renders the bookmarks content
    expect(html).toContain('data-reader-tier="notice"');
    expect(html).toContain('Newer format');
    expect(html).toContain('https://example.com');

    // Healthy sibling widget renders normally
    expect(html).toContain('Still Working');
    expect(html).toContain('Capture now');
  });

  it('refuses an entire dashboard when frontmatter pa-dashboard-min exceeds supported version', () => {
    const futureDash = `---\npa-dashboard: "2.0"\npa-dashboard-min: "2.0"\n---\n\n# Future\n`;
    const fm = parseFrontmatter(futureDash);
    const reg = defaultNoteViewRegistry.matchNoteView('Future.md', fm)!;
    expect(reg.id).toBe('dashboard');

    const html = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <RegisteredNoteViewHost
          registry={defaultNoteViewRegistry}
          registration={{ ...reg, component: DashboardView }}
          viewProps={{
            vaultId: 'v1',
            path: 'Future.md',
            content: futureDash,
            version: 'ver123456',
            frontmatter: fm,
            entries: SAMPLE_ENTRIES,
            vaultConfig: SAMPLE_VAULT_CONFIG,
          }}
          fallbackMarkdownHtml="<h1>Future</h1>"
          onShowMarkdown={() => undefined}
          onShowSource={() => undefined}
        />
      </HostProvider>,
    );

    expect(html).toContain('data-reader-tier="refuse"');
    expect(html).toContain('Dashboard needs newer PocketAgent (format 2.0)');
    expect(html).toContain('pa-dashboard-min: &quot;2.0&quot;');
  });

  it('renders pinned dashboards above the file tree with icons & Home badge, and exposes New dashboard in VaultFileTree', () => {
    const pinnedHtml = renderToStaticMarkup(
      <HostProvider endpoint={DEFAULT_HOST}>
        <VaultPinnedDashboards
          vaultId="v1"
          vaultConfig={SAMPLE_VAULT_CONFIG}
          iconsData={null}
          selectedPath="Dashboards/Home.md"
          onSelectDashboard={() => undefined}
        />
      </HostProvider>,
    );
    expect(pinnedHtml).toContain('data-pinned-dashboard-path="Dashboards/Home.md"');
    expect(pinnedHtml).toContain('data-pinned-dashboard-path="Dashboards/Weekly.md"');
    expect(pinnedHtml).toContain('Home');
    expect(pinnedHtml).toContain('📅');

    const treeHtml = renderToStaticMarkup(
      <VaultFileTree
        entries={SAMPLE_ENTRIES}
        obsidianConfig={DEFAULT_OBSIDIAN_CONFIG}
        selectedPath={null}
        trashEntries={[]}
        trashOpen={false}
        onToggleTrash={() => undefined}
        onSelectFile={() => undefined}
        onCreateNote={async () => undefined}
        onCreateDashboard={async () => undefined}
        onCreateFolder={async () => undefined}
        onPreviewRename={async () => ({
          fromPath: '',
          toPath: '',
          isDir: false,
          movedFileCount: 0,
          affectedNoteCount: 0,
          totalLinkUpdates: 0,
          linkStyle: 'wikilink',
          affectedNotes: [],
        })}
        onRenameEntry={async () => undefined}
        onDeleteEntry={async () => undefined}
        onRestoreTrash={async () => undefined}
        onUploadAttachment={async () => undefined}
      />,
    );
    expect(treeHtml).toContain('New dashboard');
  });
});
