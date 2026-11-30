import type { VaultSyncConflictSummary, VaultSyncStatus } from '@pocketagent/protocol';

/**
 * PA-190 (Notes 3): Pure formatting helpers for vault git sync status pills,
 * tooltips, ahead/behind counters, and agent-assisted conflict resolution prompts.
 */

export type SyncBadgeTone = 'ok' | 'info' | 'warn' | 'danger' | 'muted';

export interface SyncStatusBadge {
  label: string;
  tone: SyncBadgeTone;
  title: string;
  aheadBehind: string | null;
}

export function formatRelativeSyncTime(epochMs: number | null, now = Date.now()): string {
  if (epochMs === null) return 'Never synced';
  const diffSec = Math.max(0, Math.floor((now - epochMs) / 1000));
  if (diffSec < 15) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

export function formatAheadBehind(ahead: number, behind: number): string | null {
  const parts: string[] = [];
  if (ahead > 0) parts.push(`↑${ahead}`);
  if (behind > 0) parts.push(`↓${behind}`);
  return parts.length > 0 ? parts.join(' ') : null;
}

export function describeVaultSyncBadge(
  status: VaultSyncStatus | null | undefined,
  now = Date.now(),
): SyncStatusBadge | null {
  if (!status) return null;
  const aheadBehind = formatAheadBehind(status.ahead, status.behind);
  const lastSyncLabel = formatRelativeSyncTime(status.lastSyncAt, now);

  if (status.state === 'syncing') {
    return {
      label: 'Syncing…',
      tone: 'info',
      title: 'Git sync in progress…',
      aheadBehind,
    };
  }

  if (status.waitingForTurn) {
    return {
      label: 'Waiting for turn…',
      tone: 'info',
      title: 'Sync deferred until the active agent turn in this vault finishes.',
      aheadBehind,
    };
  }

  if (status.state === 'conflict') {
    const count = status.conflict?.files.length ?? 0;
    return {
      label: count > 0 ? `Conflict (${count})` : 'Conflict',
      tone: 'danger',
      title:
        status.lastError ??
        `Sync conflict in ${count} ${count === 1 ? 'file' : 'files'}. Sync is paused until resolved.`,
      aheadBehind,
    };
  }

  if (status.state === 'error') {
    return {
      label: 'Sync error',
      tone: 'danger',
      title: status.lastError ?? 'Last git sync failed.',
      aheadBehind,
    };
  }

  if (status.state === 'no_remote') {
    return {
      label: 'Local only',
      tone: 'muted',
      title: 'No git remote configured for this vault.',
      aheadBehind: null,
    };
  }

  if (status.paused || status.state === 'paused') {
    return {
      label: 'Paused',
      tone: 'warn',
      title: `Automatic git sync is paused. Last sync: ${lastSyncLabel}.`,
      aheadBehind,
    };
  }

  const label = status.lastSyncAt ? `Synced ${lastSyncLabel}` : 'Sync ready';
  const parts = [
    status.lastSyncAt ? `Last synced ${lastSyncLabel}` : 'Not synced yet',
    ...(status.upstreamRef ? [`Upstream: ${status.upstreamRef}`] : []),
    ...(aheadBehind ? [`Diff: ${aheadBehind}`] : []),
    ...(status.dirtyCount > 0 ? [`${status.dirtyCount} uncommitted`] : []),
  ];
  return {
    label,
    tone: aheadBehind ? 'info' : 'ok',
    title: parts.join(' · '),
    aheadBehind,
  };
}

export const SYNC_INTERVAL_OPTIONS: readonly { label: string; seconds: number }[] = [
  { label: 'Every 1 min', seconds: 60 },
  { label: 'Every 5 min (default)', seconds: 300 },
  { label: 'Every 15 min', seconds: 900 },
  { label: 'Every 30 min', seconds: 1800 },
  { label: 'Manual / after agent turns only', seconds: 0 },
];

/**
 * Builds a clear, actionable prompt for asking a coding agent or Pocket Agent
 * to reconcile conflicted vault notes without losing either side's edits.
 */
export function buildAgentConflictPrompt(
  vaultName: string,
  conflict: VaultSyncConflictSummary,
): string {
  const fileList = conflict.files.map((f) => `- ${f.path} (local: ${f.localStatus}, remote: ${f.remoteStatus})`).join('\n');
  return [
    `Git sync in Notes vault "${vaultName}" paused due to a merge conflict between local HEAD (${conflict.localHeadSha.slice(0, 8)}) and ${conflict.upstream} (${conflict.remoteSha.slice(0, 8)}).`,
    '',
    'Conflicted files:',
    fileList,
    '',
    'Please inspect both sides of each conflicted file (compare the current file on disk with `git show ' +
      `${conflict.remoteSha}:<path>\`), reconcile them cleanly in place on disk without losing edits from either side, and summarize what you combined. Do not force-push or run git rebase/merge yourself — I will review and click "Complete merge & resume sync" in the Conflicts dialog once ready.`,
  ].join('\n');
}
