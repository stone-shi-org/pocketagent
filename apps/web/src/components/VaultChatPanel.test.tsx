import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NoteVaultInfo } from '@pocketagent/protocol';
import { AgentPane, shouldCaptureAgentVoice, shouldPlayAgentTts } from './AgentPane.js';
import { ChatPreviewPane } from './ChatPreviewPane.js';
import { PlannerChatPane, resolveEffectiveAutoApproveWorkspace } from './PlannerChatPane.js';
import {
  VaultChatPanel,
  computeVaultAggregateDot,
  resolvePromoteToFullTab,
} from './VaultChatPanel.js';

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
    indexStatus: {
      mode: 'keyword',
      state: 'idle',
      chunkCount: 10,
      embeddedCount: 0,
      pendingEmbeddings: 0,
      embeddingConfigured: false,
      embeddingBaseUrl: '',
      embeddingModelId: '',
      degradedError: null,
    },
    autoApproveEdits: false,
    versionStoreAvailable: true,
    inboxDir: 'inbox',
    defaultWorktreeMode: 'none',
    isGitRepo: true,
    gitBranch: 'main',
    gitStatus: 'clean',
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

describe('PA-191 extracted panes (AgentPane, PlannerChatPane, ChatPreviewPane, VaultChatPanel)', () => {
  const sampleContext = {
    notePath: 'Projects/Roadmap.md',
    includeNotePath: true,
    selection: {
      notePath: 'Projects/Roadmap.md',
      text: 'Selected roadmap line.',
      startLine: 4,
      endLine: 5,
    },
    includeSelection: true,
  };
  const vaultFiles = ['Welcome.md', 'Projects/Roadmap.md', 'Meeting Notes/Q4 Plan.md'];

  it('renders AgentPane in both full-page and embedded vault-panel modes with note context and @note autocomplete wired', () => {
    const fullHtml = renderToStaticMarkup(
      <AgentPane
        sessionId="sess-full-1"
        embedded={false}
        onBack={vi.fn()}
        onApiError={vi.fn()}
        onResumed={vi.fn()}
      />,
    );
    expect(fullHtml).toContain('aria-label="Back to sessions"');
    expect(fullHtml).not.toContain('agent-pane--embedded');

    const storage = new Map<string, string>();
    const fakeSessionStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    };
    const originalStorage = globalThis.sessionStorage;
    (globalThis as unknown as { sessionStorage: typeof fakeSessionStorage }).sessionStorage = fakeSessionStorage;

    try {
      fakeSessionStorage.setItem('pocketagent:draft:sess-emb-1', 'Check @Road');
      const embeddedHtml = renderToStaticMarkup(
        <AgentPane
          sessionId="sess-emb-1"
          embedded
          active
          workspaceFiles={vaultFiles}
          noteContext={sampleContext}
          vaultRootPath="/data/vaults/personal"
          onBack={vi.fn()}
          onApiError={vi.fn()}
          onResumed={vi.fn()}
        />,
      );
      expect(embeddedHtml).toContain('agent-pane--embedded');
      expect(embeddedHtml).not.toContain('aria-label="Back to sessions"');
      // @note autocomplete dropdown is wired into PromptBox from `workspaceFiles`
      expect(embeddedHtml).toContain('aria-label="Workspace files"');
      expect(embeddedHtml).toContain('@Projects/Roadmap.md');

      // When not actively typing an `@` trigger, note & selection context chips render
      fakeSessionStorage.setItem('pocketagent:draft:sess-emb-2', 'Explain this');
      const embeddedChipsHtml = renderToStaticMarkup(
        <AgentPane
          sessionId="sess-emb-2"
          embedded
          active
          workspaceFiles={vaultFiles}
          noteContext={sampleContext}
          vaultRootPath="/data/vaults/personal"
          onBack={vi.fn()}
          onApiError={vi.fn()}
          onResumed={vi.fn()}
        />,
      );
      expect(embeddedChipsHtml).toContain('aria-label="Current note context"');
      expect(embeddedChipsHtml).toContain('L4–5');
    } finally {
      if (originalStorage !== undefined) {
        globalThis.sessionStorage = originalStorage;
      } else {
        delete (globalThis as unknown as { sessionStorage?: unknown }).sessionStorage;
      }
    }
  });

  it('renders PlannerChatPane in full-page and embedded modes, preserving standing auto-approve disclosure and wiring vaultFiles', () => {
    const fullHtml = renderToStaticMarkup(
      <PlannerChatPane
        chatId="pchat-full-1"
        embedded={false}
        onBack={vi.fn()}
        onApiError={vi.fn()}
      />,
    );
    expect(fullHtml).toContain('aria-label="Back"');
    expect(fullHtml).toContain('aria-label="Attach workspace"');
    expect(fullHtml).not.toContain('planner-chat-pane--embedded');

    const storage = new Map<string, string>();
    const fakeSessionStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    };
    const originalStorage = globalThis.sessionStorage;
    (globalThis as unknown as { sessionStorage: typeof fakeSessionStorage }).sessionStorage = fakeSessionStorage;

    try {
      fakeSessionStorage.setItem('pocketagent:draft:planner_pchat-emb-1', 'Update @Road');
      const embeddedHtml = renderToStaticMarkup(
        <PlannerChatPane
          chatId="pchat-emb-1"
          embedded
          active
          lockedDocWorkspaceId="vault-1"
          vaultInfo={{
            name: 'Personal Notes',
            autoApproveEdits: true,
            versionStoreAvailable: true,
          }}
          vaultFiles={vaultFiles}
          noteContext={sampleContext}
          onBack={vi.fn()}
          onApiError={vi.fn()}
        />,
      );
      expect(embeddedHtml).toContain('planner-chat-pane--embedded');
      expect(embeddedHtml).not.toContain('aria-label="Back"');
      // PA-143 standing auto-approve disclosure is rendered immediately when enabled
      expect(embeddedHtml).toContain('Auto-approve edits is enabled');
      expect(embeddedHtml).toContain('Personal Notes');
      // Locked workspace hides the workspace switcher dropdown trigger
      expect(embeddedHtml).not.toContain('aria-label="Attach workspace"');
      expect(embeddedHtml).not.toContain('aria-label="Switch or detach workspace"');
      // `@note` autocomplete receives `vaultFiles`
      expect(embeddedHtml).toContain('aria-label="Workspace files"');
      expect(embeddedHtml).toContain('@Projects/Roadmap.md');
    } finally {
      if (originalStorage !== undefined) {
        globalThis.sessionStorage = originalStorage;
      } else {
        delete (globalThis as unknown as { sessionStorage?: unknown }).sessionStorage;
      }
    }
  });

  it('renders ChatPreviewPane in embedded mode with note context chips and no full-page Back button', () => {
    const html = renderToStaticMarkup(
      <ChatPreviewPane
        conversationId="conv-1"
        embedded
        workspaceFiles={vaultFiles}
        noteContext={sampleContext}
        vaultRootPath="/data/vaults/personal"
        onBack={vi.fn()}
        onStarted={vi.fn()}
        onApiError={vi.fn()}
      />,
    );
    expect(html).toContain('agent-pane--embedded');
    expect(html).not.toContain('aria-label="Back to sessions"');
    expect(html).toContain('aria-label="Current note context"');
    expect(html).toContain('L4–5');
  });

  it('renders VaultChatPanel with both chat kind filters and no terminal transport affordance', () => {
    const html = renderToStaticMarkup(
      <VaultChatPanel
        vault={makeVault()}
        vaultFiles={vaultFiles}
        noteContext={sampleContext}
        onDismissNoteChip={vi.fn()}
        onDismissSelectionChip={vi.fn()}
        onRestoreNoteChip={vi.fn()}
        panelVisible
        onVaultUpdated={vi.fn()}
        onOpenNote={vi.fn()}
        onOpenDiff={vi.fn()}
        onOpenFullSession={vi.fn()}
        onOpenFullPlannerChat={vi.fn()}
        onClose={vi.fn()}
        onApiError={vi.fn()}
      />,
    );
    expect(html).toContain('Vault AI chats');
    expect(html).toContain('Coding (0)');
    expect(html).toContain('Pocket Agent (0)');
    expect(html).not.toContain('Terminal');
  });

  it('gates voice capture and TTS playback strictly on pane `active` so two copies of the same chat never double-capture or double-speak (MF-1)', () => {
    // Scenario: session S is mounted in BOTH the vault panel and a full desktop tab,
    // with server voice mode enabled (`voiceModeEnabled = true`).
    // Step 1: Vault panel is active, full tab is hidden -> only vault panel captures/speaks.
    expect(shouldCaptureAgentVoice(true, true)).toBe(true);
    expect(shouldPlayAgentTts(true)).toBe(true);
    expect(shouldCaptureAgentVoice(false, true)).toBe(false);
    expect(shouldPlayAgentTts(false)).toBe(false);

    // Step 2: Server voice mode off -> neither copy captures mic.
    expect(shouldCaptureAgentVoice(true, false)).toBe(false);
    expect(shouldCaptureAgentVoice(false, false)).toBe(false);

    // Promoting a chat from the side panel to a full desktop tab returns a target
    // so `VaultChatPanel.openCurrentInFullTab` detaches the side-panel pane first.
    expect(resolvePromoteToFullTab({ kind: 'coding-session', sessionId: 's-1' }, true)).toEqual({
      kind: 'coding-session',
      sessionId: 's-1',
    });
    expect(resolvePromoteToFullTab({ kind: 'coding-session', sessionId: 's-1' }, false)).toBeNull();
    expect(resolvePromoteToFullTab({ kind: 'pocket', chatId: 'p-1' }, false)).toEqual({
      kind: 'pocket',
      chatId: 'p-1',
    });
    expect(
      resolvePromoteToFullTab({ kind: 'coding-preview', conversationId: 'c-1', cwd: '/v' }, true),
    ).toBeNull();
    expect(resolvePromoteToFullTab(null, true)).toBeNull();
  });

  it('prefers fresh server attachedDocWorkspace over stale page-load vaultInfo for the standing auto-approve warning (MF-2)', () => {
    const staleVaultInfo = {
      name: 'Personal Notes',
      autoApproveEdits: false,
      versionStoreAvailable: true,
    };

    // Before `attachedDocWorkspace` loads, `vaultInfo` is used as placeholder for the locked vault.
    expect(
      resolveEffectiveAutoApproveWorkspace(null, staleVaultInfo, 'vault-1', 'vault-1'),
    ).toEqual(staleVaultInfo);

    // Once `attachedDocWorkspace` arrives with auto-approve turned ON from a full-page chat or
    // another device, fresh server state MUST win over stale `vaultInfo` so the warning appears!
    expect(
      resolveEffectiveAutoApproveWorkspace(
        { name: 'Personal Notes', autoApproveEdits: true, versionStoreAvailable: true },
        staleVaultInfo,
        'vault-1',
        'vault-1',
      ),
    ).toEqual({
      name: 'Personal Notes',
      autoApproveEdits: true,
      versionStoreAvailable: true,
    });

    // Conversely, turning auto-approve OFF remotely clears the warning even if `vaultInfo` was true.
    expect(
      resolveEffectiveAutoApproveWorkspace(
        { name: 'Personal Notes', autoApproveEdits: false, versionStoreAvailable: true },
        { name: 'Personal Notes', autoApproveEdits: true, versionStoreAvailable: true },
        'vault-1',
        'vault-1',
      ),
    ).toEqual({
      name: 'Personal Notes',
      autoApproveEdits: false,
      versionStoreAvailable: true,
    });
  });

  it('ignores stale livePaneDot whenever the panel leaves the active chat view or detaches the pane (SF-5)', () => {
    expect(computeVaultAggregateDot(['idle'], 'chat', true, 'approval')).toBe('approval');
    expect(computeVaultAggregateDot(['idle'], 'list', true, 'approval')).toBe('idle');
    expect(computeVaultAggregateDot(['idle'], 'new', true, 'running')).toBe('idle');
    expect(computeVaultAggregateDot([], 'chat', false, 'running')).toBeNull();
  });
});
