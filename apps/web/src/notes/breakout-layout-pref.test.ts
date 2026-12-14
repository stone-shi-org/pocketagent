import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  breakoutLayoutStorageKey,
  clampBreakoutChatWidth,
  clampBreakoutTreeWidth,
  DEFAULT_BREAKOUT_CHAT_WIDTH,
  DEFAULT_BREAKOUT_LAYOUT_PREF,
  DEFAULT_BREAKOUT_TREE_WIDTH,
  isBreakoutChatVisible,
  loadBreakoutLayoutPref,
  MAX_BREAKOUT_CHAT_WIDTH,
  MAX_BREAKOUT_TREE_WIDTH,
  MIN_BREAKOUT_CHAT_WIDTH,
  MIN_BREAKOUT_TREE_WIDTH,
  parseBreakoutLayoutPref,
  saveBreakoutLayoutPref,
  serializeBreakoutLayoutPref,
  setBreakoutChatOpen,
  shouldPollVaultChatDot,
  toggleBreakoutChat,
  toggleBreakoutTree,
  toggleBreakoutZen,
  type BreakoutLayoutPref,
} from './breakout-layout-pref.js';
import type { StorageLike } from './unsaved-guard.js';

function createMemoryStorage(): StorageLike & { dump: () => Record<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

describe('breakout-layout-pref (PA-255 / PA-263)', () => {
  it('defaults chatOpen to false, chatWidth to default, and activeChat to null', () => {
    expect(DEFAULT_BREAKOUT_LAYOUT_PREF).toEqual({
      treeWidth: DEFAULT_BREAKOUT_TREE_WIDTH,
      treeCollapsed: false,
      zen: false,
      chatOpen: false,
      chatWidth: DEFAULT_BREAKOUT_CHAT_WIDTH,
      activeChat: null,
    });
  });

  it('round-trips tree, Zen, and AI chat prefs isolated per (hostId, vaultId)', () => {
    const storage = createMemoryStorage();
    const prefA: BreakoutLayoutPref = {
      treeWidth: 320,
      treeCollapsed: true,
      zen: false,
      chatOpen: true,
      chatWidth: 480,
      activeChat: { kind: 'pocket', chatId: 'pchat-1' },
    };
    const prefB: BreakoutLayoutPref = {
      treeWidth: 210,
      treeCollapsed: false,
      zen: true,
      chatOpen: false,
      chatWidth: 360,
      activeChat: { kind: 'coding-session', sessionId: 'sess-2' },
    };
    const prefC: BreakoutLayoutPref = {
      ...DEFAULT_BREAKOUT_LAYOUT_PREF,
      chatOpen: true,
      chatWidth: 520,
      activeChat: { kind: 'coding-preview', conversationId: 'conv-3', cwd: '/vault' },
    };

    saveBreakoutLayoutPref('local', 'vault-1', prefA, storage);
    saveBreakoutLayoutPref('local', 'vault-2', prefB, storage);
    saveBreakoutLayoutPref('dev02', 'vault-1', prefC, storage);

    expect(loadBreakoutLayoutPref('local', 'vault-1', storage)).toEqual(prefA);
    expect(loadBreakoutLayoutPref('local', 'vault-2', storage)).toEqual(prefB);
    expect(loadBreakoutLayoutPref('dev02', 'vault-1', storage)).toEqual(prefC);
    expect(loadBreakoutLayoutPref('local', 'missing', storage)).toEqual(
      DEFAULT_BREAKOUT_LAYOUT_PREF,
    );

    // Persists strictly under `pocketagent:breakout:<host>:<vault>` and never touches
    // the main app's `chat-panel-pref` keys.
    const keys = Object.keys(storage.dump());
    expect(keys.every((k) => k.startsWith('pocketagent:breakout:'))).toBe(true);
    expect(keys.some((k) => k.includes('vault-chat-'))).toBe(false);
  });

  it('uses distinct host+vault breakout keys that never collide with main sidebar prefs', () => {
    expect(breakoutLayoutStorageKey('dev01', 'v-1')).toBe('pocketagent:breakout:dev01:v-1');
    expect(breakoutLayoutStorageKey('', 'v-1')).toBe('pocketagent:breakout:local:v-1');
    expect(breakoutLayoutStorageKey('host/a', 'v:1')).toBe(
      'pocketagent:breakout:host%2Fa:v%3A1',
    );
  });

  it('upgrades legacy PA-255 prefs without chat fields by keeping chat collapsed by default', () => {
    const legacy = parseBreakoutLayoutPref(
      JSON.stringify({ treeWidth: 310, treeCollapsed: true, zen: false }),
    );
    expect(legacy).toEqual({
      treeWidth: 310,
      treeCollapsed: true,
      zen: false,
      chatOpen: false,
      chatWidth: DEFAULT_BREAKOUT_CHAT_WIDTH,
      activeChat: null,
    });
  });

  it('clamps out-of-range and non-finite treeWidth and chatWidth values and rejects invalid activeChat', () => {
    expect(clampBreakoutTreeWidth(Number.NaN)).toBe(DEFAULT_BREAKOUT_TREE_WIDTH);
    expect(clampBreakoutTreeWidth(40)).toBe(MIN_BREAKOUT_TREE_WIDTH);
    expect(clampBreakoutTreeWidth(999)).toBe(MAX_BREAKOUT_TREE_WIDTH);
    expect(clampBreakoutTreeWidth(299.6)).toBe(300);

    expect(clampBreakoutChatWidth(Number.NaN)).toBe(DEFAULT_BREAKOUT_CHAT_WIDTH);
    expect(clampBreakoutChatWidth(100)).toBe(MIN_BREAKOUT_CHAT_WIDTH);
    expect(clampBreakoutChatWidth(1500)).toBe(MAX_BREAKOUT_CHAT_WIDTH);
    expect(clampBreakoutChatWidth(455.4)).toBe(455);

    const parsed = parseBreakoutLayoutPref(
      JSON.stringify({
        treeWidth: 50,
        treeCollapsed: true,
        zen: true,
        chatOpen: true,
        chatWidth: 9999,
        activeChat: { kind: 'pocket', chatId: '' },
      }),
    );
    expect(parsed).toEqual({
      treeWidth: MIN_BREAKOUT_TREE_WIDTH,
      treeCollapsed: true,
      zen: true,
      chatOpen: true,
      chatWidth: MAX_BREAKOUT_CHAT_WIDTH,
      activeChat: null,
    });

    const serialized = serializeBreakoutLayoutPref({
      treeWidth: 1200,
      treeCollapsed: false,
      zen: true,
      chatOpen: true,
      chatWidth: 120,
      activeChat: { kind: 'coding-session', sessionId: 's-9' },
    });
    expect(JSON.parse(serialized)).toEqual({
      treeWidth: MAX_BREAKOUT_TREE_WIDTH,
      treeCollapsed: false,
      zen: true,
      chatOpen: true,
      chatWidth: MIN_BREAKOUT_CHAT_WIDTH,
      activeChat: { kind: 'coding-session', sessionId: 's-9' },
    });
  });

  it('toggles tree, chat, and Zen cleanly while preserving underlying state across Zen (PA-263)', () => {
    // Entering Zen hides both the tree and an open chat panel, and leaving Zen restores both.
    const openBeforeZen: BreakoutLayoutPref = {
      treeWidth: 280,
      treeCollapsed: true,
      zen: false,
      chatOpen: true,
      chatWidth: 500,
      activeChat: { kind: 'pocket', chatId: 'p-1' },
    };
    const inZen = toggleBreakoutZen(openBeforeZen);
    expect(inZen).toEqual({ ...openBeforeZen, zen: true });
    expect(isBreakoutChatVisible(inZen, true)).toBe(false);
    // Phone ignores desktop-only Zen flag.
    expect(isBreakoutChatVisible(inZen, false)).toBe(true);
    // Exiting Zen restores chatOpen: true and treeCollapsed: true.
    const afterZen = toggleBreakoutZen(inZen);
    expect(afterZen).toEqual(openBeforeZen);
    expect(isBreakoutChatVisible(afterZen, true)).toBe(true);

    // Entering Zen when chat was closed keeps chat closed after exiting Zen.
    const closedInZen = toggleBreakoutZen(DEFAULT_BREAKOUT_LAYOUT_PREF);
    expect(isBreakoutChatVisible(closedInZen, true)).toBe(false);
    expect(toggleBreakoutZen(closedInZen).chatOpen).toBe(false);

    // Asking to toggle the tree while in Zen exits Zen and reveals the tree immediately.
    expect(toggleBreakoutTree(inZen)).toEqual({ ...openBeforeZen, zen: false, treeCollapsed: false });

    // Asking to toggle chat while in desktop Zen exits Zen and shows the chat panel immediately.
    expect(toggleBreakoutChat(closedInZen, true)).toEqual({
      ...DEFAULT_BREAKOUT_LAYOUT_PREF,
      zen: false,
      chatOpen: true,
    });
    expect(toggleBreakoutChat(inZen, true)).toEqual({ ...openBeforeZen, zen: false, chatOpen: true });

    // Outside Zen, toggling chat flips `chatOpen`.
    expect(toggleBreakoutChat(DEFAULT_BREAKOUT_LAYOUT_PREF, true).chatOpen).toBe(true);
    expect(toggleBreakoutChat(openBeforeZen, true).chatOpen).toBe(false);

    // `setBreakoutChatOpen(true)` exits desktop Zen; closing preserves Zen.
    expect(setBreakoutChatOpen(closedInZen, true, true)).toEqual({
      ...DEFAULT_BREAKOUT_LAYOUT_PREF,
      zen: false,
      chatOpen: true,
    });
    expect(setBreakoutChatOpen(inZen, false, true)).toEqual({
      ...inZen,
      chatOpen: false,
      zen: true,
    });

    // Outside Zen, toggling the tree flips `treeCollapsed`.
    expect(toggleBreakoutTree(DEFAULT_BREAKOUT_LAYOUT_PREF)).toEqual({
      ...DEFAULT_BREAKOUT_LAYOUT_PREF,
      treeCollapsed: true,
    });
  });

  it('gates background status-dot polling on active vault with hidden/collapsed chat (PA-263)', () => {
    // Collapsed breakout chat -> poll status dot.
    expect(shouldPollVaultChatDot({ active: true, chatVisible: false, hasVault: true })).toBe(true);
    // Open breakout chat hidden by Zen -> chatVisible is false -> poll status dot.
    const openInZen = toggleBreakoutZen({ ...DEFAULT_BREAKOUT_LAYOUT_PREF, chatOpen: true });
    expect(
      shouldPollVaultChatDot({
        active: true,
        chatVisible: isBreakoutChatVisible(openInZen, true),
        hasVault: true,
      }),
    ).toBe(true);
    // Open visible breakout chat -> VaultChatPanel owns the dot, skip duplicate poll.
    expect(shouldPollVaultChatDot({ active: true, chatVisible: true, hasVault: true })).toBe(false);
    // Inactive tab or unloaded vault -> skip poll.
    expect(shouldPollVaultChatDot({ active: false, chatVisible: false, hasVault: true })).toBe(false);
    expect(shouldPollVaultChatDot({ active: true, chatVisible: false, hasVault: false })).toBe(false);
  });

  it('degrades gracefully on missing, corrupted, or throwing storage', () => {
    expect(loadBreakoutLayoutPref('local', 'v1', null)).toEqual(DEFAULT_BREAKOUT_LAYOUT_PREF);

    const storage = createMemoryStorage();
    storage.setItem(breakoutLayoutStorageKey('local', 'v1'), '{broken-json');
    expect(loadBreakoutLayoutPref('local', 'v1', storage)).toEqual(DEFAULT_BREAKOUT_LAYOUT_PREF);

    storage.setItem(breakoutLayoutStorageKey('local', 'v1'), JSON.stringify(['not-an-object']));
    expect(loadBreakoutLayoutPref('local', 'v1', storage)).toEqual(DEFAULT_BREAKOUT_LAYOUT_PREF);

    const throwing: StorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    expect(() =>
      saveBreakoutLayoutPref('local', 'v1', DEFAULT_BREAKOUT_LAYOUT_PREF, throwing),
    ).not.toThrow();
    expect(loadBreakoutLayoutPref('local', 'v1', throwing)).toEqual(DEFAULT_BREAKOUT_LAYOUT_PREF);
  });

  describe('per-window sessionStorage isolation', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('keeps each breakout window left tree layout isolated via sessionStorage', () => {
      const sharedLocal = createMemoryStorage();
      const winASession = createMemoryStorage();
      const winBSession = createMemoryStorage();
      vi.stubGlobal('localStorage', sharedLocal);

      const layoutA: BreakoutLayoutPref = {
        ...DEFAULT_BREAKOUT_LAYOUT_PREF,
        treeWidth: 340,
        treeCollapsed: false,
      };
      const layoutB: BreakoutLayoutPref = {
        ...DEFAULT_BREAKOUT_LAYOUT_PREF,
        treeWidth: 200,
        treeCollapsed: true,
      };

      vi.stubGlobal('sessionStorage', winASession);
      saveBreakoutLayoutPref('local', 'v1', layoutA);

      // Brand-new breakout window B seeds from localStorage, then collapses its own tree
      vi.stubGlobal('sessionStorage', winBSession);
      expect(loadBreakoutLayoutPref('local', 'v1')).toEqual(layoutA);
      saveBreakoutLayoutPref('local', 'v1', layoutB);

      // Window A reloads and preserves its own uncollapsed 340px tree
      vi.stubGlobal('sessionStorage', winASession);
      expect(loadBreakoutLayoutPref('local', 'v1')).toEqual(layoutA);
    });
  });

  it('isolates ink-breakout Zen and AI chat layout prefs from classic Notes breakout (PA-303)', () => {
    const storage = createMemoryStorage();
    expect(breakoutLayoutStorageKey('dev01', 'v-1', 'breakout')).toBe(
      'pocketagent:breakout:dev01:v-1',
    );
    expect(breakoutLayoutStorageKey('dev01', 'v-1', 'ink-breakout')).toBe(
      'pocketagent:ink-breakout:dev01:v-1',
    );

    const classicPref: BreakoutLayoutPref = {
      ...DEFAULT_BREAKOUT_LAYOUT_PREF,
      zen: false,
      chatOpen: true,
      chatWidth: 420,
    };
    const inkPref: BreakoutLayoutPref = {
      ...DEFAULT_BREAKOUT_LAYOUT_PREF,
      zen: true,
      chatOpen: false,
      chatWidth: 500,
      activeChat: { kind: 'pocket', chatId: 'ink-chat-1' },
    };

    saveBreakoutLayoutPref('dev01', 'v-1', classicPref, storage, 'breakout');
    saveBreakoutLayoutPref('dev01', 'v-1', inkPref, storage, 'ink-breakout');

    expect(loadBreakoutLayoutPref('dev01', 'v-1', storage, 'breakout')).toEqual(classicPref);
    expect(loadBreakoutLayoutPref('dev01', 'v-1', storage, 'ink-breakout')).toEqual(inkPref);
  });
});
