import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteVaultInfo, PlannerWorkspace, ProjectInfo } from '@pocketagent/protocol';
import {
  MAX_SPOTLIGHT_PAYLOAD_BYTES,
  MAX_SPOTLIGHT_ROUTE_LENGTH,
  NATIVE_SPOTLIGHT_RESYNC_EVENT,
  utf8ByteLength,
  type PocketAgentNativeBridge,
} from '../native-bridge.js';
import {
  MAX_SPOTLIGHT_ITEMS,
  buildSpotlightItemId,
  buildSpotlightItems,
  installSpotlightResyncReset,
  resetSpotlightSyncState,
  subscribeSpotlightResync,
  syncNativeSpotlightItems,
} from './spotlight.js';

function installBridge(spotlight: boolean, serverId = 'srv-uuid-1') {
  const syncSpotlightItems = vi.fn();
  const target = new EventTarget();
  const addSpy = vi.spyOn(target, 'addEventListener');
  const removeSpy = vi.spyOn(target, 'removeEventListener');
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
      pdfInk: false,
      liveActivities: false,
      documentScanner: false,
      spotlight,
      haptics: false,
      nativeChrome: false,
      quickLook: false,
      commandPalette: false,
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
    setAudioActive: vi.fn(),
    notify: vi.fn(),
    openWindow: vi.fn(),
    setTerminalFocused: vi.fn(),
    openServerSwitcher: vi.fn(),
    syncSpotlightItems,
  };
  const win = {
    __pocketAgentNative: bridge,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  };
  (globalThis as unknown as { window: unknown }).window = win;
  return { syncSpotlightItems, win, addSpy, removeSpy };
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

  it('builds strictly non-sensitive titles and opaque hashed IDs capped at 100 items', () => {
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
        id: buildSpotlightItemId('note', ['local', 'vault-1', 'Sketches/Whiteboard.ink.md']),
        kind: 'note',
        title: 'Whiteboard',
        route: '#/notes/vault-1/Sketches%2FWhiteboard.ink.md',
      },
      {
        id: buildSpotlightItemId('note', ['local', 'vault-1', 'Design/Architecture.md']),
        kind: 'note',
        title: 'Architecture',
        route: '#/notes/vault-1/Design%2FArchitecture.md',
      },
      {
        id: buildSpotlightItemId('vault', ['local', 'vault-1']),
        kind: 'workspace',
        title: 'Personal Notes',
        route: '#/notes/vault-1',
      },
      {
        id: buildSpotlightItemId('project', ['local', '/data/src/pocketagent']),
        kind: 'project',
        title: 'PocketAgent',
        route: '#/new/%2Fdata%2Fsrc%2Fpocketagent',
      },
      {
        id: buildSpotlightItemId('workspace', ['local', 'ws-ops']),
        kind: 'workspace',
        title: 'Ops Workspace',
        route: '#/planner',
      },
    ]);

    // Every emitted item contains ONLY the 4 allowed non-sensitive keys and uses an opaque hashed ID.
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual(['id', 'kind', 'route', 'title']);
      expect(item.id).toMatch(/^(note|vault|project|workspace):[0-9a-f]{32}$/);
      expect(item.id).not.toContain('/data/src/pocketagent');
      expect(item.id).not.toContain('Architecture.md');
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

  it('derives distinct opaque IDs for CJK note names and long shared-prefix project paths (Finding 2)', () => {
    const sharedPrefix =
      '/data/homes/operator/workspace/very-long-shared-organization-monorepo-prefix/services/platform';
    expect(sharedPrefix.length).toBeGreaterThan(64);
    const projectA = `${sharedPrefix}/billing-api`;
    const projectB = `${sharedPrefix}/search-indexer`;

    const items = buildSpotlightItems({
      hosts: [
        {
          hostId: 'local',
          projects: [
            { cwd: projectA, name: 'Billing API', sessions: [], conversations: [] } as unknown as ProjectInfo,
            { cwd: projectB, name: 'Search Indexer', sessions: [], conversations: [] } as unknown as ProjectInfo,
          ],
        },
      ],
      recentNotes: [
        { hostId: 'local', vaultId: 'vault-1', notePath: '中文.md' },
        { hostId: 'local', vaultId: 'vault-1', notePath: '日记.md' },
      ],
    });

    expect(items.map((item) => item.title)).toEqual([
      '日记',
      '中文',
      'Billing API',
      'Search Indexer',
    ]);
    const uniqueIds = new Set(items.map((item) => item.id));
    expect(uniqueIds.size).toBe(4);
    for (const item of items) {
      expect(item.id).toMatch(/^(note|project):[0-9a-f]{32}$/);
    }
    // Deterministic across invocations.
    expect(buildSpotlightItemId('note', ['local', 'vault-1', '中文.md'])).toBe(items[1]!.id);
    expect(buildSpotlightItemId('note', ['local', 'vault-1', '日记.md'])).toBe(items[0]!.id);
  });

  it('skips >512-char CJK encoded routes and secret-like titles without dropping valid siblings (Finding 1)', () => {
    // 58 Chinese characters -> percent-encodes to > 520 chars, exceeding the 512-char native cap.
    const longCjkPath = `${'中'.repeat(58)}.md`;
    const items = buildSpotlightItems({
      hosts: [
        {
          hostId: 'local',
          projects: [
            { cwd: '/src/ok', name: 'PocketAgent', sessions: [], conversations: [] } as unknown as ProjectInfo,
            { cwd: '/src/tok', name: 'pah_0123456789abcdef', sessions: [], conversations: [] } as unknown as ProjectInfo,
          ],
        },
      ],
      recentNotes: [
        { hostId: 'local', vaultId: 'v1', notePath: 'Valid.md' },
        { hostId: 'local', vaultId: 'v1', notePath: longCjkPath },
        { hostId: 'local', vaultId: 'v1', notePath: 'Bearer auth design.md' },
        { hostId: 'local', vaultId: 'v1', notePath: '-----BEGIN PRIVATE KEY-----.md' },
      ],
    });

    expect(items.map((item) => item.title)).toEqual(['Valid', 'PocketAgent']);
    for (const item of items) {
      expect(item.route.length).toBeLessThanOrEqual(MAX_SPOTLIGHT_ROUTE_LENGTH);
    }
  });

  it('trims 100 long-route items to fit within the 64 KB UTF-8 bridge cap by dropping lowest-priority items (Finding 1)', () => {
    // Build 100 valid items where each route is ~500 bytes + ~110-byte title + id -> ~70 KB total (> 64 KB).
    const longDir = 'd'.repeat(375);
    const manyLongNotes = Array.from({ length: 100 }, (_, idx) => ({
      hostId: 'local',
      vaultId: 'v1',
      notePath: `${longDir}/note-${String(idx).padStart(3, '0')}-${'t'.repeat(100)}.md`,
    }));
    const lowPriorityProjects: ProjectInfo[] = [
      { cwd: '/src/tail-project', name: 'Low Priority Project', sessions: [], conversations: [] } as unknown as ProjectInfo,
    ];

    const built = buildSpotlightItems({
      hosts: [{ hostId: 'local', projects: lowPriorityProjects }],
      recentNotes: manyLongNotes,
      serverId: 'srv-uuid-budget',
    });

    expect(built.length).toBeGreaterThan(50);
    expect(built.length).toBeLessThan(100);
    // Highest-priority most-recent note survives; lowest-priority project was trimmed off the tail.
    expect(built[0]!.title).toContain('note-099');
    expect(built.some((item) => item.title === 'Low Priority Project')).toBe(false);

    const payloadBytes = utf8ByteLength(
      JSON.stringify({ type: 'syncSpotlightItems', serverId: 'srv-uuid-budget', items: built }),
    );
    expect(payloadBytes).toBeLessThanOrEqual(MAX_SPOTLIGHT_PAYLOAD_BYTES);

    // Also verify syncNativeSpotlightItems itself trims raw hand-built arrays to <= 64 KB.
    const enabled = installBridge(true, 'srv-uuid-budget');
    const rawOversized = Array.from({ length: 100 }, (_, idx) => ({
      id: `note:${String(idx).padStart(32, '0')}`,
      kind: 'note' as const,
      title: `Priority Note ${idx} ${'x'.repeat(90)}`,
      route: `#/notes/v1/${'a'.repeat(480)}-${idx}.md`,
    }));
    expect(
      utf8ByteLength(
        JSON.stringify({ type: 'syncSpotlightItems', serverId: 'srv-uuid-budget', items: rawOversized }),
      ),
    ).toBeGreaterThan(MAX_SPOTLIGHT_PAYLOAD_BYTES);

    syncNativeSpotlightItems(rawOversized);
    expect(enabled.syncSpotlightItems).toHaveBeenCalledTimes(1);
    const sent = enabled.syncSpotlightItems.mock.calls[0]![0] as {
      serverId: string;
      items: typeof rawOversized;
    };
    expect(sent.items.length).toBeLessThan(100);
    expect(sent.items[0]!.id).toBe(rawOversized[0]!.id);
    expect(
      utf8ByteLength(JSON.stringify({ type: 'syncSpotlightItems', ...sent })),
    ).toBeLessThanOrEqual(MAX_SPOTLIGHT_PAYLOAD_BYTES);
  });

  it('is a strict no-op when spotlight capability is false, deduplicates identical syncs, and resends on pocketagent:native-spotlight-resync (Finding 3)', () => {
    const disabled = installBridge(false);
    const disabledResync = vi.fn();
    const unsubDisabled = subscribeSpotlightResync(disabledResync);
    expect(disabled.addSpy).not.toHaveBeenCalled();
    syncNativeSpotlightItems([
      { id: 'n1', kind: 'note', title: 'Plan', route: '#/notes/v1/Plan.md' },
    ]);
    expect(disabled.syncSpotlightItems).not.toHaveBeenCalled();
    unsubDisabled();

    const enabled = installBridge(true, 'srv-uuid-9');
    const items = [{ id: 'n1', kind: 'note' as const, title: 'Plan', route: '#/notes/v1/Plan.md' }];
    const unsub = subscribeSpotlightResync(() => {
      syncNativeSpotlightItems(items);
    });
    expect(enabled.addSpy).toHaveBeenCalledTimes(1);

    // Initial send + duplicate suppressed.
    syncNativeSpotlightItems(items);
    syncNativeSpotlightItems(items);
    expect(enabled.syncSpotlightItems).toHaveBeenCalledTimes(1);
    expect(enabled.syncSpotlightItems).toHaveBeenCalledWith({
      serverId: 'srv-uuid-9',
      items,
    });

    // Native fires resync when user enables Spotlight toggle -> signature cleared & immediately resent.
    enabled.win.dispatchEvent(
      new CustomEvent(NATIVE_SPOTLIGHT_RESYNC_EVENT, { detail: { reason: 'enabled' } }),
    );
    expect(enabled.syncSpotlightItems).toHaveBeenCalledTimes(2);

    // Native fires resync after App Lock unlocks -> signature cleared & immediately resent again.
    enabled.win.dispatchEvent(
      new CustomEvent(NATIVE_SPOTLIGHT_RESYNC_EVENT, { detail: { reason: 'unlocked' } }),
    );
    expect(enabled.syncSpotlightItems).toHaveBeenCalledTimes(3);

    unsub();
    expect(enabled.removeSpy).toHaveBeenCalledTimes(1);

    resetSpotlightSyncState();
    syncNativeSpotlightItems(items);
    expect(enabled.syncSpotlightItems).toHaveBeenCalledTimes(4);
  });

  it('resets lastSyncedSignature at app level even when useHostFleet is unmounted on phone detail routes (Round 2)', () => {
    // Strict no-op with zero listeners in regular browsers (no __pocketAgentNative).
    const regularTarget = new EventTarget();
    const regularAddSpy = vi.spyOn(regularTarget, 'addEventListener');
    (globalThis as unknown as { window: unknown }).window = {
      addEventListener: regularTarget.addEventListener.bind(regularTarget),
      removeEventListener: regularTarget.removeEventListener.bind(regularTarget),
      dispatchEvent: regularTarget.dispatchEvent.bind(regularTarget),
    };
    const unsubRegular = installSpotlightResyncReset();
    expect(regularAddSpy).not.toHaveBeenCalled();
    unsubRegular();

    // Strict no-op when spotlight capability is false.
    const disabled = installBridge(false);
    const unsubDisabled = installSpotlightResyncReset();
    expect(disabled.addSpy).not.toHaveBeenCalled();
    unsubDisabled();

    // App-level listener active while useHostFleet is unmounted: toggling Spotlight off/on
    // on a phone detail route resets lastSyncedSignature so the unchanged snapshot resends
    // as soon as the user navigates back and syncNativeSpotlightItems runs again.
    const enabled = installBridge(true, 'srv-detail');
    const items = [{ id: 'proj-1', kind: 'project' as const, title: 'PocketAgent', route: '#/new/%2Fsrc%2Fpa' }];
    const unsubApp = installSpotlightResyncReset();
    expect(enabled.addSpy).toHaveBeenCalledTimes(1);

    syncNativeSpotlightItems(items);
    syncNativeSpotlightItems(items);
    expect(enabled.syncSpotlightItems).toHaveBeenCalledTimes(1);

    // No useHostFleet subscriber mounted — native fires resync while on a detail route.
    enabled.win.dispatchEvent(
      new CustomEvent(NATIVE_SPOTLIGHT_RESYNC_EVENT, { detail: { reason: 'enabled' } }),
    );
    expect(enabled.syncSpotlightItems).toHaveBeenCalledTimes(1);

    // Returning to home syncs the exact same unchanged snapshot -> resent because signature was cleared!
    syncNativeSpotlightItems(items);
    expect(enabled.syncSpotlightItems).toHaveBeenCalledTimes(2);

    // When useHostFleet IS also mounted alongside App, both share a single window listener and
    // a resync event sends exactly once without leaving lastSyncedSignature cleared afterward.
    const unsubFleet = subscribeSpotlightResync(() => {
      syncNativeSpotlightItems(items);
    });
    expect(enabled.addSpy).toHaveBeenCalledTimes(1);
    enabled.win.dispatchEvent(
      new CustomEvent(NATIVE_SPOTLIGHT_RESYNC_EVENT, { detail: { reason: 'unlocked' } }),
    );
    expect(enabled.syncSpotlightItems).toHaveBeenCalledTimes(3);
    syncNativeSpotlightItems(items);
    expect(enabled.syncSpotlightItems).toHaveBeenCalledTimes(3);

    unsubFleet();
    expect(enabled.removeSpy).not.toHaveBeenCalled();
    unsubApp();
    expect(enabled.removeSpy).toHaveBeenCalledTimes(1);
  });
});
