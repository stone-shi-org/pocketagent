/**
 * PA-255 / PA-263: Per-(hostId, vaultId) layout & AI chat persistence for Notes
 * breakout windows.
 *
 * Stored under its own `pocketagent:breakout:<hostId>:<vaultId>` key namespace
 * so resizing the tree or chat panel, toggling chat open/closed, selecting an
 * active chat, or toggling Zen mode inside a breakout window never alters the
 * main app's sidebar, layout, or `chat-panel-pref` state.
 */

import { readWindowPref, writeWindowPref } from '../agent/window-storage.js';
import { DEFAULT_HOST_ID } from '../api/host.js';
import {
  clampVaultChatPanelWidth,
  parseVaultActiveChatRef,
  VAULT_CHAT_PANEL_DEFAULT_WIDTH,
  VAULT_CHAT_PANEL_MAX_WIDTH,
  VAULT_CHAT_PANEL_MIN_WIDTH,
  type VaultActiveChatRef,
} from './chat-panel-pref.js';
import type { StorageLike } from './unsaved-guard.js';

export interface BreakoutLayoutPref {
  treeWidth: number;
  treeCollapsed: boolean;
  zen: boolean;
  chatOpen: boolean;
  chatWidth: number;
  activeChat: VaultActiveChatRef | null;
}

export const DEFAULT_BREAKOUT_TREE_WIDTH = 260;
export const MIN_BREAKOUT_TREE_WIDTH = 180;
export const MAX_BREAKOUT_TREE_WIDTH = 480;

export const DEFAULT_BREAKOUT_CHAT_WIDTH = VAULT_CHAT_PANEL_DEFAULT_WIDTH;
export const MIN_BREAKOUT_CHAT_WIDTH = VAULT_CHAT_PANEL_MIN_WIDTH;
export const MAX_BREAKOUT_CHAT_WIDTH = VAULT_CHAT_PANEL_MAX_WIDTH;

export const DEFAULT_BREAKOUT_LAYOUT_PREF: BreakoutLayoutPref = {
  treeWidth: DEFAULT_BREAKOUT_TREE_WIDTH,
  treeCollapsed: false,
  zen: false,
  chatOpen: false,
  chatWidth: DEFAULT_BREAKOUT_CHAT_WIDTH,
  activeChat: null,
};

const KEY_PREFIX = 'pocketagent:breakout:';
const INK_KEY_PREFIX = 'pocketagent:ink-breakout:';

export type BreakoutLayoutStorageScope = 'breakout' | 'ink-breakout';

export function breakoutLayoutStorageKey(
  hostId: string,
  vaultId: string,
  scope: BreakoutLayoutStorageScope = 'breakout',
): string {
  const effectiveHost = hostId || DEFAULT_HOST_ID;
  const prefix = scope === 'ink-breakout' ? INK_KEY_PREFIX : KEY_PREFIX;
  return `${prefix}${encodeURIComponent(effectiveHost)}:${encodeURIComponent(vaultId)}`;
}

export function clampBreakoutTreeWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_BREAKOUT_TREE_WIDTH;
  return Math.round(Math.max(MIN_BREAKOUT_TREE_WIDTH, Math.min(MAX_BREAKOUT_TREE_WIDTH, width)));
}

export function clampBreakoutChatWidth(width: number): number {
  return clampVaultChatPanelWidth(width);
}

export function parseBreakoutLayoutPref(raw: string | null | undefined): BreakoutLayoutPref {
  if (!raw) return { ...DEFAULT_BREAKOUT_LAYOUT_PREF };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_BREAKOUT_LAYOUT_PREF };
    }
    const rec = parsed as Record<string, unknown>;
    return {
      treeWidth: clampBreakoutTreeWidth(
        typeof rec.treeWidth === 'number' ? rec.treeWidth : DEFAULT_BREAKOUT_TREE_WIDTH,
      ),
      treeCollapsed: rec.treeCollapsed === true,
      zen: rec.zen === true,
      chatOpen: rec.chatOpen === true,
      chatWidth: clampBreakoutChatWidth(
        typeof rec.chatWidth === 'number' ? rec.chatWidth : DEFAULT_BREAKOUT_CHAT_WIDTH,
      ),
      activeChat: parseVaultActiveChatRef(rec.activeChat),
    };
  } catch {
    return { ...DEFAULT_BREAKOUT_LAYOUT_PREF };
  }
}

export function serializeBreakoutLayoutPref(pref: BreakoutLayoutPref): string {
  return JSON.stringify({
    treeWidth: clampBreakoutTreeWidth(pref.treeWidth),
    treeCollapsed: Boolean(pref.treeCollapsed),
    zen: Boolean(pref.zen),
    chatOpen: Boolean(pref.chatOpen),
    chatWidth: clampBreakoutChatWidth(pref.chatWidth),
    activeChat: parseVaultActiveChatRef(pref.activeChat),
  });
}

