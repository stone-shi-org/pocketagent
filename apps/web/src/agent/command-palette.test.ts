import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  NoteVaultInfo,
  PlannerChat,
  PlannerWorkspace,
  ProjectInfo,
} from '@pocketagent/protocol';
import {
  MAX_COMMAND_PALETTE_PAYLOAD_BYTES,
  buildCommandPaletteItemId,
  buildCommandPaletteItems,
  installCommandPaletteResyncReset,
  resetCommandPaletteSyncState,
  subscribeCommandPaletteResync,
  syncNativeCommandPaletteIndex,
} from './command-palette.js';
import {
  NATIVE_COMMAND_PALETTE_RESYNC_EVENT,
  utf8ByteLength,
  type NativeCommandPaletteItem,
  type PocketAgentNativeBridge,
} from '../native-bridge.js';

function installMockNativeBridge(commandPaletteEnabled: boolean) {
  const target = new EventTarget();
  const addSpy = vi.spyOn(target, 'addEventListener');
  const removeSpy = vi.spyOn(target, 'removeEventListener');
  const syncCommandPaletteIndex = vi.fn();
  const bridge: PocketAgentNativeBridge = {
    platform: 'ipados',
    appVersion: '0.1.0',
    serverId: 'srv-uuid-1',
    capabilities: {
      localNotify: true,
      apns: false,
      multiWindow: true,
      audioSession: true,
      pencilKit: false,
      pdfInk: false,
      liveActivities: false,
      documentScanner: false,
      spotlight: false,
      haptics: true,
      nativeChrome: true,
      quickLook: false,
      commandPalette: commandPaletteEnabled,
      nativeDrop: false,
      offlineNotes: false,
      voiceMode: false,
      spokenCues: false,
      attentionInbox: false,
      liveTextScanner: false,
      pipStatusMonitor: false,
      diffViewer: false,
      terminalControls: false,
    },
    setAudioActive: () => {},
    notify: () => {},
    openWindow: () => {},
    setTerminalFocused: () => {},
    openServerSwitcher: () => {},
    syncCommandPaletteIndex,
  };
  const win = {
    __pocketAgentNative: bridge,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  };
  (globalThis as unknown as { window: unknown }).window = win;
  return { syncCommandPaletteIndex, win, addSpy, removeSpy };
}

