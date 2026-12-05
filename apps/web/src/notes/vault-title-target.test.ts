import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLastOpenedNotePath, setLastOpenedNotePath } from './vault-last-note-pref.js';
import { resolveVaultTitleNotePath } from './vault-title-target.js';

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

describe('resolveVaultTitleNotePath (PA-219)', () => {
  it('prefers the first pinned dashboard when landingPage is enabled', () => {
    expect(
      resolveVaultTitleNotePath({
        rawDashboards: { landingPage: true, pinned: [{ path: 'Dashboards/Home.md' }] },
        openedNotePath: 'Daily/2026-12-05.md',
        lastOpenedNotePath: 'Notes/Old.md',
      }),
    ).toBe('Dashboards/Home.md');
  });

  it('prefers currently opened note when landingPage is disabled', () => {
    expect(
      resolveVaultTitleNotePath({
        rawDashboards: { landingPage: false, pinned: [{ path: 'Dashboards/Home.md' }] },
        openedNotePath: 'Daily/2026-12-05.md',
        lastOpenedNotePath: 'Notes/Old.md',
      }),
    ).toBe('Daily/2026-12-05.md');
  });

  it('falls back to pinned dashboard when landingPage is disabled and no note is open', () => {
    expect(
      resolveVaultTitleNotePath({
        rawDashboards: { landingPage: false, pinned: [{ path: 'Dashboards/Home.md' }] },
        openedNotePath: null,
        lastOpenedNotePath: 'Notes/Old.md',
      }),
    ).toBe('Dashboards/Home.md');
  });

  it('falls back to last opened note when there is no opened note and no pinned dashboard', () => {
    expect(
      resolveVaultTitleNotePath({
        rawDashboards: { landingPage: false, pinned: [] },
        openedNotePath: null,
        lastOpenedNotePath: 'Notes/Last.md',
      }),
    ).toBe('Notes/Last.md');
  });

  it('returns undefined when neither dashboards nor opened/recent notes exist', () => {
    expect(
      resolveVaultTitleNotePath({
        rawDashboards: {},
        openedNotePath: null,
        lastOpenedNotePath: null,
      }),
    ).toBeUndefined();
  });
});

describe('vault-last-note-pref (PA-219)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('stores and retrieves last opened note path per host and vault', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    expect(getLastOpenedNotePath('local', 'vault-1')).toBeNull();
    setLastOpenedNotePath('local', 'vault-1', 'Projects/Spec.md');
    setLastOpenedNotePath('host-2', 'vault-1', 'Daily/Today.md');
    expect(getLastOpenedNotePath('local', 'vault-1')).toBe('Projects/Spec.md');
    expect(getLastOpenedNotePath('host-2', 'vault-1')).toBe('Daily/Today.md');
  });
});