export function loadBreakoutLayoutPref(
  hostId: string,
  vaultId: string,
  storage?: StorageLike | null,
  scope: BreakoutLayoutStorageScope = 'breakout',
): BreakoutLayoutPref {
  if (!vaultId) return { ...DEFAULT_BREAKOUT_LAYOUT_PREF };
  const key = breakoutLayoutStorageKey(hostId, vaultId, scope);
  try {
    if (storage !== undefined) {
      if (!storage) return { ...DEFAULT_BREAKOUT_LAYOUT_PREF };
      return parseBreakoutLayoutPref(storage.getItem(key));
    }
    return parseBreakoutLayoutPref(
      readWindowPref(key, serializeBreakoutLayoutPref(DEFAULT_BREAKOUT_LAYOUT_PREF)),
    );
  } catch {
    return { ...DEFAULT_BREAKOUT_LAYOUT_PREF };
  }
}

export function saveBreakoutLayoutPref(
  hostId: string,
  vaultId: string,
  pref: BreakoutLayoutPref,
  storage?: StorageLike | null,
  scope: BreakoutLayoutStorageScope = 'breakout',
): void {
  if (!vaultId) return;
  const key = breakoutLayoutStorageKey(hostId, vaultId, scope);
  const serialized = serializeBreakoutLayoutPref(pref);
  if (storage !== undefined) {
    if (!storage) return;
    try {
      storage.setItem(key, serialized);
    } catch {
      /* private browsing or quota full — best effort only */
    }
    return;
  }
  writeWindowPref(key, serialized);
}

/**
 * Toggles the breakout file tree (`Cmd/Ctrl+\`).
 *
 * When currently in Zen mode, asking to toggle the tree exits Zen and makes
 * the tree visible rather than silently flipping a hidden boolean.
 */
export function toggleBreakoutTree(pref: BreakoutLayoutPref): BreakoutLayoutPref {
  if (pref.zen) {
    return { ...pref, zen: false, treeCollapsed: false };
  }
  return { ...pref, treeCollapsed: !pref.treeCollapsed };
}

/**
 * Toggles the breakout AI chat panel (`Cmd/Ctrl+Shift+L` or topbar button).
 *
 * Mirrors `toggleBreakoutTree`: while Zen mode is hiding the panel on desktop,
 * asking to toggle chat exits Zen and shows the panel immediately rather than
 * silently flipping a hidden boolean.
 */
export function toggleBreakoutChat(
  pref: BreakoutLayoutPref,
  isDesktop = true,
): BreakoutLayoutPref {
  if (isDesktop && pref.zen) {
    return { ...pref, zen: false, chatOpen: true };
  }
  return { ...pref, chatOpen: !pref.chatOpen };
}

/**
 * Explicitly opens or closes the breakout AI chat panel. Opening while in
 * desktop Zen mode exits Zen so the panel becomes visible immediately.
 */
export function setBreakoutChatOpen(
  pref: BreakoutLayoutPref,
  open: boolean,
  isDesktop = true,
): BreakoutLayoutPref {
  if (open && isDesktop && pref.zen) {
    return { ...pref, zen: false, chatOpen: true };
  }
  if (pref.chatOpen === open) return pref;
  return { ...pref, chatOpen: open };
}

/**
 * Whether the breakout AI chat panel is currently visible (open and not hidden
 * by desktop Zen mode). Zen is desktop-only so phone breakouts ignore `zen`.
 */
export function isBreakoutChatVisible(
  pref: Pick<BreakoutLayoutPref, 'chatOpen' | 'zen'>,
  isDesktop: boolean,
): boolean {
  return isDesktop ? pref.chatOpen && !pref.zen : pref.chatOpen;
}

/**
 * PA-191 / PA-263: Background vault-chat status dot polling runs whenever the
 * vault view is active and the chat panel is not currently mounted/visible
 * (including collapsed or hidden by Zen mode in breakout windows).
 */
export function shouldPollVaultChatDot(opts: {
  active: boolean;
  chatVisible: boolean;
  hasVault: boolean;
}): boolean {
  return opts.active && !opts.chatVisible && opts.hasVault;
}

/**
 * Toggles Zen mode (`Cmd/Ctrl+Shift+\`), hiding the file tree, tab strip,
 * status bar, and AI chat panel while remembering `treeCollapsed` and
 * `chatOpen` so leaving Zen restores whatever state both were in before.
 */
export function toggleBreakoutZen(pref: BreakoutLayoutPref): BreakoutLayoutPref {
  return { ...pref, zen: !pref.zen };
}
