/**
 * PA-191 (Notes 4): Per-vault side-panel UI preferences stored in `localStorage`.
 *
 * Mirrors `sidebar-width-pref.ts` — degrades silently when storage is unavailable
 * (private browsing, SSR/test mocks) and clamps persisted widths on read.
 */

export const VAULT_CHAT_PANEL_MIN_WIDTH = 320;
export const VAULT_CHAT_PANEL_MAX_WIDTH = 720;
export const VAULT_CHAT_PANEL_DEFAULT_WIDTH = 420;

const OPEN_KEY_PREFIX = 'pocketagent:vault-chat-open:';
const WIDTH_KEY = 'pocketagent:vault-chat-width';
const ACTIVE_CHAT_KEY_PREFIX = 'pocketagent:vault-chat-active:';

export type VaultActiveChatRef =
  | { kind: 'coding-session'; sessionId: string }
  | { kind: 'coding-preview'; conversationId: string; cwd: string }
  | { kind: 'pocket'; chatId: string };

function openKey(hostId: string, vaultId: string): string {
  return `${OPEN_KEY_PREFIX}${hostId}:${vaultId}`;
}

function activeChatKey(hostId: string, vaultId: string): string {
  return `${ACTIVE_CHAT_KEY_PREFIX}${hostId}:${vaultId}`;
}

export function clampVaultChatPanelWidth(width: number): number {
  if (!Number.isFinite(width)) return VAULT_CHAT_PANEL_DEFAULT_WIDTH;
  return Math.round(Math.min(VAULT_CHAT_PANEL_MAX_WIDTH, Math.max(VAULT_CHAT_PANEL_MIN_WIDTH, width)));
}

export function loadVaultChatPanelOpen(hostId: string, vaultId: string): boolean {
  try {
    return localStorage.getItem(openKey(hostId, vaultId)) === '1';
  } catch {
    return false;
  }
}

export function saveVaultChatPanelOpen(hostId: string, vaultId: string, open: boolean): void {
  try {
    localStorage.setItem(openKey(hostId, vaultId), open ? '1' : '0');
  } catch {
    /* private browsing */
  }
}

export function loadVaultChatPanelWidth(): number {
  try {
    const raw = localStorage.getItem(WIDTH_KEY);
    if (!raw) return VAULT_CHAT_PANEL_DEFAULT_WIDTH;
    return clampVaultChatPanelWidth(Number(raw));
  } catch {
    return VAULT_CHAT_PANEL_DEFAULT_WIDTH;
  }
}

export function saveVaultChatPanelWidth(width: number): void {
  try {
    localStorage.setItem(WIDTH_KEY, String(clampVaultChatPanelWidth(width)));
  } catch {
    /* private browsing */
  }
}

export function parseVaultActiveChatRef(raw: unknown): VaultActiveChatRef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.kind === 'coding-session' && typeof rec.sessionId === 'string' && rec.sessionId) {
    return { kind: 'coding-session', sessionId: rec.sessionId };
  }
  if (
    rec.kind === 'coding-preview' &&
    typeof rec.conversationId === 'string' &&
    rec.conversationId &&
    typeof rec.cwd === 'string' &&
    rec.cwd
  ) {
    return { kind: 'coding-preview', conversationId: rec.conversationId, cwd: rec.cwd };
  }
  if (rec.kind === 'pocket' && typeof rec.chatId === 'string' && rec.chatId) {
    return { kind: 'pocket', chatId: rec.chatId };
  }
  return null;
}

export function loadVaultActiveChat(hostId: string, vaultId: string): VaultActiveChatRef | null {
  try {
    const raw = localStorage.getItem(activeChatKey(hostId, vaultId));
    if (!raw) return null;
    return parseVaultActiveChatRef(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export function saveVaultActiveChat(
  hostId: string,
  vaultId: string,
  ref: VaultActiveChatRef | null,
): void {
  try {
    if (ref === null) {
      localStorage.removeItem(activeChatKey(hostId, vaultId));
    } else {
      localStorage.setItem(activeChatKey(hostId, vaultId), JSON.stringify(ref));
    }
  } catch {
    /* private browsing */
  }
}
