import type { NoteVaultInfo, PlannerWorkspace, ProjectInfo } from '@pocketagent/protocol';
import { DEFAULT_HOST_ID } from '../api/host.js';
import { locationToHash, type Route } from '../hooks/useHashRoute.js';
import {
  MAX_SPOTLIGHT_ITEMS,
  MAX_SPOTLIGHT_PAYLOAD_BYTES,
  MAX_SPOTLIGHT_SERVER_ID_LENGTH,
  isValidSpotlightServerId,
  nativeBridge,
  sanitizeSpotlightItemsForPayload,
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
 * - Derives opaque, collision-free item IDs from a stable SHA-256 digest of
 *   the full canonical entity key (preventing CJK/non-ASCII or long-prefix
 *   collisions and keeping raw paths out of `item.id`).
 * - Applies the same route/title/secret filters and 64 KB UTF-8 JSON byte
 *   budget as native Swift, dropping lowest-priority trailing items to fit
 *   rather than failing the batch.
 * - Deduplicates consecutive identical sync snapshots and listens to
 *   `pocketagent:native-spotlight-resync` so toggling Spotlight on or
 *   unlocking App Lock triggers a fresh resend.
 */

export { MAX_SPOTLIGHT_ITEMS, MAX_SPOTLIGHT_PAYLOAD_BYTES };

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
const resyncCallbacks = new Set<() => void>();
let activeResyncUnsub: (() => void) | null = null;
let resyncRefCount = 0;

function handleSpotlightResyncEvent(): void {
  resetSpotlightSyncState();
  for (const cb of [...resyncCallbacks]) {
    cb();
  }
}

function retainSpotlightResyncListener(): () => void {
  if (!nativeBridge.capabilities.spotlight) return () => {};
  if (resyncRefCount === 0) {
    activeResyncUnsub = nativeBridge.onSpotlightResync(handleSpotlightResyncEvent);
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

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function toUtf8Bytes(input: string): Uint8Array {
  if (textEncoder) return textEncoder.encode(input);
  const out: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const low = input.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
        out.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        );
        continue;
      }
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(out);
}

export function sha256Hex128(input: string): string {
  const msg = toUtf8Bytes(input);
  const bitLen = msg.length * 8;
  const paddedLen = Math.ceil((msg.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(msg);
  buf[msg.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const x = w[i - 15]!;
      const y = w[i - 2]!;
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3].map((word) => word.toString(16).padStart(8, '0')).join('');
}

/**
 * Derives a stable, opaque, collision-free Spotlight item identifier from the
 * full canonical entity parts (length-prefixed before SHA-256 hashing so CJK
 * note names and long shared-prefix paths never collide and raw paths never
 * appear inside `item.id`).
 */
export function buildSpotlightItemId(
  prefix: 'note' | 'vault' | 'project' | 'workspace',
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

export function buildSpotlightItems(input: {
  readonly hosts: readonly SpotlightHostData[];
  readonly recentNotes?: readonly SpotlightRecentNote[];
  readonly serverId?: string | null;
  readonly maxPayloadBytes?: number;
}): NativeSpotlightItem[] {
  const candidates: NativeSpotlightItem[] = [];
  const multiHost = input.hosts.length > 1;

  // 1. Recent Note titles (highest priority, most recently opened first)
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
      candidates.push({
        id: buildSpotlightItemId('note', [entry.hostId, entry.vaultId, entry.notePath]),
        kind: 'note',
        title,
        route: locationToHash(route, seg),
      });
    }
  }

  // 2. Notes vaults, Projects, and Workspaces per host
  for (const host of input.hosts) {
    const seg = hostSegment(host.hostId, multiHost);

    for (const vault of host.vaults ?? []) {
      const route: Route = { name: 'notes-vault', vaultId: vault.id };
      candidates.push({
        id: buildSpotlightItemId('vault', [host.hostId, vault.id]),
        kind: 'workspace',
        title: vault.name,
        route: locationToHash(route, seg),
      });
    }

    for (const project of host.projects ?? []) {
      const route: Route = { name: 'compose', cwd: project.cwd };
      candidates.push({
        id: buildSpotlightItemId('project', [host.hostId, project.cwd]),
        kind: 'project',
        title: project.name,
        route: locationToHash(route, seg),
      });
    }

    for (const workspace of host.workspaces ?? []) {
      const route: Route = { name: 'planner' };
      candidates.push({
        id: buildSpotlightItemId('workspace', [host.hostId, workspace.id]),
        kind: 'workspace',
        title: workspace.name,
        route: locationToHash(route, seg),
      });
    }
  }

  const budgetServerId =
    input.serverId && isValidSpotlightServerId(input.serverId.trim())
      ? input.serverId.trim()
      : WORST_CASE_SERVER_ID;

  return sanitizeSpotlightItemsForPayload(
    budgetServerId,
    candidates,
    input.maxPayloadBytes ?? MAX_SPOTLIGHT_PAYLOAD_BYTES,
  );
}

export function syncNativeSpotlightItems(
  items: readonly NativeSpotlightItem[],
  serverId?: string | null,
): void {
  if (!nativeBridge.capabilities.spotlight) return;
  const resolvedServerId = (serverId ?? nativeBridge.serverId ?? DEFAULT_HOST_ID).trim();
  if (!resolvedServerId || !isValidSpotlightServerId(resolvedServerId)) return;
  const safeItems = sanitizeSpotlightItemsForPayload(resolvedServerId, items);
  const signature = JSON.stringify({ serverId: resolvedServerId, items: safeItems });
  if (signature === lastSyncedSignature) return;
  lastSyncedSignature = signature;
  nativeBridge.syncSpotlightItems({
    serverId: resolvedServerId,
    items: safeItems,
  });
}

/**
 * Installs an app-level `pocketagent:native-spotlight-resync` listener so
 * `lastSyncedSignature` is cleared even when `useHostFleet` is unmounted (for
 * example on phone detail routes) and the next sync is guaranteed to resend.
 * Strict no-op with zero listeners in regular browsers.
 */
export function installSpotlightResyncReset(): () => void {
  return retainSpotlightResyncListener();
}

/**
 * Subscribes to native `pocketagent:native-spotlight-resync` events (fired when
 * the user enables Spotlight in ServerSwitcherView or unlocks App Lock),
 * clearing `lastSyncedSignature` before invoking `onResync` so the current
 * snapshot is immediately resent. Strict no-op with zero listeners in browsers.
 */
export function subscribeSpotlightResync(onResync: () => void): () => void {
  if (!nativeBridge.capabilities.spotlight) return () => {};
  resyncCallbacks.add(onResync);
  const release = retainSpotlightResyncListener();
  return () => {
    resyncCallbacks.delete(onResync);
    release();
  };
}

export function resetSpotlightSyncState(): void {
  lastSyncedSignature = null;
}
