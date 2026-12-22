import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { NoteVaultInfo } from '@pocketagent/protocol';
import { hostEndpoint } from '../api/host.js';
import { HostProvider } from '../hosts/HostContext.js';
import { VaultSettingsView } from './VaultSettingsView.js';

function makeVault(overrides: Partial<NoteVaultInfo> = {}): NoteVaultInfo {
  return {
    id: 'dws_vault_1',
    name: 'StoneNotes',
    path: '/home/pocketagent/Notes/StoneNotes',
    workspaceLabel: '~/Notes/StoneNotes',
    createdAt: 1_700_000_000_000,
    kind: 'notes',
    indexEnabled: true,
    indexMode: 'embeddings',
    indexStatus: {
      mode: 'embeddings',
      state: 'degraded',
      chunkCount: 498,
      embeddedCount: 32,
      pendingEmbeddings: 466,
      embeddingConfigured: true,
      embeddingBaseUrl: 'http://omniroute:20128/v1',
      embeddingModelId: 'embedding',
      degradedError: 'Embedding endpoint unavailable (timeout). Using keyword search only.',
    },
    autoApproveEdits: false,
    inboxDir: 'Inbox',
    versionStoreAvailable: true,
    defaultWorktreeMode: 'none',
    isGitRepo: true,
    gitBranch: 'master',
    gitStatus: null,
    obsidianConfig: {
      linkStyle: 'wikilink',
      newFileLocation: 'root',
      newFileFolderPath: '',
      attachmentFolderPath: 'Attachments',
      dailyNotes: { folder: 'Daily', format: 'YYYY-MM-DD', template: '' },
    },
    syncStatus: {
      state: 'idle',
      paused: false,
      intervalSeconds: 300,
      hasRemote: true,
      remoteName: 'origin',
      upstreamRef: 'origin/master',
      ahead: 0,
      behind: 0,
      dirtyCount: 0,
      lastSyncAt: 1_700_000_000_000,
      lastAttemptAt: 1_700_000_000_000,
      lastError: null,
      waitingForTurn: false,
      conflict: null,
    },
    ...overrides,
  };
}

describe('VaultSettingsView', () => {
  it('renders Search & Semantic Embeddings progress, degraded error, Retry button, General, AI, Git Sync, and Calendar sections', () => {
    const vault = makeVault();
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

    expect(html).toContain('data-testid="vault-settings-page"');
    expect(html).toContain('Vault Settings');
    expect(html).toContain('Wiki &amp; Learning');
    expect(html).toContain('data-testid="vault-settings-knowledge-section"');
    expect(html).toContain('data-testid="vault-settings-knowledge-enabled"');
    expect(html).toContain('data-testid="vault-settings-knowledge-scaffold"');
    expect(html).toContain('Initialize Starter Folders &amp; ML Roadmap');
    expect(html).toContain('data-testid="vault-settings-feed-sources"');
    expect(html).toContain('data-testid="vault-settings-knowledge-cron"');
    expect(html).toContain('Search &amp; Semantic Embeddings');
    expect(html).toContain('32 / 498 chunks embedded (6%)');
    expect(html).toContain('http://omniroute:20128/v1');
    expect(html).toContain('data-testid="vault-settings-retry-index"');
    expect(html).toContain('Retry indexing');
    expect(html).toContain('General');
    expect(html).toContain('Quick Capture inbox folder');
    expect(html).toContain('AI &amp; Agent Edits');
    expect(html).toContain('Git Sync');
    expect(html).toContain('Calendar');
    expect(html).toContain('Editor');
    expect(html).toContain('data-testid="vault-settings-inline-completion-toggle"');
    expect(html).toContain('data-testid="vault-settings-note-autocomplete-mode"');
    expect(html).toContain('data-testid="vault-settings-note-dictation-cleanup-mode"');
    expect(html).toContain('Inherit host setting');
  });

  it('PA-319: reflects per-vault dictation LLM cleanup override options (inherit, off lockdown, on-stop, live)', () => {
    const lockedVault = makeVault({ noteDictationCleanupMode: 'off' });
    const lockedHtml = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('local', '')}>
        <VaultSettingsView
          vaultId={lockedVault.id}
          vault={lockedVault}
          entries={[]}
          vaultConfig={null}
          refreshNonce={0}
          onNavigateNote={vi.fn()}
          onApiError={vi.fn()}
        />
      </HostProvider>,
    );
    expect(lockedHtml).toContain('data-testid="vault-settings-note-dictation-cleanup-mode"');
    expect(lockedHtml).toContain('Off (locked — never send dictated text to an LLM)');
    expect(lockedHtml).toContain('On stop (clean up once after stopping dictation)');
    expect(lockedHtml).toContain('Live (rolling background cleanup while dictating)');
    expect(lockedHtml).toContain('<option value="off" selected="">');

    const liveVault = makeVault({ noteDictationCleanupMode: 'live' });
    const liveHtml = renderToStaticMarkup(
      <HostProvider endpoint={hostEndpoint('local', '')}>
        <VaultSettingsView
          vaultId={liveVault.id}
          vault={liveVault}
          entries={[]}
          vaultConfig={null}
          refreshNonce={0}
          onNavigateNote={vi.fn()}
          onApiError={vi.fn()}
        />
      </HostProvider>,
    );
    expect(liveHtml).toContain('<option value="live" selected="">');
  });

  it('omits Git Sync for non-git vaults and shows Hybrid ready when all chunks are embedded', () => {
    const vault = makeVault({
      isGitRepo: false,
      syncStatus: undefined,
      indexStatus: {
        mode: 'embeddings',
        state: 'idle',
        chunkCount: 100,
        embeddedCount: 100,
        pendingEmbeddings: 0,
        embeddingConfigured: true,
        embeddingBaseUrl: 'http://omniroute:20128/v1',
        embeddingModelId: 'embedding',
        degradedError: null,
      },
    });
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

    expect(html).toContain('Hybrid ready');
    expect(html).toContain('100 / 100 chunks embedded (100%)');
    expect(html).not.toContain('data-testid="vault-settings-retry-index"');
    expect(html).not.toContain('Git Sync');
  });
});
