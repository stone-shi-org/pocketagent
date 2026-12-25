import type { NoteVaultInfo, PlannerWorkspace, ProjectInfo } from '@pocketagent/protocol';
import { DEFAULT_HOST_ID } from '../api/host.js';
import { locationToHash, type Route } from '../hooks/useHashRoute.js';
import {
  nativeBridge,
  type NativeSpotlightItem,
} from '../native-bridge.js';

/**
 * PA-349: Feeds strictly non-sensitive titles & opaque hash routes into the
 * native iOS/iPadOS on-device CoreSpotlight index via `syncSpotlightItems`.
 *
 * Invariants:
 * - Strict zero-overhead no-op in regular browsers when
 *   `nativeBridge.capabilities.spotlight` is `false`.
 * - Indexes ONLY recent Note titles, Notes vault / Workspace names, and
 *   Project names — NEVER note bodies, chat transcripts, prompts, secrets, or
 *   terminal output.
 * - Deduplicates consecutive identical sync snapshots so React re-renders
 *   never spam `WKScriptMessageHandler`.
 */

export const MAX_SPOTLIGHT_ITEMS = 100;

export interface SpotlightRecentNote {
  readonly hostId: string;
  readonly vaultId: string;
  readonly notePath: string;
}

export interface SpotlightHostData {
  readonly hostId: string;
  readonly projects?: readonly ProjectInfo[] | null;
  readonly vaults?: readonly NoteVaultInfo[] | null;
  readonly workspaces?: readonly PlannerWorkspace[] | null;
}

let lastSyncedSignature: string | null = null;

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

function sanitizeIdPart(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_.:/-]+/g, '_').replace(/\.\.+/g, '_').slice(0, 64) || 'item';
}

function sanitizeTitle(raw: string): string {
  return raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 120);
}

export function buildSpotlightItems(input: {
  readonly hosts: readonly SpotlightHostData[];
  readonly recentNotes?: readonly SpotlightRecentNote[];
}): NativeSpotlightItem[] {
  const items: NativeSpotlightItem[] = [];
  const seen = new Set<string>();
  const multiHost = input.hosts.length > 1;

  const push = (item: NativeSpotlightItem): void => {
    if (items.length >= MAX_SPOTLIGHT_ITEMS) return;
    const title = sanitizeTitle(item.title);
    if (!title || !item.id || !item.route.startsWith('#/')) return;
    if (seen.has(item.id)) return;
    seen.add(item.id);
    items.push({ id: item.id, kind: item.kind, title, route: item.route });
  };

  // 1. Recent Note titles (most recently opened first)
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
      push({
        id: `note:${sanitizeIdPart(entry.hostId)}:${sanitizeIdPart(entry.vaultId)}:${sanitizeIdPart(entry.notePath)}`,
        kind: 'note',
        title,
        route: locationToHash(route, seg),
      });
    }
  }

  // 2. Notes vaults, Projects, and Workspaces per host
  for (const host of input.hosts) {
    const seg = hostSegment(host.hostId, multiHost);
    const hostKey = sanitizeIdPart(host.hostId);

    for (const vault of host.vaults ?? []) {
      const route: Route = { name: 'notes-vault', vaultId: vault.id };
      push({
        id: `vault:${hostKey}:${sanitizeIdPart(vault.id)}`,
        kind: 'workspace',
        title: vault.name,
        route: locationToHash(route, seg),
      });
    }

    for (const project of host.projects ?? []) {
      const route: Route = { name: 'compose', cwd: project.cwd };
      push({
        id: `project:${hostKey}:${sanitizeIdPart(project.cwd)}`,
        kind: 'project',
        title: project.name,
        route: locationToHash(route, seg),
      });
    }

    for (const workspace of host.workspaces ?? []) {
      const route: Route = { name: 'planner' };
      push({
        id: `workspace:${hostKey}:${sanitizeIdPart(workspace.id)}`,
        kind: 'workspace',
        title: workspace.name,
        route: locationToHash(route, seg),
      });
    }
  }

  return items;
}

export function syncNativeSpotlightItems(
  items: readonly NativeSpotlightItem[],
  serverId?: string | null,
): void {
  if (!nativeBridge.capabilities.spotlight) return;
  const resolvedServerId = (serverId ?? nativeBridge.serverId ?? DEFAULT_HOST_ID).trim();
  if (!resolvedServerId) return;
  const trimmedItems = items.slice(0, MAX_SPOTLIGHT_ITEMS);
  const signature = JSON.stringify({ serverId: resolvedServerId, items: trimmedItems });
  if (signature === lastSyncedSignature) return;
  lastSyncedSignature = signature;
  nativeBridge.syncSpotlightItems({
    serverId: resolvedServerId,
    items: trimmedItems,
  });
}

export function resetSpotlightSyncState(): void {
  lastSyncedSignature = null;
}
