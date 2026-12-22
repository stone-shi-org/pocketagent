import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NoteVaultCodingChat, NoteVaultInfo, PlannerChat } from '@pocketagent/protocol';
import { AgentPane, shouldCaptureAgentVoice, shouldPlayAgentTts } from './AgentPane.js';
import { ChatPreviewPane } from './ChatPreviewPane.js';
import { NoteDiffDialog } from './NoteDiffDialog.js';
import { mergePrefillDraft } from './PromptBox.js';
import {
  PlannerChatPane,
  resolveEffectiveAutoApproveWorkspace,
  shouldApplyWorkspaceFetch,
} from './PlannerChatPane.js';
import { Transcript } from './Transcript.js';
import { applyEvents, emptyTranscript } from '../agent/transcript.js';
import { VoiceOwnershipRegistry } from '../audio/voice-owner.js';
import {
  VaultChatPanel,
  computeVaultAggregateDot,
  isVaultChatClearable,
  matchesActiveVaultChat,
  planVaultChatClose,
  resolvePromoteToFullTab,
  vaultChatTargetOf,
  type UnifiedVaultChatRow,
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

  it('uses custom activeChatStore when provided (breakout isolation) without touching main chat-panel-pref (PA-263)', () => {
    const mainStorage = new Map<string, string>();
    mainStorage.set(
      'pocketagent:vault-chat-active:local:vault-1',
      JSON.stringify({ kind: 'coding-session', sessionId: 'main-sess-1' }),
    );
    const fakeLocalStorage = {
      getItem: (k: string) => mainStorage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mainStorage.set(k, v);
      },
      removeItem: (k: string) => {
        mainStorage.delete(k);
      },
    };
    const originalLocalStorage = globalThis.localStorage;
    (globalThis as unknown as { localStorage: typeof fakeLocalStorage }).localStorage = fakeLocalStorage;

    try {
      // Breakout panel with no active chat stays on chat list even though main app has `main-sess-1`.
      const saveSpy = vi.fn();
      const breakoutListHtml = renderToStaticMarkup(
        <VaultChatPanel
          vault={makeVault()}
          vaultFiles={vaultFiles}
          noteContext={sampleContext}
          onDismissNoteChip={vi.fn()}
          onDismissSelectionChip={vi.fn()}
          onRestoreNoteChip={vi.fn()}
          panelVisible
          activeChatStore={{ load: () => null, save: saveSpy }}
          onVaultUpdated={vi.fn()}
          onOpenNote={vi.fn()}
          onOpenDiff={vi.fn()}
          onOpenFullSession={vi.fn()}
          onOpenFullPlannerChat={vi.fn()}
          onClose={vi.fn()}
          onApiError={vi.fn()}
        />,
      );
      expect(breakoutListHtml).toContain('Vault AI chats');
      expect(breakoutListHtml).not.toContain('agent-pane--embedded');
      expect(saveSpy).not.toHaveBeenCalled();

      // Breakout panel seeded with its own Pocket Agent chat mounts PlannerChatPane with
      // current-note/selection context chips and the "Open chat in full view" promote button.
      const breakoutPocketHtml = renderToStaticMarkup(
        <VaultChatPanel
          vault={makeVault({ autoApproveEdits: true })}
          vaultFiles={vaultFiles}
          noteContext={sampleContext}
          onDismissNoteChip={vi.fn()}
          onDismissSelectionChip={vi.fn()}
          onRestoreNoteChip={vi.fn()}
          panelVisible
          activeChatStore={{
            load: () => ({ kind: 'pocket', chatId: 'breakout-pocket-1' }),
            save: saveSpy,
          }}
          onVaultUpdated={vi.fn()}
          onOpenNote={vi.fn()}
          onOpenDiff={vi.fn()}
          onOpenFullSession={vi.fn()}
          onOpenFullPlannerChat={vi.fn()}
          onClose={vi.fn()}
          onApiError={vi.fn()}
        />,
      );
      expect(breakoutPocketHtml).toContain('planner-chat-pane--embedded');
      expect(breakoutPocketHtml).toContain('Auto-approve edits is enabled');
      expect(breakoutPocketHtml).toContain('aria-label="Current note context"');
      expect(breakoutPocketHtml).toContain('L4–5');
      expect(breakoutPocketHtml).toContain('aria-label="Open chat in full view"');
      // Main app's persisted active chat was never overwritten.
      expect(mainStorage.get('pocketagent:vault-chat-active:local:vault-1')).toBe(
        JSON.stringify({ kind: 'coding-session', sessionId: 'main-sess-1' }),
      );
    } finally {
      if (originalLocalStorage !== undefined) {
        globalThis.localStorage = originalLocalStorage;
      } else {
        delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
      }
    }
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

  it('preserves full-page desktop tab voice across tab switches while silencing inactive embedded panels and duplicate copies (PA-191 re-review)', () => {
    const registry = new VoiceOwnershipRegistry();
    const fullNotify = vi.fn();
    const panelNotify = vi.fn();

    // 1. Standalone full-page desktop tab keeps owning voice/TTS even when switching away to another tab.
    const fullTab = registry.register('session:s-1', { active: true, embedded: false }, fullNotify);
    expect(fullTab.ownsVoice()).toBe(true);
    fullTab.update({ active: false, embedded: false });
    expect(fullTab.ownsVoice()).toBe(true);

    // 2. When a vault side-panel copy of the SAME session mounts and is active, ownership transfers to the panel
    //    and the background full tab is notified & silenced (no double mic or double TTS).
    const panel = registry.register('session:s-1', { active: true, embedded: true }, panelNotify);
    expect(panel.ownsVoice()).toBe(true);
    expect(fullTab.ownsVoice()).toBe(false);
    expect(fullNotify).toHaveBeenCalled();

    // 3. When the user switches to a third desktop tab (both hidden), the embedded panel yields and the full tab
    //    retakes single ownership without cutting off replies.
    panel.update({ active: false, embedded: true });
    expect(panel.ownsVoice()).toBe(false);
    expect(fullTab.ownsVoice()).toBe(true);

    // 4. Switching to the full tab keeps single ownership on the full tab.
    fullTab.update({ active: true, embedded: false });
    expect(fullTab.ownsVoice()).toBe(true);
    expect(panel.ownsVoice()).toBe(false);

    // 5. Releasing the full tab leaves an inactive embedded panel silent until it becomes active.
    fullTab.release();
    expect(panel.ownsVoice()).toBe(false);
    panel.update({ active: true, embedded: true });
    expect(panel.ownsVoice()).toBe(true);
    panel.release();
  });

  it('ignores stale workspace fetches that started before a newer local auto-approve toggle (PA-191 re-review)', () => {
    expect(shouldApplyWorkspaceFetch(0, 0)).toBe(true);
    expect(shouldApplyWorkspaceFetch(0, 1)).toBe(false);
    expect(shouldApplyWorkspaceFetch(2, 2)).toBe(true);
  });

  it('renders worktree changed-file chips without linking to the main checkout and opens NoteDiffDialog directly on inline worktree diffs (PA-191 re-review)', () => {
    const vaultRoot = '/data/vaults/personal';
    const wtCwd = `${vaultRoot}/.worktrees/reorg-topics`;
    const state = applyEvents(emptyTranscript(), [
      {
        kind: 'session_started',
        agentSessionId: 'agent-wt-1',
        model: 'claude-sonnet',
        cwd: wtCwd,
        tools: [],
        permissionMode: 'default',
      },
      { kind: 'user_prompt', id: 'u1', text: 'Reorganize Roadmap in worktree' },
      {
        kind: 'tool_use',
        id: 'tu1',
        name: 'Edit',
        summary: 'Edit Roadmap.md',
        filePath: `${wtCwd}/Projects/Roadmap.md`,
        input: { old_string: 'Draft', new_string: 'Final' },
      },
      { kind: 'tool_result', id: 'tr1', toolUseId: 'tu1', content: 'ok', truncated: false, isError: false },
      {
        kind: 'turn_complete',
        stopReason: 'end_turn',
        numTurns: 1,
        costUsd: 0.01,
        durationMs: 500,
        inputTokens: 100,
        outputTokens: 50,
        isError: false,
      },
    ]);

    const transcriptHtml = renderToStaticMarkup(
      <Transcript
        state={state}
        vaultRootPath={vaultRoot}
        sessionCwd={wtCwd}
        onOpenChangedFileNote={vi.fn()}
        onOpenChangedFileDiff={vi.fn()}
      />,
    );
    expect(transcriptHtml).toContain('Projects/Roadmap.md');
    expect(transcriptHtml).toContain('worktree: reorg-topics');
    // Must NOT render clickable link to main checkout's unmerged note
    expect(transcriptHtml).not.toContain('class="turn-changed-file-link"');
    // Must still render Diff button to inspect the worktree inline edit
    expect(transcriptHtml).toContain('class="turn-changed-file-diff-btn"');

    const diffHtml = renderToStaticMarkup(
      <NoteDiffDialog
        vaultId="vault-1"
        target={{
          relPath: 'Projects/Roadmap.md',
          inWorktree: true,
          worktreeBranch: 'reorg-topics',
          summary: 'Edited via Edit',
          inlineDiffs: [{ toolName: 'Edit', before: 'Draft', after: 'Final' }],
        }}
        onOpenNote={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(diffHtml).toContain('Projects/Roadmap.md');
    expect(diffHtml).toContain('worktree (reorg-topics)');
    expect(diffHtml).toContain('Draft');
    expect(diffHtml).toContain('Final');
    // Must NOT offer "Open note" (which would open main checkout's copy)
    expect(diffHtml).not.toContain('Open note');
  });

  it('plans close/stop/clear decisions across Pocket Agent and coding chats in VaultChatPanel', () => {
    const makePocketRow = (
      overrides: Partial<PlannerChat> = {},
      dot: UnifiedVaultChatRow['dot'] = null,
    ): UnifiedVaultChatRow => {
      const chat = {
        id: 'p-1',
        workspaceId: 'ws-1',
        workspaceName: 'Pocket Agent',
        docWorkspaceId: 'vault-1',
        title: 'Score',
        createdAt: 1_700_000_000_000,
        lastActivityAt: 1_700_000_100_000,
        pinned: false,
        ...overrides,
      } as PlannerChat;
      return {
        kind: 'pocket',
        id: `pocket:${chat.id}`,
        title: chat.title ?? 'Untitled chat',
        updatedAt: chat.lastActivityAt,
        dot,
        chat,
      };
    };

    const makeCodingRow = (
      overrides: Partial<NoteVaultCodingChat> = {},
      dot: UnifiedVaultChatRow['dot'] = null,
    ): UnifiedVaultChatRow => {
      const chat = {
        id: 'c-1',
        sessionId: 'sess-1',
        conversationId: 'conv-1',
        title: 'Redraw ASCII diagrams as SVG',
        agent: 'claude',
        agentDisplayName: 'Claude Code',
        updatedAt: 1_700_000_200_000,
        live: false,
        resuming: false,
        pinned: false,
        cwd: '/data/vaults/personal',
        worktreeBranch: null,
        ...overrides,
      } as NoteVaultCodingChat;
      return {
        kind: 'coding',
        id: `coding:${chat.id}`,
        title: chat.title,
        updatedAt: chat.updatedAt,
        dot,
        chat,
      };
    };

    // Idle unpinned chats close immediately and are eligible for bulk Clear
    const idlePocket = makePocketRow();
    expect(planVaultChatClose(idlePocket)).toEqual({ action: 'remove-now' });
    expect(isVaultChatClearable(idlePocket)).toBe(true);

    const finishedCoding = makeCodingRow();
    expect(planVaultChatClose(finishedCoding)).toEqual({ action: 'remove-now' });
    expect(isVaultChatClearable(finishedCoding)).toBe(true);

    // Pinned chats require confirmation and are skipped by bulk Clear
    const pinnedPocket = makePocketRow({ pinned: true });
    expect(planVaultChatClose(pinnedPocket)).toMatchObject({
      action: 'confirm',
      title: 'Delete pinned chat?',
      stopFirst: false,
    });
    expect(isVaultChatClearable(pinnedPocket)).toBe(false);

    const pinnedCoding = makeCodingRow({ pinned: true });
    expect(planVaultChatClose(pinnedCoding)).toMatchObject({
      action: 'confirm',
      title: 'Remove pinned chat?',
      stopFirst: false,
    });
    expect(isVaultChatClearable(pinnedCoding)).toBe(false);

    // Active Pocket Agent chats require confirmation and are skipped by bulk Clear
    const busyPocket = makePocketRow({}, 'running');
    expect(planVaultChatClose(busyPocket)).toMatchObject({
      action: 'confirm',
      title: 'Close active chat?',
      stopFirst: false,
    });
    expect(isVaultChatClearable(busyPocket)).toBe(false);

    const approvalPocket = makePocketRow({}, 'approval');
    expect(planVaultChatClose(approvalPocket)).toMatchObject({
      action: 'confirm',
      title: 'Close active chat?',
      stopFirst: false,
    });
    expect(isVaultChatClearable(approvalPocket)).toBe(false);

    // Live or resuming coding sessions require stop-first confirmation and are skipped by bulk Clear
    const liveCoding = makeCodingRow({ live: true }, 'running');
    expect(planVaultChatClose(liveCoding)).toMatchObject({
      action: 'confirm',
      title: 'Stop and close agent?',
      confirmLabel: 'Stop & close',
      stopFirst: true,
    });
    expect(isVaultChatClearable(liveCoding)).toBe(false);

    const resumingCoding = makeCodingRow({ resuming: true });
    expect(planVaultChatClose(resumingCoding)).toMatchObject({
      action: 'confirm',
      stopFirst: true,
    });
    expect(isVaultChatClearable(resumingCoding)).toBe(false);

    // Active chat matching handles pocket, coding-session, and coding-preview refs
    const pocketTarget = vaultChatTargetOf(idlePocket);
    const codingTarget = vaultChatTargetOf(finishedCoding);
    expect(matchesActiveVaultChat(null, pocketTarget)).toBe(false);
    expect(matchesActiveVaultChat({ kind: 'pocket', chatId: 'p-1' }, pocketTarget)).toBe(true);
    expect(matchesActiveVaultChat({ kind: 'pocket', chatId: 'p-2' }, pocketTarget)).toBe(false);
    expect(matchesActiveVaultChat({ kind: 'coding-session', sessionId: 'sess-1' }, codingTarget)).toBe(
      true,
    );
    expect(
      matchesActiveVaultChat(
        { kind: 'coding-preview', conversationId: 'conv-1', cwd: '/data/vaults/personal' },
        codingTarget,
      ),
    ).toBe(true);
    expect(matchesActiveVaultChat({ kind: 'coding-session', sessionId: 'sess-other' }, codingTarget)).toBe(
      false,
    );
  });

  it('renders active-chat delete/remove button in VaultChatPanel header bar', () => {
    const pocketHtml = renderToStaticMarkup(
      <VaultChatPanel
        vault={makeVault()}
        vaultFiles={vaultFiles}
        noteContext={sampleContext}
        onDismissNoteChip={vi.fn()}
        onDismissSelectionChip={vi.fn()}
        onRestoreNoteChip={vi.fn()}
        panelVisible
        activeChatStore={{
          load: () => ({ kind: 'pocket', chatId: 'p-1' }),
          save: vi.fn(),
        }}
        onVaultUpdated={vi.fn()}
        onOpenNote={vi.fn()}
        onOpenDiff={vi.fn()}
        onOpenFullSession={vi.fn()}
        onOpenFullPlannerChat={vi.fn()}
        onClose={vi.fn()}
        onApiError={vi.fn()}
      />,
    );
    expect(pocketHtml).toContain('aria-label="Delete chat"');

    const previewHtml = renderToStaticMarkup(
      <VaultChatPanel
        vault={makeVault()}
        vaultFiles={vaultFiles}
        noteContext={sampleContext}
        onDismissNoteChip={vi.fn()}
        onDismissSelectionChip={vi.fn()}
        onRestoreNoteChip={vi.fn()}
        panelVisible
        activeChatStore={{
          load: () => ({ kind: 'coding-preview', conversationId: 'conv-1', cwd: '/data/vaults/personal' }),
          save: vi.fn(),
        }}
        onVaultUpdated={vi.fn()}
        onOpenNote={vi.fn()}
        onOpenDiff={vi.fn()}
        onOpenFullSession={vi.fn()}
        onOpenFullPlannerChat={vi.fn()}
        onClose={vi.fn()}
        onApiError={vi.fn()}
      />,
    );
    expect(previewHtml).toContain('aria-label="Remove chat from list"');
  });

  it('PA-332: hides Knowledge Studio quick actions by default and shows all 5 chips when knowledgeEnabled is true', () => {
    const disabledHtml = renderToStaticMarkup(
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
    expect(disabledHtml).not.toContain('data-testid="vault-chat-knowledge-actions"');
    expect(disabledHtml).not.toContain('Ingest checked');

    const enabledHtml = renderToStaticMarkup(
      <VaultChatPanel
        vault={makeVault()}
        vaultFiles={vaultFiles}
        noteContext={sampleContext}
        knowledgeEnabled
        activeNotePath="curriculum/track-1/01-attention.md"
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
    expect(enabledHtml).toContain('data-testid="vault-chat-knowledge-actions"');
    expect(enabledHtml).toContain('Ingest checked');
    expect(enabledHtml).toContain('Start 20m study');
    expect(enabledHtml).toContain('Quiz me on note');
    expect(enabledHtml).toContain('File answer to wiki');
    expect(enabledHtml).toContain('Lint in worktree');
  });

  it('PA-332: mergePrefillDraft preserves an existing composer draft instead of overwriting it', () => {
    expect(mergePrefillDraft('', 'Quiz me on attention')).toBe('Quiz me on attention');
    expect(mergePrefillDraft('   ', 'Quiz me on attention')).toBe('Quiz me on attention');
    expect(mergePrefillDraft('My work-in-progress note draft', 'Quiz me on attention')).toBe(
      'My work-in-progress note draft\n\nQuiz me on attention',
    );
    expect(
      mergePrefillDraft('My draft\n\nQuiz me on attention', 'Quiz me on attention'),
    ).toBe('My draft\n\nQuiz me on attention');
  });
});
