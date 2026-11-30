import { describe, expect, it } from 'vitest';
import type { VaultSyncStatus } from '@pocketagent/protocol';
import {
  buildAgentConflictPrompt,
  describeVaultSyncBadge,
  formatAheadBehind,
  formatRelativeSyncTime,
} from './sync-format.js';

const baseStatus: VaultSyncStatus = {
  state: 'idle',
  paused: false,
  intervalSeconds: 300,
  hasRemote: true,
  remoteName: 'origin',
  upstreamRef: 'origin/main',
  ahead: 0,
  behind: 0,
  dirtyCount: 0,
  lastSyncAt: 1_700_000_000_000,
  lastAttemptAt: 1_700_000_000_000,
  lastError: null,
  waitingForTurn: false,
  conflict: null,
};

describe('sync-format helpers (PA-190)', () => {
  it('formats relative sync times cleanly', () => {
    const now = 1_700_000_000_000;
    expect(formatRelativeSyncTime(null, now)).toBe('Never synced');
    expect(formatRelativeSyncTime(now - 5_000, now)).toBe('just now');
    expect(formatRelativeSyncTime(now - 45_000, now)).toBe('45s ago');
    expect(formatRelativeSyncTime(now - 5 * 60_000, now)).toBe('5m ago');
    expect(formatRelativeSyncTime(now - 2 * 3600_000, now)).toBe('2h ago');
  });

  it('formats ahead/behind counters only when non-zero', () => {
    expect(formatAheadBehind(0, 0)).toBeNull();
    expect(formatAheadBehind(2, 0)).toBe('↑2');
    expect(formatAheadBehind(0, 3)).toBe('↓3');
    expect(formatAheadBehind(1, 4)).toBe('↑1 ↓4');
  });

  it('describes sync status badges accurately across all states', () => {
    const now = 1_700_000_120_000;
    expect(describeVaultSyncBadge(baseStatus, now)).toMatchObject({
      label: 'Synced 2m ago',
      tone: 'ok',
      aheadBehind: null,
    });
    expect(
      describeVaultSyncBadge({ ...baseStatus, waitingForTurn: true }, now),
    ).toMatchObject({
      label: 'Waiting for turn…',
      tone: 'info',
    });
    expect(
      describeVaultSyncBadge(
        {
          ...baseStatus,
          state: 'conflict',
          paused: true,
          conflict: {
            detectedAt: now,
            branch: 'main',
            upstream: 'origin/main',
            localHeadSha: 'aaaa1111bbbb2222',
            remoteSha: 'cccc3333dddd4444',
            baseSha: 'eeee5555ffff6666',
            files: [{ path: 'Note.md', localStatus: 'modified', remoteStatus: 'modified', isBinary: false }],
          },
        },
        now,
      ),
    ).toMatchObject({
      label: 'Conflict (1)',
      tone: 'danger',
    });
    expect(
      describeVaultSyncBadge(
        { ...baseStatus, state: 'error', lastError: 'Permission denied (publickey)', ahead: 2 },
        now,
      ),
    ).toMatchObject({
      label: 'Sync error',
      tone: 'danger',
      title: 'Permission denied (publickey)',
      aheadBehind: '↑2',
    });
  });

  it('builds an actionable agent conflict prompt naming files and remote SHA', () => {
    const prompt = buildAgentConflictPrompt('Personal', {
      detectedAt: 1_700_000_000_000,
      branch: 'main',
      upstream: 'origin/main',
      localHeadSha: '1111222233334444',
      remoteSha: 'aaaabbbbccccdddd',
      baseSha: null,
      files: [{ path: 'Daily/Today.md', localStatus: 'modified', remoteStatus: 'modified', isBinary: false }],
    });
    expect(prompt).toContain('Personal');
    expect(prompt).toContain('Daily/Today.md');
    expect(prompt).toContain('aaaabbbbccccdddd');
    expect(prompt).toContain('Do not force-push');
  });
});
