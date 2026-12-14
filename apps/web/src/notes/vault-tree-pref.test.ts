import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadVaultCollapsedDirs,
  remapCollapsedDirsOnRename,
  removeCollapsedDirsUnder,
  saveVaultCollapsedDirs,
} from './vault-tree-pref.js';

function fakeStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
    removeItem: (key) => void store.delete(key),
    clear: () => store.clear(),
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

describe('vault-tree-pref', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('persists and isolates collapsed folders per (hostId, vaultId)', () => {
    vi.stubGlobal('localStorage', fakeStorage());

    expect(loadVaultCollapsedDirs('host-a', 'vault-1').size).toBe(0);

    saveVaultCollapsedDirs('host-a', 'vault-1', ['Projects', 'Archive/2025']);
    expect(Array.from(loadVaultCollapsedDirs('host-a', 'vault-1'))).toEqual([
      'Projects',
      'Archive/2025',
    ]);

    // Other vault on same host and same vaultId on another host stay independent
    expect(loadVaultCollapsedDirs('host-a', 'vault-2').size).toBe(0);
    expect(loadVaultCollapsedDirs('host-b', 'vault-1').size).toBe(0);

    // PA-255: Breakout collapsed folders stay independent from the main app's
    saveVaultCollapsedDirs('host-a', 'vault-1', ['Daily'], 'breakout');
    expect(Array.from(loadVaultCollapsedDirs('host-a', 'vault-1', 'main'))).toEqual([
      'Projects',
      'Archive/2025',
    ]);
    expect(Array.from(loadVaultCollapsedDirs('host-a', 'vault-1', 'breakout'))).toEqual(['Daily']);
  });

  it('falls back to default host when hostId is empty and removes storage key when cleared', () => {
    const storage = fakeStorage();
    vi.stubGlobal('localStorage', storage);

    saveVaultCollapsedDirs('', 'vault-1', ['Projects', 'Projects', '']);
    expect(Array.from(loadVaultCollapsedDirs('local', 'vault-1'))).toEqual(['Projects']);

    saveVaultCollapsedDirs('local', 'vault-1', []);
    expect(loadVaultCollapsedDirs('local', 'vault-1').size).toBe(0);
    expect(storage.length).toBe(0);
  });

  it('recovers gracefully from corrupted or missing localStorage', () => {
    const storage = fakeStorage();
    vi.stubGlobal('localStorage', storage);

    storage.setItem('pocketagent:vault-tree-collapsed:host-a:vault-1', '{not valid json');
    expect(loadVaultCollapsedDirs('host-a', 'vault-1').size).toBe(0);

    storage.setItem(
      'pocketagent:vault-tree-collapsed:host-a:vault-1',
      JSON.stringify({ not: 'an array' }),
    );
    expect(loadVaultCollapsedDirs('host-a', 'vault-1').size).toBe(0);

    storage.setItem(
      'pocketagent:vault-tree-collapsed:host-a:vault-1',
      JSON.stringify(['Valid', '', 42, null]),
    );
    expect(Array.from(loadVaultCollapsedDirs('host-a', 'vault-1'))).toEqual(['Valid']);

    vi.stubGlobal('localStorage', undefined);
    expect(() => saveVaultCollapsedDirs('host-a', 'vault-1', ['Valid'])).not.toThrow();
    expect(loadVaultCollapsedDirs('host-a', 'vault-1').size).toBe(0);
  });

  it('remaps renamed/moved folders and descendants without affecting sibling prefixes', () => {
    const initial = new Set(['Interview', 'Interview/SystemDesign', 'Interview2', 'Notes']);
    const remapped = remapCollapsedDirsOnRename(initial, 'Interview', 'Archive/Interview');
    expect(Array.from(remapped).sort()).toEqual([
      'Archive/Interview',
      'Archive/Interview/SystemDesign',
      'Interview2',
      'Notes',
    ]);
  });

  it('removes deleted folders and descendants without affecting sibling prefixes', () => {
    const initial = new Set(['Interview', 'Interview/SystemDesign', 'Interview2', 'Notes']);
    const pruned = removeCollapsedDirsUnder(initial, 'Interview');
    expect(Array.from(pruned).sort()).toEqual(['Interview2', 'Notes']);
  });

  it('isolates collapsed vault folders per browser window via sessionStorage', () => {
    const sharedLocal = fakeStorage();
    const winASession = fakeStorage();
    const winBSession = fakeStorage();
    vi.stubGlobal('localStorage', sharedLocal);

    // Window A collapses Projects
    vi.stubGlobal('sessionStorage', winASession);
    saveVaultCollapsedDirs('host-a', 'vault-1', ['Projects']);

    // Brand-new Window B seeds Projects, then expands all folders
    vi.stubGlobal('sessionStorage', winBSession);
    expect(Array.from(loadVaultCollapsedDirs('host-a', 'vault-1'))).toEqual(['Projects']);
    saveVaultCollapsedDirs('host-a', 'vault-1', []);

    // Window A collapses another folder
    vi.stubGlobal('sessionStorage', winASession);
    saveVaultCollapsedDirs('host-a', 'vault-1', ['Projects', 'Archive']);

    // Window B reloads and stays all-expanded instead of taking Window A's folders
    vi.stubGlobal('sessionStorage', winBSession);
    expect(loadVaultCollapsedDirs('host-a', 'vault-1').size).toBe(0);

    // Window A still has its own collapsed folders
    vi.stubGlobal('sessionStorage', winASession);
    expect(Array.from(loadVaultCollapsedDirs('host-a', 'vault-1'))).toEqual([
      'Projects',
      'Archive',
    ]);
  });
});
