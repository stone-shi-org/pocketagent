import type {
  NoteVaultInfo,
  PlannerChat,
  PlannerWorkspace,
  ProjectInfo,
} from '@pocketagent/protocol';
import { DEFAULT_HOST_ID } from '../api/host.js';
import { locationToHash, type Route } from '../hooks/useHashRoute.js';
import {
  MAX_COMMAND_PALETTE_ITEMS,
  MAX_COMMAND_PALETTE_PAYLOAD_BYTES,
  MAX_SPOTLIGHT_SERVER_ID_LENGTH,
  isValidSpotlightServerId,
  nativeBridge,
  sanitizeCommandPaletteItemsForPayload,
  type NativeCommandPaletteItem,
} from '../native-bridge.js';
import { sha256Hex128, type SpotlightRecentNote } from './spotlight.js';

/**
 * PA-352: Feeds strictly non-sensitive titles, kinds, optional short labels,
 * and opaque hash routes into the native SwiftUI `⌘K` Command Palette via
 * `syncCommandPaletteIndex`.
 *
 * Invariants:
 * - Strict zero-overhead no-op in regular browsers when
 *   `nativeBridge.capabilities.commandPalette` is `false`.
 * - Indexes ONLY hosts, recent session titles, recent note/vault titles, and
 *   Pocket Agents — NEVER note bodies, chat transcripts, prompts, secrets, or
 *   terminal logs.
 * - Uses collision-free SHA-256 item IDs (safe for CJK/non-ASCII and long
 *   shared prefixes) and mirrors Swift's 64 KB UTF-8 JSON budget and
 *   surrogate-safe code-point truncation.
 * - Ref-counted `pocketagent:native-command-palette-resync` listener safe
 *   under React StrictMode.
 */

export { MAX_COMMAND_PALETTE_ITEMS, MAX_COMMAND_PALETTE_PAYLOAD_BYTES };

export interface CommandPaletteHostData {
  readonly hostId: string;
  readonly label?: string | null;
  readonly projects?: readonly ProjectInfo[] | null;
  readonly vaults?: readonly NoteVaultInfo[] | null;
  readonly workspaces?: readonly PlannerWorkspace[] | null;
  readonly plannerChats?: readonly PlannerChat[] | null;
}

let lastSyncedSignature: string | null = null;
const resyncCallbacks = new Set<() => void>();
let activeResyncUnsub: (() => void) | null = null;
let resyncRefCount = 0;

function handleCommandPaletteResyncEvent(): void {
  resetCommandPaletteSyncState();
  for (const cb of [...resyncCallbacks]) {
    cb();
  }
}

function retainCommandPaletteResyncListener(): () => void {
  if (!nativeBridge.capabilities.commandPalette) return () => {};
  if (resyncRefCount === 0) {
    activeResyncUnsub = nativeBridge.onCommandPaletteResync(handleCommandPaletteResyncEvent);
  }
  resyncRefCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    resyncRefCount = Math.max(0, resyncRefCount - 1);
    if (resyncRefCount === 0 && activeResyncUnsub) {
      activeResyncUnsub();
      activeResyncUnsub = null;
    }
  };
}

export function buildCommandPaletteItemId(
  prefix: 'host' | 'session' | 'note' | 'vault' | 'agent' | 'planner-chat' | 'action',
  parts: readonly string[],
): string {
  const canonical = `${prefix}|${parts.map((part) => `${part.length}:${part}`).join('|')}`;
  return `${prefix}:${sha256Hex128(canonical)}`;
}

function hostSegment(hostId: string, multiHost: boolean): string | null {
  const trimmed = hostId.trim();
  if (!trimmed || (!multiHost && trimmed === DEFAULT_HOST_ID)) return null;
  return trimmed;
}

function noteDisplayTitle(notePath: string): string {
  const clean = notePath.replace(/\\/g, '/').trim();
  const base = clean.slice(clean.lastIndexOf('/') + 1);
  return base.replace(/\.ink\.md$/i, '').replace(/\.md$/i, '').trim() || base;
}

const WORST_CASE_SERVER_ID = 's'.repeat(MAX_SPOTLIGHT_SERVER_ID_LENGTH);

