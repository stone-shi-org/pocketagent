import {
  buildInboxCaptureRelPath,
  DEFAULT_QUICK_TASK_DAILY_HEADING,
  DEFAULT_VAULT_KNOWLEDGE_FOLDERS,
  resolveLocalDateParts,
  validateDailyNoteDestination,
  validateInboxCaptureFolder,
  type ClipUrlExtractor,
  type ClipUrlResponse,
  type NoteCaptureTarget,
  type NoteCaptureTaskDestination,
  type NoteVaultInfo,
  type VaultSyncStatus,
} from '@pocketagent/protocol';
import { DEFAULT_HOST_ID } from '../api/host.js';

/**
 * PA-195 (Notes 8), PA-206 (Notes v2 4), & PA-330 (Knowledge Studio Phase 4):
 * Per-host Quick Capture preferences (last-used vault, target, and per-vault
 * Quick Task destination cache) and pure formatting helpers for the live
 * destination preview, URL detection, push-to-talk transcript merging, and
 * post-capture sync summary.
 */

export type QuickCaptureMode = NoteCaptureTarget | 'clip';

const KEY_PREFIX = 'pocketagent:notes-capture-pref:';

export interface VaultQuickTaskPref {
  destination?: NoteCaptureTaskDestination;
  boardPath?: string;
  boardLane?: string;
  dailyHeading?: string;
}

export interface NotesCapturePref {
  vaultId?: string;
  target?: QuickCaptureMode;
  taskByVault?: Record<string, VaultQuickTaskPref>;
}

function sanitizeTaskByVault(raw: unknown): Record<string, VaultQuickTaskPref> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, VaultQuickTaskPref> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const item = v as Record<string, unknown>;
    const pref: VaultQuickTaskPref = {};
    if (item.destination === 'board' || item.destination === 'daily') {
      pref.destination = item.destination;
    }
    if (typeof item.boardPath === 'string' && item.boardPath.trim()) {
      pref.boardPath = item.boardPath.trim();
    }
    if (typeof item.boardLane === 'string' && item.boardLane.trim()) {
      pref.boardLane = item.boardLane.trim();
    }
    if (typeof item.dailyHeading === 'string' && item.dailyHeading.trim()) {
      pref.dailyHeading = item.dailyHeading.trim();
    }
    if (Object.keys(pref).length > 0) {
      out[k] = pref;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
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
    const target: QuickCaptureMode | undefined =
      obj.target === 'daily' ||
      obj.target === 'inbox' ||
      obj.target === 'task' ||
      obj.target === 'clip'
        ? obj.target
        : undefined;
    const taskByVault = sanitizeTaskByVault(obj.taskByVault);
    return {
      ...(vaultId ? { vaultId } : {}),
      ...(target ? { target } : {}),
      ...(taskByVault ? { taskByVault } : {}),
    };
  } catch {
    return {};
  }
}

export function saveCapturePref(hostId: string, patch: NotesCapturePref): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const current = loadCapturePref(hostId);
    const mergedTaskByVault =
      patch.taskByVault || current.taskByVault
        ? { ...(current.taskByVault ?? {}), ...(patch.taskByVault ?? {}) }
        : undefined;
    const next: NotesCapturePref = {
      ...current,
      ...patch,
      ...(mergedTaskByVault ? { taskByVault: mergedTaskByVault } : {}),
    };
    localStorage.setItem(KEY_PREFIX + (hostId || DEFAULT_HOST_ID), JSON.stringify(next));
  } catch {
    /* private browsing or quota exceeded */
  }
}

export function saveVaultQuickTaskPref(
  hostId: string,
  vaultId: string,
  pref: VaultQuickTaskPref,
): void {
  if (!vaultId) return;
  saveCapturePref(hostId, {
    taskByVault: { [vaultId]: pref },
  });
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
export interface TaskDestinationPreviewOptions {
  taskDestination: NoteCaptureTaskDestination;
  boardPath?: string;
  boardLane?: string;
  dailyHeading?: string;
}

export function resolveCaptureDestinationPreview(
  vault: Pick<NoteVaultInfo, 'inboxDir' | 'obsidianConfig'> | undefined,
  target: QuickCaptureMode,
  title = '',
  now: Date = new Date(),
  taskOpts?: TaskDestinationPreviewOptions,
  clipRawFolder?: string,
): CaptureDestinationPreview | null {
  if (!vault) return null;
  if (target === 'clip') {
    const folder = (clipRawFolder ?? '').trim() || DEFAULT_VAULT_KNOWLEDGE_FOLDERS.raw;
    return { ok: true, path: `${folder}/` };
  }
  const parts = resolveLocalDateParts(now);
  if (target === 'daily') {
    const daily = validateDailyNoteDestination(vault.obsidianConfig.dailyNotes, parts);
    if (!daily.ok) {
      return { ok: false, error: daily.error };
    }
    return { ok: true, path: daily.resolved.relPath };
  }
  if (target === 'task') {
    const dest = taskOpts?.taskDestination ?? 'daily';
    if (dest === 'board') {
      const boardPath = taskOpts?.boardPath?.trim() ?? '';
      if (!boardPath) {
        return { ok: false, error: 'Choose a Kanban board or switch destination to Daily note.' };
      }
      const lane = taskOpts?.boardLane?.trim();
      return {
        ok: true,
        path: lane ? `${boardPath} › ${lane}` : boardPath,
      };
    }
    const daily = validateDailyNoteDestination(vault.obsidianConfig.dailyNotes, parts);
    if (!daily.ok) {
      return { ok: false, error: daily.error };
    }
    const heading = taskOpts?.dailyHeading?.trim() || DEFAULT_QUICK_TASK_DAILY_HEADING;
    return {
      ok: true,
      path: `${daily.resolved.relPath} › ${heading}`,
    };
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
  target: QuickCaptureMode,
  title = '',
  now: Date = new Date(),
): string {
  const resolved = resolveCaptureDestinationPreview(vault, target, title, now);
  if (!resolved) return '';
  return resolved.ok ? resolved.path : resolved.error;
}

/**
 * PA-330: Detects when pasted or typed text is a single `http://` or `https://`
 * URL (with no surrounding prose or whitespace) so Quick Capture can offer or
 * auto-select the Clip URL → `raw/` flow.
 */
export function detectSingleHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname || !parsed.hostname.includes('.')) return null;
  return trimmed;
}

/**
 * PA-330: Concise badge label for the extraction pipeline that produced a clip.
 */
export function formatClipExtractorLabel(extractor: ClipUrlExtractor): string {
  switch (extractor) {
    case 'arxiv_pdf':
      return 'arXiv / PDF';
    case 'firecrawl':
      return 'Firecrawl';
    case 'readability':
      return 'Readability';
    case 'browser_dom':
      return 'Browser DOM';
    case 'browser_selection':
      return 'Browser Selection';
  }
}

/**
 * PA-330: Builds the Pocket Agent prompt used by the post-clip "Ingest in AI Chat"
 * action. References ONLY the server-sanitized vault path (and closed-enum
 * extractor label when provided) — never untrusted page text such as `clip.title` —
 * so the agent reads the clipped note's title and content strictly as file data.
 */
export function buildClipIngestPrompt(
  clip: Pick<ClipUrlResponse, 'path'> & { extractor?: ClipUrlExtractor },
): string {
  const safePath = clip.path.replace(/[`\r\n]/g, '').trim();
  const sourceKind = clip.extractor ? ` (${formatClipExtractorLabel(clip.extractor)})` : '';
  return `Ingest the clipped source at \`${safePath}\`${sourceKind} into the wiki following the Knowledge Studio workflow.`;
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
