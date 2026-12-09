import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_PROMPT_HISTORY_ENTRIES,
  appendPromptHistory,
  clearPromptHistory,
  codePromptHistoryKey,
  getCachedPromptHistoryItems,
  getPromptHistory,
  isHistoryScopeMigrated,
  normalizeWorkspacePath,
  notifyPromptHistoryCleared,
  plannerPromptHistoryKey,
  recordPromptHistoryEntry,
  removePromptHistoryEntry,
  resetPromptHistoryCache,
  serverScopeFromHistoryKey,
  subscribePromptHistoryCleared,
  syncPromptHistoryScope,
} from './prompt-history.js';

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

describe('prompt-history (PA-119)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('normalizeWorkspacePath & key derivation', () => {
    it('normalizes worktree paths to main project repository root', () => {
      expect(
        normalizeWorkspacePath('/data/repos/pocketagent/.worktrees/feature-ui'),
      ).toBe('/data/repos/pocketagent');
      expect(
        normalizeWorkspacePath('/data/repos/pocketagent/.worktrees/feature-ui/apps/web'),
      ).toBe('/data/repos/pocketagent');
    });

    it('preserves regular workspace paths without worktree segments', () => {
      expect(normalizeWorkspacePath('/data/repos/pocketagent')).toBe(
        '/data/repos/pocketagent',
      );
      expect(normalizeWorkspacePath('/data/repos/pocketagent/')).toBe(
        '/data/repos/pocketagent',
      );
    });

    it('derives global planner prompt history key', () => {
      expect(plannerPromptHistoryKey()).toBe('pocketagent:prompt-history:planner');
    });

    it('derives per-workspace code prompt history key', () => {
      expect(codePromptHistoryKey('/data/repos/project-a')).toBe(
        'pocketagent:prompt-history:code:/data/repos/project-a',
      );
      // Worktree rolls into main checkout key
      expect(
        codePromptHistoryKey('/data/repos/project-a/.worktrees/fix-123'),
      ).toBe('pocketagent:prompt-history:code:/data/repos/project-a');
      // Blank or null falls back to default
      expect(codePromptHistoryKey(null)).toBe('pocketagent:prompt-history:code:default');
      expect(codePromptHistoryKey('')).toBe('pocketagent:prompt-history:code:default');
    });
  });

  describe('history storage and manipulation', () => {
    const testKey = 'pocketagent:prompt-history:test-scope';

    afterEach(() => {
      clearPromptHistory(testKey);
    });

    it('returns empty array when no history exists', () => {
      vi.stubGlobal('localStorage', fakeStorage());
      expect(getPromptHistory(testKey)).toEqual([]);
    });

    it('appends and persists human prompts', () => {
      vi.stubGlobal('localStorage', fakeStorage());
      appendPromptHistory(testKey, 'npm test');
      appendPromptHistory(testKey, 'git status');

      expect(getPromptHistory(testKey)).toEqual(['npm test', 'git status']);
    });

    it('trims whitespace and ignores blank prompts', () => {
      vi.stubGlobal('localStorage', fakeStorage());
      appendPromptHistory(testKey, '   ');
      appendPromptHistory(testKey, '  echo hello  ');

      expect(getPromptHistory(testKey)).toEqual(['echo hello']);
    });

    it('de-duplicates prompts and moves existing entry to latest position', () => {
      vi.stubGlobal('localStorage', fakeStorage());
      appendPromptHistory(testKey, 'cmd 1');
      appendPromptHistory(testKey, 'cmd 2');
      appendPromptHistory(testKey, 'cmd 3');
      appendPromptHistory(testKey, 'cmd 1');

      expect(getPromptHistory(testKey)).toEqual(['cmd 2', 'cmd 3', 'cmd 1']);
    });

    it('caps history length at MAX_PROMPT_HISTORY_ENTRIES', () => {
      vi.stubGlobal('localStorage', fakeStorage());
      for (let i = 0; i < MAX_PROMPT_HISTORY_ENTRIES + 20; i++) {
        appendPromptHistory(testKey, `prompt ${i}`);
      }

      const history = getPromptHistory(testKey);
      expect(history.length).toBe(MAX_PROMPT_HISTORY_ENTRIES);
      expect(history[0]).toBe('prompt 20');
      expect(history[MAX_PROMPT_HISTORY_ENTRIES - 1]).toBe(
        `prompt ${MAX_PROMPT_HISTORY_ENTRIES + 19}`,
      );
    });

    it('operates in memory when localStorage is not available', () => {
      vi.stubGlobal('localStorage', undefined);
      appendPromptHistory(testKey, 'memory prompt 1');
      appendPromptHistory(testKey, 'memory prompt 2');

      expect(getPromptHistory(testKey)).toEqual([
        'memory prompt 1',
        'memory prompt 2',
      ]);
    });
  });

  describe('server sync and one-time localStorage migration (PA-242)', () => {
    afterEach(() => {
      resetPromptHistoryCache();
      vi.unstubAllGlobals();
    });

    it('maps planner and absolute code history keys to server scopes and ignores synthetic/default keys', () => {
      expect(serverScopeFromHistoryKey(plannerPromptHistoryKey())).toBe('planner');
      expect(serverScopeFromHistoryKey(codePromptHistoryKey('/data/repos/app'))).toBe(
        'code:/data/repos/app',
      );
      expect(serverScopeFromHistoryKey(codePromptHistoryKey('/data/repos/app/.worktrees/feat'))).toBe(
        'code:/data/repos/app',
      );
      expect(serverScopeFromHistoryKey(codePromptHistoryKey(null))).toBeNull();
      expect(serverScopeFromHistoryKey('pocketagent:prompt-history:test-only')).toBeNull();
    });

    it('migrates localStorage history once oldest-first, marks migrated, and stops reading/writing localStorage', async () => {
      const storage = fakeStorage();
      const setItemSpy = vi.spyOn(storage, 'setItem');
      const getItemSpy = vi.spyOn(storage, 'getItem');
      vi.stubGlobal('localStorage', storage);

      const scopeKey = plannerPromptHistoryKey();
      storage.setItem(scopeKey, JSON.stringify(['first prompt', 'second prompt']));
      setItemSpy.mockClear();
      getItemSpy.mockClear();

      const recordPromptHistory = vi.fn(
        async (): Promise<{
          scope: string;
          entry: { id: number; text: string; createdAt: number; lastUsedAt: number; useCount: number } | null;
          recorded: number;
        }> => ({
          scope: 'planner',
          entry: null,
          recorded: 2,
        }),
      );
      const getPromptHistoryApi = vi.fn(async () => ({
        scope: 'planner',
        entries: [
          { id: 2, text: 'second prompt', createdAt: 20, lastUsedAt: 20, useCount: 1 },
          { id: 1, text: 'first prompt', createdAt: 10, lastUsedAt: 10, useCount: 1 },
        ],
      }));
      const api = { recordPromptHistory, getPromptHistory: getPromptHistoryApi };

      // First load: migrates oldest-first and fetches newest-first
      const loaded = await syncPromptHistoryScope(api, 'local', scopeKey);
      expect(recordPromptHistory).toHaveBeenCalledTimes(1);
      expect(recordPromptHistory).toHaveBeenCalledWith({
        scope: 'planner',
        entries: ['first prompt', 'second prompt'],
        migrate: true,
      });
      expect(loaded.map((i) => i.text)).toEqual(['second prompt', 'first prompt']);
      expect(isHistoryScopeMigrated('local', scopeKey)).toBe(true);

      // Second load: already migrated — never uploads or reads legacy localStorage key again
      recordPromptHistory.mockClear();
      getItemSpy.mockClear();
      setItemSpy.mockClear();

      await syncPromptHistoryScope(api, 'local', scopeKey);
      expect(recordPromptHistory).not.toHaveBeenCalled();
      expect(getItemSpy).not.toHaveBeenCalledWith(scopeKey);
      expect(setItemSpy).not.toHaveBeenCalledWith(scopeKey, expect.anything());

      // Recording a new prompt never writes to localStorage
      recordPromptHistory.mockResolvedValueOnce({
        scope: 'planner',
        entry: { id: 3, text: 'third prompt', createdAt: 30, lastUsedAt: 30, useCount: 1 },
        recorded: 1,
      });
      const onSynced = vi.fn();
      const optimistic = recordPromptHistoryEntry(api, 'local', scopeKey, 'third prompt', {
        onSynced,
      });
      expect(optimistic[0]!.text).toBe('third prompt');
      expect(setItemSpy).not.toHaveBeenCalledWith(scopeKey, expect.anything());
      await Promise.resolve();
      await Promise.resolve();
      expect(onSynced).toHaveBeenCalled();
      expect(getCachedPromptHistoryItems('local', scopeKey)[0]!.id).toBe(3);
    });

    it('falls back to in-memory cache when server is unreachable and does not mark migrated', async () => {
      const storage = fakeStorage();
      vi.stubGlobal('localStorage', storage);
      const scopeKey = plannerPromptHistoryKey();
      storage.setItem(scopeKey, JSON.stringify(['offline prompt']));

      const failingApi = {
        recordPromptHistory: vi.fn(async () => {
          throw new Error('network down');
        }),
        getPromptHistory: vi.fn(async () => {
          throw new Error('network down');
        }),
      };

      const fallback = await syncPromptHistoryScope(failingApi, 'local', scopeKey);
      expect(fallback.map((i) => i.text)).toEqual(['offline prompt']);
      expect(isHistoryScopeMigrated('local', scopeKey)).toBe(false);

      // Recording while offline still updates memory without throwing
      const afterRecord = recordPromptHistoryEntry(failingApi, 'local', scopeKey, 'typed offline');
      expect(afterRecord.map((i) => i.text)).toEqual(['typed offline', 'offline prompt']);
    });

    it('removes a single entry via DELETE and clears cache + notifies listeners on scope clear', () => {
      const scopeKey = codePromptHistoryKey('/data/repos/demo');
      const deletePromptHistoryEntry = vi.fn(async () => ({ deleted: 1 }));
      const api = {
        recordPromptHistory: vi.fn(async () => ({
          scope: 'code:/data/repos/demo',
          entry: { id: 42, text: 'build project', createdAt: 1, lastUsedAt: 1, useCount: 1 },
          recorded: 1,
        })),
        deletePromptHistoryEntry,
      };

      recordPromptHistoryEntry(api, 'local', scopeKey, 'build project');
      const remaining = removePromptHistoryEntry(api, 'local', scopeKey, {
        id: 42,
        text: 'build project',
      });
      expect(remaining).toEqual([]);
      expect(deletePromptHistoryEntry).toHaveBeenCalledWith(42);

      recordPromptHistoryEntry(api, 'local', scopeKey, 'run tests');
      const listener = vi.fn();
      const unsub = subscribePromptHistoryCleared(listener);
      notifyPromptHistoryCleared('local', 'code:/data/repos/demo');
      unsub();

      expect(listener).toHaveBeenCalledWith('local', 'code:/data/repos/demo');
      expect(getCachedPromptHistoryItems('local', scopeKey)).toEqual([]);
    });
  });
});