export function buildCommandPaletteItems(input: {
  readonly hosts: readonly CommandPaletteHostData[];
  readonly recentNotes?: readonly SpotlightRecentNote[];
  readonly serverId?: string | null;
  readonly maxPayloadBytes?: number;
}): NativeCommandPaletteItem[] {
  const candidates: NativeCommandPaletteItem[] = [];
  const multiHost = input.hosts.length > 1;
  const hostLabels = new Map<string, string>();

  // 1. Hosts (highest priority for quick host jumping on Hub)
  for (const host of input.hosts) {
    const label = host.label?.trim() || host.hostId;
    hostLabels.set(host.hostId, label);
    const seg = hostSegment(host.hostId, multiHost);
    if (multiHost || (host.label && host.label.trim().length > 0)) {
      candidates.push({
        id: buildCommandPaletteItemId('host', [host.hostId]),
        kind: 'host',
        title: label,
        subtitle: multiHost ? 'Host' : 'Active Host',
        route: locationToHash({ name: 'list' }, seg),
      });
    }
  }

  // 2. Recent Notes (most recently opened first)
  if (input.recentNotes) {
    for (let i = input.recentNotes.length - 1; i >= 0; i -= 1) {
      const entry = input.recentNotes[i];
      if (!entry) continue;
      const title = noteDisplayTitle(entry.notePath);
      if (!title) continue;
      const route: Route = {
        name: 'notes-vault',
        vaultId: entry.vaultId,
        notePath: entry.notePath,
      };
      const seg = hostSegment(entry.hostId, multiHost);
      const hostLabel = multiHost ? hostLabels.get(entry.hostId) : undefined;
      candidates.push({
        id: buildCommandPaletteItemId('note', [entry.hostId, entry.vaultId, entry.notePath]),
        kind: 'note',
        title,
        ...(hostLabel ? { subtitle: hostLabel } : {}),
        route: locationToHash(route, seg),
      });
    }
  }

  // 3. Recent Coding Sessions across hosts (sorted newest-first, capped to leave room for notes & agents)
  const sessionEntries: Array<{ updatedAt: number; item: NativeCommandPaletteItem }> = [];
  for (const host of input.hosts) {
    const seg = hostSegment(host.hostId, multiHost);
    const hostLabel = hostLabels.get(host.hostId);
    for (const project of host.projects ?? []) {
      for (const chat of project.chats ?? []) {
        const title = chat.title?.trim();
        if (!title) continue;
        const route: Route | null = chat.sessionId
          ? { name: 'terminal', sessionId: chat.sessionId }
          : chat.conversationId
            ? { name: 'chat', conversationId: chat.conversationId }
            : null;
        if (!route) continue;
        const subtitle =
          multiHost && hostLabel ? `${project.name} · ${hostLabel}` : project.name;
        sessionEntries.push({
          updatedAt: chat.updatedAt ?? 0,
          item: {
            id: buildCommandPaletteItemId('session', [host.hostId, chat.id]),
            kind: 'session',
            title,
            subtitle,
            route: locationToHash(route, seg),
          },
        });
      }
    }
  }
  sessionEntries.sort((a, b) => b.updatedAt - a.updatedAt);
  for (const entry of sessionEntries.slice(0, 45)) {
    candidates.push(entry.item);
  }

  // 4. Pocket Agents & recent Pocket Agent chats
  const plannerChatEntries: Array<{ lastActivityAt: number; item: NativeCommandPaletteItem }> = [];
  for (const host of input.hosts) {
    const seg = hostSegment(host.hostId, multiHost);
    const hostLabel = hostLabels.get(host.hostId);
    for (const workspace of host.workspaces ?? []) {
      candidates.push({
        id: buildCommandPaletteItemId('agent', [host.hostId, workspace.id]),
        kind: 'agent',
        title: workspace.name,
        subtitle: multiHost && hostLabel ? `Pocket Agent · ${hostLabel}` : 'Pocket Agent',
        route: locationToHash({ name: 'planner-agent', agentId: workspace.id }, seg),
      });
    }
    for (const chat of host.plannerChats ?? []) {
      const title = chat.title?.trim() || chat.workspaceName?.trim();
      if (!title) continue;
      const subtitle =
        multiHost && hostLabel
          ? `${chat.workspaceName} · ${hostLabel}`
          : chat.workspaceName || 'Pocket Agent';
      plannerChatEntries.push({
        lastActivityAt: chat.lastActivityAt ?? 0,
        item: {
          id: buildCommandPaletteItemId('planner-chat', [host.hostId, chat.id]),
          kind: 'agent',
          title,
          subtitle,
          route: locationToHash({ name: 'planner-chat', chatId: chat.id }, seg),
        },
      });
    }
  }
  plannerChatEntries.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  for (const entry of plannerChatEntries.slice(0, 25)) {
    candidates.push(entry.item);
  }

  // 5. Notes Vaults
  for (const host of input.hosts) {
    const seg = hostSegment(host.hostId, multiHost);
    const hostLabel = hostLabels.get(host.hostId);
    for (const vault of host.vaults ?? []) {
      candidates.push({
        id: buildCommandPaletteItemId('vault', [host.hostId, vault.id]),
        kind: 'note',
        title: vault.name,
        subtitle: multiHost && hostLabel ? `Vault · ${hostLabel}` : 'Notes Vault',
        route: locationToHash({ name: 'notes-vault', vaultId: vault.id }, seg),
      });
    }
  }

  const budgetServerId =
    input.serverId && isValidSpotlightServerId(input.serverId.trim())
      ? input.serverId.trim()
      : WORST_CASE_SERVER_ID;

  return sanitizeCommandPaletteItemsForPayload(
    budgetServerId,
    candidates,
    input.maxPayloadBytes ?? MAX_COMMAND_PALETTE_PAYLOAD_BYTES,
  );
}

export function syncNativeCommandPaletteIndex(
  items: readonly NativeCommandPaletteItem[],
  serverId?: string | null,
): void {
  if (!nativeBridge.capabilities.commandPalette) return;
  const resolvedServerId = (serverId ?? nativeBridge.serverId ?? DEFAULT_HOST_ID).trim();
  if (!resolvedServerId || !isValidSpotlightServerId(resolvedServerId)) return;
  const safeItems = sanitizeCommandPaletteItemsForPayload(resolvedServerId, items);
  const signature = JSON.stringify({ serverId: resolvedServerId, items: safeItems });
  if (signature === lastSyncedSignature) return;
  lastSyncedSignature = signature;
  nativeBridge.syncCommandPaletteIndex({
    serverId: resolvedServerId,
    items: safeItems,
  });
}

export function installCommandPaletteResyncReset(): () => void {
  return retainCommandPaletteResyncListener();
}

export function subscribeCommandPaletteResync(onResync: () => void): () => void {
  if (!nativeBridge.capabilities.commandPalette) return () => {};
  resyncCallbacks.add(onResync);
  const release = retainCommandPaletteResyncListener();
  return () => {
    resyncCallbacks.delete(onResync);
    release();
  };
}

export function resetCommandPaletteSyncState(): void {
  lastSyncedSignature = null;
}
