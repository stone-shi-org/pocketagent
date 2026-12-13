import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  extractInkSearchMatchFromChunk,
  stripInkGroupMarkers,
  type NoteVaultInfo,
} from '@pocketagent/protocol';
import { hostEndpoint } from '../api/host.js';
import { HostProvider } from '../hosts/HostContext.js';
import { InkNotebookPageSurface } from '../components/InkNotebookPageSurface.js';
import { VaultSearchPanel } from '../components/VaultSearchPanel.js';
import { VaultSettingsView } from '../components/VaultSettingsView.js';
import { createPdfLinkResolutionCache } from './pdf-links.js';
import { PdfCanvasLruCache } from './pdf-loader.js';

function makeVault(overrides: Partial<NoteVaultInfo> = {}): NoteVaultInfo {
  return {
    id: 'dws_vault_ink3',
    name: 'InkNotes',
    path: '/home/pocketagent/Notes/InkNotes',
    workspaceLabel: '~/Notes/InkNotes',
    createdAt: 1_700_000_000_000,
    kind: 'notes',
    indexEnabled: true,
    indexMode: 'keyword',
    autoApproveEdits: false,
    handwritingRecognitionEnabled: false,
    inboxDir: 'Inbox',
    versionStoreAvailable: true,
    defaultWorktreeMode: 'none',
    isGitRepo: false,
    gitBranch: null,
    gitStatus: null,
    obsidianConfig: {
      linkStyle: 'wikilink',
      newFileLocation: 'root',
      newFileFolderPath: '',
      attachmentFolderPath: 'Attachments',
      dailyNotes: { folder: 'Daily', format: 'YYYY-MM-DD', template: '' },
    },
    ...overrides,
  };
}

describe('PA-298 Web integration: handwriting settings, search hits, highlight overlay & chunk metadata', () => {
  it('renders Handwriting recognition (Ink notebooks) section defaulting to Off in VaultSettingsView', () => {
    const vault = makeVault({ handwritingRecognitionEnabled: false });
    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('local', '')}>
        <VaultSettingsView
          vaultId={vault.id}
          vault={vault}
          entries={[]}
          vaultConfig={null}
          refreshNonce={0}
          onNavigateNote={vi.fn()}
          onApiError={vi.fn()}
        />
      </HostProvider>,
    );

    expect(html).toContain('Handwriting recognition (Ink notebooks)');
    expect(html).toContain('data-testid="vault-settings-handwriting-toggle"');
    expect(html).toContain('Off by default');
  });

  it('renders VaultSearchPanel with search input and prompt hint', () => {
    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('local', '')}>
        <VaultSearchPanel
          vaultId="v1"
          vaultName="InkNotes"
          iconsData={null}
          onSelectHit={vi.fn()}
        />
      </HostProvider>,
    );
    expect(html).toContain('data-testid="vault-search-panel"');
    expect(html).toContain('data-testid="vault-search-input"');
    expect(html).toContain('Search InkNotes &amp; ink…');
  });

  it('renders search highlight overlay with label & dismiss button on InkNotebookPageSurface', () => {
    const html = renderToStaticMarkup(
      <InkNotebookPageSurface
        pageNumber={2}
        widthPt={792}
        heightPt={1024}
        displayWidthPx={792}
        displayHeightPx={1024}
        topPx={0}
        pdfDoc={null}
        pdfCache={new PdfCanvasLruCache()}
        linkCache={createPdfLinkResolutionCache()}
        strokes={[]}
        tombstones={[]}
        highlightedGroup={{
          groupId: 'g_a1b2c3d4e5',
          bbox: { xPt: 140, yPt: 318, widthPt: 70, heightPt: 22 },
          strokeIds: ['s1'],
          label: 'Wed Apr 1 2026 · ~12:00 · Promo',
        }}
        onDismissHighlight={vi.fn()}
        tool="hand"
        lastInkTool="pen"
        penColor="#111827"
        penWidthPt={2}
        highlighterColor="#fde047"
        highlighterWidthPt={14}
        touchDraw={false}
        onPenDetected={vi.fn()}
        onCommitPageMutation={vi.fn()}
        onFollowInternalLink={vi.fn()}
        onRequestExternalLink={vi.fn()}
      />,
    );

    expect(html).toContain('data-testid="ink-nb-search-highlight"');
    expect(html).toContain('data-highlight-group-id="g_a1b2c3d4e5"');
    expect(html).toContain('Wed Apr 1 2026 · ~12:00 · Promo');
    expect(html).toContain('aria-label="Dismiss search highlight"');
  });

  it('extracts date, time context, groupId, and clean summary from .ink.md search chunks', () => {
    const chunk = '## 2026-04-01 — Page 2\n- 12:00 · Promo <!-- pa-ink:g_a1b2c3d4e5 -->\n- TO DO · 买牛奶 Buy milk <!-- pa-ink:g_9988776655 -->';
    const match = extractInkSearchMatchFromChunk({
      location: '2026-04-01 — Page 2',
      content: chunk,
      query: 'Promo',
    });
    expect(match).toEqual({
      page: 2,
      groupId: 'g_a1b2c3d4e5',
      date: '2026-04-01',
      displayDate: 'Wed Apr 1 2026',
      context: '~12:00',
      matchedText: 'Promo',
      summary: 'Wed Apr 1 2026 · ~12:00 · Promo',
    });
    expect(stripInkGroupMarkers(chunk)).not.toContain('<!-- pa-ink:');
  });
});
