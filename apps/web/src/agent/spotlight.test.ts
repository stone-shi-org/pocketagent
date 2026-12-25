import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteVaultInfo, PlannerWorkspace, ProjectInfo } from '@pocketagent/protocol';
import type { PocketAgentNativeBridge } from '../native-bridge.js';
import {
  MAX_SPOTLIGHT_ITEMS,
  buildSpotlightItems,
  resetSpotlightSyncState,
  syncNativeSpotlightItems,
} from './spotlight.js';

function installBridge(spotlight: boolean, serverId = 'srv-uuid-1') {
  const syncSpotlightItems = vi.fn();
  const bridge: PocketAgentNativeBridge = {
    platform: 'ios',
    appVersion: '0.1.0',
    serverId,
    capabilities: {
      localNotify: true,
      apns: false,
      multiWindow: false,
      audioSession: true,
      pencilKit: false,
      liveActivities: false,
      documentScanner: false,
      spotlight,
      haptics: false,
      nativeChrome: false,
    },
    setAudioActive: vi.fn(),
    notify: vi.fn(),
    openWindow: vi.fn(),
    setTerminalFocused: vi.fn(),
    openServerSwitcher: vi.fn(),
    syncSpotlightItems,
  };
  (globalThis as unknown as { window: unknown }).window = { __pocketAgentNative: bridge };
  return { syncSpotlightItems };
}

describe('spotlight sync (PA-349)', () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    resetSpotlightSyncState();
  });

  afterEach(() => {
    resetSpotlightSyncState();
    (globalThis as unknown as { window: unknown }).window = originalWindow;
  });

  it('builds strictly non-sensitive titles and opaque routes capped at 100 items', () => {
    const projects: ProjectInfo[] = [
      {
        cwd: '/data/src/pocketagent',
        name: 'PocketAgent',
        sessions: [],
        conversations: [],
      } as unknown as ProjectInfo,
    ];
    const vaults: NoteVaultInfo[] = [
      {
        id: 'vault-1',
        name: 'Personal Notes',
      } as unknown as NoteVaultInfo,
    ];
    const workspaces: PlannerWorkspace[] = [
      {
        id: 'ws-ops',
        path: '/data/ws/ops',
        name: 'Ops Workspace',
      } as unknown as PlannerWorkspace,
    ];

    const items = buildSpotlightItems({
      hosts: [{ hostId: 'local', projects, vaults, workspaces }],
      recentNotes: [
        { hostId: 'local', vaultId: 'vault-1', notePath: 'Design/Architecture.md' },
        { hostId: 'local', vaultId: 'vault-1', notePath: 'Sketches/Whiteboard.ink.md' },
      ],
    });

    expect(items).toEqual([
      {
        id: 'note:local:vault-1:Sketches/Whiteboard.ink.md',
        kind: 'note',
        title: 'Whiteboard',
        route: '#/notes/vault-1/Sketches%2FWhiteboard.ink.md',
      },
      {
        id: 'note:local:vault-1:Design/Architecture.md',
        kind: 'note',
        title: 'Architecture',
        route: '#/notes/vault-1/Design%2FArchitecture.md',
      },
      {
        id: 'vault:local:vault-1',
        kind: 'workspace',
        title: 'Personal Notes',
        route: '#/notes/vault-1',
      },
      {
        id: 'project:local:/data/src/pocketagent',
        kind: 'project',
        title: 'PocketAgent',
        route: '#/new/%2Fdata%2Fsrc%2Fpocketagent',
      },
      {
        id: 'workspace:local:ws-ops',
        kind: 'workspace',
        title: 'Ops Workspace',
        route: '#/planner',
      },
    ]);

    // Every emitted item contains ONLY the 4 allowed non-sensitive keys.
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual(['id', 'kind', 'route', 'title']);
    }

    // Hard cap at MAX_SPOTLIGHT_ITEMS (100).
    const manyNotes = Array.from({ length: 130 }, (_, idx) => ({
      hostId: 'local',
      vaultId: 'vault-1',
      notePath: `Note-${idx}.md`,
    }));
    const capped = buildSpotlightItems({ hosts: [{ hostId: 'local' }], recentNotes: manyNotes });
    expect(capped).toHaveLength(MAX_SPOTLIGHT_ITEMS);
  });

  it('is a strict no-op when spotlight capability is false and deduplicates identical syncs when true', () => {
    const disabled = installBridge(false);
    syncNativeSpotlightItems([
      { id: 'n1', kind: 'note', title: 'Plan', route: '#/notes/v1/Plan.md' },
    ]);
    expect(disabled.syncSpotlightItems).not.toHaveBeenCalled();

    const enabled = installBridge(true, 'srv-uuid-9');
    const items = [{ id: 'n1', kind: 'note' as const, title: 'Plan', route: '#/notes/v1/Plan.md' }];
    syncNativeSpotlightItems(items);
    syncNativeSpotlightItems(items);
    expect(enabled.syncSpotlightItems).toHaveBeenCalledTimes(1);
    expect(enabled.syncSpotlightItems).toHaveBeenCalledWith({
      serverId: 'srv-uuid-9',
      items,
    });

    resetSpotlightSyncState();
    syncNativeSpotlightItems(items);
    expect(enabled.syncSpotlightItems).toHaveBeenCalledTimes(2);
  });
});
