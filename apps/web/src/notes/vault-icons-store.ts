import { useCallback, useEffect, useState } from 'react';
import type { VaultIconsResponse } from '@pocketagent/protocol';
import type { ApiClient } from '../api/client.js';

/**
 * PA-205 (Notes v2 3): Shared per-(hostId, vaultId) cache & pub/sub store for
 * `VaultIconsResponse` so the sidebar file tree, Desktop tab bar, note header,
 * quick switcher, backlinks panel, and search results stay in sync without
 * issuing duplicate fetches.
 */

interface CacheEntry {
  data: VaultIconsResponse | null;
  loading: boolean;
  inFlight: Promise<VaultIconsResponse | null> | null;
  listeners: Set<() => void>;
}

const entries = new Map<string, CacheEntry>();

function storeKey(hostId: string, vaultId: string): string {
  return `${hostId}\0${vaultId}`;
}

function getOrCreateEntry(key: string): CacheEntry {
  let entry = entries.get(key);
  if (!entry) {
    entry = { data: null, loading: false, inFlight: null, listeners: new Set() };
    entries.set(key, entry);
  }
  return entry;
}

function notifyEntry(entry: CacheEntry): void {
  for (const fn of entry.listeners) fn();
}

export function getCachedVaultIcons(hostId: string, vaultId: string): VaultIconsResponse | null {
  return entries.get(storeKey(hostId, vaultId))?.data ?? null;
}

export function subscribeVaultIcons(hostId: string, vaultId: string, listener: () => void): () => void {
  const entry = getOrCreateEntry(storeKey(hostId, vaultId));
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
  };
}

export function refreshVaultIcons(
  api: ApiClient,
  hostId: string,
  vaultId: string,
): Promise<VaultIconsResponse | null> {
  const entry = getOrCreateEntry(storeKey(hostId, vaultId));
  if (entry.inFlight) return entry.inFlight;
  entry.loading = true;
  const req = api
    .getVaultIcons(vaultId)
    .then((res) => {
      entry.data = res;
      entry.loading = false;
      entry.inFlight = null;
      notifyEntry(entry);
      return res;
    })
    .catch(() => {
      entry.loading = false;
      entry.inFlight = null;
      notifyEntry(entry);
      return entry.data;
    });
  entry.inFlight = req;
  return req;
}

/**
 * React hook returning the latest cached `VaultIconsResponse` for `(hostId, vaultId)`
 * and triggering an initial load if not yet cached.
 */
export function useVaultIcons(
  api: ApiClient | null,
  hostId: string | null,
  vaultId: string | null,
): {
  iconsData: VaultIconsResponse | null;
  refresh: () => Promise<VaultIconsResponse | null>;
} {
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!hostId || !vaultId) return;
    const unsub = subscribeVaultIcons(hostId, vaultId, () => setTick((t) => t + 1));
    if (api && !getCachedVaultIcons(hostId, vaultId)) {
      void refreshVaultIcons(api, hostId, vaultId);
    }
    return unsub;
  }, [api, hostId, vaultId]);

  const refresh = useCallback(async (): Promise<VaultIconsResponse | null> => {
    if (!api || !hostId || !vaultId) return null;
    return refreshVaultIcons(api, hostId, vaultId);
  }, [api, hostId, vaultId]);

  const iconsData = hostId && vaultId ? getCachedVaultIcons(hostId, vaultId) : null;
  return { iconsData, refresh };
}