describe('command-palette (PA-352)', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    resetCommandPaletteSyncState();
  });

  afterEach(() => {
    resetCommandPaletteSyncState();
    (globalThis as unknown as { window: unknown }).window = originalWindow;
    vi.restoreAllMocks();
  });

  it('builds collision-free opaque SHA-256 IDs for CJK and non-ASCII entities', () => {
    const id1 = buildCommandPaletteItemId('note', ['local', 'v1', '笔记/深度学习.md']);
    const id2 = buildCommandPaletteItemId('note', ['local', 'v1', '笔记/机器学习.md']);
    expect(id1).not.toBe(id2);
    expect(id1).toMatch(/^note:[0-9a-f]{32}$/);
    expect(id1).not.toContain('深度学习');
  });

  it('collects hosts, recent notes, recent sessions, Pocket Agents, and vaults within the 64 KB bridge budget', () => {
    const project = {
      cwd: '/src/pocketagent',
      name: 'pocketagent',
      workspaceLabel: 'pocketagent',
      isGitRepo: true,
      gitBranch: 'main',
      gitStatus: null,
      hidden: false,
      isWorkspace: true,
      chats: [
        {
          id: 'sess-old',
          sessionId: 'sess-old',
          conversationId: 'conv-old',
          title: 'Older Session',
          agent: 'claude',
          agentDisplayName: 'Claude',
          transport: 'structured',
          status: 'idle',
          live: true,
          updatedAt: 100,
          messageCount: 3,
          directoryBusy: false,
          busySince: null,
          adoptTargetId: null,
          cronJobId: null,
          webhookId: null,
          plannerChatId: null,
          rateLimit: null,
        },
        {
          id: 'sess-new',
          sessionId: 'sess-new',
          conversationId: 'conv-new',
          title: 'Fix Command Palette',
          agent: 'claude',
          agentDisplayName: 'Claude',
          transport: 'structured',
          status: 'idle',
          live: true,
          updatedAt: 500,
          messageCount: 5,
          directoryBusy: false,
          busySince: null,
          adoptTargetId: null,
          cronJobId: null,
          webhookId: null,
          plannerChatId: null,
          rateLimit: null,
        },
      ],
      cronJobs: [],
      webhooks: [],
      queuedRuns: [],
      worktrees: [],
    } as unknown as ProjectInfo;

    const vault = { id: 'vault-ml', name: 'ML Wiki' } as unknown as NoteVaultInfo;
    const workspace = { id: 'ws-research', name: 'Research Agent' } as unknown as PlannerWorkspace;
    const plannerChat = {
      id: 'pchat-1',
      workspaceId: 'ws-research',
      workspaceName: 'Research Agent',
      title: 'Attention Paper Review',
      lastModelId: null,
      createdAt: 100,
      lastActivityAt: 400,
    } as unknown as PlannerChat;

    const items = buildCommandPaletteItems({
      hosts: [
        {
          hostId: 'dev01',
          label: 'Dev Box',
          projects: [project],
          vaults: [vault],
          workspaces: [workspace],
          plannerChats: [plannerChat],
        },
        {
          hostId: 'mbp',
          label: 'MacBook Pro',
          projects: [],
          vaults: [],
          workspaces: [],
          plannerChats: [],
        },
      ],
      recentNotes: [
        { hostId: 'dev01', vaultId: 'vault-ml', notePath: 'curriculum/01-backprop.md' },
      ],
      serverId: 'srv-uuid-1',
    });

    expect(items.some((i) => i.kind === 'host' && i.title === 'Dev Box' && i.route === '#/h/dev01')).toBe(true);
    expect(items.some((i) => i.kind === 'host' && i.title === 'MacBook Pro' && i.route === '#/h/mbp')).toBe(true);
    expect(
      items.some(
        (i) =>
          i.kind === 'note' &&
          i.title === '01-backprop' &&
          i.route === '#/h/dev01/notes/vault-ml/curriculum%2F01-backprop.md',
      ),
    ).toBe(true);
    const sessions = items.filter((i) => i.kind === 'session');
    expect(sessions.map((s) => s.title)).toEqual(['Fix Command Palette', 'Older Session']);
    expect(sessions[0]!.route).toBe('#/h/dev01/s/sess-new');
    expect(
      items.some((i) => i.kind === 'agent' && i.title === 'Research Agent'),
    ).toBe(true);
    expect(
      items.some(
        (i) =>
          i.kind === 'agent' &&
          i.title === 'Attention Paper Review' &&
          i.route === '#/h/dev01/planner/pchat-1',
      ),
    ).toBe(true);

    const bytes = utf8ByteLength(
      JSON.stringify({ type: 'syncCommandPaletteIndex', serverId: 'srv-uuid-1', items }),
    );
    expect(bytes).toBeLessThanOrEqual(MAX_COMMAND_PALETTE_PAYLOAD_BYTES);
  });

  it('deduplicates consecutive syncs and resets cleanly on ref-counted pocketagent:native-command-palette-resync', () => {
    const disabled = installMockNativeBridge(false);
    const unsubDisabled = installCommandPaletteResyncReset();
    syncNativeCommandPaletteIndex([{ id: 'h:1', kind: 'host', title: 'Host', route: '#/h/1' }]);
    expect(disabled.syncCommandPaletteIndex).not.toHaveBeenCalled();
    expect(disabled.addSpy).not.toHaveBeenCalled();
    unsubDisabled();

    const enabled = installMockNativeBridge(true);
    const items: NativeCommandPaletteItem[] = [
      { id: 'h:1', kind: 'host', title: 'Host', route: '#/h/1' },
    ];
    const unsubApp = installCommandPaletteResyncReset();
    const unsubFleet = subscribeCommandPaletteResync(() => {
      syncNativeCommandPaletteIndex(items);
    });
    expect(enabled.addSpy).toHaveBeenCalledTimes(1);

    syncNativeCommandPaletteIndex(items);
    syncNativeCommandPaletteIndex(items);
    expect(enabled.syncCommandPaletteIndex).toHaveBeenCalledTimes(1);

    enabled.win.dispatchEvent(
      new CustomEvent(NATIVE_COMMAND_PALETTE_RESYNC_EVENT, { detail: { reason: 'unlocked' } }),
    );
    expect(enabled.syncCommandPaletteIndex).toHaveBeenCalledTimes(2);

    unsubFleet();
    expect(enabled.removeSpy).not.toHaveBeenCalled();
    unsubApp();
    expect(enabled.removeSpy).toHaveBeenCalledTimes(1);
  });
});
