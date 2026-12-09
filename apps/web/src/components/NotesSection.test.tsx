import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NoteVaultInfo } from '@pocketagent/protocol';
import { DEFAULT_HOST, hostEndpoint } from '../api/host.js';
import { HostProvider } from '../hosts/HostContext.js';
import { NotesSection } from './NotesSection.js';
import { codeServerLink } from './ProjectList.js';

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

  it('resolves /code/ links to /h/<hubHostId>/code/ on Hub default and named hosts while preserving standalone /code/ (PA-238)', () => {
    const vault = makeVault();
    expect(codeServerLink('/code/', vault.path, DEFAULT_HOST)).toBe(
      '/code/?folder=%2Fdata%2Fvaults%2Fpersonal',
    );
    expect(codeServerLink('/code/', vault.path, DEFAULT_HOST, 'alpha')).toBe(
      '/h/alpha/code/?folder=%2Fdata%2Fvaults%2Fpersonal',
    );
    expect(codeServerLink('/code/', vault.path, hostEndpoint('beta', '/h/beta'), 'beta')).toBe(
      '/h/beta/code/?folder=%2Fdata%2Fvaults%2Fpersonal',
    );
    // Verify NotesSection threads `useHubHostId()` into `codeServerLink` (the link
    // lives inside the vault overflow menu, which mounts on click in the browser).
    const source = readFileSync(new URL('./NotesSection.tsx', import.meta.url), 'utf8');
    expect(source).toContain('useHubHostId()');
    expect(source).toContain('codeServerLink(codeServerBaseUrl, vault.path, endpoint, hubHostId)');
  });

  it('keeps vaults with pinned notes visible under pinnedOnly even when the vault itself is unpinned', () => {
    const html = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('local', '')}>
        <NotesSection
          vaults={[
            makeVault({ id: 'vault-with-pinned-note', name: 'Has Pinned Note', pinnedNoteCount: 2 }),
            makeVault({ id: 'vault-unpinned', name: 'Unpinned Vault' }),
          ]}
          pinnedOnly
          onOpenVault={() => {}}
          onComposeInVault={() => {}}
          onOpenPlannerChat={() => {}}
          onRefresh={async () => {}}
          onApiError={() => {}}
        />
      </HostProvider>,
    );

    expect(html).toContain('Has Pinned Note');
    expect(html).not.toContain('Unpinned Vault');
  });
});
