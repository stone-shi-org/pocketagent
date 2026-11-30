import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clampVaultChatPanelWidth,
  loadVaultActiveChat,
  loadVaultChatPanelOpen,
  loadVaultChatPanelWidth,
  saveVaultActiveChat,
  saveVaultChatPanelOpen,
  saveVaultChatPanelWidth,
  VAULT_CHAT_PANEL_DEFAULT_WIDTH,
  VAULT_CHAT_PANEL_MAX_WIDTH,
  VAULT_CHAT_PANEL_MIN_WIDTH,
} from './chat-panel-pref.js';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('apps/web/src/notes/chat-panel-pref', () => {
  const originalStorage = globalThis.localStorage;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalStorage,
      configurable: true,
      writable: true,
    });
  });

  it('remembers open/closed state independently per host and vault', () => {
    expect(loadVaultChatPanelOpen('local', 'vault-a')).toBe(false);
    expect(loadVaultChatPanelOpen('local', 'vault-b')).toBe(false);

    saveVaultChatPanelOpen('local', 'vault-a', true);
    expect(loadVaultChatPanelOpen('local', 'vault-a')).toBe(true);
    expect(loadVaultChatPanelOpen('local', 'vault-b')).toBe(false);
    expect(loadVaultChatPanelOpen('remote-1', 'vault-a')).toBe(false);

    saveVaultChatPanelOpen('local', 'vault-a', false);
    expect(loadVaultChatPanelOpen('local', 'vault-a')).toBe(false);
  });

  it('clamps panel width to valid desktop bounds', () => {
    expect(loadVaultChatPanelWidth()).toBe(VAULT_CHAT_PANEL_DEFAULT_WIDTH);
    expect(clampVaultChatPanelWidth(100)).toBe(VAULT_CHAT_PANEL_MIN_WIDTH);
    expect(clampVaultChatPanelWidth(1400)).toBe(VAULT_CHAT_PANEL_MAX_WIDTH);
    expect(clampVaultChatPanelWidth(Number.NaN)).toBe(VAULT_CHAT_PANEL_DEFAULT_WIDTH);

    saveVaultChatPanelWidth(540);
    expect(loadVaultChatPanelWidth()).toBe(540);
  });

  it('persists and validates active chat refs per vault', () => {
    expect(loadVaultActiveChat('local', 'v1')).toBeNull();

    saveVaultActiveChat('local', 'v1', { kind: 'coding-session', sessionId: 'sess-1' });
    expect(loadVaultActiveChat('local', 'v1')).toEqual({ kind: 'coding-session', sessionId: 'sess-1' });

    saveVaultActiveChat('local', 'v1', { kind: 'pocket', chatId: 'chat-9' });
    expect(loadVaultActiveChat('local', 'v1')).toEqual({ kind: 'pocket', chatId: 'chat-9' });

    saveVaultActiveChat('local', 'v1', {
      kind: 'coding-preview',
      conversationId: 'conv-3',
      cwd: '/vault',
    });
    expect(loadVaultActiveChat('local', 'v1')).toEqual({
      kind: 'coding-preview',
      conversationId: 'conv-3',
      cwd: '/vault',
    });

    saveVaultActiveChat('local', 'v1', null);
    expect(loadVaultActiveChat('local', 'v1')).toBeNull();
  });
});
