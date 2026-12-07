import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NoteVaultInfo } from '@pocketagent/protocol';
import { hostEndpoint } from '../api/host.js';
import { HostProvider } from '../hosts/HostContext.js';
import { NotesSection } from './NotesSection.js';

function makeVault(overrides?: Partial<NoteVaultInfo>): NoteVaultInfo {
  return {
    id: 'vault-1',
    name: 'Personal Notes',
    path: '/data/vaults/personal',
    workspaceLabel: 'vaults / personal',
    createdAt: 1_700_000_000_000,
    kind: 'notes',
    indexEnabled: true,
    indexMode: 'keyword',
    autoApproveEdits: false,
    versionStoreAvailable: true,
    inboxDir: 'inbox',
    defaultWorktreeMode: 'none',
    isGitRepo: false,
    gitBranch: null,
    gitStatus: null,
    obsidianConfig: {
      attachmentFolderPath: '',
      newFileLocation: 'root',
      newFileFolderPath: '',
      linkStyle: 'wikilink',
      dailyNotes: null,
    },
    ...overrides,
  };
}

describe('NotesSection (PA-219)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('separates clickable vault title button from inline explorer caret button', () => {
    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('local', '')}>
        <NotesSection
          vaults={[makeVault()]}
          inlineVaultExplorer
          onOpenVault={() => {}}
          onOpenVaultTitle={() => {}}
          onComposeInVault={() => {}}
          onOpenPlannerChat={() => {}}
          onRefresh={async () => {}}
          onApiError={() => {}}
        />
      </HostProvider>,
    );

    expect(html).toContain('class="project-name notes-vault-btn"');
    expect(html).toContain('Personal Notes');
    expect(html).toContain('class="notes-vault-caret-btn"');
    expect(html).toContain('aria-label="Collapse Personal Notes files"');
    expect(html).toContain('aria-label="More actions in Personal Notes"');
    expect(html).toContain('class="vault-sidebar-seg-label">Files</span>');
    expect(html).toContain('class="vault-sidebar-seg-label">Tags</span>');
  });
});
