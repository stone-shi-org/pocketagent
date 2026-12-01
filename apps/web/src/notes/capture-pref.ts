import {
  buildInboxCaptureRelPath,
  resolveLocalDateParts,
  validateDailyNoteDestination,
  validateInboxCaptureFolder,
  type NoteCaptureTarget,
  type NoteVaultInfo,
  type VaultSyncStatus,
} from '@pocketagent/protocol';
import { DEFAULT_HOST_ID } from '../api/host.js';

/**
 * PA-195 (Notes 8): Per-host Quick Capture preferences (last-used vault &
 * target) and pure formatting helpers for the live destination preview,
 * push-to-talk transcript merging, and post-capture sync summary.
 */

const KEY_PREFIX = 'pocketagent:notes-capture-pref:';

export interface NotesCapturePref {
  vaultId?: string;
  target?: NoteCaptureTarget;
}

export function loadCapturePref(hostId: string): NotesCapturePref {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(KEY_PREFIX + (hostId || DEFAULT_HOST_ID));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const obj = parsed as Record<string, unknown>;
    const vaultId = typeof obj.vaultId === 'string' && obj.vaultId.trim() ? obj.vaultId.trim() : undefined;
    const target: NoteCaptureTarget | undefined =
      obj.target === 'daily' || obj.target === 'inbox' ? obj.target : undefined;
    return {
      ...(vaultId ? { vaultId } : {}),
      ...(target ? { target } : {}),
    };
  } catch {
    return {};
  }
}

export function saveCapturePref(hostId: string, patch: NotesCapturePref): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const current = loadCapturePref(hostId);
    const next: NotesCapturePref = {
      ...current,
      ...patch,
    };
    localStorage.setItem(KEY_PREFIX + (hostId || DEFAULT_HOST_ID), JSON.stringify(next));
  } catch {
    /* private browsing or quota exceeded */
  }
}

/**
 * Picks the vault to pre-select in Quick Capture: explicit vault (e.g. from a
 * vault's three-dot menu), then last-used remembered vault if still registered,
 * then the first available vault on this host.
 */
export function resolveInitialCaptureVault(
  vaults: readonly NoteVaultInfo[],
  savedVaultId?: string,
  explicitVaultId?: string | null,
): string {
  if (explicitVaultId && vaults.some((v) => v.id === explicitVaultId)) {
    return explicitVaultId;
  }
  if (savedVaultId && vaults.some((v) => v.id === savedVaultId)) {
    return savedVaultId;
  }
  return vaults[0]?.id ?? '';
}

export type CaptureDestinationPreview =
  | { ok: true; path: string }
  | { ok: false; error: string };

/**
 * Resolves the live vault-relative destination preview (or the exact server
 * refusal reason when `.obsidian/daily-notes.json` or `inboxDir` configures a
 * hidden, protected, or empty-sanitizing folder/format) using the exact same
 * `@pocketagent/protocol` validators the server uses.
 */
export function resolveCaptureDestinationPreview(
  vault: Pick<NoteVaultInfo, 'inboxDir' | 'obsidianConfig'> | undefined,
  target: NoteCaptureTarget,
  title = '',
  now: Date = new Date(),
): CaptureDestinationPreview | null {
  if (!vault) return null;
  const parts = resolveLocalDateParts(now);
  if (target === 'daily') {
    const daily = validateDailyNoteDestination(vault.obsidianConfig.dailyNotes, parts);
    if (!daily.ok) {
      return { ok: false, error: daily.error };
    }
    return { ok: true, path: daily.resolved.relPath };
  }
  const inbox = validateInboxCaptureFolder(vault.inboxDir);
  if (!inbox.ok) {
    return { ok: false, error: inbox.error };
  }
  return {
    ok: true,
    path: buildInboxCaptureRelPath(vault.inboxDir, {
      title: title.trim() || undefined,
      parts,
    }),
  };
}

/**
 * Computes the live vault-relative destination preview shown beneath the
 * `Today's daily note | Inbox` toggle using the exact same `@pocketagent/protocol`
 * functions the server uses (returning the refusal message when invalid).
 */
export function formatCaptureDestinationPreview(
  vault: Pick<NoteVaultInfo, 'inboxDir' | 'obsidianConfig'> | undefined,
  target: NoteCaptureTarget,
  title = '',
  now: Date = new Date(),
): string {
  const resolved = resolveCaptureDestinationPreview(vault, target, title, now);
  if (!resolved) return '';
  return resolved.ok ? resolved.path : resolved.error;
}

/**
 * Appends a transcribed push-to-talk utterance into the capture textarea without
 * clobbering existing typed/dictated text.
 */
export function mergeDictatedText(existingText: string, transcript: string): string {
  const clean = transcript.trim();
  if (!clean) return existingText;
  if (!existingText) return clean;
  if (/\s$/.test(existingText)) return `${existingText}${clean}`;
  return `${existingText} ${clean}`;
}

/**
 * Generates a client-side idempotency key for a Quick Capture draft so retrying
 * the exact same draft after a network or lock timeout replays the original
 * capture response instead of appending twice or failing on consumed staged
 * attachment IDs.
 */
export function createCaptureId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const rand = Math.random().toString(36).slice(2, 12);
  const rand2 = Math.random().toString(36).slice(2, 12);
  return `cap_${Date.now().toString(36)}_${rand}${rand2}`;
}

/**
 * Concise status phrase summarizing the post-capture git sync outcome for the
 * Notes home confirmation banner.
 */
export function describeCaptureSyncOutcome(syncStatus?: VaultSyncStatus): {
  label: string;
  tone: 'ok' | 'busy' | 'warn' | 'muted';
} {
  if (!syncStatus || syncStatus.state === 'no_remote') {
    return { label: 'Saved locally', tone: 'muted' };
  }
  if (syncStatus.waitingForTurn) {
    return { label: 'Sync queued (agent busy)', tone: 'busy' };
  }
  if (syncStatus.state === 'syncing') {
    return { label: 'Syncing…', tone: 'busy' };
  }
  if (syncStatus.paused || syncStatus.state === 'paused') {
    return { label: 'Sync paused', tone: 'muted' };
  }
  if (syncStatus.state === 'conflict') {
    return { label: 'Sync paused (conflict)', tone: 'warn' };
  }
  if (syncStatus.state === 'error') {
    return {
      label: syncStatus.lastError ? `Sync error: ${syncStatus.lastError}` : 'Sync failed',
      tone: 'warn',
    };
  }
  return { label: 'Synced', tone: 'ok' };
}
